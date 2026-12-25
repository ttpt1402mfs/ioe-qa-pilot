/**
 * Recursive PII & secret scrubber for IOE QA reports, logs, and URLs.
 * Enforces strict <= 50 KB JSON budget and redacts tokens, cookies, and student labels.
 */

export const MAX_REPORT_JSON_BYTES = 50 * 1024;
export const REDACTED = '<REDACTED>';

const SENSITIVE_URL_PARAMS = new Set([
  'token',
  'refreshtoken',
  'refresh_token',
  'access_token',
  'accesstoken',
  'authorization',
  'auth',
  'cookie',
  'cookies',
  'deviceid',
  'device_id',
  'ipclient',
  'key',
  'apikey',
  'api_key',
  'secret',
  'password',
  'passwd',
  'session',
  'sessionid',
  'sid',
  'sig',
  'signature',
]);

const SENSITIVE_OBJECT_KEYS = new Set([
  ...SENSITIVE_URL_PARAMS,
  'lblname',
  'lblid',
  'studentname',
  'studentid',
  'student_name',
  'student_id',
  'fullname',
  'username',
  'extensiontoken',
  'playwright_mcp_extension_token',
  'set-cookie',
  'privatekey',
  'privatekeypem',
  'private_key',
  'adminapikey',
  'admin_api_key',
  'github_core_pat',
  'server_pepper',
  'leasekey',
  'leasekeyb64',
  'leasetoken',
  'dpapisalthex',
]);

const COCOS_STUDENT_LABEL_RE = /(?:^|[/.:])(lblName|lblID)$/i;
const COCOS_VALUE_KEYS = new Set(['text', 'plain', 'string', 'value', 'label', 'content']);

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>]+/gi;
const QUERY_PARAM_RE =
  /([?&;,\s])(token|refreshtoken|refresh_token|access_token|authorization|cookie|deviceid|device_id|ipclient|key|apikey|api_key)\s*=\s*([^&\s"'<>,;]+)/gi;
const EXT_TOKEN_RE =
  /(PLAYWRIGHT_MCP_EXTENSION_TOKEN\s*[:=]\s*["']?)([^\s"',;}\]]+)(["']?)/gi;
const AUTH_HEADER_RE =
  /\b((?:authorization|proxy-authorization)\s*:\s*(?:bearer|basic|token)\s+)([^\s"',;}\]]+)/gi;
const COOKIE_HEADER_RE = /\b((?:set-cookie|cookie)\s*:\s*)([^\r\n"']+)/gi;
const INLINE_LABEL_RE = /\b(lblName|lblID)\b(\s*[:=]\s*["']?)([^"',;\r\n}]+)(["']?)/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const GITHUB_PAT_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;

function normalizeKey(key) {
  return String(key || '').trim().toLowerCase();
}

function scrubQuerySegment(segment) {
  return segment
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq === -1) return pair;
      const rawKey = pair.slice(0, eq);
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        // Keep raw key if malformed percent-encoding.
      }
      if (SENSITIVE_URL_PARAMS.has(normalizeKey(decodedKey))) {
        return `${rawKey}=${REDACTED}`;
      }
      return pair;
    })
    .join('&');
}

export function scrubUrlString(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = REDACTED;
      parsed.password = '';
    }
    if (parsed.search && parsed.search.length > 1) {
      parsed.search = `?${scrubQuerySegment(parsed.search.slice(1))}`;
    }
    if (parsed.hash && parsed.hash.includes('=')) {
      const qIdx = parsed.hash.indexOf('?');
      if (qIdx !== -1) {
        const prefix = parsed.hash.slice(0, qIdx + 1);
        parsed.hash = `${prefix}${scrubQuerySegment(parsed.hash.slice(qIdx + 1))}`;
      } else {
        parsed.hash = `#${scrubQuerySegment(parsed.hash.slice(1))}`;
      }
    }
    return parsed.toString().replace(/%3CREDACTED%3E/g, REDACTED);
  } catch {
    return rawUrl.replace(QUERY_PARAM_RE, `$1$2=${REDACTED}`);
  }
}

export function scrubString(input) {
  if (typeof input !== 'string' || !input) return input;
  let out = input.replace(URL_IN_TEXT_RE, (m) => scrubUrlString(m));
  out = out.replace(EXT_TOKEN_RE, `$1${REDACTED}$3`);
  out = out.replace(AUTH_HEADER_RE, `$1${REDACTED}`);
  out = out.replace(COOKIE_HEADER_RE, `$1${REDACTED}`);
  out = out.replace(QUERY_PARAM_RE, `$1$2=${REDACTED}`);
  out = out.replace(INLINE_LABEL_RE, `$1$2${REDACTED}$4`);
  out = out.replace(JWT_RE, REDACTED);
  out = out.replace(GITHUB_PAT_RE, REDACTED);
  return out;
}

function isStudentLabelNode(obj) {
  for (const field of ['node', 'name', 'id', 'path']) {
    if (typeof obj[field] === 'string' && COCOS_STUDENT_LABEL_RE.test(obj[field].trim())) {
      return true;
    }
  }
  return false;
}

function isSensitiveEnvPair(obj) {
  const k = typeof obj.key === 'string' ? obj.key : typeof obj.name === 'string' ? obj.name : '';
  return Boolean(k && SENSITIVE_OBJECT_KEYS.has(normalizeKey(k)));
}

export function scrubObject(value, { seen = new WeakSet(), depth = 0 } = {}) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `<BINARY:${value.byteLength}B>`;
  }
  if (depth >= 32) return '<MAX_DEPTH>';

  if (Array.isArray(value)) {
    if (seen.has(value)) return '<CIRCULAR>';
    seen.add(value);
    const arr = value.map((item) => scrubObject(item, { seen, depth: depth + 1 }));
    seen.delete(value);
    return arr;
  }

  if (typeof value === 'object') {
    if (seen.has(value)) return '<CIRCULAR>';
    seen.add(value);
    const out = {};
    const studentNode = isStudentLabelNode(value);
    const envPair = isSensitiveEnvPair(value);

    for (const [k, v] of Object.entries(value)) {
      const norm = normalizeKey(k);
      if (SENSITIVE_OBJECT_KEYS.has(norm)) {
        out[k] = REDACTED;
      } else if (studentNode && COCOS_VALUE_KEYS.has(norm)) {
        out[k] = REDACTED;
      } else if (envPair && norm === 'value') {
        out[k] = REDACTED;
      } else {
        out[k] = scrubObject(v, { seen, depth: depth + 1 });
      }
    }
    seen.delete(value);
    return out;
  }

  return String(value);
}

function shrinkValue(value, maxStrLen, maxArrLen, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.length <= maxStrLen) return value;
    return `${value.slice(0, Math.max(0, maxStrLen - 15))}...[truncated]`;
  }
  if (depth >= 12) return '<TRIMMED>';
  if (Array.isArray(value)) {
    const sliced = value
      .slice(0, maxArrLen)
      .map((item) => shrinkValue(item, maxStrLen, maxArrLen, depth + 1));
    if (value.length > maxArrLen) sliced.push(`...(${value.length - maxArrLen} more omitted)`);
    return sliced;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    const out = {};
    const cap = Math.max(maxArrLen * 2, 16);
    for (let i = 0; i < Math.min(entries.length, cap); i += 1) {
      const [k, v] = entries[i];
      out[k] = shrinkValue(v, maxStrLen, maxArrLen, depth + 1);
    }
    if (entries.length > cap) {
      out._omittedKeys = entries.length - cap;
    }
    return out;
  }
  return value;
}

export function enforceJsonBudget(scrubbed, maxBytes = MAX_REPORT_JSON_BYTES) {
  let candidate = scrubbed;
  let json = JSON.stringify(candidate);
  let bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= maxBytes) {
    return { data: candidate, json, bytes, truncated: false };
  }

  const levels = [
    [2048, 40],
    [1024, 20],
    [512, 10],
    [256, 5],
    [128, 3],
    [64, 2],
  ];

  for (const [maxStr, maxArr] of levels) {
    const shrunk = shrinkValue(scrubbed, maxStr, maxArr);
    candidate =
      shrunk && typeof shrunk === 'object' && !Array.isArray(shrunk)
        ? { ...shrunk, _truncated: true }
        : { data: shrunk, _truncated: true };
    json = JSON.stringify(candidate);
    bytes = Buffer.byteLength(json, 'utf8');
    if (bytes <= maxBytes) {
      return { data: candidate, json, bytes, truncated: true };
    }
  }

  const fallback = {
    summary: 'Report truncated to enforce JSON size budget.',
    _truncated: true,
  };
  const fallbackJson = JSON.stringify(fallback);
  return {
    data: fallback,
    json: fallbackJson,
    bytes: Buffer.byteLength(fallbackJson, 'utf8'),
    truncated: true,
  };
}

export function scrubReportPayload(report, maxBytes = MAX_REPORT_JSON_BYTES) {
  const scrubbed = scrubObject(report);
  return enforceJsonBudget(scrubbed, maxBytes);
}
