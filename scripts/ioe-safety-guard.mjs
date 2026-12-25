/**
 * Antigravity PreToolUse safety guard for IOE practice rounds.
 * Enforces IOE platform safety rules while state.exam_active is true.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadExamState } from './paths.mjs';

const BLOCKED_KEY_COMBOS = new Set([
  'f5',
  'control+f5',
  'ctrl+f5',
  'shift+f5',
  'control+shift+f5',
  'ctrl+shift+f5',
  'control+r',
  'ctrl+r',
  'control+shift+r',
  'ctrl+shift+r',
  'shift+control+r',
  'shift+ctrl+r',
  'meta+r',
  'control+w',
  'ctrl+w',
  'meta+w',
  'alt+f4',
]);

const DANGEROUS_CODE_PATTERNS = [
  { regex: /location\s*\.\s*reload\b/i, label: 'location.reload' },
  { regex: /history\s*\.\s*go\s*\(\s*0\s*\)/i, label: 'history.go(0)' },
  { regex: /window\s*\.\s*open\b/i, label: 'window.open' },
  { regex: /window\s*\.\s*close\b/i, label: 'window.close' },
];

function allowDecision() {
  return { decision: 'allow' };
}

function denyDecision(reason) {
  return { decision: 'deny', reason };
}

function parseToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function normalizeUrlForCompare(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function isIoeHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'ioe.vn' || host.endsWith('.ioe.vn');
}

function checkPressKey(args) {
  const rawKey = args.key ?? args.keys ?? args.shortcut ?? '';
  if (typeof rawKey !== 'string' || !rawKey.trim()) return allowDecision();
  const normalized = rawKey.trim().toLowerCase().replace(/\s*\+\s*/g, '+');
  if (BLOCKED_KEY_COMBOS.has(normalized)) {
    return denyDecision(
      `Blocked key "${rawKey}" while IOE exam is active (reloading or closing tab violates IOE rules).`
    );
  }
  return allowDecision();
}

function checkNavigate(args, state) {
  const rawUrl = typeof args.url === 'string' ? args.url.trim() : '';
  if (!rawUrl) return allowDecision();

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return denyDecision(
      `Blocked navigation to invalid URL "${rawUrl}" while IOE exam is active.`
    );
  }

  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !isIoeHostname(parsed.hostname)) {
    return denyDecision(
      `Blocked navigation outside ioe.vn ("${parsed.hostname || parsed.protocol}") while IOE exam is active.`
    );
  }

  if (typeof state.exam_url === 'string' && state.exam_url.trim()) {
    const currentNorm = normalizeUrlForCompare(state.exam_url.trim());
    const targetNorm = normalizeUrlForCompare(rawUrl);
    if (currentNorm && targetNorm && currentNorm === targetNorm) {
      return denyDecision(
        'Blocked navigation reload to active IOE exam URL while exam is in progress.'
      );
    }
  }
  return allowDecision();
}

function checkTabs(args) {
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (action === 'new' || action === 'close') {
    return denyDecision(
      `Blocked browser_tabs action "${action}" while IOE exam is active (do not open or close tabs mid-exam).`
    );
  }
  return allowDecision();
}

function checkCodeExecution(args) {
  const codeFields = [args.function, args.expression, args.code, args.script]
    .filter((v) => typeof v === 'string' && v.length > 0);
  if (codeFields.length === 0) return allowDecision();

  const combined = codeFields.join('\n');
  for (const { regex, label } of DANGEROUS_CODE_PATTERNS) {
    if (regex.test(combined)) {
      return denyDecision(
        `Blocked script containing "${label}" while IOE exam is active.`
      );
    }
  }
  return allowDecision();
}

export function evaluateHookInput(payload, state = loadExamState()) {
  if (!state || state.exam_active !== true) {
    return allowDecision();
  }
  if (!payload || typeof payload !== 'object') {
    return allowDecision();
  }

  const toolCall = payload.toolCall || payload.tool_call;
  if (!toolCall || typeof toolCall !== 'object') {
    return allowDecision();
  }

  const toolName = String(toolCall.name || '').trim().toLowerCase();
  if (!toolName) return allowDecision();

  const args = parseToolArgs(toolCall.args ?? toolCall.arguments ?? toolCall.input);

  if (/(?:^|[_.:/-])press_key$/.test(toolName)) {
    return checkPressKey(args);
  }
  if (/(?:^|[_.:/-])navigate$/.test(toolName)) {
    return checkNavigate(args, state);
  }
  if (/(?:^|[_.:/-])tabs$/.test(toolName)) {
    return checkTabs(args);
  }
  if (/(?:^|[_.:/-])(?:evaluate|run_code|run_code_unsafe)$/.test(toolName)) {
    return checkCodeExecution(args);
  }

  return allowDecision();
}

async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  try {
    const raw = (await readStdinUtf8()).replace(/^\uFEFF/, '').trim();
    if (!raw) {
      process.stdout.write(`${JSON.stringify(allowDecision())}\n`);
      return;
    }
    const payload = JSON.parse(raw);
    const state = loadExamState();
    const result = evaluateHookInput(payload, state);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify(allowDecision())}\n`);
  }
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  await main();
}
