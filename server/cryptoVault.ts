import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_ROOT = path.resolve(process.cwd(), 'data');
const VAULT_KEY_PATH = path.join(DATA_ROOT, '.vault-master.key');
const CIPHER_PREFIX = 'enc:v1:';

let cachedMasterKey: Buffer | null = null;
let keyInitPromise: Promise<Buffer> | null = null;

function deriveKeyFromSecret(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

export async function getVaultMasterKey(overrideKey?: string | Buffer): Promise<Buffer> {
  if (overrideKey) {
    if (Buffer.isBuffer(overrideKey)) {
      if (overrideKey.length === 32) return overrideKey;
      return crypto.createHash('sha256').update(overrideKey).digest();
    }
    return deriveKeyFromSecret(overrideKey);
  }

  const envSecret = String(
    process.env.REALM_ENCRYPTION_KEY || process.env.ENCRYPTION_KEY || ''
  ).trim();
  if (envSecret.length >= 16) {
    return deriveKeyFromSecret(envSecret);
  }

  if (cachedMasterKey) return cachedMasterKey;
  if (!keyInitPromise) {
    keyInitPromise = (async () => {
      try {
        const existingHex = (await fs.readFile(VAULT_KEY_PATH, 'utf8')).trim();
        if (/^[0-9a-f]{64}$/i.test(existingHex)) {
          cachedMasterKey = Buffer.from(existingHex, 'hex');
          return cachedMasterKey;
        }
      } catch {
        // Lazily initialize machine-local key with strict 0o600 permissions inside gitignored data/
      }
      await fs.mkdir(DATA_ROOT, { recursive: true });
      const fresh = crypto.randomBytes(32);
      const tmp = `${VAULT_KEY_PATH}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, fresh.toString('hex'), { mode: 0o600 });
      await fs.rename(tmp, VAULT_KEY_PATH);
      cachedMasterKey = fresh;
      return fresh;
    })();
  }
  return keyInitPromise;
}

export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(CIPHER_PREFIX);
}

export async function encryptSecretValue(
  plaintext: string,
  overrideKey?: string | Buffer
): Promise<string> {
  const clean = String(plaintext || '');
  if (!clean) return '';
  if (isEncryptedSecret(clean)) return clean;

  const key = await getVaultMasterKey(overrideKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CIPHER_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export async function decryptSecretValue(
  storedValue: unknown,
  overrideKey?: string | Buffer
): Promise<string> {
  if (typeof storedValue !== 'string') return '';
  const trimmed = storedValue.trim();
  if (!trimmed) return '';
  if (!isEncryptedSecret(trimmed)) {
    // Legacy plaintext migration support: caller may re-encrypt on next write
    return trimmed;
  }

  const payload = trimmed.slice(CIPHER_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted vault payload.');
  }
  const [ivHex, tagHex, dataHex] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const data = Buffer.from(dataHex, 'hex');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid vault cipher parameters.');
  }

  const key = await getVaultMasterKey(overrideKey);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

export async function decryptSecretSafe(
  storedValue: unknown,
  overrideKey?: string | Buffer
): Promise<string> {
  try {
    return await decryptSecretValue(storedValue, overrideKey);
  } catch {
    return '';
  }
}

export function sha256BufferHex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
