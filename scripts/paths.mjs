/**
 * Shared path, config, and exam-state contract for ioe-qa-pilot.
 * LOCKED CONTRACT FILE: runtime scripts, hooks, and tests share these helpers.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const PLUGIN_ROOT = resolve(__dirname, '..');

export const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  schemaVersion: 1,
  browser: 'msedge',
  profileDirName: '',
  extensionToken: '',
  ramGb: 4,
  playwrightMcpVersion: '0.0.88',
  audioMode: 'native-audio',
  installedAt: '',
  workerUrl: '',
  autoUpdateCheck: true,
  background: true,
  omitImages: false,
});

export const DEFAULT_EXAM_STATE = Object.freeze({
  exam_active: false,
  round: null,
  part: null,
  exam_url: '',
  updated_at: '',
});

/**
 * Resolve canonical Windows per-user data directory shared by setup.ps1,
 * MCP launchers, and PreToolUse safety hooks.
 */
export function getDataDir() {
  if (process.env.IOE_QA_DATA_DIR && process.env.IOE_QA_DATA_DIR.trim()) {
    return resolve(process.env.IOE_QA_DATA_DIR.trim());
  }
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const canonicalDir = join(localAppData, 'ioe-qa-pilot');
  if (process.env.PLUGIN_DATA && existsSync(join(process.env.PLUGIN_DATA, 'runtime.json'))) {
    return resolve(process.env.PLUGIN_DATA);
  }
  return canonicalDir;
}

export function getRuntimeConfigPath(dataDir = getDataDir()) {
  return join(dataDir, 'runtime.json');
}

export function getStatePath(dataDir = getDataDir()) {
  return join(dataDir, 'state.json');
}

export function getTempAudioDir(dataDir = getDataDir()) {
  return join(dataDir, 'tmp_audio');
}

export function getTempArtifactsDir(dataDir = getDataDir()) {
  return join(dataDir, 'tmp_artifacts');
}

export function getQaLogPath(dataDir = getDataDir()) {
  return join(dataDir, 'session_qa_log.jsonl');
}

export function getOutboxDir(dataDir = getDataDir()) {
  return join(dataDir, 'outbox');
}

export function getDeviceKeyPath(dataDir = getDataDir()) {
  return join(dataDir, 'device.key.dpapi');
}

export function getCoreVaultPath(dataDir = getDataDir()) {
  return join(dataDir, 'core-vault.sealed');
}

export function getInstallMetaPath(rootDir = PLUGIN_ROOT) {
  return join(rootDir, '.install-meta.json');
}

export function getAdminDir() {
  return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ioe-qa-pilot-admin');
}

export function getAdminKeyPath(adminDir = getAdminDir()) {
  return join(adminDir, 'admin.key.dpapi');
}

export function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, value) {
  ensureDir(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

export function loadRuntimeConfig(dataDir = getDataDir()) {
  const cfg = readJsonSafe(getRuntimeConfigPath(dataDir), {});
  return { ...DEFAULT_RUNTIME_CONFIG, ...(cfg && typeof cfg === 'object' ? cfg : {}) };
}

export function loadExamState(dataDir = getDataDir()) {
  const st = readJsonSafe(getStatePath(dataDir), {});
  return { ...DEFAULT_EXAM_STATE, ...(st && typeof st === 'object' ? st : {}) };
}
