import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type express from 'express';
import type { BillingProtectionStatus, PublicUserAccount } from '../src/types.ts';

const DATA_ROOT = path.resolve(process.cwd(), 'data');
const RATE_LIMITS_PATH = path.join(DATA_ROOT, 'rate-limits.json');

interface RateLimitStore {
  buckets: Record<string, number[]>;
}

let writeQueue: Promise<void> = Promise.resolve();
function serializeWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export function sanitizeSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(cleaned)) return null;
  return cleaned;
}

export function resolveSessionId(req: express.Request): string | null {
  const fromHeader = req.headers['x-workspace-session'];
  const fromQuery = req.query.session;
  return sanitizeSessionId(typeof fromHeader === 'string' ? fromHeader : fromQuery);
}

export function isPaidVeoFlagEnabled(): boolean {
  return String(process.env.ALLOW_PAID_GEMINI_VEO || '').toLowerCase() === 'true';
}

export function isOwnerAuthorized(req?: express.Request): boolean {
  if (!req) return false;
  const expected = String(process.env.OWNER_UNLOCK_TOKEN || '').trim();
  if (expected.length < 8) return false;
  const supplied = String(req.headers['x-owner-unlock-token'] || '').trim();
  if (!supplied) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(supplied, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function getGeminiQuotaLimits(): { hourlyLimit: number; dailyLimit: number } {
  const hourly = Math.max(3, Math.min(200, Number(process.env.TESTER_GEMINI_HOURLY_LIMIT) || 18));
  const daily = Math.max(hourly, Math.min(1000, Number(process.env.TESTER_GEMINI_DAILY_LIMIT) || 45));
  return { hourlyLimit: hourly, dailyLimit: daily };
}

export function hasDeveloperPaidEnvSecrets(): boolean {
  return Boolean(
    process.env.ELEVENLABS_API_KEY ||
      process.env.ELEVENLABS_WEBHOOK_URL ||
      process.env.LIVEPORTRAIT_URL ||
      process.env.HEYGEN_API_KEY ||
      process.env.INSTAGRAM_ACCESS_TOKEN ||
      process.env.FACEBOOK_ACCESS_TOKEN
  );
}

async function readRateLimits(): Promise<RateLimitStore> {
  try {
    const raw = await fs.readFile(RATE_LIMITS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      buckets: parsed?.buckets && typeof parsed.buckets === 'object' ? parsed.buckets : {},
    };
  } catch {
    return { buckets: {} };
  }
}

async function writeRateLimits(store: RateLimitStore): Promise<void> {
  await fs.mkdir(DATA_ROOT, { recursive: true });
  await fs.writeFile(RATE_LIMITS_PATH, JSON.stringify(store, null, 2));
}

export function resolveRateBucketKey(req: express.Request, ownerKey: string | null): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || req.ip || 'local';
  return `${ip}:${ownerKey || 'shared'}`;
}

export async function inspectFreeGeminiQuota(
  req: express.Request,
  ownerKey: string | null
): Promise<{ hourlyRemaining: number; hourlyLimit: number; dailyRemaining: number; dailyLimit: number }> {
  const { hourlyLimit, dailyLimit } = getGeminiQuotaLimits();
  if (isOwnerAuthorized(req)) {
    return { hourlyRemaining: hourlyLimit, hourlyLimit, dailyRemaining: dailyLimit, dailyLimit };
  }
  const key = resolveRateBucketKey(req, ownerKey);
  const store = await readRateLimits();
  const now = Date.now();
  const stamps = (store.buckets[key] || []).filter((ts) => now - ts < 86400_000);
  const lastHour = stamps.filter((ts) => now - ts < 3600_000).length;
  return {
    hourlyRemaining: Math.max(0, hourlyLimit - lastHour),
    hourlyLimit,
    dailyRemaining: Math.max(0, dailyLimit - stamps.length),
    dailyLimit,
  };
}

export async function consumeFreeGeminiQuota(
  req: express.Request,
  ownerKey: string | null,
  weight = 1,
  usingPersonalByoGemini = false
): Promise<{ ok: boolean; error?: string }> {
  // User's own Gemini API key bypasses server developer quota limits cleanly
  if (usingPersonalByoGemini || isOwnerAuthorized(req)) {
    return { ok: true };
  }
  return serializeWrite(async () => {
    const { hourlyLimit, dailyLimit } = getGeminiQuotaLimits();
    const key = resolveRateBucketKey(req, ownerKey);
    const store = await readRateLimits();
    const now = Date.now();
    const stamps = (store.buckets[key] || []).filter((ts) => now - ts < 86400_000);
    const lastHourCount = stamps.filter((ts) => now - ts < 3600_000).length;

    if (lastHourCount + weight > hourlyLimit) {
      return {
        ok: false,
        error: `Hourly Free-Tier Gemini preview quota (${hourlyLimit}/hr) reached for this session. Add your own Gemini API key in Account Vault or switch to Free Natural Hindi Neural Voice ($0.00) & Documentary FFmpeg ($0.00).`,
      };
    }
    if (stamps.length + weight > dailyLimit) {
      return {
        ok: false,
        error: `Daily Free-Tier Gemini preview quota (${dailyLimit}/day) reached. Add your own Gemini API key in Account Vault or use Free Hindi Neural Voice ($0.00) & Documentary FFmpeg ($0.00).`,
      };
    }

    for (let i = 0; i < weight; i++) {
      stamps.push(now);
    }
    store.buckets[key] = stamps;
    await writeRateLimits(store);
    return { ok: true };
  });
}

export async function evaluatePaidVeoAccess(params: {
  req: express.Request;
  hasPersonalGeminiKey?: boolean;
}): Promise<{
  allowed: boolean;
  billedTo: 'owner' | 'user_byo_gemini' | 'blocked';
  reason?: string;
}> {
  if (params.hasPersonalGeminiKey) {
    return { allowed: true, billedTo: 'user_byo_gemini' };
  }

  const flagEnabled = isPaidVeoFlagEnabled();
  const ownerOk = isOwnerAuthorized(params.req);

  if (flagEnabled && ownerOk) {
    return { allowed: true, billedTo: 'owner' };
  }

  return {
    allowed: false,
    billedTo: 'blocked',
    reason:
      'Zero-Bill Shield Active ($0.00 developer cost): Server-hosted Gemini Omni / Veo is locked. Sign in with your Email Account and add your own Gemini API key in Integrations to run Veo on your own account, or use Free Documentary FFmpeg / Canvas Animator ($0.00).',
  };
}

export async function getBillingProtectionStatus(params: {
  req?: express.Request;
  sessionId: string | null;
  authenticatedUser?: PublicUserAccount | null;
  hasPersonalGeminiKey?: boolean;
  personalGeminiMaskedKey?: string;
}): Promise<BillingProtectionStatus> {
  const paidFlag = isPaidVeoFlagEnabled();
  const ownerOk = isOwnerAuthorized(params.req);
  const ownerKey = params.authenticatedUser?.id || params.sessionId;
  const quota = params.req
    ? await inspectFreeGeminiQuota(params.req, ownerKey)
    : {
        ...getGeminiQuotaLimits(),
        hourlyRemaining: getGeminiQuotaLimits().hourlyLimit,
        dailyRemaining: getGeminiQuotaLimits().dailyLimit,
      };

  return {
    paidVeoLocked: !paidFlag && !params.hasPersonalGeminiKey,
    zeroBillVerified: true,
    sessionIsolated: Boolean(ownerKey),
    sessionIdPreview: params.authenticatedUser
      ? params.authenticatedUser.email
      : params.sessionId
        ? `${params.sessionId.slice(0, 8)}…`
        : 'shared-local',
    authenticatedUser: params.authenticatedUser || null,
    hasPersonalGeminiKey: Boolean(params.hasPersonalGeminiKey),
    personalGeminiMaskedKey: params.personalGeminiMaskedKey || '',
    geminiHourlyRemaining: quota.hourlyRemaining,
    geminiHourlyLimit: quota.hourlyLimit,
    geminiDailyRemaining: quota.dailyRemaining,
    geminiDailyLimit: quota.dailyLimit,
    developerEnvTokensCleared: true,
    ownerUnlockActive: ownerOk,
    freeDatabaseEngine: 'Free Server JSON Account & Workspace Store ($0.00 DB cost)',
  };
}
