import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type {
  VideoRenderJob,
  WorkspaceState,
  YouTubeConnectionSummary,
  YouTubePublishSession,
  YouTubeVisibility,
} from '../src/types.ts';
import { decryptSecretSafe, encryptSecretValue } from './cryptoVault.ts';
import { validateSafeOutboundUrl } from './networkGuard.ts';

export const YOUTUBE_SCOPE_READONLY = 'https://www.googleapis.com/auth/youtube.readonly';
export const YOUTUBE_SCOPE_UPLOAD = 'https://www.googleapis.com/auth/youtube.upload';

export const YOUTUBE_DAILY_FREE_QUOTA_LIMIT = 10_000;
export const YOUTUBE_COST_CHANNELS_LIST = 1;
export const YOUTUBE_COST_VIDEOS_INSERT = 1_600;
export const YOUTUBE_COST_THUMBNAILS_SET = 50;

// Google Resumable Upload requires chunks to be multiples of 256 KiB (262,144 bytes)
export const YOUTUBE_UPLOAD_CHUNK_BYTES = 1024 * 1024; // 1 MiB

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const defaultGoogleFetch: FetchLike = async (url, init = {}) => {
  const parsed = await validateSafeOutboundUrl(url, { requireHttps: true });
  const host = parsed.hostname.toLowerCase();
  const isGoogleHost =
    host === 'googleapis.com' ||
    host.endsWith('.googleapis.com') ||
    host === 'accounts.google.com' ||
    host === 'oauth2.googleapis.com';
  if (!isGoogleHost) {
    throw new Error(`Blocked non-Google outbound endpoint for YouTube operation: ${host}`);
  }
  return fetch(parsed.toString(), {
    ...init,
    redirect: 'manual',
    signal: init.signal || AbortSignal.timeout(45_000),
  });
};

export const YOUTUBE_CATEGORIES: Array<{ id: string; name: string }> = [
  { id: '22', name: 'People & Blogs' },
  { id: '28', name: 'Science & Technology' },
  { id: '27', name: 'Education' },
  { id: '24', name: 'Entertainment' },
  { id: '23', name: 'Comedy' },
  { id: '26', name: 'Howto & Style' },
  { id: '1', name: 'Film & Animation' },
  { id: '25', name: 'News & Politics' },
  { id: '10', name: 'Music' },
  { id: '20', name: 'Gaming' },
  { id: '17', name: 'Sports' },
];

export class YouTubeApiError extends Error {
  statusCode: number;
  code:
    | 'TOKEN_EXPIRED'
    | 'PERMISSION_REVOKED'
    | 'QUOTA_EXCEEDED'
    | 'NO_CHANNEL'
    | 'QC_REQUIRED'
    | 'INVALID_INPUT'
    | 'UPLOAD_FAILED';

  constructor(
    message: string,
    statusCode = 400,
    code:
      | 'TOKEN_EXPIRED'
      | 'PERMISSION_REVOKED'
      | 'QUOTA_EXCEEDED'
      | 'NO_CHANNEL'
      | 'QC_REQUIRED'
      | 'INVALID_INPUT'
      | 'UPLOAD_FAILED' = 'UPLOAD_FAILED'
  ) {
    super(message);
    this.name = 'YouTubeApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function getUtcDateKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function normalizeYouTubeQuota(state: WorkspaceState): {
  dateUtc: string;
  units: number;
  limit: number;
  remaining: number;
  uploadsRemainingApprox: number;
} {
  const today = getUtcDateKey();
  const current = state.youtubeQuotaDailyUsed;
  const units = current && current.dateUtc === today ? Math.max(0, Number(current.units) || 0) : 0;
  state.youtubeQuotaDailyUsed = { dateUtc: today, units };
  const remaining = Math.max(0, YOUTUBE_DAILY_FREE_QUOTA_LIMIT - units);
  return {
    dateUtc: today,
    units,
    limit: YOUTUBE_DAILY_FREE_QUOTA_LIMIT,
    remaining,
    uploadsRemainingApprox: Math.floor(remaining / YOUTUBE_COST_VIDEOS_INSERT),
  };
}

export function recordYouTubeQuotaUsage(
  state: WorkspaceState,
  addedUnits: number
): {
  dateUtc: string;
  units: number;
  limit: number;
  remaining: number;
  uploadsRemainingApprox: number;
} {
  const q = normalizeYouTubeQuota(state);
  const nextUnits = q.units + Math.max(0, Math.round(addedUnits));
  state.youtubeQuotaDailyUsed = { dateUtc: q.dateUtc, units: nextUnits };
  const remaining = Math.max(0, YOUTUBE_DAILY_FREE_QUOTA_LIMIT - nextUnits);
  return {
    dateUtc: q.dateUtc,
    units: nextUnits,
    limit: YOUTUBE_DAILY_FREE_QUOTA_LIMIT,
    remaining,
    uploadsRemainingApprox: Math.floor(remaining / YOUTUBE_COST_VIDEOS_INSERT),
  };
}

export function ensureYouTubeQuotaAvailable(
  state: WorkspaceState,
  requiredUnits: number
): { ok: true } | { ok: false; error: string } {
  const q = normalizeYouTubeQuota(state);
  if (q.units + requiredUnits > YOUTUBE_DAILY_FREE_QUOTA_LIMIT) {
    return {
      ok: false,
      error: `Free daily YouTube Data API v3 quota (${q.units}/${YOUTUBE_DAILY_FREE_QUOTA_LIMIT} units used today) is insufficient for this ${requiredUnits}-unit operation. Quota resets daily at midnight Pacific/UTC without any paid charges.`,
    };
  }
  return { ok: true };
}

function classifyGoogleErrorResponse(status: number, bodyText: string): YouTubeApiError {
  let reason = '';
  let message = bodyText.slice(0, 240);
  try {
    const parsed = JSON.parse(bodyText);
    const errObj = parsed?.error;
    if (errObj) {
      message = errObj.message || message;
      reason = errObj.errors?.[0]?.reason || '';
    }
  } catch {
    // non-json error body
  }

  if (
    reason === 'quotaExceeded' ||
    reason === 'dailyLimitExceeded' ||
    reason === 'uploadLimitExceeded' ||
    /quota/i.test(message)
  ) {
    return new YouTubeApiError(
      `YouTube API free daily quota exhausted or upload limit reached (${reason || status}). Wait until Google resets your free quota rather than purchasing paid quota. Details: ${message}`,
      429,
      'QUOTA_EXCEEDED'
    );
  }
  if (status === 401 || /invalid_token|unauthorized|credentials/i.test(message)) {
    return new YouTubeApiError(
      'YouTube Google OAuth session expired or was revoked. Click Connect YouTube to re-authorize.',
      401,
      'TOKEN_EXPIRED'
    );
  }
  if (status === 403 || reason === 'insufficientPermissions' || reason === 'forbidden') {
    return new YouTubeApiError(
      `YouTube API permission denied (${reason || '403'}): ${message || 'Ensure YouTube Data API v3 is enabled and required permission scope was approved.'}`,
      403,
      'PERMISSION_REVOKED'
    );
  }
  return new YouTubeApiError(
    `YouTube API error (HTTP ${status}): ${message || 'Request failed.'}`,
    status >= 400 && status < 600 ? status : 502,
    'UPLOAD_FAILED'
  );
}

export async function verifyYouTubeChannelFromAccessToken(
  accessToken: string,
  fetchFn: FetchLike = defaultGoogleFetch
): Promise<{
  channelId: string;
  channelTitle: string;
  channelHandle?: string;
  thumbnailUrl?: string;
}> {
  const token = (accessToken || '').trim();
  if (!token || token.length < 16) {
    throw new YouTubeApiError('Missing or invalid Google OAuth access token.', 401, 'TOKEN_EXPIRED');
  }

  const resp = await fetchFn(
    'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    }
  );

  const text = await resp.text().catch(() => '');
  if (!resp.ok) {
    throw classifyGoogleErrorResponse(resp.status, text);
  }

  let data: any = {};
  try {
    data = JSON.parse(text);
  } catch {
    throw new YouTubeApiError('Invalid JSON received from YouTube channels API.', 502, 'UPLOAD_FAILED');
  }

  const item = Array.isArray(data?.items) ? data.items[0] : null;
  if (!item?.id) {
    throw new YouTubeApiError(
      'No YouTube channel found on this Google account. Create or switch to a Google account with an active YouTube channel, then try again.',
      404,
      'NO_CHANNEL'
    );
  }

  const snippet = item.snippet || {};
  const thumb =
    snippet.thumbnails?.medium?.url ||
    snippet.thumbnails?.default?.url ||
    snippet.thumbnails?.high?.url ||
    undefined;

  return {
    channelId: String(item.id),
    channelTitle: String(snippet.title || 'YouTube Channel').slice(0, 120),
    channelHandle: typeof snippet.customUrl === 'string' ? snippet.customUrl : undefined,
    thumbnailUrl: typeof thumb === 'string' ? thumb : undefined,
  };
}

export function getBackendOAuthConfig(): {
  enabled: boolean;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
} {
  const clientId = (process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  const redirectUri = appUrl ? `${appUrl}/api/integrations/youtube/oauth/callback` : '';
  return {
    enabled: Boolean(clientId && clientSecret && redirectUri && !/^MY_|^YOUR_/i.test(appUrl)),
    clientId,
    clientSecret,
    redirectUri,
  };
}

export async function exchangeBackendOAuthCode(
  code: string,
  fetchFn: FetchLike = defaultGoogleFetch
): Promise<{ accessToken: string; refreshToken?: string; scopes: string[] }> {
  const cfg = getBackendOAuthConfig();
  if (!cfg.enabled) {
    throw new YouTubeApiError('Backend Google OAuth client credentials are not configured.', 400, 'INVALID_INPUT');
  }
  const params = new URLSearchParams({
    code,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    redirect_uri: cfg.redirectUri,
    grant_type: 'authorization_code',
  });
  const resp = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const text = await resp.text().catch(() => '');
  if (!resp.ok) {
    throw classifyGoogleErrorResponse(resp.status, text);
  }
  const parsed: any = JSON.parse(text);
  const accessToken = String(parsed.access_token || '').trim();
  if (!accessToken) {
    throw new YouTubeApiError('Google OAuth token response did not contain an access token.', 502, 'UPLOAD_FAILED');
  }
  const refreshToken = typeof parsed.refresh_token === 'string' ? parsed.refresh_token.trim() : undefined;
  const scopes = typeof parsed.scope === 'string' ? parsed.scope.split(/\s+/).filter(Boolean) : [YOUTUBE_SCOPE_READONLY];
  return { accessToken, refreshToken, scopes };
}

export async function refreshBackendYouTubeAccessToken(
  connection: YouTubeConnectionSummary,
  fetchFn: FetchLike = defaultGoogleFetch
): Promise<string | null> {
  if (!connection.encryptedRefreshToken) return null;
  const cfg = getBackendOAuthConfig();
  if (!cfg.enabled) return null;
  const refreshToken = await decryptSecretSafe(connection.encryptedRefreshToken);
  if (!refreshToken) return null;

  const params = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const resp = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const text = await resp.text().catch(() => '');
  if (!resp.ok) {
    throw classifyGoogleErrorResponse(resp.status, text);
  }
  const parsed: any = JSON.parse(text);
  return typeof parsed.access_token === 'string' && parsed.access_token.trim()
    ? parsed.access_token.trim()
    : null;
}

export async function revokeGoogleOAuthTokenBestEffort(
  token: string | null | undefined,
  fetchFn: FetchLike = defaultGoogleFetch
): Promise<void> {
  const clean = (token || '').trim();
  if (!clean) return;
  try {
    await fetchFn(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(clean)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
  } catch {
    // Best-effort revocation; local wipe still removes tokens cleanly
  }
}

export async function encryptYouTubeRefreshToken(rawToken?: string): Promise<string | undefined> {
  const clean = (rawToken || '').trim();
  if (!clean) return undefined;
  return encryptSecretValue(clean);
}

export interface ValidatedYouTubePublishRequest {
  video: VideoRenderJob;
  videoDiskPath: string;
  totalBytes: number;
  connection: YouTubeConnectionSummary;
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  visibility: YouTubeVisibility;
  madeForKids: boolean;
  publishAt?: string;
  thumbnailUrl?: string;
  thumbnailDiskPath?: string;
  idempotencyKey: string;
}

export async function validateYouTubePublishInput(params: {
  state: WorkspaceState;
  body: Record<string, any>;
  resolveVideoDiskPath: (videoUrl?: string) => string | null;
  resolveCoverDiskPath: (thumbUrl?: string) => string | null;
}): Promise<ValidatedYouTubePublishRequest> {
  const { state, body, resolveVideoDiskPath, resolveCoverDiskPath } = params;

  if (body.explicitUserConfirmation !== true) {
    throw new YouTubeApiError(
      'Explicit confirmation is required before publishing to YouTube. Review your metadata and confirm publishing.',
      400,
      'INVALID_INPUT'
    );
  }

  const videoId = String(body.videoId || '').trim();
  const video = state.videos.find((v) => v.id === videoId);
  if (!video) {
    throw new YouTubeApiError('Selected video was not found in your library.', 404, 'INVALID_INPUT');
  }

  // MANDATORY QC GATE
  if (video.status !== 'completed' || !video.qualityValidation?.passed) {
    throw new YouTubeApiError(
      'YouTube upload blocked: Only videos that have passed REALM Quality Validation (QC PASS) can be published to YouTube.',
      400,
      'QC_REQUIRED'
    );
  }

  const videoDiskPath = resolveVideoDiskPath(video.videoUrl);
  if (!videoDiskPath) {
    throw new YouTubeApiError('Video MP4 asset path is not available on server storage.', 400, 'INVALID_INPUT');
  }

  let statSize = 0;
  try {
    const st = await fs.stat(videoDiskPath);
    statSize = st.size;
  } catch {
    throw new YouTubeApiError('Rendered MP4 file could not be read on disk.', 404, 'INVALID_INPUT');
  }
  if (statSize <= 0) {
    throw new YouTubeApiError('Rendered MP4 file is empty and cannot be uploaded.', 400, 'INVALID_INPUT');
  }

  const connections = state.youtubeConnections || [];
  const requestedChannelId = String(body.channelId || '').trim();
  const connection =
    (requestedChannelId
      ? connections.find((c) => c.channelId === requestedChannelId || c.id === requestedChannelId)
      : connections.find((c) => c.status === 'connected')) || null;
  if (!connection) {
    throw new YouTubeApiError(
      'No connected YouTube channel selected. Open Integrations -> YouTube and connect your channel first.',
      400,
      'NO_CHANNEL'
    );
  }
  if (connection.status === 'revoked' || connection.status === 'disconnected') {
    throw new YouTubeApiError(
      `YouTube channel "${connection.channelTitle}" is ${connection.status}. Reconnect your Google account first.`,
      401,
      'PERMISSION_REVOKED'
    );
  }

  const rawTitle = String(body.title ?? video.title ?? '').trim();
  if (!rawTitle) {
    throw new YouTubeApiError('Video title is required before publishing to YouTube.', 400, 'INVALID_INPUT');
  }
  const title = rawTitle.slice(0, 100);
  const description = String(body.description ?? '').trim().slice(0, 5000);
  const tagsRaw = Array.isArray(body.tags)
    ? body.tags
    : String(body.tags || '')
        .split(',')
        .map((t) => t.trim());
  const tags = tagsRaw
    .map((t) => String(t || '').trim().replace(/^#/, '').slice(0, 60))
    .filter(Boolean)
    .slice(0, 30);

  const validCategoryIds = new Set(YOUTUBE_CATEGORIES.map((c) => c.id));
  const categoryId = validCategoryIds.has(String(body.categoryId || ''))
    ? String(body.categoryId)
    : '22';

  // Visibility ALWAYS defaults to 'private' for safety
  const rawVis = String(body.visibility || 'private').trim().toLowerCase();
  const visibility: YouTubeVisibility =
    rawVis === 'public' || rawVis === 'unlisted' || rawVis === 'private' ? rawVis : 'private';

  const madeForKids = Boolean(body.madeForKids);

  let publishAt: string | undefined;
  if (typeof body.publishAt === 'string' && body.publishAt.trim()) {
    const parsedDate = new Date(body.publishAt.trim());
    if (Number.isNaN(parsedDate.getTime())) {
      throw new YouTubeApiError('Scheduled publishAt timestamp is invalid.', 400, 'INVALID_INPUT');
    }
    if (visibility !== 'private') {
      throw new YouTubeApiError(
        'YouTube scheduled publishing requires visibility to remain Private until the scheduled publish time.',
        400,
        'INVALID_INPUT'
      );
    }
    publishAt = parsedDate.toISOString();
  }

  const thumbUrlCandidate =
    typeof body.thumbnailUrl === 'string' && body.thumbnailUrl.trim()
      ? body.thumbnailUrl.trim()
      : video.thumbnailUrl;
  const thumbnailDiskPath = thumbUrlCandidate ? resolveCoverDiskPath(thumbUrlCandidate) || undefined : undefined;

  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && /^[a-zA-Z0-9._-]{8,80}$/.test(body.idempotencyKey.trim())
      ? body.idempotencyKey.trim()
      : `yt_${crypto.randomUUID().slice(0, 16)}`;

  return {
    video,
    videoDiskPath,
    totalBytes: statSize,
    connection,
    title,
    description,
    tags,
    categoryId,
    visibility,
    madeForKids,
    publishAt,
    thumbnailUrl: thumbUrlCandidate,
    thumbnailDiskPath,
    idempotencyKey,
  };
}

function parseUploadedRangeEnd(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = /bytes=0-(\d+)/i.exec(rangeHeader.trim());
  if (!match) return null;
  const endByte = Number(match[1]);
  return Number.isFinite(endByte) && endByte >= 0 ? endByte + 1 : null;
}

export async function checkResumableSessionOffset(params: {
  resumableUploadUri: string;
  totalBytes: number;
  accessToken: string;
  fetchFn?: FetchLike;
}): Promise<
  | { state: 'completed'; youtubeVideoId: string }
  | { state: 'incomplete'; bytesUploaded: number }
  | { state: 'expired' }
> {
  const fetchFn = params.fetchFn || defaultGoogleFetch;
  const resp = await fetchFn(params.resumableUploadUri, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Length': '0',
      'Content-Range': `bytes */${params.totalBytes}`,
    },
  });

  if (resp.status === 200 || resp.status === 201) {
    const json: any = await resp.json().catch(() => ({}));
    if (json?.id) {
      return { state: 'completed', youtubeVideoId: String(json.id) };
    }
  }
  if (resp.status === 308) {
    const uploaded = parseUploadedRangeEnd(resp.headers.get('range')) ?? 0;
    return { state: 'incomplete', bytesUploaded: Math.min(uploaded, params.totalBytes) };
  }
  if (resp.status === 404 || resp.status === 410) {
    return { state: 'expired' };
  }
  const errText = await resp.text().catch(() => '');
  throw classifyGoogleErrorResponse(resp.status, errText);
}

export async function initiateYouTubeResumableSession(params: {
  session: YouTubePublishSession;
  accessToken: string;
  fetchFn?: FetchLike;
}): Promise<string> {
  const fetchFn = params.fetchFn || defaultGoogleFetch;
  const { session, accessToken } = params;

  const metadata: Record<string, any> = {
    snippet: {
      title: session.title,
      description: session.description,
      tags: session.tags,
      categoryId: session.categoryId || '22',
    },
    status: {
      privacyStatus: session.visibility || 'private',
      selfDeclaredMadeForKids: Boolean(session.madeForKids),
      ...(session.visibility === 'private' && session.publishAt ? { publishAt: session.publishAt } : {}),
    },
  };

  const resp = await fetchFn(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(session.totalBytes),
        'X-Upload-Content-Type': 'video/mp4',
      },
      body: JSON.stringify(metadata),
    }
  );

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw classifyGoogleErrorResponse(resp.status, text);
  }

  const location = (resp.headers.get('location') || '').trim();
  if (!location || !/^https:\/\//i.test(location)) {
    throw new YouTubeApiError(
      'YouTube API did not return a valid resumable upload session URI.',
      502,
      'UPLOAD_FAILED'
    );
  }
  return location;
}

export async function uploadThumbnailToYouTube(params: {
  youtubeVideoId: string;
  thumbnailDiskPath: string;
  accessToken: string;
  fetchFn?: FetchLike;
}): Promise<{ ok: boolean; warning?: string }> {
  const fetchFn = params.fetchFn || defaultGoogleFetch;
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(params.thumbnailDiskPath);
  } catch {
    return { ok: false, warning: 'Thumbnail file missing on disk; video published without custom thumbnail.' };
  }
  if (!bytes.length) {
    return { ok: false, warning: 'Thumbnail file empty; video published without custom thumbnail.' };
  }

  const mimeType = /\.png$/i.test(params.thumbnailDiskPath) ? 'image/png' : 'image/jpeg';
  const url = `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(
    params.youtubeVideoId
  )}&uploadType=media`;

  const resp = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Type': mimeType,
      'Content-Length': String(bytes.length),
    },
    body: new Uint8Array(bytes),
  });

  if (resp.ok) {
    return { ok: true };
  }

  const text = await resp.text().catch(() => '');
  if (resp.status === 403) {
    return {
      ok: false,
      warning:
        'Video uploaded successfully, but YouTube skipped setting a custom thumbnail (channel may require YouTube phone verification for custom thumbnails).',
    };
  }
  return {
    ok: false,
    warning: `Video uploaded successfully, but thumbnail upload returned HTTP ${resp.status}: ${text.slice(0, 120)}`,
  };
}

export async function executeYouTubeResumableUpload(params: {
  session: YouTubePublishSession;
  videoDiskPath: string;
  thumbnailDiskPath?: string;
  accessToken: string;
  chunkSizeBytes?: number;
  fetchFn?: FetchLike;
  onProgress?: (updated: YouTubePublishSession) => void | Promise<void>;
  onQuotaUnits?: (units: number) => void | Promise<void>;
}): Promise<{
  session: YouTubePublishSession;
  thumbnailWarning?: string;
}> {
  const fetchFn = params.fetchFn || defaultGoogleFetch;
  const chunkSize = Math.max(256 * 1024, params.chunkSizeBytes || YOUTUBE_UPLOAD_CHUNK_BYTES);
  const session = params.session;

  const emitProgress = async () => {
    session.updatedAt = new Date().toISOString();
    if (params.onProgress) {
      await params.onProgress({ ...session });
    }
  };

  // Duplicate upload guard #1: never re-upload if a verified video ID already exists
  if (session.youtubeVideoId) {
    session.status = 'published';
    session.progressPct = 100;
    session.bytesUploaded = session.totalBytes;
    session.youtubeWatchUrl = session.youtubeWatchUrl || `https://youtu.be/${session.youtubeVideoId}`;
    await emitProgress();
    return { session };
  }

  let offset = 0;

  // Duplicate upload guard #2: reconcile any existing resumable upload URI before starting a new one
  if (session.resumableUploadUri) {
    session.status = 'reconciling';
    await emitProgress();

    const recon = await checkResumableSessionOffset({
      resumableUploadUri: session.resumableUploadUri,
      totalBytes: session.totalBytes,
      accessToken: params.accessToken,
      fetchFn,
    });

    if (recon.state === 'completed') {
      session.youtubeVideoId = recon.youtubeVideoId;
      session.youtubeWatchUrl = `https://youtu.be/${recon.youtubeVideoId}`;
      session.bytesUploaded = session.totalBytes;
      session.progressPct = 100;
      session.status = 'published';
      session.publishedAt = session.publishedAt || new Date().toISOString();
      session.error = undefined;
      await emitProgress();
      return { session };
    }
    if (recon.state === 'incomplete') {
      offset = recon.bytesUploaded;
      session.bytesUploaded = offset;
      session.progressPct = Math.min(99, Math.round((offset / session.totalBytes) * 100));
    } else {
      session.resumableUploadUri = undefined;
      offset = 0;
    }
  }

  if (!session.resumableUploadUri) {
    session.resumableUploadUri = await initiateYouTubeResumableSession({
      session,
      accessToken: params.accessToken,
      fetchFn,
    });
    if (params.onQuotaUnits) {
      await params.onQuotaUnits(YOUTUBE_COST_VIDEOS_INSERT);
    }
    session.quotaUnitsEstimated = (session.quotaUnitsEstimated || 0) + YOUTUBE_COST_VIDEOS_INSERT;
  }

  session.status = 'uploading';
  await emitProgress();

  const fileHandle = await fs.open(params.videoDiskPath, 'r');
  try {
    while (offset < session.totalBytes) {
      const remaining = session.totalBytes - offset;
      const toRead = Math.min(chunkSize, remaining);
      const buffer = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fileHandle.read(buffer, 0, toRead, offset);
      if (bytesRead <= 0) {
        throw new YouTubeApiError('Unexpected EOF while reading MP4 file for upload.', 500, 'UPLOAD_FAILED');
      }
      const slice = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
      const rangeEnd = offset + bytesRead - 1;

      const resp = await fetchFn(session.resumableUploadUri, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'video/mp4',
          'Content-Length': String(bytesRead),
          'Content-Range': `bytes ${offset}-${rangeEnd}/${session.totalBytes}`,
        },
        body: new Uint8Array(slice),
      });

      if (resp.status === 200 || resp.status === 201) {
        const json: any = await resp.json().catch(() => ({}));
        if (!json?.id) {
          throw new YouTubeApiError(
            'YouTube upload completed HTTP 200 without returning a video ID.',
            502,
            'UPLOAD_FAILED'
          );
        }
        session.youtubeVideoId = String(json.id);
        session.youtubeWatchUrl = `https://youtu.be/${session.youtubeVideoId}`;
        session.bytesUploaded = session.totalBytes;
        session.progressPct = 100;
        session.status = 'published';
        session.publishedAt = new Date().toISOString();
        session.error = undefined;

        let thumbnailWarning: string | undefined;
        if (params.thumbnailDiskPath) {
          const thumbRes = await uploadThumbnailToYouTube({
            youtubeVideoId: session.youtubeVideoId,
            thumbnailDiskPath: params.thumbnailDiskPath,
            accessToken: params.accessToken,
            fetchFn,
          });
          if (thumbRes.ok) {
            if (params.onQuotaUnits) {
              await params.onQuotaUnits(YOUTUBE_COST_THUMBNAILS_SET);
            }
            session.quotaUnitsEstimated += YOUTUBE_COST_THUMBNAILS_SET;
          } else if (thumbRes.warning) {
            thumbnailWarning = thumbRes.warning;
          }
        }

        await emitProgress();
        return { session, thumbnailWarning };
      }

      if (resp.status === 308) {
        const confirmedOffset = parseUploadedRangeEnd(resp.headers.get('range'));
        offset = confirmedOffset !== null ? confirmedOffset : offset + bytesRead;
        session.bytesUploaded = Math.min(offset, session.totalBytes);
        session.progressPct = Math.min(99, Math.round((session.bytesUploaded / session.totalBytes) * 100));
        await emitProgress();
        continue;
      }

      const errText = await resp.text().catch(() => '');
      throw classifyGoogleErrorResponse(resp.status, errText);
    }
  } finally {
    await fileHandle.close();
  }

  throw new YouTubeApiError(
    'Upload finished streaming bytes without receiving YouTube video confirmation. Use Retry Safely to reconcile.',
    502,
    'UPLOAD_FAILED'
  );
}

export function getYouTubeSetupGuide(): {
  freeQuotaDailyLimit: number;
  uploadUnitCost: number;
  thumbnailUnitCost: number;
  channelCheckUnitCost: number;
  steps: Array<{ title: string; detail: string }>;
} {
  return {
    freeQuotaDailyLimit: YOUTUBE_DAILY_FREE_QUOTA_LIMIT,
    uploadUnitCost: YOUTUBE_COST_VIDEOS_INSERT,
    thumbnailUnitCost: YOUTUBE_COST_THUMBNAILS_SET,
    channelCheckUnitCost: YOUTUBE_COST_CHANNELS_LIST,
    steps: [
      {
        title: '1. Enable YouTube Data API v3 (Free Tier)',
        detail:
          'In Google Cloud Console (APIs & Services -> Library), confirm "YouTube Data API v3" is Enabled on your project. Google includes 10,000 free quota units per day (~6 direct uploads/day at 1,600 units each) with $0.00 billing.',
      },
      {
        title: '2. OAuth Consent Screen & Test Users',
        detail:
          'While your OAuth app is in Testing mode, add your Google account email under Google Auth Platform -> Audience -> Test users so Google Sign-In approves your channel immediately.',
      },
      {
        title: '3. Connect & Upload Safely',
        detail:
          'Click "Connect YouTube" using one-click Google Sign-In (starts with read-only scope). Upload permission is requested only when you confirm publishing a QC PASS video.',
      },
    ],
  };
}
