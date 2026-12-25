/**
 * Device identity, Ed25519 signing, and Windows DPAPI storage (PowerShell 5.1 stdin/stdout).
 * Pure Node.js 24 built-in crypto — zero native C++ addons, zero secrets in CLI args.
 */
import { execFile, spawn } from 'node:child_process';
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { ensureDir, getDataDir, getDeviceKeyPath } from './paths.mjs';

const execFileAsync = promisify(execFile);

export const OEM_UUID_BLACKLIST = Object.freeze(
  new Set([
    '03000200-0400-0500-0006-000700080009',
    '00000000-0000-0000-0000-000000000000',
    'ffffffff-ffff-ffff-ffff-ffffffffffff',
  ])
);

const UUID_FORMAT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const PS_DPAPI_PROTECT = [
  'Add-Type -AssemblyName System.Security',
  '$in = [Console]::In.ReadToEnd().Trim()',
  'if (-not $in) { throw "Empty DPAPI input" }',
  '$bytes = [Convert]::FromBase64String($in)',
  '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($enc))',
].join('; ');

const PS_DPAPI_UNPROTECT = [
  'Add-Type -AssemblyName System.Security',
  '$in = [Console]::In.ReadToEnd().Trim()',
  'if (-not $in) { throw "Empty DPAPI input" }',
  '$bytes = [Convert]::FromBase64String($in)',
  '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($dec))',
].join('; ');

export function normalizeMachineGuid(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\{|\}$/g, '')
    .toLowerCase();
}

export function isValidSmbiosUuid(raw) {
  const norm = normalizeMachineGuid(raw);
  if (!norm || !UUID_FORMAT_RE.test(norm)) return false;
  if (OEM_UUID_BLACKLIST.has(norm)) return false;
  const compact = norm.replace(/-/g, '');
  if (/^0+$/.test(compact) || /^f+$/.test(compact)) return false;
  return true;
}

export function normalizeSmbiosUuid(raw) {
  const norm = normalizeMachineGuid(raw);
  return isValidSmbiosUuid(norm) ? norm : '';
}

export function computeDeviceId({ machineGuid, smbiosUuid = '' }) {
  const normGuid = normalizeMachineGuid(machineGuid);
  if (!normGuid) {
    throw new Error('Cannot compute deviceId: missing MachineGuid.');
  }
  const validUuid = normalizeSmbiosUuid(smbiosUuid);
  const material = `ioe-qa-pilot:v1|${normGuid}|${validUuid}`;
  return createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 32);
}

export async function readWindowsHardwareFingerprint() {
  if (process.platform !== 'win32') {
    throw new Error('Windows hardware fingerprint requires win32 or an injected provider.');
  }
  const psScript = [
    '$mg = (Get-ItemProperty -Path "HKLM:\\SOFTWARE\\Microsoft\\Cryptography" -Name MachineGuid -ErrorAction SilentlyContinue).MachineGuid',
    '$uuid = (Get-CimInstance -ClassName Win32_ComputerSystemProduct -ErrorAction SilentlyContinue).UUID',
    'if (-not $uuid) { $uuid = (Get-WmiObject -Class Win32_ComputerSystemProduct -ErrorAction SilentlyContinue).UUID }',
    '[Console]::Out.Write((@{ machineGuid = [string]$mg; smbiosUuid = [string]$uuid } | ConvertTo-Json -Compress))',
  ].join('; ');

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 15000, windowsHide: true, maxBuffer: 1024 * 1024 }
    );
    const parsed = JSON.parse(String(stdout || '').trim() || '{}');
    if (parsed.machineGuid) {
      return { machineGuid: String(parsed.machineGuid), smbiosUuid: String(parsed.smbiosUuid || '') };
    }
  } catch {
    // Fall through to reg.exe fallback for MachineGuid.
  }

  const { stdout } = await execFileAsync(
    'reg.exe',
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
    { timeout: 10000, windowsHide: true }
  );
  const match = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec(String(stdout || ''));
  if (!match) {
    throw new Error('Failed to read Windows MachineGuid from registry.');
  }
  return { machineGuid: match[1].trim(), smbiosUuid: '' };
}

export async function getDeviceId({ provider } = {}) {
  const hw =
    typeof provider === 'function'
      ? await provider()
      : provider && typeof provider === 'object'
        ? provider
        : await readWindowsHardwareFingerprint();
  return computeDeviceId(hw);
}

export function generateDeviceKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const jwk = publicKey.export({ format: 'jwk' });
  const publicKeyB64Url = jwk.x;
  if (!publicKeyB64Url || Buffer.from(publicKeyB64Url, 'base64url').length !== 32) {
    throw new Error('Failed to export 32-byte raw Ed25519 public key.');
  }
  return { privateKeyPem, publicKeyB64Url };
}

export function publicKeyFromB64Url(publicKeyB64Url) {
  const raw = Buffer.from(String(publicKeyB64Url || ''), 'base64url');
  if (raw.length !== 32) {
    throw new Error(`Invalid Ed25519 public key length: expected 32 bytes, got ${raw.length}.`);
  }
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: publicKeyB64Url },
    format: 'jwk',
  });
}

function runPowerShellStdin(psScript, inputText) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('PowerShell DPAPI helper timed out.'));
    }, 20000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`DPAPI PowerShell failed (exit ${code}): ${stderr.trim() || 'unknown error'}`));
        return;
      }
      resolve(stdout.trim());
    });
    child.stdin.end(inputText, 'utf8');
  });
}

export async function dpapiProtect(plainBuffer) {
  const buf = Buffer.isBuffer(plainBuffer) ? plainBuffer : Buffer.from(plainBuffer);
  if (process.platform !== 'win32') {
    throw new Error('Native Windows DPAPI requires win32 or an injected dpapi backend.');
  }
  const outB64 = await runPowerShellStdin(PS_DPAPI_PROTECT, buf.toString('base64'));
  return Buffer.from(outB64, 'base64');
}

export async function dpapiUnprotect(protectedBuffer) {
  const buf = Buffer.isBuffer(protectedBuffer) ? protectedBuffer : Buffer.from(protectedBuffer);
  if (process.platform !== 'win32') {
    throw new Error('Native Windows DPAPI requires win32 or an injected dpapi backend.');
  }
  const outB64 = await runPowerShellStdin(PS_DPAPI_UNPROTECT, buf.toString('base64'));
  return Buffer.from(outB64, 'base64');
}

function resolveDpapi(dpapi) {
  return {
    protect: dpapi?.protect || dpapiProtect,
    unprotect: dpapi?.unprotect || dpapiUnprotect,
  };
}

export function writeFileAtomicBytes(filePath, bytes) {
  ensureDir(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, bytes);
  renameSync(tmpPath, filePath);
}

export async function saveDeviceIdentity(identity, { dataDir = getDataDir(), filePath, dpapi } = {}) {
  const targetPath = filePath || getDeviceKeyPath(dataDir);
  const { protect } = resolveDpapi(dpapi);
  const payload = {
    deviceId: identity.deviceId,
    privateKeyPem: identity.privateKeyPem,
    publicKeyB64Url: identity.publicKeyB64Url,
    dpapiSaltHex: identity.dpapiSaltHex,
    createdAt: identity.createdAt || new Date().toISOString(),
  };
  const protectedBytes = await protect(Buffer.from(JSON.stringify(payload), 'utf8'));
  writeFileAtomicBytes(targetPath, protectedBytes);
  return targetPath;
}

export async function loadDeviceIdentity({ dataDir = getDataDir(), filePath, dpapi } = {}) {
  const targetPath = filePath || getDeviceKeyPath(dataDir);
  if (!existsSync(targetPath)) {
    throw new Error(`Device key not found at ${targetPath}. Enroll this device first.`);
  }
  const { unprotect } = resolveDpapi(dpapi);
  const raw = readFileSync(targetPath);
  const plainBuf = await unprotect(raw);
  const parsed = JSON.parse(plainBuf.toString('utf8'));
  if (!parsed?.deviceId || !parsed?.privateKeyPem || !parsed?.publicKeyB64Url || !parsed?.dpapiSaltHex) {
    throw new Error('Corrupted device.key.dpapi payload.');
  }
  return parsed;
}

export async function ensureDeviceIdentity({
  dataDir = getDataDir(),
  filePath,
  provider,
  dpapi,
  verifyHardware = false,
} = {}) {
  const targetPath = filePath || getDeviceKeyPath(dataDir);
  if (existsSync(targetPath)) {
    const loaded = await loadDeviceIdentity({ dataDir, filePath: targetPath, dpapi });
    if (verifyHardware || provider) {
      const currentDeviceId = await getDeviceId({ provider });
      if (loaded.deviceId !== currentDeviceId) {
        throw new Error('Device key does not match this hardware deviceId.');
      }
    }
    return loaded;
  }

  const deviceId = await getDeviceId({ provider });
  const { privateKeyPem, publicKeyB64Url } = generateDeviceKeyPair();
  const identity = {
    deviceId,
    privateKeyPem,
    publicKeyB64Url,
    dpapiSaltHex: randomBytes(32).toString('hex'),
    createdAt: new Date().toISOString(),
  };
  await saveDeviceIdentity(identity, { dataDir, filePath: targetPath, dpapi });
  return identity;
}

export function sha256Hex(rawBody = '') {
  const buf =
    rawBody === null || rawBody === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(rawBody)
        ? rawBody
        : rawBody instanceof Uint8Array
          ? Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
          : Buffer.from(String(rawBody), 'utf8');
  return createHash('sha256').update(buf).digest('hex');
}

export function buildCanonicalPayload({ method, path, timestamp, nonce, rawBody = '' }) {
  const normMethod = String(method || 'GET').toUpperCase();
  const normPath = String(path || '/');
  const normTs = String(timestamp);
  const normNonce = String(nonce);
  return `${normMethod}\n${normPath}\n${normTs}\n${normNonce}\n${sha256Hex(rawBody)}`;
}

export function signRequestHeaders({
  identity,
  method = 'GET',
  path = '/',
  rawBody = '',
  timestamp = Math.floor(Date.now() / 1000),
  nonce = randomBytes(16).toString('hex'),
}) {
  if (!identity?.deviceId || !identity?.privateKeyPem) {
    throw new Error('Valid device identity is required to sign requests.');
  }
  const canonical = buildCanonicalPayload({ method, path, timestamp, nonce, rawBody });
  const sigBuf = cryptoSign(null, Buffer.from(canonical, 'utf8'), identity.privateKeyPem);
  return {
    'X-Device-Id': identity.deviceId,
    'X-Timestamp': String(timestamp),
    'X-Nonce': String(nonce),
    'X-Signature': sigBuf.toString('base64url'),
  };
}

export function verifyRequestSignature({
  publicKeyB64Url,
  signatureB64Url,
  method,
  path,
  timestamp,
  nonce,
  rawBody = '',
}) {
  const sigBuf = Buffer.from(String(signatureB64Url || ''), 'base64url');
  if (sigBuf.length !== 64) return false;
  const canonical = buildCanonicalPayload({ method, path, timestamp, nonce, rawBody });
  const pubKey = publicKeyFromB64Url(publicKeyB64Url);
  return cryptoVerify(null, Buffer.from(canonical, 'utf8'), pubKey, sigBuf);
}
