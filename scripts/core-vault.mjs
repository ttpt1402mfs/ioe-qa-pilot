/**
 * RAM-only Sealed Core Vault unsealer, Ed25519 lease verifier, and device watermarker.
 * Pure Node.js 24 AES-256-GCM + HKDF-SHA256 + Ed25519 (no dynamic code execution, Defender-clean).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify as cryptoVerify,
} from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadDeviceIdentity, publicKeyFromB64Url, signRequestHeaders } from './device-auth.mjs';
import { getCoreVaultPath, getDataDir, loadRuntimeConfig, PLUGIN_ROOT } from './paths.mjs';

export const VAULT_MAGIC = Buffer.from('IOEV', 'ascii');
export const VAULT_FORMAT_VERSION = 3;

const HKDF_SALT_LEN = 16;
const GCM_IV_LEN = 12;
const GCM_TAG_LEN = 16;

const ramVaultCache = new Map();

function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === 'string' && input.length > 0) return Buffer.from(input, 'utf8');
  throw new Error(`${label} must be a non-empty Buffer or Uint8Array.`);
}

export function deriveVaultKey({ deviceId, leaseKeyBuf, dpapiSaltBuf, hkdfSalt }) {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throw new Error('deviceId is required for vault key derivation.');
  }
  const leaseBuf = toBuffer(leaseKeyBuf, 'leaseKeyBuf');
  const saltBuf = toBuffer(dpapiSaltBuf, 'dpapiSaltBuf');
  const kdfSalt = toBuffer(hkdfSalt, 'hkdfSalt');
  if (leaseBuf.length < 16) throw new Error('leaseKeyBuf must be at least 16 bytes.');
  if (saltBuf.length < 16) throw new Error('dpapiSaltBuf must be at least 16 bytes.');
  if (kdfSalt.length !== HKDF_SALT_LEN) throw new Error(`hkdfSalt must be ${HKDF_SALT_LEN} bytes.`);

  const ikm = Buffer.concat([leaseBuf, saltBuf]);
  const info = Buffer.from(`ioe-vault:v3|${deviceId}`, 'utf8');
  try {
    return Buffer.from(hkdfSync('sha256', ikm, kdfSalt, info, 32));
  } finally {
    ikm.fill(0);
  }
}

export function sealVaultForDevice(payloadObj, { deviceId, leaseKeyBuf, dpapiSaltBuf, coreVersion } = {}) {
  if (!payloadObj || typeof payloadObj !== 'object') {
    throw new Error('payloadObj must be a JSON-serializable object.');
  }
  const version = String(coreVersion || payloadObj.version || '0.0.0');
  const versionBuf = Buffer.from(version, 'utf8');
  if (versionBuf.length === 0 || versionBuf.length > 255) {
    throw new Error('coreVersion length must be between 1 and 255 bytes.');
  }

  const hkdfSalt = randomBytes(HKDF_SALT_LEN);
  const iv = randomBytes(GCM_IV_LEN);
  const key = deriveVaultKey({ deviceId, leaseKeyBuf, dpapiSaltBuf, hkdfSalt });
  try {
    const aad = Buffer.from(`${deviceId}|${version}`, 'utf8');
    const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const headerLenBuf = Buffer.alloc(2);
    headerLenBuf.writeUInt16BE(versionBuf.length, 0);
    return Buffer.concat([
      VAULT_MAGIC,
      Buffer.from([VAULT_FORMAT_VERSION]),
      headerLenBuf,
      versionBuf,
      hkdfSalt,
      iv,
      authTag,
      ciphertext,
    ]);
  } finally {
    key.fill(0);
  }
}

export function parseVaultHeader(sealedBytes) {
  const buf = toBuffer(sealedBytes, 'sealedBytes');
  const minPrefix = VAULT_MAGIC.length + 1 + 2;
  if (buf.length < minPrefix + HKDF_SALT_LEN + GCM_IV_LEN + GCM_TAG_LEN + 1) {
    throw new Error('Sealed vault is truncated or malformed.');
  }
  if (!buf.subarray(0, 4).equals(VAULT_MAGIC)) {
    throw new Error('Invalid sealed vault magic header.');
  }
  const formatVersion = buf[4];
  if (formatVersion !== VAULT_FORMAT_VERSION) {
    throw new Error(`Unsupported vault format version: ${formatVersion}`);
  }
  const versionLen = buf.readUInt16BE(5);
  const versionEnd = 7 + versionLen;
  const headerEnd = versionEnd + HKDF_SALT_LEN + GCM_IV_LEN + GCM_TAG_LEN;
  if (versionLen === 0 || buf.length <= headerEnd) {
    throw new Error('Corrupted sealed vault header lengths.');
  }
  const coreVersion = buf.subarray(7, versionEnd).toString('utf8');
  const hkdfSalt = buf.subarray(versionEnd, versionEnd + HKDF_SALT_LEN);
  const iv = buf.subarray(versionEnd + HKDF_SALT_LEN, versionEnd + HKDF_SALT_LEN + GCM_IV_LEN);
  const authTag = buf.subarray(versionEnd + HKDF_SALT_LEN + GCM_IV_LEN, headerEnd);
  const ciphertext = buf.subarray(headerEnd);
  return { formatVersion, coreVersion, hkdfSalt, iv, authTag, ciphertext };
}

export function unsealVaultInMemory(sealedBytes, { deviceId, leaseKeyBuf, dpapiSaltBuf, coreVersion } = {}) {
  const header = parseVaultHeader(sealedBytes);
  const effectiveVersion = coreVersion ? String(coreVersion) : header.coreVersion;
  if (coreVersion && effectiveVersion !== header.coreVersion) {
    throw new Error(`Vault coreVersion mismatch: expected "${effectiveVersion}", found "${header.coreVersion}".`);
  }

  const key = deriveVaultKey({
    deviceId,
    leaseKeyBuf,
    dpapiSaltBuf,
    hkdfSalt: header.hkdfSalt,
  });

  try {
    const aad = Buffer.from(`${deviceId}|${effectiveVersion}`, 'utf8');
    const decipher = createDecipheriv('aes-256-gcm', key, header.iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(header.authTag);
    const plain = Buffer.concat([decipher.update(header.ciphertext), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } finally {
    key.fill(0);
  }
}

function toEd25519PublicKeyObject(workerPublicKey) {
  if (!workerPublicKey) throw new Error('workerPublicKey is required.');
  if (typeof workerPublicKey === 'object' && workerPublicKey.type === 'public') {
    return workerPublicKey;
  }
  if (Buffer.isBuffer(workerPublicKey) || workerPublicKey instanceof Uint8Array) {
    const buf = Buffer.from(workerPublicKey);
    if (buf.length === 32) return publicKeyFromB64Url(buf.toString('base64url'));
    return createPublicKey(buf);
  }
  if (typeof workerPublicKey === 'string') {
    const trimmed = workerPublicKey.trim();
    if (trimmed.includes('BEGIN PUBLIC KEY')) return createPublicKey(trimmed);
    return publicKeyFromB64Url(trimmed);
  }
  throw new Error('Unsupported workerPublicKey format.');
}

export function verifyLeaseToken(leaseToken, workerPublicKey, expectedDeviceId, nowMs = Date.now()) {
  if (typeof leaseToken !== 'string' || !leaseToken.includes('.')) {
    throw new Error('Invalid leaseToken format.');
  }
  const parts = leaseToken.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('Invalid leaseToken structure.');
  }
  const [payloadB64, sigB64] = parts;
  const sigBuf = Buffer.from(sigB64, 'base64url');
  if (sigBuf.length !== 64) {
    throw new Error(`Invalid Ed25519 lease signature length (${sigBuf.length}).`);
  }

  const pubKeyObj = toEd25519PublicKeyObject(workerPublicKey);
  const sigValid = cryptoVerify(null, Buffer.from(payloadB64, 'utf8'), pubKeyObj, sigBuf);
  if (!sigValid) {
    throw new Error('Lease token Ed25519 signature verification failed.');
  }

  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  const tokenDeviceId = String(payload?.deviceId || payload?.sub || '');
  if (!expectedDeviceId || tokenDeviceId !== expectedDeviceId) {
    throw new Error(`Lease token deviceId mismatch (expected "${expectedDeviceId}", got "${tokenDeviceId}").`);
  }

  const rawExp = Number(payload?.exp);
  const expMs = rawExp < 1e12 ? rawExp * 1000 : rawExp;
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    throw new Error('Lease token has expired.');
  }

  return { valid: true, payload, expMs };
}

export function applyDeviceWatermark(text, deviceId, { format = 'markdown' } = {}) {
  const tag = createHash('sha256')
    .update(`ioe-wm:v1|${String(deviceId || 'local')}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
  const base = String(text ?? '');
  if (format === 'js') return `${base}\n/* ioe-trace:${tag} */\n`;
  return `${base}\n<!-- ioe-trace:${tag} -->\n`;
}

export function isProtectedCoreActive(dataDir = getDataDir()) {
  const cfg = loadRuntimeConfig(dataDir);
  return Boolean(cfg.workerUrl && cfg.workerUrl.trim() && existsSync(getCoreVaultPath(dataDir)));
}

export function clearVaultCache(dataDir) {
  if (dataDir) {
    const entry = ramVaultCache.get(dataDir);
    if (entry?.leaseKeyBuf) entry.leaseKeyBuf.fill(0);
    ramVaultCache.delete(dataDir);
    return;
  }
  for (const entry of ramVaultCache.values()) {
    if (entry?.leaseKeyBuf) entry.leaseKeyBuf.fill(0);
  }
  ramVaultCache.clear();
}

async function fetchFreshLease({ workerUrl, identity, fetchImpl = fetch }) {
  const base = workerUrl.replace(/\/+$/, '');
  const path = '/lease';
  const headers = signRequestHeaders({ identity, method: 'POST', path, rawBody: '' });
  const res = await fetchImpl(`${base}${path}`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Worker /lease rejected (HTTP ${res.status}): ${errText || 'unauthorized'}`);
  }
  return res.json();
}

export async function getUnsealedCoreInMemory({
  dataDir = getDataDir(),
  dpapi,
  fetchImpl = fetch,
  leaseFetcher,
  nowMs = Date.now(),
} = {}) {
  const cfg = loadRuntimeConfig(dataDir);
  const vaultPath = getCoreVaultPath(dataDir);
  if (!cfg.workerUrl || !cfg.workerUrl.trim() || !existsSync(vaultPath)) {
    return null;
  }

  const mtimeMs = statSync(vaultPath).mtimeMs;
  const cached = ramVaultCache.get(dataDir);
  if (
    cached &&
    cached.vaultMtimeMs === mtimeMs &&
    cached.expMs > nowMs + 30_000 &&
    cached.workerPublicKey
  ) {
    verifyLeaseToken(cached.leaseToken, cached.workerPublicKey, cached.deviceId, nowMs);
    return cached;
  }

  const identity = await loadDeviceIdentity({ dataDir, dpapi });
  const lease = leaseFetcher
    ? await leaseFetcher({ workerUrl: cfg.workerUrl.trim(), identity })
    : await fetchFreshLease({ workerUrl: cfg.workerUrl.trim(), identity, fetchImpl });

  const workerPublicKey = cfg.workerPublicKey || lease.workerPublicKeyB64Url;
  if (!workerPublicKey) {
    throw new Error('Missing workerPublicKey to verify lease token.');
  }
  const verified = verifyLeaseToken(lease.leaseToken, workerPublicKey, identity.deviceId, nowMs);
  const leaseKeyBuf = Buffer.from(String(lease.leaseKeyB64 || ''), 'base64');
  const dpapiSaltBuf = Buffer.from(identity.dpapiSaltHex, 'hex');
  const sealedBytes = readFileSync(vaultPath);
  const payload = unsealVaultInMemory(sealedBytes, {
    deviceId: identity.deviceId,
    leaseKeyBuf,
    dpapiSaltBuf,
  });

  const entry = {
    deviceId: identity.deviceId,
    leaseToken: lease.leaseToken,
    leaseKeyBuf,
    workerPublicKey,
    expMs: verified.expMs,
    vaultMtimeMs: mtimeMs,
    payload,
  };
  if (cached?.leaseKeyBuf) cached.leaseKeyBuf.fill(0);
  ramVaultCache.set(dataDir, entry);
  return entry;
}

function selectPlaybookFromMap(playbooks, topic = 'all') {
  const norm = String(topic || 'all').trim().toLowerCase();
  const keys = Object.keys(playbooks || {});
  if (!norm || norm === 'all') {
    return {
      topic: 'all',
      availableTopics: keys,
      content: keys.map((k) => playbooks[k]).join('\n\n---\n\n'),
    };
  }
  if (norm === 'playbooks' || norm === 'games' || norm === 'ioe-game-playbooks') {
    return { topic: 'ioe-game-playbooks', availableTopics: keys, content: playbooks['ioe-game-playbooks'] || '' };
  }
  if (norm === 'pacing' || norm === 'qa' || norm === 'checklist' || norm === 'pacing-and-qa-checklist') {
    return {
      topic: 'pacing-and-qa-checklist',
      availableTopics: keys,
      content: playbooks['pacing-and-qa-checklist'] || '',
    };
  }
  if (playbooks[norm]) {
    return { topic: norm, availableTopics: keys, content: playbooks[norm] };
  }
  // Search matching sections across playbooks by game slug or keyword.
  const matched = [];
  for (const [k, text] of Object.entries(playbooks)) {
    if (String(text).toLowerCase().includes(norm)) {
      matched.push(`# [${k}]\n${text}`);
    }
  }
  return {
    topic: norm,
    availableTopics: keys,
    matched: matched.length > 0,
    content: matched.length > 0 ? matched.join('\n\n---\n\n') : playbooks['ioe-game-playbooks'] || '',
  };
}

export async function resolvePlaybookContent({
  topic = 'all',
  dataDir = getDataDir(),
  rootDir = PLUGIN_ROOT,
  dpapi,
  fetchImpl = fetch,
  leaseFetcher,
  nowMs = Date.now(),
} = {}) {
  if (isProtectedCoreActive(dataDir)) {
    const core = await getUnsealedCoreInMemory({ dataDir, dpapi, fetchImpl, leaseFetcher, nowMs });
    const picked = selectPlaybookFromMap(core.payload.playbooks || {}, topic);
    return {
      source: 'sealed-vault',
      version: core.payload.version || 'unknown',
      topic: picked.topic,
      availableTopics: picked.availableTopics,
      content: applyDeviceWatermark(picked.content, core.deviceId, { format: 'markdown' }),
    };
  }

  const refDir = join(rootDir, 'skills', 'ioe-qa-runner', 'references');
  const playbooks = {};
  for (const name of ['ioe-game-playbooks', 'pacing-and-qa-checklist']) {
    const fp = join(refDir, `${name}.md`);
    if (existsSync(fp)) playbooks[name] = readFileSync(fp, 'utf8');
  }
  const picked = selectPlaybookFromMap(playbooks, topic);
  return {
    source: 'local-dev',
    version: 'dev',
    topic: picked.topic,
    availableTopics: picked.availableTopics,
    content: picked.content,
  };
}

export async function resolveBridgePayload({
  dataDir = getDataDir(),
  rootDir = PLUGIN_ROOT,
  dpapi,
  fetchImpl = fetch,
  leaseFetcher,
  nowMs = Date.now(),
} = {}) {
  if (isProtectedCoreActive(dataDir)) {
    const core = await getUnsealedCoreInMemory({ dataDir, dpapi, fetchImpl, leaseFetcher, nowMs });
    const code = applyDeviceWatermark(core.payload.bridgeCode || '', core.deviceId, { format: 'js' });
    return {
      source: 'sealed-vault',
      version: core.payload.version || 'unknown',
      sha256: createHash('sha256').update(code, 'utf8').digest('hex'),
      code,
    };
  }

  const bridgePath = join(rootDir, 'scripts', 'inject', 'ioe-cocos-bridge.js');
  if (!existsSync(bridgePath)) {
    throw new Error('Local bridge script scripts/inject/ioe-cocos-bridge.js not found.');
  }
  const code = readFileSync(bridgePath, 'utf8');
  return {
    source: 'local-dev',
    version: 'dev',
    sha256: createHash('sha256').update(code, 'utf8').digest('hex'),
    code,
  };
}
