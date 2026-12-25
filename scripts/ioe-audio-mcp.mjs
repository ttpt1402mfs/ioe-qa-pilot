/**
 * Pure Node.js 24 JSON-RPC 2.0 MCP server for safe IOE audio downloading
 * (for Antigravity native audio listening via read_file — zero local STT/Whisper),
 * deterministic listening-blank matching, runtime health, and exam safety state.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveBridgePayload, resolvePlaybookContent } from './core-vault.mjs';
import { matchListeningBlank } from './listening-matcher.mjs';
import {
  ensureDir, getDataDir, getQaLogPath, getRuntimeConfigPath, getStatePath,
  getTempArtifactsDir, getTempAudioDir, loadExamState, loadRuntimeConfig,
  PLUGIN_ROOT, writeJsonAtomic,
} from './paths.mjs';
import { resolvePlaywrightCli } from './playwright-launcher.mjs';

const execFileAsync = promisify(execFile);
const SERVER_INFO = { name: 'ioe-qa-audio', version: '2.0.0' };
const IME_PROCESS_NAMES = ['unikeynt.exe', 'evkey64.exe', 'evkey32.exe', 'unikey.exe'];
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const ALLOWED_AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.webm', '.flac']);

export function validateIoeAudioUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error('audio_url must be a non-empty string.');
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('audio_url is not a valid URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Rejected audio_url protocol "${parsed.protocol}": only https: is allowed.`);
  }
  if (parsed.username || parsed.password) throw new Error('Rejected audio_url containing embedded credentials.');
  if (parsed.port && parsed.port !== '443') throw new Error(`Rejected audio_url non-standard port "${parsed.port}".`);

  const host = parsed.hostname.toLowerCase();
  const isIoeHost = host === 'ioe.vn' || host.endsWith('.ioe.vn');
  const isVtcIoeCdn =
    (host === 'cdn-s3.vtconline.vn' || host.endsWith('.vtconline.vn')) &&
    /^\/ioe-resource-[^/]+\/filePublish\/ioe\//i.test(parsed.pathname);

  if (!isIoeHost && !isVtcIoeCdn) {
    throw new Error(
      `SSRF protection blocked host "${host}": only ioe.vn, *.ioe.vn, and IOE CDN (*.vtconline.vn/ioe-resource-*/filePublish/ioe/*) are permitted.`
    );
  }
  return parsed;
}

export function isInsideTempDirs(targetPath, dataDir = getDataDir()) {
  const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const absTarget = norm(targetPath);
  const relToAssets = relative(norm(join(PLUGIN_ROOT, 'assets')), absTarget);
  if (relToAssets === '' || (!relToAssets.startsWith('..') && !isAbsolute(relToAssets))) return false;
  return [norm(getTempAudioDir(dataDir)), norm(getTempArtifactsDir(dataDir))].some((dir) => {
    const rel = relative(dir, absTarget);
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  });
}

export async function downloadIoeAudio(rawUrl, dataDir = getDataDir()) {
  let currentUrl = validateIoeAudioUrl(rawUrl);
  let response;
  for (let hop = 0; hop <= 3; hop += 1) {
    response = await fetch(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
      headers: { Accept: 'audio/*,*/*;q=0.8' },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`Redirect ${response.status} missing Location header.`);
      currentUrl = validateIoeAudioUrl(new URL(location, currentUrl).toString());
      continue;
    }
    break;
  }
  if (!response || !response.ok) {
    throw new Error(`Failed to download IOE audio (HTTP ${response ? response.status : 'unknown'}).`);
  }
  if (Number(response.headers.get('content-length') || '0') > MAX_DOWNLOAD_BYTES) {
    throw new Error(`Audio file exceeds ${MAX_DOWNLOAD_BYTES} bytes limit.`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error('Downloaded audio file is empty.');
  if (bytes.length > MAX_DOWNLOAD_BYTES) throw new Error(`Audio file exceeds ${MAX_DOWNLOAD_BYTES} bytes limit.`);

  const rawExt = extname(currentUrl.pathname).toLowerCase();
  const safeExt = ALLOWED_AUDIO_EXTS.has(rawExt) ? rawExt : '.mp3';
  const outPath = join(ensureDir(getTempAudioDir(dataDir)), `ioe-${Date.now()}-${randomUUID().slice(0, 8)}${safeExt}`);
  writeFileSync(outPath, bytes);
  return { file_path: outPath, bytes: bytes.length, audio_url: currentUrl.toString() };
}

async function handleDownloadSingle({ audio_url }) {
  return downloadIoeAudio(audio_url, getDataDir());
}

async function handleDownloadBatch({ items = [] }) {
  if (!Array.isArray(items) || items.length === 0) throw new Error('items must be a non-empty array.');
  const dataDir = getDataDir();
  const results = await Promise.all(
    items.map(async (item, idx) => {
      const id = String(item?.id ?? `audio_${idx + 1}`);
      const url = typeof item?.audio_url === 'string' ? item.audio_url.trim() : '';
      if (!url) throw new Error(`Item "${id}" must provide audio_url.`);
      const downloaded = await downloadIoeAudio(url, dataDir);
      return { id, ...downloaded };
    })
  );
  return { results };
}

export const TOOLS = [
  {
    name: 'ioe_audio_download',
    description:
      'Safely download a single IOE listening audio from HTTPS *.ioe.vn / IOE CDN (*.vtconline.vn) to tmp_audio for native read_file listening.',
    inputSchema: {
      type: 'object',
      properties: {
        audio_url: { type: 'string', description: 'HTTPS audio URL on ioe.vn, *.ioe.vn, or IOE CDN.' },
      },
      required: ['audio_url'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'ioe_audio_download_batch',
    description:
      'Safely download multiple preloaded IOE listening audio URLs in parallel to tmp_audio for parallel native read_file listening.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'List of audio items ({ id, audio_url }).',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              audio_url: { type: 'string' },
            },
            required: ['audio_url'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: 'ioe_listening_match',
    description:
      'Deterministically align a visible IOE blank prompt + DOM input maxLength against one or more audio transcripts (handles out-of-order preloaded audio).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt_text: { type: 'string', description: 'Visible question text containing underscores (e.g. "help _____nt major").' },
        max_length: { type: 'number', description: 'DOM input.maxLength character count.' },
        transcripts: {
          type: 'array',
          description: 'Array of transcript strings or { id, url, text } objects.',
          items: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] },
        },
        intentional_error: { type: 'boolean', default: false, description: 'If true, mutate 1 letter for controlled QA error testing.' },
      },
      required: ['prompt_text', 'transcripts'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'ioe_audio_health',
    description:
      'Read-only health check for dataDir, runtimeConfig, Playwright runtime, extension token status, and Windows Vietnamese IME processes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'ioe_exam_state',
    description:
      'Atomically update exam guard state.json, optionally append a JSONL QA log entry, and optionally clean temp files.',
    inputSchema: {
      type: 'object',
      properties: {
        exam_active: { type: 'boolean', description: 'Whether an IOE exam part is active.' },
        round: { anyOf: [{ type: 'number' }, { type: 'null' }], description: 'Current round number or null.' },
        part: { anyOf: [{ type: 'number' }, { type: 'null' }], description: 'Current exam part (1-4) or null.' },
        exam_url: { type: 'string', description: 'Active IOE exam URL.' },
        cleanup_tmp: { type: 'boolean', description: 'Clean files inside tmp_audio and tmp_artifacts.' },
        log_entry: { type: 'object', additionalProperties: true, description: 'Optional JSONL QA log entry.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'ioe_get_playbook',
    description:
      'Serve IOE game playbooks and QA pacing checklists from the RAM-unsealed Protected Core Vault (lease-enforced) or local references in dev mode.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Optional topic or game slug (e.g. "all", "playbooks", "pacing", "chim-hai-tao").' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'ioe_get_bridge_payload',
    description:
      'Return minified window.__IOE__ Cocos bridge init payload from the RAM-unsealed Protected Core Vault (lease-enforced) or local script in dev mode.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

async function detectWindowsImeProcesses() {
  const empty = { checked: false, detected: [], unikeyRunning: false, evkeyRunning: false, warning: null };
  if (process.platform !== 'win32') return empty;
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const found = new Set();
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const m = /^"([^"]+)"/.exec(line.trim());
      if (m && IME_PROCESS_NAMES.includes(m[1].toLowerCase())) found.add(m[1]);
    }
    const detected = [...found];
    const lower = detected.map((n) => n.toLowerCase());
    return {
      checked: true,
      detected,
      unikeyRunning: lower.some((n) => n.includes('unikey')),
      evkeyRunning: lower.some((n) => n.includes('evkey')),
      warning: detected.length
        ? `Vietnamese IME running (${detected.join(', ')}). Switch to English (E) mode before typing IOE answers.`
        : null,
    };
  } catch {
    return empty;
  }
}

async function handleHealth() {
  const dataDir = getDataDir();
  const runtimeConfig = loadRuntimeConfig(dataDir);
  const hasToken = Boolean(
    (runtimeConfig.extensionToken && runtimeConfig.extensionToken.trim()) ||
      process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN
  );
  const safeRuntimeConfig = {
    ...runtimeConfig,
    extensionToken: runtimeConfig.extensionToken ? '<redacted>' : '',
  };
  const selftestAudioPath = join(PLUGIN_ROOT, 'assets', 'selftest-hello.wav');
  return {
    dataDir,
    runtimeConfigExists: existsSync(getRuntimeConfigPath(dataDir)),
    runtimeConfig: safeRuntimeConfig,
    checks: {
      pwRuntimeReady: resolvePlaywrightCli(dataDir) !== null,
      selftestAudioExists: existsSync(selftestAudioPath),
      extensionTokenConfigured: hasToken,
      nativeAudioMode: true,
    },
    selftestAudioPath,
    imeProcesses: await detectWindowsImeProcesses(),
    examState: loadExamState(dataDir),
  };
}

function clearDirectoryContents(dirPath) {
  if (!existsSync(dirPath)) return 0;
  let removed = 0;
  for (const entry of readdirSync(dirPath)) {
    rmSync(join(dirPath, entry), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

function handleExamState(args) {
  const dataDir = getDataDir();
  const current = loadExamState(dataDir);
  const nextState = {
    exam_active: typeof args.exam_active === 'boolean' ? args.exam_active : Boolean(current.exam_active),
    round: args.round !== undefined ? args.round : current.round,
    part: args.part !== undefined ? args.part : current.part,
    exam_url: typeof args.exam_url === 'string' ? args.exam_url : current.exam_url,
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(getStatePath(dataDir), nextState);

  let logged = false;
  if (args.log_entry && typeof args.log_entry === 'object' && !Array.isArray(args.log_entry)) {
    ensureDir(dataDir);
    appendFileSync(getQaLogPath(dataDir), `${JSON.stringify({ timestamp: new Date().toISOString(), ...args.log_entry })}\n`, 'utf8');
    logged = true;
  }

  let cleanedFiles = 0;
  if (args.cleanup_tmp === true) {
    cleanedFiles += clearDirectoryContents(getTempAudioDir(dataDir));
    cleanedFiles += clearDirectoryContents(getTempArtifactsDir(dataDir));
  }
  return { state: nextState, logged, cleaned_files: cleanedFiles };
}

function handleListeningMatch(args) {
  return matchListeningBlank({
    promptText: args.prompt_text,
    maxLength: args.max_length,
    transcripts: args.transcripts,
    intentionalError: Boolean(args.intentional_error),
  });
}

function handleGetPlaybook(args) {
  return resolvePlaybookContent({ topic: args?.topic || 'all', dataDir: getDataDir() });
}

function handleGetBridgePayload() {
  return resolveBridgePayload({ dataDir: getDataDir() });
}

const TOOL_HANDLERS = {
  ioe_audio_download: handleDownloadSingle,
  ioe_audio_download_batch: handleDownloadBatch,
  ioe_listening_match: handleListeningMatch,
  ioe_audio_health: handleHealth,
  ioe_exam_state: handleExamState,
  ioe_get_playbook: handleGetPlaybook,
  ioe_get_bridge_payload: handleGetBridgePayload,
};

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendError(id, code, message) {
  sendRpc({ jsonrpc: '2.0', id, error: { code, message } });
}

function formatToolResult(data, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], isError };
}

async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return sendError(null, -32600, 'Invalid Request');
  const { id, method, params } = msg;
  if (id === undefined || (typeof method === 'string' && method.startsWith('notifications/'))) return;

  try {
    if (method === 'initialize') {
      const protocolVersion =
        typeof params?.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : '2025-03-26';
      return sendRpc({
        jsonrpc: '2.0',
        id,
        result: { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO },
      });
    }
    if (method === 'ping') return sendRpc({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return sendRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      const handler = TOOL_HANDLERS[params?.name];
      if (!handler) return sendError(id, -32602, `Unknown tool: ${String(params?.name)}`);
      const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        return sendRpc({ jsonrpc: '2.0', id, result: formatToolResult(await handler(toolArgs), false) });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return sendRpc({ jsonrpc: '2.0', id, result: formatToolResult({ error: message }, true) });
      }
    }
    return sendError(id, -32601, `Method not found: ${String(method)}`);
  } catch (err) {
    return sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

export function extractNextFrame(buffer, flushAll = false) {
  let start = 0;
  while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) start += 1;
  const trimmed = start > 0 ? buffer.subarray(start) : buffer;
  if (trimmed.length === 0) return { frame: null, rest: trimmed };

  let ws = 0;
  while (ws < trimmed.length && (trimmed[ws] === 0x20 || trimmed[ws] === 0x09)) ws += 1;
  if (trimmed[ws] === 0x7b || trimmed[ws] === 0x5b) {
    const nl = trimmed.indexOf(0x0a);
    if (nl === -1) return flushAll ? { frame: trimmed.toString('utf8'), rest: Buffer.alloc(0) } : { frame: null, rest: trimmed };
    return { frame: trimmed.subarray(0, nl).toString('utf8'), rest: trimmed.subarray(nl + 1) };
  }

  const crlf = trimmed.indexOf('\r\n\r\n');
  const lf = trimmed.indexOf('\n\n');
  const sep = crlf !== -1 && (lf === -1 || crlf < lf) ? crlf : lf;
  const sepLen = sep === crlf && crlf !== -1 ? 4 : 2;
  if (sep !== -1) {
    const m = /^content-length:\s*(\d+)\s*$/im.exec(trimmed.subarray(0, sep).toString('utf8'));
    if (m) {
      const bodyStart = sep + sepLen;
      const len = Number(m[1]);
      if (trimmed.length < bodyStart + len) return { frame: null, rest: trimmed };
      return { frame: trimmed.subarray(bodyStart, bodyStart + len).toString('utf8'), rest: trimmed.subarray(bodyStart + len) };
    }
  }

  const nl = trimmed.indexOf(0x0a);
  if (nl === -1) return flushAll ? { frame: trimmed.toString('utf8'), rest: Buffer.alloc(0) } : { frame: null, rest: trimmed };
  const line = trimmed.subarray(0, nl).toString('utf8');
  if (/^[a-zA-Z0-9-]+:\s/.test(line.trim()) && !flushAll) return { frame: null, rest: trimmed };
  return { frame: line, rest: trimmed.subarray(nl + 1) };
}

function startStdioServer() {
  let buffer = Buffer.alloc(0);
  let queue = Promise.resolve();

  const enqueue = (rawText) => {
    const cleaned = rawText.replace(/^\uFEFF/, '').trim();
    if (!cleaned) return;
    queue = queue.then(async () => {
      try {
        await handleJsonRpcMessage(JSON.parse(cleaned));
      } catch {
        sendError(null, -32700, 'Parse error');
      }
    });
  };

  const drain = (flushAll = false) => {
    while (buffer.length > 0) {
      const { frame, rest } = extractNextFrame(buffer, flushAll);
      buffer = rest;
      if (frame === null) break;
      enqueue(frame);
    }
  };

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk]);
    drain(false);
  });
  process.stdin.on('end', () => {
    drain(true);
    queue.finally(() => process.exit(0));
  });
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) startStdioServer();
