import type {
  AccountVaultSummary,
  PersonalGeminiCredentialStatus,
  PublicUserAccount,
  WorkspaceMode,
  WorkspaceState,
  YouTubeConnectionSummary,
  YouTubePublishSession,
  YouTubeVisibility,
} from '../types';

const SESSION_STORAGE_KEY = 'twinforge_tester_session_id';
const OWNER_TOKEN_STORAGE_KEY = 'twinforge_owner_unlock_token';

// Strictly in-memory bearer fallback alongside HttpOnly auth cookie (never written to web storage)
let inMemoryAuthBearerToken = '';

export function getAuthBearerToken(): string {
  return inMemoryAuthBearerToken;
}

export function setAuthBearerToken(token: string | null | undefined): void {
  inMemoryAuthBearerToken = typeof token === 'string' ? token.trim() : '';
}

export function getTesterSessionId(): string {
  if (typeof window === 'undefined') return 'server_local';
  try {
    let existing = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!existing || !/^[a-zA-Z0-9_-]{8,64}$/.test(existing)) {
      const rand =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
          : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
      existing = `sess_${rand}`;
      window.localStorage.setItem(SESSION_STORAGE_KEY, existing);
    }
    return existing;
  } catch {
    return 'sess_browser_tmp';
  }
}

export function getOwnerUnlockToken(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.sessionStorage.getItem(OWNER_TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setOwnerUnlockToken(token: string): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = token.trim();
    if (clean) {
      window.sessionStorage.setItem(OWNER_TOKEN_STORAGE_KEY, clean);
    } else {
      window.sessionStorage.removeItem(OWNER_TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export async function apiRequest<T = WorkspaceState>(
  url: string,
  mode: WorkspaceMode,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('x-workspace-mode', mode);
  headers.set('x-workspace-session', getTesterSessionId());
  if (inMemoryAuthBearerToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemoryAuthBearerToken}`);
  }
  const ownerToken = getOwnerUnlockToken();
  if (ownerToken) {
    headers.set('x-owner-unlock-token', ownerToken);
  }
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...options,
    credentials: 'include',
    headers,
  });

  const contentType = res.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');
  const data = isJson ? await res.json() : await res.text();

  if (!res.ok) {
    const msg = typeof data === 'object' && data?.error ? data.error : `Request failed (${res.status})`;
    const err: any = new Error(msg);
    err.status = res.status;
    err.payload = data;
    throw err;
  }

  if (url.startsWith('/api/') && !isJson) {
    throw new Error('Studio API is temporarily reloading. Please try again in a moment.');
  }

  return data as T;
}

export async function getAuthMe(mode: WorkspaceMode): Promise<{
  authenticated: boolean;
  user: PublicUserAccount | null;
}> {
  return apiRequest<{
    authenticated: boolean;
    user: PublicUserAccount | null;
  }>('/api/auth/me', mode);
}

export async function registerAccount(
  mode: WorkspaceMode,
  payload: { email: string; password: string; displayName?: string }
): Promise<{ user: PublicUserAccount; token: string; workspace: WorkspaceState }> {
  const data = await apiRequest<{ user: PublicUserAccount; token: string; workspace: WorkspaceState }>(
    '/api/auth/register',
    mode,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  setAuthBearerToken(data.token);
  return data;
}

export async function loginAccount(
  mode: WorkspaceMode,
  payload: { email: string; password: string }
): Promise<{ user: PublicUserAccount; token: string; workspace: WorkspaceState }> {
  const data = await apiRequest<{ user: PublicUserAccount; token: string; workspace: WorkspaceState }>(
    '/api/auth/login',
    mode,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  setAuthBearerToken(data.token);
  return data;
}

export async function logoutAccount(
  mode: WorkspaceMode
): Promise<{ ok: boolean; workspace: WorkspaceState }> {
  const data = await apiRequest<{ ok: boolean; workspace: WorkspaceState }>('/api/auth/logout', mode, {
    method: 'POST',
  });
  setAuthBearerToken('');
  return data;
}

export async function getAccountVault(mode: WorkspaceMode): Promise<AccountVaultSummary> {
  return apiRequest<AccountVaultSummary>('/api/account/vault', mode);
}

export async function savePersonalGeminiKey(
  mode: WorkspaceMode,
  apiKey: string
): Promise<{ vault: AccountVaultSummary; workspace: WorkspaceState }> {
  return apiRequest<{ vault: AccountVaultSummary; workspace: WorkspaceState }>(
    '/api/account/vault/gemini',
    mode,
    {
      method: 'PUT',
      body: JSON.stringify({ apiKey }),
    }
  );
}

export async function testPersonalGeminiKey(
  mode: WorkspaceMode,
  apiKey?: string
): Promise<{ ok: boolean; message: string; gemini: PersonalGeminiCredentialStatus }> {
  return apiRequest<{ ok: boolean; message: string; gemini: PersonalGeminiCredentialStatus }>(
    '/api/account/vault/gemini/test',
    mode,
    {
      method: 'POST',
      body: JSON.stringify({ apiKey: apiKey || '' }),
    }
  );
}

export interface YouTubeQuotaStatus {
  dateUtc: string;
  units: number;
  limit: number;
  remaining: number;
  uploadsRemainingApprox: number;
}

export interface YouTubeSetupGuide {
  freeQuotaDailyLimit: number;
  uploadUnitCost: number;
  thumbnailUnitCost: number;
  channelCheckUnitCost: number;
  steps: Array<{ title: string; detail: string }>;
}

export async function getYouTubeIntegrationStatus(mode: WorkspaceMode): Promise<{
  connections: YouTubeConnectionSummary[];
  quota: YouTubeQuotaStatus;
  backendOAuthEnabled: boolean;
  setupGuide: YouTubeSetupGuide;
}> {
  return apiRequest('/api/integrations/youtube/status', mode);
}

export async function connectYouTubeWithToken(
  mode: WorkspaceMode,
  params: { accessToken: string; scopes: string[]; googleAccountEmail?: string }
): Promise<{
  connection: YouTubeConnectionSummary;
  quota: YouTubeQuotaStatus;
  workspace: WorkspaceState;
}> {
  return apiRequest('/api/integrations/youtube/connect', mode, {
    method: 'POST',
    headers: {
      'x-google-access-token': params.accessToken,
    },
    body: JSON.stringify({
      scopes: params.scopes,
      googleAccountEmail: params.googleAccountEmail,
    }),
  });
}

export async function checkYouTubeConnection(
  mode: WorkspaceMode,
  connectionId: string,
  accessToken?: string
): Promise<{
  ok: boolean;
  message?: string;
  error?: string;
  connection: YouTubeConnectionSummary;
  quota?: YouTubeQuotaStatus;
  workspace: WorkspaceState;
}> {
  const headers: Record<string, string> = {};
  if (accessToken) headers['x-google-access-token'] = accessToken;
  return apiRequest(`/api/integrations/youtube/check/${encodeURIComponent(connectionId)}`, mode, {
    method: 'POST',
    headers,
  });
}

export async function disconnectYouTubeConnection(
  mode: WorkspaceMode,
  connectionId: string,
  accessToken?: string
): Promise<{ ok: boolean; quota: YouTubeQuotaStatus; workspace: WorkspaceState }> {
  const headers: Record<string, string> = {};
  if (accessToken) headers['x-google-access-token'] = accessToken;
  return apiRequest(`/api/integrations/youtube/disconnect/${encodeURIComponent(connectionId)}`, mode, {
    method: 'POST',
    headers,
  });
}

export async function runVideoQualityCheck(
  mode: WorkspaceMode,
  videoId: string
): Promise<{ qualityValidation: any; video: any; workspace: WorkspaceState }> {
  return apiRequest(`/api/library/${encodeURIComponent(videoId)}/qc`, mode, {
    method: 'POST',
  });
}

export async function startYouTubeUpload(
  mode: WorkspaceMode,
  payload: {
    videoId: string;
    channelId: string;
    title: string;
    description: string;
    tags: string[];
    categoryId: string;
    visibility: YouTubeVisibility;
    madeForKids: boolean;
    publishAt?: string;
    thumbnailUrl?: string;
    explicitUserConfirmation: boolean;
    idempotencyKey: string;
  },
  accessToken?: string
): Promise<{
  duplicatePrevented?: boolean;
  session: YouTubePublishSession;
  quota: YouTubeQuotaStatus;
  workspace: WorkspaceState;
}> {
  const headers: Record<string, string> = {};
  if (accessToken) headers['x-google-access-token'] = accessToken;
  return apiRequest('/api/publishing/youtube/upload', mode, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
}

export async function retryYouTubeUpload(
  mode: WorkspaceMode,
  sessionId: string,
  accessToken?: string
): Promise<{
  duplicatePrevented?: boolean;
  session: YouTubePublishSession;
  quota: YouTubeQuotaStatus;
  workspace: WorkspaceState;
}> {
  const headers: Record<string, string> = {};
  if (accessToken) headers['x-google-access-token'] = accessToken;
  return apiRequest(`/api/publishing/youtube/retry/${encodeURIComponent(sessionId)}`, mode, {
    method: 'POST',
    headers,
  });
}

export async function getYouTubeUploadSession(
  mode: WorkspaceMode,
  sessionId: string
): Promise<{ session: YouTubePublishSession; quota: YouTubeQuotaStatus }> {
  return apiRequest(`/api/publishing/youtube/sessions/${encodeURIComponent(sessionId)}`, mode);
}

export function safeExternalHref(rawUrl: string | null | undefined): string | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function downloadWorkspaceExport(mode: WorkspaceMode): Promise<void> {
  const data = await apiRequest<WorkspaceState>('/api/settings/export', mode, { method: 'GET' });
  const jsonText = JSON.stringify(data, null, 2);
  const blob = new Blob([jsonText], { type: 'application/json' });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = `twinforge_${mode}_export.json`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(objectUrl);
}

export function formatCurrency(usd: number): string {
  return `$${Number(usd || 0).toFixed(usd > 0 && usd < 0.01 ? 4 : 2)}`;
}

export function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return 'Not recorded';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Not recorded';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function buildMediaAuthHeaders(mode: WorkspaceMode): Headers {
  const headers = new Headers();
  headers.set('x-workspace-mode', mode);
  headers.set('x-workspace-session', getTesterSessionId());
  if (inMemoryAuthBearerToken) {
    headers.set('Authorization', `Bearer ${inMemoryAuthBearerToken}`);
  }
  const ownerToken = getOwnerUnlockToken();
  if (ownerToken) {
    headers.set('x-owner-unlock-token', ownerToken);
  }
  return headers;
}

export async function fetchAuthenticatedMediaBlob(
  url: string,
  mode: WorkspaceMode,
  onProgress?: (pct: number) => void
): Promise<{ blob: Blob; contentType: string }> {
  const chunkSize = 6 * 1024 * 1024; // 6 MB chunks safely stay far below Cloud Run 32 MB response cap
  const firstHeaders = buildMediaAuthHeaders(mode);
  firstHeaders.set('Range', `bytes=0-${chunkSize - 1}`);

  const firstRes = await fetch(url, {
    credentials: 'include',
    headers: firstHeaders,
  });

  if (!firstRes.ok && firstRes.status !== 206) {
    const errJson = await firstRes.json().catch(() => null);
    throw new Error(errJson?.error || `Media download failed (HTTP ${firstRes.status}).`);
  }

  const contentType = firstRes.headers.get('content-type') || 'video/mp4';
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    throw new Error('Received an invalid non-media response from server. Please refresh and try again.');
  }

  const firstBuf = await firstRes.arrayBuffer();
  const chunks: ArrayBuffer[] = [firstBuf];

  const contentRange = firstRes.headers.get('content-range') || '';
  const rangeMatch = contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);

  if (firstRes.status === 206 && rangeMatch) {
    const totalSize = Number(rangeMatch[3]);
    let offset = Number(rangeMatch[2]) + 1;
    onProgress?.(Math.min(99, Math.round((offset / Math.max(1, totalSize)) * 100)));

    while (offset < totalSize) {
      const end = Math.min(totalSize - 1, offset + chunkSize - 1);
      const nextHeaders = buildMediaAuthHeaders(mode);
      nextHeaders.set('Range', `bytes=${offset}-${end}`);

      const res = await fetch(url, {
        credentials: 'include',
        headers: nextHeaders,
      });

      if (!res.ok && res.status !== 206) {
        throw new Error(`Media download interrupted at byte ${offset} (HTTP ${res.status}).`);
      }

      const ct = res.headers.get('content-type') || '';
      if (ct.includes('text/html') || ct.includes('application/json')) {
        throw new Error('Media stream returned an error payload while downloading.');
      }

      const buf = await res.arrayBuffer();
      if (buf.byteLength === 0) break;
      chunks.push(buf);

      const cr = res.headers.get('content-range') || '';
      const rm = cr.match(/bytes\s+(\d+)-(\d+)\/(\d+)/i);
      offset = rm ? Number(rm[2]) + 1 : offset + buf.byteLength;
      onProgress?.(Math.min(100, Math.round((offset / Math.max(1, totalSize)) * 100)));
    }
  } else {
    onProgress?.(100);
  }

  const blob = new Blob(chunks, { type: contentType.startsWith('video/') ? contentType : 'video/mp4' });
  if (blob.size < 16 * 1024 && url.endsWith('.mp4')) {
    throw new Error('Downloaded MP4 payload appears incomplete. Please refresh or re-render.');
  }
  return { blob, contentType };
}

export async function downloadMediaFile(
  url: string,
  filename: string,
  mode: WorkspaceMode,
  onProgress?: (pct: number) => void
): Promise<void> {
  const { blob } = await fetchAuthenticatedMediaBlob(url, mode, onProgress);
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
}

