import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  FootageCredentialsSummary,
  FootageProviderCredentialStatus,
  PersonalGeminiCredentialStatus,
  WorkspaceState,
} from '../src/types.ts';
import {
  decryptSecretSafe,
  encryptSecretValue,
  isEncryptedSecret,
} from './cryptoVault.ts';

export type StockFootageProvider = 'pexels' | 'pixabay';
export type VaultSecretProvider = StockFootageProvider | 'gemini';

interface CredentialTestEntry {
  testedAt: string;
  ok: boolean;
  message: string;
}

interface StoredSessionSecrets {
  geminiApiKey?: string;
  pexelsApiKey?: string;
  pixabayApiKey?: string;
  geminiTest?: CredentialTestEntry;
  pexelsTest?: CredentialTestEntry;
  pixabayTest?: CredentialTestEntry;
  updatedAt: string;
}

const DEFAULT_SECRETS_FILE = path.resolve(process.cwd(), 'data', 'provider-secrets.json');

let vaultWriteQueue: Promise<void> = Promise.resolve();
function serializeVaultWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = vaultWriteQueue.then(fn, fn);
  vaultWriteQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function getSecretsFilePath(customFilePath?: string): string {
  return customFilePath ? path.resolve(customFilePath) : DEFAULT_SECRETS_FILE;
}

function normalizeOwnerBucket(ownerKey?: string | null): string {
  if (ownerKey && /^[a-zA-Z0-9_-]{8,64}$/.test(ownerKey)) {
    return ownerKey;
  }
  return '__default__';
}

export function maskSecretKey(rawKey?: string | null): string {
  const trimmed = (rawKey || '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= 6) {
    return '••••' + trimmed.slice(-2);
  }
  return `••••${trimmed.slice(-4)}`;
}

export function sanitizeWorkspaceForClient(state: WorkspaceState): WorkspaceState {
  const cloned: WorkspaceState = structuredClone(state);
  if (Array.isArray(cloned.integrations)) {
    cloned.integrations = cloned.integrations.map((conn) => {
      const rawToken = typeof conn.apiToken === 'string' ? conn.apiToken.trim() : '';
      return {
        ...conn,
        apiToken: '',
        hasApiToken: Boolean(rawToken),
        maskedApiToken: rawToken ? maskSecretKey(rawToken) : '',
      };
    });
  }
  if (Array.isArray(cloned.youtubeConnections)) {
    cloned.youtubeConnections = cloned.youtubeConnections.map((yt) => ({
      ...yt,
      encryptedRefreshToken: undefined,
    }));
  }
  return cloned;
}

async function readSecretsLedger(customFilePath?: string): Promise<Record<string, StoredSessionSecrets>> {
  const filePath = getSecretsFilePath(customFilePath);
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, StoredSessionSecrets> = {};
    for (const [bucketKey, bucketVal] of Object.entries(parsed as Record<string, any>)) {
      if (!bucketVal || typeof bucketVal !== 'object') continue;
      const entry: StoredSessionSecrets = { ...bucketVal };
      if (entry.geminiApiKey) entry.geminiApiKey = await decryptSecretSafe(entry.geminiApiKey);
      if (entry.pexelsApiKey) entry.pexelsApiKey = await decryptSecretSafe(entry.pexelsApiKey);
      if (entry.pixabayApiKey) entry.pixabayApiKey = await decryptSecretSafe(entry.pixabayApiKey);
      out[bucketKey] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeSecretsLedger(
  ledger: Record<string, StoredSessionSecrets>,
  customFilePath?: string
): Promise<void> {
  const filePath = getSecretsFilePath(customFilePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const encryptedLedger: Record<string, StoredSessionSecrets> = {};
  for (const [bucketKey, bucketVal] of Object.entries(ledger)) {
    const entry: StoredSessionSecrets = { ...bucketVal };
    if (entry.geminiApiKey && !isEncryptedSecret(entry.geminiApiKey)) {
      entry.geminiApiKey = await encryptSecretValue(entry.geminiApiKey);
    }
    if (entry.pexelsApiKey && !isEncryptedSecret(entry.pexelsApiKey)) {
      entry.pexelsApiKey = await encryptSecretValue(entry.pexelsApiKey);
    }
    if (entry.pixabayApiKey && !isEncryptedSecret(entry.pixabayApiKey)) {
      entry.pixabayApiKey = await encryptSecretValue(entry.pixabayApiKey);
    }
    encryptedLedger[bucketKey] = entry;
  }
  const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(encryptedLedger, null, 2), { mode: 0o600 });
  await fs.rename(tmpPath, filePath);
}

export async function resolvePersonalGeminiApiKey(
  ownerKey?: string | null,
  customFilePath?: string
): Promise<{ apiKey: string | null; isPersonalByo: boolean; maskedKey: string }> {
  if (!ownerKey) {
    return { apiKey: null, isPersonalByo: false, maskedKey: '' };
  }
  const ledger = await readSecretsLedger(customFilePath);
  const bucket = ledger[normalizeOwnerBucket(ownerKey)];
  const saved = bucket?.geminiApiKey?.trim();
  if (saved) {
    return { apiKey: saved, isPersonalByo: true, maskedKey: maskSecretKey(saved) };
  }
  return { apiKey: null, isPersonalByo: false, maskedKey: '' };
}

export async function getPersonalGeminiCredentialStatus(
  ownerKey?: string | null,
  customFilePath?: string
): Promise<PersonalGeminiCredentialStatus> {
  if (!ownerKey) {
    return { configured: false, maskedKey: '', lastTestedAt: null };
  }
  const ledger = await readSecretsLedger(customFilePath);
  const bucket = ledger[normalizeOwnerBucket(ownerKey)];
  const saved = bucket?.geminiApiKey?.trim();
  return {
    configured: Boolean(saved),
    maskedKey: maskSecretKey(saved),
    lastTestedAt: bucket?.geminiTest?.testedAt || null,
    lastTestOk: bucket?.geminiTest?.ok,
    lastTestMessage: bucket?.geminiTest?.message,
  };
}

export async function setPersonalGeminiApiKey(params: {
  ownerKey: string;
  apiKey: string;
  customFilePath?: string;
}): Promise<PersonalGeminiCredentialStatus> {
  const cleaned = (params.apiKey || '').trim();
  if (cleaned.length > 512) {
    throw new Error('API key exceeds maximum allowed length.');
  }
  return serializeVaultWrite(async () => {
    const ledger = await readSecretsLedger(params.customFilePath);
    const key = normalizeOwnerBucket(params.ownerKey);
    const existing: StoredSessionSecrets = ledger[key] || { updatedAt: new Date().toISOString() };
    if (cleaned) {
      existing.geminiApiKey = cleaned;
    } else {
      delete existing.geminiApiKey;
    }
    delete existing.geminiTest;
    existing.updatedAt = new Date().toISOString();
    ledger[key] = existing;
    await writeSecretsLedger(ledger, params.customFilePath);
    return getPersonalGeminiCredentialStatus(params.ownerKey, params.customFilePath);
  });
}

export async function recordPersonalGeminiTestResult(params: {
  ownerKey: string;
  ok: boolean;
  message: string;
  customFilePath?: string;
}): Promise<PersonalGeminiCredentialStatus> {
  return serializeVaultWrite(async () => {
    const ledger = await readSecretsLedger(params.customFilePath);
    const key = normalizeOwnerBucket(params.ownerKey);
    const existing: StoredSessionSecrets = ledger[key] || { updatedAt: new Date().toISOString() };
    existing.geminiTest = {
      testedAt: new Date().toISOString(),
      ok: params.ok,
      message: params.message.slice(0, 240),
    };
    existing.updatedAt = new Date().toISOString();
    ledger[key] = existing;
    await writeSecretsLedger(ledger, params.customFilePath);
    return getPersonalGeminiCredentialStatus(params.ownerKey, params.customFilePath);
  });
}

export async function resolveFootageApiKey(
  provider: StockFootageProvider,
  sessionId?: string | null,
  customFilePath?: string
): Promise<{ apiKey: string | null; source: 'session' | 'env' | 'none' }> {
  const ledger = await readSecretsLedger(customFilePath);
  const bucket = ledger[normalizeOwnerBucket(sessionId)];
  const sessionKey =
    provider === 'pexels' ? bucket?.pexelsApiKey?.trim() : bucket?.pixabayApiKey?.trim();
  if (sessionKey) {
    return { apiKey: sessionKey, source: 'session' };
  }

  const envKey =
    provider === 'pexels'
      ? (process.env.PEXELS_API_KEY || '').trim()
      : (process.env.PIXABAY_API_KEY || '').trim();
  if (envKey && !/^MY_|^YOUR_/i.test(envKey)) {
    return { apiKey: envKey, source: 'env' };
  }

  return { apiKey: null, source: 'none' };
}

export async function setSessionFootageApiKey(params: {
  sessionId?: string | null;
  provider: StockFootageProvider;
  apiKey: string;
  customFilePath?: string;
}): Promise<FootageCredentialsSummary> {
  const cleaned = (params.apiKey || '').trim();
  if (cleaned.length > 512) {
    throw new Error('API key exceeds maximum allowed length.');
  }
  return serializeVaultWrite(async () => {
    const ledger = await readSecretsLedger(params.customFilePath);
    const key = normalizeOwnerBucket(params.sessionId);
    const existing: StoredSessionSecrets = ledger[key] || { updatedAt: new Date().toISOString() };

    if (params.provider === 'pexels') {
      if (cleaned) {
        existing.pexelsApiKey = cleaned;
      } else {
        delete existing.pexelsApiKey;
      }
      delete existing.pexelsTest;
    } else {
      if (cleaned) {
        existing.pixabayApiKey = cleaned;
      } else {
        delete existing.pixabayApiKey;
      }
      delete existing.pixabayTest;
    }
    existing.updatedAt = new Date().toISOString();
    ledger[key] = existing;
    await writeSecretsLedger(ledger, params.customFilePath);
    return getFootageCredentialsSummary(params.sessionId, params.customFilePath);
  });
}

export async function recordFootageCredentialTestResult(params: {
  sessionId?: string | null;
  provider: StockFootageProvider;
  ok: boolean;
  message: string;
  customFilePath?: string;
}): Promise<FootageCredentialsSummary> {
  return serializeVaultWrite(async () => {
    const ledger = await readSecretsLedger(params.customFilePath);
    const key = normalizeOwnerBucket(params.sessionId);
    const existing: StoredSessionSecrets = ledger[key] || { updatedAt: new Date().toISOString() };
    const testInfo = {
      testedAt: new Date().toISOString(),
      ok: params.ok,
      message: params.message.slice(0, 240),
    };
    if (params.provider === 'pexels') existing.pexelsTest = testInfo;
    else existing.pixabayTest = testInfo;
    existing.updatedAt = new Date().toISOString();
    ledger[key] = existing;
    await writeSecretsLedger(ledger, params.customFilePath);
    return getFootageCredentialsSummary(params.sessionId, params.customFilePath);
  });
}

export async function getFootageCredentialsSummary(
  sessionId?: string | null,
  customFilePath?: string
): Promise<FootageCredentialsSummary> {
  const ledger = await readSecretsLedger(customFilePath);
  const bucket = ledger[normalizeOwnerBucket(sessionId)];

  const pexelsRes = await resolveFootageApiKey('pexels', sessionId, customFilePath);
  const pixabayRes = await resolveFootageApiKey('pixabay', sessionId, customFilePath);

  const pexels: FootageProviderCredentialStatus = {
    provider: 'pexels',
    configured: Boolean(pexelsRes.apiKey),
    source: pexelsRes.source,
    maskedKey: maskSecretKey(pexelsRes.apiKey),
    lastTestedAt: bucket?.pexelsTest?.testedAt || null,
    lastTestOk: bucket?.pexelsTest?.ok,
    lastTestMessage: bucket?.pexelsTest?.message,
  };

  const pixabay: FootageProviderCredentialStatus = {
    provider: 'pixabay',
    configured: Boolean(pixabayRes.apiKey),
    source: pixabayRes.source,
    maskedKey: maskSecretKey(pixabayRes.apiKey),
    lastTestedAt: bucket?.pixabayTest?.testedAt || null,
    lastTestOk: bucket?.pixabayTest?.ok,
    lastTestMessage: bucket?.pixabayTest?.message,
  };

  return { pexels, pixabay };
}
