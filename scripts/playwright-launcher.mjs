/**
 * Direct Node.js launcher for local @playwright/mcp runtime (no npx wrapper).
 * Reads browser preference from runtime.json and spawns cli.js with stdio inherited.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureDir,
  getDataDir,
  getTempArtifactsDir,
  loadRuntimeConfig,
  PLUGIN_ROOT,
  readJsonSafe,
} from './paths.mjs';

const PLAYWRIGHT_EXTENSION_ID = 'mmlmfjhmonkocbjadbfplnigmagldckm';
const DEFAULT_INIT_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'inject', 'ioe-cocos-bridge.js');
const PASSTHROUGH_FLAGS = new Set(['--help', '-h', '--version', '-v', '-V']);
const OPTIONAL_FLAGS = [
  { flag: '--redact-url-params', args: ['--redact-url-params', 'token,access_token,code,session'] },
  { flag: '--session-name', args: ['--session-name', 'IOE-QA'] },
  { flag: '--session-color', args: ['--session-color', 'blue'] },
  { flag: '--no-webmcp', args: ['--no-webmcp'] },
  { flag: '--timeout-action', args: ['--timeout-action', '8000'] },
  { flag: '--timeout-settle', args: ['--timeout-settle', '400'] },
];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function supportsFlag(helpText, flag) {
  if (!helpText || typeof helpText !== 'string') return false;
  const pattern = new RegExp(`(?:^|[\\s,])${escapeRegex(flag)}(?=[\\s=,]|$)`, 'm');
  return pattern.test(helpText);
}

export function resolvePlaywrightCli(dataDir = getDataDir()) {
  const pkgDir = join(dataDir, 'pw-runtime', 'node_modules', '@playwright', 'mcp');
  const directCli = join(pkgDir, 'cli.js');
  if (existsSync(directCli)) return directCli;

  const pkgJson = readJsonSafe(join(pkgDir, 'package.json'), null);
  if (!pkgJson || !pkgJson.bin) return null;

  const candidates = [];
  if (typeof pkgJson.bin === 'string') {
    candidates.push(pkgJson.bin);
  } else if (typeof pkgJson.bin === 'object') {
    if (typeof pkgJson.bin['mcp-server-playwright'] === 'string') {
      candidates.push(pkgJson.bin['mcp-server-playwright']);
    }
    if (typeof pkgJson.bin['playwright-mcp'] === 'string') {
      candidates.push(pkgJson.bin['playwright-mcp']);
    }
    for (const value of Object.values(pkgJson.bin)) {
      if (typeof value === 'string' && !candidates.includes(value)) {
        candidates.push(value);
      }
    }
  }

  for (const relPath of candidates) {
    const resolved = resolve(pkgDir, relPath);
    if (existsSync(resolved)) return resolved;
  }
  return null;
}

export function probeHelpOutput(cliPath) {
  const res = spawnSync(process.execPath, [cliPath, '--help'], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' },
  });
  if (res.error) return '';
  return `${res.stdout || ''}\n${res.stderr || ''}`;
}

export function isExtensionEnabledInProfile(
  userDataDir,
  profileDirName,
  extId = PLAYWRIGHT_EXTENSION_ID
) {
  for (const prefFile of ['Secure Preferences', 'Preferences']) {
    const prefs = readJsonSafe(join(userDataDir, profileDirName, prefFile), null);
    const entry = prefs?.extensions?.settings?.[extId];
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.state === 'number') {
      return entry.state === 1;
    }
    if (Array.isArray(entry.disable_reasons)) {
      return entry.disable_reasons.length === 0;
    }
  }
  return null;
}

export function detectExtensionProfileDir(browser, userDataDirOverride = '') {
  if (!userDataDirOverride && process.platform !== 'win32') return '';
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const userDataDir =
    userDataDirOverride ||
    (browser === 'chrome'
      ? join(localAppData, 'Google', 'Chrome', 'User Data')
      : join(localAppData, 'Microsoft', 'Edge', 'User Data'));
  if (!existsSync(userDataDir)) return '';

  const localState = readJsonSafe(join(userDataDir, 'Local State'), null);
  const infoCache = localState?.profile?.info_cache;
  const lastUsed = typeof localState?.profile?.last_used === 'string' ? localState.profile.last_used : '';

  const ordered = [];
  const seen = new Set();
  const addCandidate = (name) => {
    if (typeof name === 'string' && name.trim() && !seen.has(name)) {
      seen.add(name);
      ordered.push(name);
    }
  };

  if (infoCache && typeof infoCache === 'object') {
    if (lastUsed && Object.prototype.hasOwnProperty.call(infoCache, lastUsed)) {
      addCandidate(lastUsed);
    }
    if (Object.prototype.hasOwnProperty.call(infoCache, 'Default')) {
      addCandidate('Default');
    }
    for (const key of Object.keys(infoCache).sort()) {
      addCandidate(key);
    }
  }

  try {
    const diskProfiles = readdirSync(userDataDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (d.name === 'Default' || d.name.startsWith('Profile ')))
      .map((d) => d.name)
      .sort();
    for (const name of diskProfiles) addCandidate(name);
  } catch {
    // Ignore directory read errors; rely on Local State candidates.
  }

  let unverifiedFallback = '';
  for (const name of ordered) {
    const extDir = join(userDataDir, name, 'Extensions', PLAYWRIGHT_EXTENSION_ID);
    if (!existsSync(extDir)) continue;
    const enabled = isExtensionEnabledInProfile(userDataDir, name, PLAYWRIGHT_EXTENSION_ID);
    if (enabled === true) return name;
    if (enabled === null && !unverifiedFallback) {
      unverifiedFallback = name;
    }
  }
  return unverifiedFallback;
}

export function buildLaunchArgs({
  browser,
  profileDirName = '',
  hasExtensionToken = false,
  background = true,
  omitImages = false,
  initScriptPath = DEFAULT_INIT_SCRIPT,
  tmpArtifactsDir,
  helpText = '',
  extraArgs = [],
}) {
  const safeBrowser = browser === 'chrome' ? 'chrome' : 'msedge';
  const hasHelp = Boolean(helpText && helpText.trim().length > 0);
  const args = ['--extension'];

  if (background !== false && (!hasHelp || supportsFlag(helpText, '--background'))) {
    args.push('--background');
  }

  args.push(
    '--browser',
    safeBrowser,
    '--caps=vision',
    '--output-dir',
    tmpArtifactsDir
  );

  const resolvedProfile =
    (typeof profileDirName === 'string' && profileDirName.trim()) ||
    detectExtensionProfileDir(safeBrowser);
  if (
    resolvedProfile &&
    resolvedProfile !== 'Default' &&
    (!hasHelp || supportsFlag(helpText, '--profile-dir-name'))
  ) {
    args.push('--profile-dir-name', resolvedProfile);
  }

  if (!hasHelp || supportsFlag(helpText, '--console-level')) {
    args.push('--console-level=error');
  }

  if (hasHelp) {
    for (const opt of OPTIONAL_FLAGS) {
      if (supportsFlag(helpText, opt.flag)) {
        args.push(...opt.args);
      }
    }
    if (
      typeof initScriptPath === 'string' &&
      initScriptPath.trim() &&
      existsSync(initScriptPath) &&
      supportsFlag(helpText, '--init-script')
    ) {
      args.push('--init-script', initScriptPath);
    }
    if (omitImages === true && supportsFlag(helpText, '--image-responses')) {
      args.push('--image-responses', 'omit');
    }
    if (hasExtensionToken && supportsFlag(helpText, '--resume-session')) {
      args.push('--resume-session');
    }
  }

  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    for (const arg of extraArgs) {
      if (arg === '--close-tabs-on-disconnect') continue;
      args.push(arg);
    }
  }
  return args;
}

function printMissingRuntimeError(dataDir) {
  const runtimeDir = join(dataDir, 'pw-runtime');
  process.stderr.write(
    [
      '[ioe-qa-browser] Local @playwright/mcp runtime is missing.',
      `Expected directory: ${runtimeDir}`,
      'Run the installer first:',
      '  powershell -ExecutionPolicy Bypass -File scripts/setup.ps1',
      '',
    ].join('\n')
  );
}

function runLauncher() {
  const dataDir = getDataDir();
  const cliPath = resolvePlaywrightCli(dataDir);
  if (!cliPath) {
    printMissingRuntimeError(dataDir);
    process.exit(1);
  }

  const userArgs = process.argv.slice(2);
  const isPassthrough = userArgs.some((arg) => PASSTHROUGH_FLAGS.has(arg));

  let launchArgs;
  let extensionToken = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN || '';
  if (isPassthrough) {
    launchArgs = userArgs;
  } else {
    const config = loadRuntimeConfig(dataDir);
    if (!extensionToken && typeof config.extensionToken === 'string' && config.extensionToken.trim()) {
      extensionToken = config.extensionToken.trim();
    }
    const tmpArtifactsDir = ensureDir(getTempArtifactsDir(dataDir));
    const helpText = probeHelpOutput(cliPath);
    launchArgs = buildLaunchArgs({
      browser: config.browser,
      profileDirName: config.profileDirName,
      hasExtensionToken: Boolean(extensionToken),
      background: config.background !== false,
      omitImages: config.omitImages === true,
      tmpArtifactsDir,
      helpText,
      extraArgs: userArgs,
    });
  }

  const childEnv = { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' };
  if (extensionToken) {
    childEnv.PLAYWRIGHT_MCP_EXTENSION_TOKEN = extensionToken;
  }

  const child = spawn(process.execPath, [cliPath, ...launchArgs], {
    stdio: 'inherit',
    env: childEnv,
  });

  const forwardSignal = (signal) => {
    if (!child.killed) {
      child.kill(signal);
    }
  };
  process.on('SIGINT', forwardSignal);
  process.on('SIGTERM', forwardSignal);

  child.on('error', (err) => {
    process.stderr.write(`[ioe-qa-browser] Failed to launch Playwright MCP: ${err.message}\n`);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  runLauncher();
}
