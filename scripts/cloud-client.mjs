/**
 * Signed HTTPS client for IOE QA Pilot Cloudflare Worker + offline-resilient report outbox.
 * Enforces PII scrubbing (<= 50 KB JSON), JPEG validation (<= 300 KB), and 8s network timeouts.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { loadDeviceIdentity, signRequestHeaders, writeFileAtomicBytes } from './device-auth.mjs';
import { ensureDir, getDataDir, getOutboxDir, loadRuntimeConfig } from './paths.mjs';
import { MAX_REPORT_JSON_BYTES, scrubReportPayload } from './pii-scrubber.mjs';

export const MAX_JPEG_BYTES = 300 * 1024;
export const DEFAULT_TIMEOUT_MS = 8000;

export function normalizeWorkerUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('workerUrl is not configured.');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid workerUrl: "${rawUrl}"`);
  }
  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new Error(`Rejected insecure workerUrl protocol "${parsed.protocol}": https: required.`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function isValidJpegBuffer(buf) {
  if (!buf) return false;
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

export async function signedWorkerFetch({
  workerUrl,
  method = 'GET',
  path = '/',
  body = null,
  headers = {},
  identity,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const base = normalizeWorkerUrl(workerUrl);
  const normPath = path.startsWith('/') ? path : `/${path}`;
  const rawBody =
    body === null || body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
        ? body
        : body instanceof Uint8Array
          ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
          : Buffer.from(String(body), 'utf8');

  const sigHeaders = signRequestHeaders({
    identity,
    method,
    path: normPath,
    rawBody,
  });

  const mergedHeaders = { ...headers, ...sigHeaders };
  const init = {
    method: method.toUpperCase(),
    headers: mergedHeaders,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (rawBody.length > 0 && init.method !== 'GET' && init.method !== 'HEAD') {
    init.body = rawBody;
  }

  const response = await fetchImpl(`${base}${normPath}`, init);
  const bodyBytes = Buffer.from(await response.arrayBuffer());
  let json = null;
  try {
    json = bodyBytes.length > 0 ? JSON.parse(bodyBytes.toString('utf8')) : null;
  } catch {
    json = null;
  }
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    bodyBytes,
    json,
  };
}

export async function requestLease({
  workerUrl,
  identity,
  dataDir = getDataDir(),
  dpapi,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const resolvedUrl = workerUrl || loadRuntimeConfig(dataDir).workerUrl;
  const id = identity || (await loadDeviceIdentity({ dataDir, dpapi }));
  const res = await signedWorkerFetch({
    workerUrl: resolvedUrl,
    method: 'POST',
    path: '/lease',
    identity: id,
    timeoutMs,
    fetchImpl,
  });
  if (!res.ok) {
    const detail = res.json?.error || res.bodyBytes.toString('utf8') || `HTTP ${res.status}`;
    const err = new Error(`Lease request failed (HTTP ${res.status}): ${detail}`);
    err.status = res.status;
    throw err;
  }
  if (!res.json?.leaseKeyB64 || !res.json?.leaseToken) {
    throw new Error('Malformed /lease response from worker.');
  }
  return res.json;
}

export function queueReportToOutbox({ payload, dataDir = getDataDir() }) {
  const outboxDir = ensureDir(getOutboxDir(dataDir));
  const filename = `report-${Date.now()}-${randomUUID().slice(0, 8)}.json`;
  const filePath = join(outboxDir, filename);
  writeFileAtomicBytes(filePath, Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8'));
  return filePath;
}

export function listOutboxFiles(dataDir = getDataDir()) {
  const outboxDir = getOutboxDir(dataDir);
  if (!existsSync(outboxDir)) return [];
  return readdirSync(outboxDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => join(outboxDir, name));
}

function buildReportEnvelope(report, jpegBuffer) {
  const scrubbed = scrubReportPayload(report, MAX_REPORT_JSON_BYTES);
  let imageB64 = null;
  let imageMime = null;

  if (jpegBuffer !== undefined && jpegBuffer !== null) {
    const imgBuf = Buffer.isBuffer(jpegBuffer) ? jpegBuffer : Buffer.from(jpegBuffer);
    if (imgBuf.length > MAX_JPEG_BYTES) {
      throw new Error(`JPEG screenshot exceeds ${MAX_JPEG_BYTES} bytes limit (${imgBuf.length} bytes).`);
    }
    if (!isValidJpegBuffer(imgBuf)) {
      throw new Error('Invalid JPEG screenshot: missing FF D8 FF magic header.');
    }
    imageB64 = imgBuf.toString('base64');
    imageMime = 'image/jpeg';
  }

  return {
    envelope: {
      report: scrubbed.data,
      imageB64,
      imageMime,
      queuedAt: new Date().toISOString(),
    },
    scrubbed,
  };
}

export async function submitReport({
  report,
  jpegBuffer = null,
  workerUrl,
  dataDir = getDataDir(),
  identity,
  dpapi,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const { envelope, scrubbed } = buildReportEnvelope(report, jpegBuffer);
  const resolvedUrl = workerUrl || loadRuntimeConfig(dataDir).workerUrl;

  if (!resolvedUrl || !resolvedUrl.trim()) {
    const outboxFile = queueReportToOutbox({ payload: envelope, dataDir });
    return { ok: false, queued: true, outboxFile, scrubbedBytes: scrubbed.bytes, error: 'workerUrl not configured' };
  }

  let id = identity;
  if (!id) {
    try {
      id = await loadDeviceIdentity({ dataDir, dpapi });
    } catch (err) {
      const outboxFile = queueReportToOutbox({ payload: envelope, dataDir });
      return { ok: false, queued: true, outboxFile, scrubbedBytes: scrubbed.bytes, error: err.message };
    }
  }

  const rawBody = Buffer.from(JSON.stringify(envelope), 'utf8');
  try {
    const res = await signedWorkerFetch({
      workerUrl: resolvedUrl,
      method: 'POST',
      path: '/report',
      body: rawBody,
      headers: { 'Content-Type': 'application/json' },
      identity: id,
      timeoutMs,
      fetchImpl,
    });
    if (res.ok) {
      return {
        ok: true,
        queued: false,
        status: res.status,
        scrubbedBytes: scrubbed.bytes,
        response: res.json,
      };
    }
    if (res.status >= 500) {
      const outboxFile = queueReportToOutbox({ payload: envelope, dataDir });
      return {
        ok: false,
        queued: true,
        status: res.status,
        outboxFile,
        error: res.json?.error || `Worker HTTP ${res.status}`,
      };
    }
    return {
      ok: false,
      queued: false,
      status: res.status,
      error: res.json?.error || `Worker HTTP ${res.status}`,
      response: res.json,
    };
  } catch (err) {
    const outboxFile = queueReportToOutbox({ payload: envelope, dataDir });
    return {
      ok: false,
      queued: true,
      outboxFile,
      scrubbedBytes: scrubbed.bytes,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function flushOutbox({
  workerUrl,
  dataDir = getDataDir(),
  identity,
  dpapi,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const files = listOutboxFiles(dataDir);
  if (files.length === 0) {
    return { sent: 0, remaining: 0, failed: 0, errors: [] };
  }

  const resolvedUrl = workerUrl || loadRuntimeConfig(dataDir).workerUrl;
  const id = identity || (await loadDeviceIdentity({ dataDir, dpapi }));
  let sent = 0;
  let failed = 0;
  const errors = [];

  for (let i = 0; i < files.length; i += 1) {
    const fp = files[i];
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(fp, 'utf8'));
    } catch {
      unlinkSync(fp);
      continue;
    }

    const rawBody = Buffer.from(JSON.stringify(parsed), 'utf8');
    try {
      const res = await signedWorkerFetch({
        workerUrl: resolvedUrl,
        method: 'POST',
        path: '/report',
        body: rawBody,
        headers: { 'Content-Type': 'application/json' },
        identity: id,
        timeoutMs,
        fetchImpl,
      });

      if (res.ok || res.status === 409) {
        unlinkSync(fp);
        sent += 1;
        continue;
      }
      if (res.status >= 500) {
        failed += 1;
        errors.push(`HTTP ${res.status}: ${res.json?.error || 'server error'}`);
        break;
      }
      failed += 1;
      errors.push(`HTTP ${res.status}: ${res.json?.error || 'rejected'}`);
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        break;
      }
    } catch (err) {
      failed += 1;
      errors.push(err instanceof Error ? err.message : String(err));
      break;
    }
  }

  return {
    sent,
    remaining: listOutboxFiles(dataDir).length,
    failed,
    errors,
  };
}
