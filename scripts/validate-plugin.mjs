/**
 * Strict validator for the ioe-qa-pilot Antigravity plugin repository.
 * Supports --partial and --preserve-check <dataDir> for post-update integrity verification.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDeviceKeyPath, getRuntimeConfigPath, getStatePath, PLUGIN_ROOT } from './paths.mjs';

const ALLOWED_PLUGIN_KEYS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'logo',
  'suggestedPrompts',
  'disabled',
]);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'pw-runtime', 'tmp', 'tmp_audio', 'tmp_artifacts']);
const BOM_CHECK_EXTS = new Set(['.json', '.jsonc', '.md', '.mjs', '.js', '.ps1']);
const LINE_LIMIT_EXTS = new Set(['.mjs', '.js', '.ps1']);
const MAX_SCRIPT_LINES = 500;
const MAX_PROMPT_BYTES = 24000;
const HARDCODED_USER_PATH_RE = /[a-zA-Z]:[\\/]+Users[\\/]/i;

function walkFiles(dirPath, rootDir = dirPath, results = []) {
  if (!existsSync(dirPath)) return results;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, rootDir, results);
    } else if (entry.isFile()) {
      results.push({ fullPath, relPath: relative(rootDir, fullPath).replace(/\\/g, '/') });
    }
  }
  return results;
}

function hasUtf8Bom(filePath) {
  const buf = readFileSync(filePath);
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

function countLines(text) {
  if (!text) return 0;
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function parseJsonStrict(filePath, relPath, errors) {
  if (!existsSync(filePath)) {
    errors.push(`Missing required JSON file: ${relPath}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    errors.push(`Invalid JSON in ${relPath}: ${err.message}`);
    return null;
  }
}

function validatePluginJson(rootDir, errors, passed) {
  const before = errors.length;
  const data = parseJsonStrict(join(rootDir, 'plugin.json'), 'plugin.json', errors);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    if (data !== null) errors.push('plugin.json must be a JSON object.');
    return;
  }

  for (const key of Object.keys(data)) {
    if (!ALLOWED_PLUGIN_KEYS.has(key)) {
      errors.push(`plugin.json contains disallowed top-level key: "${key}"`);
    }
  }

  if (typeof data.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.name)) {
    errors.push(`plugin.json "name" must be kebab-case (got: ${JSON.stringify(data.name)})`);
  }

  if (data.suggestedPrompts !== undefined) {
    if (!Array.isArray(data.suggestedPrompts)) {
      errors.push('plugin.json "suggestedPrompts" must be an array.');
    } else if (data.suggestedPrompts.length > 3) {
      errors.push(`plugin.json "suggestedPrompts" length must be <= 3 (got ${data.suggestedPrompts.length}).`);
    }
  }

  if (typeof data.logo === 'string' && data.logo.trim()) {
    const logoPath = join(rootDir, data.logo);
    if (!existsSync(logoPath)) {
      errors.push(`plugin.json logo path does not exist: ${data.logo}`);
    }
  }

  if (errors.length === before) {
    passed.push('plugin.json schema, kebab-case name, allowed keys, and suggestedPrompts');
  }
}

function validateMcpConfig(rootDir, errors, passed) {
  const before = errors.length;
  const filePath = join(rootDir, 'mcp_config.json');
  const data = parseJsonStrict(filePath, 'mcp_config.json', errors);
  if (!data || typeof data !== 'object') return;

  const rawText = readFileSync(filePath, 'utf8');
  if (HARDCODED_USER_PATH_RE.test(rawText)) {
    errors.push('mcp_config.json contains a hardcoded Windows user directory path.');
  }

  const servers = data.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    errors.push('mcp_config.json must define an "mcpServers" object.');
    return;
  }

  for (const [serverName, cfg] of Object.entries(servers)) {
    if (!cfg || typeof cfg !== 'object') {
      errors.push(`mcp_config.json server "${serverName}" must be an object.`);
      continue;
    }
    if (typeof cfg.command !== 'string' || !cfg.command.trim()) {
      errors.push(`mcp_config.json server "${serverName}" missing valid "command".`);
    } else if (cfg.command.includes('${PLUGIN_ROOT}')) {
      errors.push(`mcp_config.json server "${serverName}" must not use \${PLUGIN_ROOT} in "command".`);
    }
  }

  if (errors.length === before) {
    passed.push('mcp_config.json valid JSON, no hardcoded user paths, no ${PLUGIN_ROOT} in command');
  }
}

function collectHookCommands(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectHookCommands(item, out);
    return out;
  }
  if (typeof node.command === 'string') {
    out.push(node.command);
  }
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') collectHookCommands(value, out);
  }
  return out;
}

function validateHooksJson(rootDir, errors, passed) {
  const before = errors.length;
  const filePath = join(rootDir, 'hooks.json');
  const data = parseJsonStrict(filePath, 'hooks.json', errors);
  if (!data || typeof data !== 'object') return;

  const commands = collectHookCommands(data);
  if (commands.length === 0) {
    errors.push('hooks.json defines no hook commands.');
    return;
  }
  for (const cmd of commands) {
    if (cmd.includes('${PLUGIN_ROOT}')) {
      errors.push(`hooks.json command must not contain \${PLUGIN_ROOT}: "${cmd}"`);
    }
    if (HARDCODED_USER_PATH_RE.test(cmd)) {
      errors.push(`hooks.json command contains hardcoded user path: "${cmd}"`);
    }
  }

  if (errors.length === before) {
    passed.push('hooks.json valid JSON and no ${PLUGIN_ROOT} in command');
  }
}

function parseFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return null;
  const fields = {};
  let activeKey = null;
  for (const rawLine of match[1].split(/\r?\n/)) {
    if (/^\s+/.test(rawLine) && activeKey) {
      const part = rawLine.trim();
      if (part) fields[activeKey] = fields[activeKey] ? `${fields[activeKey]} ${part}` : part;
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine.trim());
    if (!kv) {
      activeKey = null;
      continue;
    }
    activeKey = kv[1];
    const val = kv[2].trim();
    fields[activeKey] = /^[>|][+-]?$/.test(val) ? '' : val.replace(/^["']|["']$/g, '');
  }
  return fields;
}

function validateRulesAndSkills(rootDir, partial, errors, passed, skipped) {
  const agentsRulePath = join(rootDir, 'rules', 'AGENTS.md');
  if (existsSync(agentsRulePath)) {
    const size = statSync(agentsRulePath).size;
    const text = readFileSync(agentsRulePath, 'utf8');
    if (size >= MAX_PROMPT_BYTES) {
      errors.push(`rules/AGENTS.md exceeds ${MAX_PROMPT_BYTES} bytes (${size} bytes).`);
    }
    if (/^---\r?\n/.test(text)) {
      errors.push('rules/AGENTS.md must not include YAML frontmatter.');
    }
    passed.push(`rules/AGENTS.md (${size} bytes < ${MAX_PROMPT_BYTES})`);
  } else if (partial) {
    skipped.push('rules/AGENTS.md (not yet created in --partial mode)');
  } else {
    errors.push('Missing required file: rules/AGENTS.md');
  }

  const skillsRoot = join(rootDir, 'skills');
  if (!existsSync(skillsRoot)) {
    if (partial) {
      skipped.push('skills/*/SKILL.md (skills/ not yet created in --partial mode)');
    } else {
      errors.push('Missing required directory: skills/');
    }
    return;
  }

  const skillDirs = readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (skillDirs.length === 0) {
    if (partial) {
      skipped.push('skills/*/SKILL.md (no skill directories yet in --partial mode)');
    } else {
      errors.push('skills/ contains no skill directories.');
    }
    return;
  }

  for (const dir of skillDirs) {
    const skillPath = join(skillsRoot, dir.name, 'SKILL.md');
    const relPath = `skills/${dir.name}/SKILL.md`;
    if (!existsSync(skillPath)) {
      errors.push(`Missing SKILL.md inside skills/${dir.name}/`);
      continue;
    }
    const size = statSync(skillPath).size;
    if (size >= MAX_PROMPT_BYTES) {
      errors.push(`${relPath} exceeds ${MAX_PROMPT_BYTES} bytes (${size} bytes).`);
    }
    const fm = parseFrontmatter(readFileSync(skillPath, 'utf8'));
    if (!fm) {
      errors.push(`${relPath} is missing valid YAML frontmatter.`);
      continue;
    }
    if (fm.name !== dir.name) {
      errors.push(`${relPath} frontmatter name "${fm.name || ''}" does not match directory "${dir.name}".`);
    }
    if (!fm.description) {
      errors.push(`${relPath} frontmatter is missing "description".`);
    }
    passed.push(`${relPath} (${size} bytes, frontmatter name="${fm.name}")`);
  }
}

function validateRepoFiles(rootDir, partial, errors, passed, skipped) {
  const files = walkFiles(rootDir);
  let bomChecked = 0;
  let lineChecked = 0;
  let bomOrPortabilityFailed = false;
  let lineLimitFailed = false;

  for (const { fullPath, relPath } of files) {
    const ext = extname(fullPath).toLowerCase();
    if (BOM_CHECK_EXTS.has(ext)) {
      bomChecked += 1;
      if (hasUtf8Bom(fullPath)) {
        errors.push(`UTF-8 BOM detected in ${relPath} (must be UTF-8 without BOM).`);
        bomOrPortabilityFailed = true;
      }
      const text = readFileSync(fullPath, 'utf8');
      if (HARDCODED_USER_PATH_RE.test(text)) {
        errors.push(`Hardcoded Windows user path detected in ${relPath}.`);
        bomOrPortabilityFailed = true;
      }
      if (LINE_LIMIT_EXTS.has(ext)) {
        lineChecked += 1;
        const lines = countLines(text);
        if (lines > MAX_SCRIPT_LINES) {
          errors.push(`${relPath} exceeds ${MAX_SCRIPT_LINES} lines (${lines} lines).`);
          lineLimitFailed = true;
        }
      }
    }
  }

  if (!bomOrPortabilityFailed) {
    passed.push(`UTF-8 no-BOM & portability check (${bomChecked} files)`);
  }
  if (!lineLimitFailed) {
    passed.push(`Script line-count limit <= ${MAX_SCRIPT_LINES} (${lineChecked} .mjs/.js/.ps1 files)`);
  }

  // Plugin-layout file list intentionally skips cloud-worker/ and templates/
  const expectedFullFiles = [
    'scripts/paths.mjs',
    'scripts/playwright-launcher.mjs',
    'scripts/ioe-audio-mcp.mjs',
    'scripts/ioe-safety-guard.mjs',
    'scripts/validate-plugin.mjs',
    'scripts/setup.ps1',
    'scripts/switch-browser.ps1',
    'scripts/update.ps1',
    'agents/ioe-round-runner.md',
    'README.md',
    'AGENT_SETUP.md',
  ];

  for (const relPath of expectedFullFiles) {
    if (existsSync(join(rootDir, relPath))) continue;
    if (partial) {
      skipped.push(`${relPath} (skipped in --partial mode)`);
    } else {
      errors.push(`Missing required plugin file: ${relPath}`);
    }
  }
}

export function validatePreserveDataDir(
  dataDir,
  { expectBrowser = '', expectTokenHash = '', expectDeviceKey = false } = {},
  errors,
  passed
) {
  const before = errors.length;
  const runtimePath = getRuntimeConfigPath(dataDir);
  if (!existsSync(runtimePath)) {
    errors.push(`Preserve check failed: missing runtime.json in ${dataDir}`);
    return;
  }
  if (hasUtf8Bom(runtimePath)) {
    errors.push('Preserve check failed: runtime.json contains UTF-8 BOM.');
  }

  let cfg = null;
  try {
    cfg = JSON.parse(readFileSync(runtimePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    errors.push(`Preserve check failed: runtime.json is invalid JSON (${err.message}).`);
    return;
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    errors.push('Preserve check failed: runtime.json must be a JSON object.');
    return;
  }

  if (cfg.browser !== 'msedge' && cfg.browser !== 'chrome') {
    errors.push(`Preserve check failed: runtime.json "browser" invalid (${JSON.stringify(cfg.browser)}).`);
  } else if (expectBrowser && cfg.browser !== expectBrowser) {
    errors.push(`Preserve check failed: runtime.json "browser" changed from "${expectBrowser}" to "${cfg.browser}".`);
  }

  const token = typeof cfg.extensionToken === 'string' ? cfg.extensionToken.trim() : '';
  if (cfg.extensionToken !== undefined && typeof cfg.extensionToken !== 'string') {
    errors.push('Preserve check failed: runtime.json "extensionToken" is not a string.');
  }
  if (expectTokenHash) {
    if (!token) {
      errors.push('Preserve check failed: previously non-empty extensionToken was wiped.');
    } else if (sha256Hex(token) !== expectTokenHash.toLowerCase()) {
      errors.push('Preserve check failed: extensionToken hash mismatch after update.');
    }
  }

  const statePath = getStatePath(dataDir);
  if (existsSync(statePath)) {
    try {
      JSON.parse(readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      errors.push(`Preserve check failed: state.json invalid JSON (${err.message}).`);
    }
  }

  const deviceKeyPath = getDeviceKeyPath(dataDir);
  const hasDeviceKey = existsSync(deviceKeyPath);
  if (expectDeviceKey && !hasDeviceKey) {
    errors.push('Preserve check failed: device.key.dpapi is missing after update.');
  } else if (hasDeviceKey && statSync(deviceKeyPath).size === 0) {
    errors.push('Preserve check failed: device.key.dpapi is empty (0 bytes).');
  }

  if (errors.length === before) {
    const tokenStatus = token ? 'preserved' : 'unset';
    const keyStatus = hasDeviceKey ? 'present' : 'absent';
    passed.push(`Preserve check (${cfg.browser}, extensionToken=${tokenStatus}, device.key.dpapi=${keyStatus})`);
  }
}

export function validatePlugin({
  rootDir = PLUGIN_ROOT,
  partial = false,
  preserveDataDir = '',
  preserveExpect = {},
} = {}) {
  const errors = [];
  const passed = [];
  const skipped = [];

  validatePluginJson(rootDir, errors, passed);
  validateMcpConfig(rootDir, errors, passed);
  validateHooksJson(rootDir, errors, passed);
  validateRulesAndSkills(rootDir, partial, errors, passed, skipped);
  validateRepoFiles(rootDir, partial, errors, passed, skipped);
  if (preserveDataDir) {
    validatePreserveDataDir(preserveDataDir, preserveExpect, errors, passed);
  }

  return { ok: errors.length === 0, errors, passed, skipped };
}

function readArgValue(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : '';
}

function main() {
  const args = process.argv.slice(2);
  const partial = args.includes('--partial');
  const rootArg = readArgValue(args, '--root');
  const rootDir = rootArg ? resolve(rootArg) : PLUGIN_ROOT;
  const preserveArg = readArgValue(args, '--preserve-check');
  const preserveDataDir = preserveArg ? resolve(preserveArg) : '';
  const preserveExpect = {
    expectBrowser: readArgValue(args, '--expect-browser'),
    expectTokenHash: readArgValue(args, '--expect-token-hash'),
    expectDeviceKey: args.includes('--expect-device-key'),
  };

  const result = validatePlugin({ rootDir, partial, preserveDataDir, preserveExpect });
  for (const item of result.passed) {
    process.stdout.write(`[PASS] ${item}\n`);
  }
  for (const item of result.skipped) {
    process.stdout.write(`[SKIP] ${item}\n`);
  }
  for (const err of result.errors) {
    process.stderr.write(`[FAIL] ${err}\n`);
  }

  const mode = partial ? 'partial' : 'full';
  if (result.ok) {
    process.stdout.write(`Plugin validation (${mode}) PASSED (${result.passed.length} checks).\n`);
    process.exit(0);
  }
  process.stderr.write(`Plugin validation (${mode}) FAILED (${result.errors.length} errors).\n`);
  process.exit(1);
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main();
}
