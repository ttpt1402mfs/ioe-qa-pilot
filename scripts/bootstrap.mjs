/**
 * Device enrollment (--enroll <CODE>) and Sealed Core updater (--update / --check-only).
 * Never stores plaintext Core playbooks/bridge on disk; verifies SHA-256 and writes core-vault.sealed atomically.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TIMEOUT_MS, normalizeWorkerUrl, requestLease, signedWorkerFetch } from './cloud-client.mjs';
import {
  clearVaultCache,
  parseVaultHeader,
  sealVaultForDevice,
  VAULT_MAGIC,
  verifyLeaseToken,
} from './core-vault.mjs';
import {
  ensureDeviceIdentity,
  loadDeviceIdentity,
  sha256Hex,
  signRequestHeaders,
  writeFileAtomicBytes,
} from './device-auth.mjs';
import {
  getCoreVaultPath,
  getDataDir,
  getInstallMetaPath,
  getRuntimeConfigPath,
  loadRuntimeConfig,
  PLUGIN_ROOT,
  readJsonSafe,
  writeJsonAtomic,
} from './paths.mjs';

export const EXIT_UPDATE_AVAILABLE = 10;
export const DEFAULT_WORKER_URL = 'https://ioe-qa-pilot-worker.ttpt1402-mfs.workers.dev';

export function getInstalledCoreVersion({ dataDir = getDataDir(), rootDir = PLUGIN_ROOT } = {}) {
  const vaultPath = getCoreVaultPath(dataDir);
  if (existsSync(vaultPath)) {
    try {
      const header = parseVaultHeader(readFileSync(vaultPath));
      if (header.coreVersion) return header.coreVersion;
    } catch {
      // Ignore corrupt vault header and fall back to install metadata.
    }
  }
  const meta = readJsonSafe(getInstallMetaPath(rootDir), {});
  return typeof meta?.coreVersion === 'string' ? meta.coreVersion : '';
}

export async function enrollDevice({
  inviteCode,
  workerUrl,
  label = '',
  dataDir = getDataDir(),
  provider,
  dpapi,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const cleanCode = String(inviteCode || '').trim();
  if (!cleanCode) throw new Error('Missing invite code for --enroll.');

  const currentCfg = loadRuntimeConfig(dataDir);
  const baseUrl = normalizeWorkerUrl(workerUrl || currentCfg.workerUrl || DEFAULT_WORKER_URL);
  const identity = await ensureDeviceIdentity({ dataDir, provider, dpapi });

  const bodyObj = {
    inviteCode: cleanCode,
    deviceId: identity.deviceId,
    publicKeyB64Url: identity.publicKeyB64Url,
    label: String(label || '').trim(),
  };
  const rawBody = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const sigHeaders = signRequestHeaders({
    identity,
    method: 'POST',
    path: '/enroll',
    rawBody,
  });

  const res = await fetchImpl(`${baseUrl}/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...sigHeaders },
    body: rawBody,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = new Error(`Enrollment failed (HTTP ${res.status}): ${data?.error || text || 'rejected'}`);
    err.status = res.status;
    throw err;
  }

  // Persist workerUrl + pinned workerPublicKey without overwriting existing browser/token settings.
  const nextCfg = {
    ...currentCfg,
    workerUrl: baseUrl,
    ...(data?.workerPublicKeyB64Url ? { workerPublicKey: data.workerPublicKeyB64Url } : {}),
  };
  writeJsonAtomic(getRuntimeConfigPath(dataDir), nextCfg);

  return {
    enrolled: true,
    deviceId: identity.deviceId,
    label: data?.label || bodyObj.label,
    workerUrl: baseUrl,
    workerPublicKeyB64Url: data?.workerPublicKeyB64Url || '',
  };
}

export async function updateCoreVault({
  checkOnly = false,
  workerUrl,
  dataDir = getDataDir(),
  rootDir = PLUGIN_ROOT,
  dpapi,
  timeoutMs = 20000,
  fetchImpl = fetch,
  nowMs = Date.now(),
} = {}) {
  const cfg = loadRuntimeConfig(dataDir);
  const baseUrl = normalizeWorkerUrl(workerUrl || cfg.workerUrl || DEFAULT_WORKER_URL);
  const identity = await loadDeviceIdentity({ dataDir, dpapi });
  const currentVersion = getInstalledCoreVersion({ dataDir, rootDir });

  const params = new URLSearchParams();
  if (currentVersion) params.set('current', currentVersion);
  if (checkOnly) params.set('checkOnly', '1');
  const qs = params.toString();
  const path = qs ? `/bundle?${qs}` : '/bundle';

  const res = await signedWorkerFetch({
    workerUrl: baseUrl,
    method: 'GET',
    path,
    identity,
    timeoutMs,
    fetchImpl,
  });

  if (res.status === 304) {
    return {
      status: 'up-to-date',
      currentVersion,
      latestVersion: res.headers.get('x-core-version') || currentVersion,
      exitCode: 0,
    };
  }

  if (!res.ok) {
    const detail = res.json?.error || res.bodyBytes.toString('utf8') || `HTTP ${res.status}`;
    const err = new Error(`Bundle fetch failed (HTTP ${res.status}): ${detail}`);
    err.status = res.status;
    throw err;
  }

  const latestVersion = String(res.headers.get('x-core-version') || '').trim();
  const expectedSha256 = String(res.headers.get('x-core-sha256') || '')
    .trim()
    .toLowerCase();

  if (checkOnly) {
    const hasUpdate = !currentVersion || (latestVersion && latestVersion !== currentVersion);
    return {
      status: hasUpdate ? 'update-available' : 'up-to-date',
      currentVersion,
      latestVersion,
      sha256: expectedSha256,
      exitCode: hasUpdate ? EXIT_UPDATE_AVAILABLE : 0,
    };
  }

  if (!expectedSha256 || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
    throw new Error('Bundle response missing valid X-Core-Sha256 header.');
  }
  const actualSha256 = sha256Hex(res.bodyBytes);
  if (actualSha256 !== expectedSha256) {
    throw new Error(`Bundle SHA-256 verification failed: expected ${expectedSha256}, got ${actualSha256}.`);
  }

  const vaultPath = getCoreVaultPath(dataDir);
  let sealedBytes;
  let coreVersion = latestVersion;

  if (res.bodyBytes.length >= 4 && res.bodyBytes.subarray(0, 4).equals(VAULT_MAGIC)) {
    const header = parseVaultHeader(res.bodyBytes);
    coreVersion = coreVersion || header.coreVersion;
    sealedBytes = res.bodyBytes;
  } else {
    const payloadObj = JSON.parse(res.bodyBytes.toString('utf8'));
    coreVersion = coreVersion || String(payloadObj?.version || '0.0.0');

    const lease = await requestLease({
      workerUrl: baseUrl,
      identity,
      dataDir,
      dpapi,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      fetchImpl,
    });
    const workerPub = cfg.workerPublicKey || lease.workerPublicKeyB64Url;
    if (!workerPub) throw new Error('Missing workerPublicKey to verify lease token.');
    verifyLeaseToken(lease.leaseToken, workerPub, identity.deviceId, nowMs);

    const leaseKeyBuf = Buffer.from(String(lease.leaseKeyB64), 'base64');
    const dpapiSaltBuf = Buffer.from(identity.dpapiSaltHex, 'hex');
    try {
      sealedBytes = sealVaultForDevice(payloadObj, {
        deviceId: identity.deviceId,
        leaseKeyBuf,
        dpapiSaltBuf,
        coreVersion,
      });
    } finally {
      leaseKeyBuf.fill(0);
    }
  }

  writeFileAtomicBytes(vaultPath, sealedBytes);
  clearVaultCache(dataDir);

  const metaPath = getInstallMetaPath(rootDir);
  const existingMeta = readJsonSafe(metaPath, {});
  writeJsonAtomic(metaPath, {
    ...(existingMeta && typeof existingMeta === 'object' ? existingMeta : {}),
    coreVersion,
    coreSha256: actualSha256,
    updatedAt: new Date().toISOString(),
  });

  return {
    status: 'updated',
    version: coreVersion,
    sha256: actualSha256,
    vaultPath,
    exitCode: 0,
  };
}

export function parseBootstrapArgs(argv) {
  const opts = {
    enroll: null,
    update: false,
    checkOnly: false,
    workerUrl: undefined,
    dataDir: undefined,
    rootDir: undefined,
    label: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--enroll') opts.enroll = argv[++i] || '';
    else if (a === '--update') opts.update = true;
    else if (a === '--check-only') opts.checkOnly = true;
    else if (a === '--worker-url') opts.workerUrl = argv[++i];
    else if (a === '--data-dir') opts.dataDir = argv[++i];
    else if (a === '--root-dir') opts.rootDir = argv[++i];
    else if (a === '--label') opts.label = argv[++i] || '';
  }
  return opts;
}

export async function runBootstrapCli(argv = process.argv.slice(2), deps = {}) {
  const opts = parseBootstrapArgs(argv);
  if (opts.enroll !== null) {
    const result = await enrollDevice({
      inviteCode: opts.enroll,
      workerUrl: opts.workerUrl,
      label: opts.label,
      dataDir: opts.dataDir || getDataDir(),
      ...deps,
    });
    return { exitCode: 0, result };
  }
  if (opts.checkOnly || opts.update) {
    const result = await updateCoreVault({
      checkOnly: opts.checkOnly,
      workerUrl: opts.workerUrl,
      dataDir: opts.dataDir || getDataDir(),
      rootDir: opts.rootDir || PLUGIN_ROOT,
      ...deps,
    });
    return { exitCode: result.exitCode ?? 0, result };
  }
  throw new Error('Usage: node scripts/bootstrap.mjs [--enroll <CODE> | --update | --check-only] [--worker-url <URL>]');
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  runBootstrapCli(process.argv.slice(2))
    .then(({ exitCode, result }) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exit(exitCode);
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
