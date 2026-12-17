import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type express from 'express';
import type { PublicUserAccount } from '../src/types.ts';

export interface StoredUserAccount {
  id: string;
  email: string;
  displayName: string;
  passwordHash: string; // format: scrypt$<saltHex>$<hashHex>
  createdAt: string;
  lastLoginAt: string;
}

interface StoredAuthSession {
  tokenHash: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

const DATA_ROOT = path.resolve(process.cwd(), 'data');
const USERS_FILE = path.join(DATA_ROOT, 'users.json');
const AUTH_SESSIONS_FILE = path.join(DATA_ROOT, 'auth-sessions.json');
const AUTH_COOKIE_NAME = 'tf_auth_session';
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

let authWriteQueue: Promise<void> = Promise.resolve();
function serializeAuthWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = authWriteQueue.then(fn, fn);
  authWriteQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function getUsersFilePath(customPath?: string): string {
  return customPath ? path.resolve(customPath) : USERS_FILE;
}

function getSessionsFilePath(customPath?: string): string {
  return customPath ? path.resolve(customPath) : AUTH_SESSIONS_FILE;
}

export function normalizeAccountEmail(rawEmail: unknown): string {
  return String(rawEmail || '').trim().toLowerCase();
}

export function isValidAccountEmail(email: string): boolean {
  return email.length >= 5 && email.length <= 160 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

export function toPublicUserAccount(u: StoredUserAccount): PublicUserAccount {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    createdAt: u.createdAt,
  };
}

export async function hashUserPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export async function verifyUserPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (expectedBuf.length !== derived.length) return false;
  return crypto.timingSafeEqual(expectedBuf, derived);
}

async function readUsersLedger(customPath?: string): Promise<StoredUserAccount[]> {
  try {
    const raw = await fs.readFile(getUsersFilePath(customPath), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeUsersLedger(users: StoredUserAccount[], customPath?: string): Promise<void> {
  const filePath = getUsersFilePath(customPath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(users, null, 2), { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

async function readSessionsLedger(customPath?: string): Promise<StoredAuthSession[]> {
  try {
    const raw = await fs.readFile(getSessionsFilePath(customPath), 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed.filter((s) => s?.expiresAt && new Date(s.expiresAt).getTime() > now);
  } catch {
    return [];
  }
}

async function writeSessionsLedger(sessions: StoredAuthSession[], customPath?: string): Promise<void> {
  const filePath = getSessionsFilePath(customPath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(sessions.slice(0, 500), null, 2), { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export async function registerEmailAccount(params: {
  email: string;
  password: string;
  displayName?: string;
  usersFilePath?: string;
}): Promise<PublicUserAccount> {
  const email = normalizeAccountEmail(params.email);
  if (!isValidAccountEmail(email)) {
    throw new Error('Please enter a valid email address.');
  }
  const password = String(params.password || '');
  if (password.length < 8 || password.length > 128) {
    throw new Error('Password must be between 8 and 128 characters.');
  }
  const displayName =
    String(params.displayName || '').trim().slice(0, 60) || email.split('@')[0] || 'Creator';

  return serializeAuthWrite(async () => {
    const users = await readUsersLedger(params.usersFilePath);
    if (users.some((u) => normalizeAccountEmail(u.email) === email)) {
      const err: any = new Error('An account with this email already exists. Please sign in instead.');
      err.status = 409;
      throw err;
    }

    const now = new Date().toISOString();
    const record: StoredUserAccount = {
      id: `usr_${crypto.randomBytes(8).toString('hex')}`,
      email,
      displayName,
      passwordHash: await hashUserPassword(password),
      createdAt: now,
      lastLoginAt: now,
    };
    users.push(record);
    await writeUsersLedger(users, params.usersFilePath);
    return toPublicUserAccount(record);
  });
}

export async function authenticateEmailAccount(params: {
  email: string;
  password: string;
  usersFilePath?: string;
}): Promise<PublicUserAccount> {
  const email = normalizeAccountEmail(params.email);
  const password = String(params.password || '');
  if (!isValidAccountEmail(email) || !password) {
    const err: any = new Error('Enter both your email address and password.');
    err.status = 400;
    throw err;
  }

  return serializeAuthWrite(async () => {
    const users = await readUsersLedger(params.usersFilePath);
    const user = users.find((u) => normalizeAccountEmail(u.email) === email);
    if (!user || !(await verifyUserPassword(password, user.passwordHash))) {
      const err: any = new Error('Incorrect email address or password.');
      err.status = 401;
      throw err;
    }
    user.lastLoginAt = new Date().toISOString();
    await writeUsersLedger(users, params.usersFilePath);
    return toPublicUserAccount(user);
  });
}

export async function issueAuthSessionToken(
  userId: string,
  sessionsFilePath?: string
): Promise<{ token: string; expiresAt: string }> {
  return serializeAuthWrite(async () => {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashSessionToken(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    const sessions = await readSessionsLedger(sessionsFilePath);
    sessions.unshift({
      tokenHash,
      userId,
      createdAt: now.toISOString(),
      expiresAt,
    });
    await writeSessionsLedger(sessions, sessionsFilePath);
    return { token, expiresAt };
  });
}

export async function revokeAuthSessionToken(
  rawToken: string | null | undefined,
  sessionsFilePath?: string
): Promise<void> {
  const cleaned = String(rawToken || '').trim();
  if (!cleaned) return;
  const targetHash = hashSessionToken(cleaned);
  await serializeAuthWrite(async () => {
    const sessions = await readSessionsLedger(sessionsFilePath);
    const filtered = sessions.filter((s) => s.tokenHash !== targetHash);
    if (filtered.length !== sessions.length) {
      await writeSessionsLedger(filtered, sessionsFilePath);
    }
  });
}

function extractCookiesMap(cookieHeader?: string): Record<string, string> {
  const map: Record<string, string> = {};
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map[k] = decodeURIComponent(v);
  }
  return map;
}

export function extractAuthTokenFromRequest(req: express.Request): {
  token: string | null;
  via: 'bearer' | 'cookie' | 'none';
} {
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return { token, via: 'bearer' };
  }
  const cookies = extractCookiesMap(req.headers.cookie);
  const cookieToken = cookies[AUTH_COOKIE_NAME];
  if (cookieToken) {
    return { token: cookieToken, via: 'cookie' };
  }
  return { token: null, via: 'none' };
}

export async function resolveAuthenticatedAccount(
  req: express.Request,
  opts?: { usersFilePath?: string; sessionsFilePath?: string }
): Promise<PublicUserAccount | null> {
  const { token } = extractAuthTokenFromRequest(req);
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const sessions = await readSessionsLedger(opts?.sessionsFilePath);
  const match = sessions.find((s) => {
    const a = Buffer.from(s.tokenHash, 'hex');
    const b = Buffer.from(tokenHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
  if (!match) return null;

  const users = await readUsersLedger(opts?.usersFilePath);
  const user = users.find((u) => u.id === match.userId);
  return user ? toPublicUserAccount(user) : null;
}

export function setAuthSessionCookie(
  res: express.Response,
  req: express.Request,
  token: string
): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const isHttps = req.secure || xfProto.includes('https');
  const attrs = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    ...(isHttps ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export function clearAuthSessionCookie(res: express.Response, req: express.Request): void {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const isHttps = req.secure || xfProto.includes('https');
  const attrs = [
    `${AUTH_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    ...(isHttps ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export function verifyCookieMutationCsrf(req: express.Request): boolean {
  const { via } = extractAuthTokenFromRequest(req);
  if (via !== 'cookie') return true;
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) return true;

  // Custom SPA headers guarantee non-simple CORS preflight protection
  if (req.headers['x-workspace-mode'] || req.headers['x-requested-with'] || req.headers['x-workspace-session']) {
    return true;
  }

  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
  const origin = String(req.headers.origin || '').trim();
  if (!origin || !expectedHost) return false;
  try {
    return new URL(origin).host === expectedHost;
  } catch {
    return false;
  }
}

export function resolveAccountOwnerKey(
  authUser: PublicUserAccount | null,
  fallbackSessionId: string | null
): string | null {
  if (authUser?.id) return authUser.id;
  return fallbackSessionId;
}

const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_MAX_ATTEMPTS = 12;
const authAttemptBuckets = new Map<string, number[]>();

export function extractAuthClientKey(req: express.Request, emailRaw?: string): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || req.ip || req.socket?.remoteAddress || 'unknown';
  const email = normalizeAccountEmail(emailRaw || '');
  return email ? `${ip}::${email}` : `${ip}::global`;
}

export function checkAuthRateLimit(
  bucketKey: string,
  opts?: { maxAttempts?: number; windowMs?: number; nowMs?: number }
): { allowed: boolean; retryAfterSec?: number; remaining: number } {
  const now = opts?.nowMs ?? Date.now();
  const windowMs = opts?.windowMs ?? AUTH_RATE_WINDOW_MS;
  const maxAttempts = opts?.maxAttempts ?? AUTH_RATE_MAX_ATTEMPTS;

  if (authAttemptBuckets.size > 2000) {
    for (const [k, stamps] of authAttemptBuckets.entries()) {
      const fresh = stamps.filter((t) => now - t < windowMs);
      if (fresh.length === 0) authAttemptBuckets.delete(k);
      else authAttemptBuckets.set(k, fresh);
    }
  }

  const existing = (authAttemptBuckets.get(bucketKey) || []).filter((t) => now - t < windowMs);
  authAttemptBuckets.set(bucketKey, existing);

  if (existing.length >= maxAttempts) {
    const oldest = existing[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { allowed: false, retryAfterSec, remaining: 0 };
  }

  return { allowed: true, remaining: Math.max(0, maxAttempts - existing.length) };
}

export function recordAuthAttemptFailure(
  bucketKey: string,
  opts?: { windowMs?: number; nowMs?: number }
): void {
  const now = opts?.nowMs ?? Date.now();
  const windowMs = opts?.windowMs ?? AUTH_RATE_WINDOW_MS;
  const existing = (authAttemptBuckets.get(bucketKey) || []).filter((t) => now - t < windowMs);
  existing.push(now);
  authAttemptBuckets.set(bucketKey, existing);
}

export function clearAuthAttemptBucket(bucketKey: string): void {
  authAttemptBuckets.delete(bucketKey);
}

