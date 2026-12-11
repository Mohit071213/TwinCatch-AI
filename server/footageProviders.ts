import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type { FootageClipCandidate, FootageProviderId } from '../src/types.ts';

const execFileAsync = promisify(execFile);

export const FOOTAGE_CACHE_ROOT = path.resolve(process.cwd(), 'data', 'footage-cache');
const QUERY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (compliant with Pixabay API cache policy)
const MAX_VIDEO_DOWNLOAD_BYTES = 65 * 1024 * 1024; // 65 MB safety cap per stock clip
const MAX_CACHE_CLIPS = 160;

const ALLOWED_API_HOSTS = new Set(['api.pexels.com', 'pixabay.com']);
const ALLOWED_MEDIA_HOST_PATTERNS: RegExp[] = [
  /^videos\.pexels\.com$/i,
  /^images\.pexels\.com$/i,
  /^static-videos\.pexels\.com$/i,
  /^player\.vimeo\.com$/i,
  /^[a-z0-9-]+\.vimeocdn\.com$/i,
  /^[a-z0-9.-]+\.akamaized\.net$/i,
  /^cdn\.pixabay\.com$/i,
  /^pixabay\.com$/i,
];

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function isPrivateOrReservedIp(ipRaw: string): boolean {
  const ip = ipRaw.replace(/^::ffff:/i, '');
  const version = net.isIP(ip);
  if (!version) return true;

  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7 unique local
  if (/^fe[89ab]/i.test(lower)) return true; // fe80::/10 link-local
  return false;
}

export async function validateExternalFootageUrl(
  rawUrl: string,
  kind: 'api' | 'media',
  options?: { skipDnsCheck?: boolean }
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL blocked by SSRF guard: ${rawUrl.slice(0, 80)}`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Only HTTPS footage URLs are permitted (blocked ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded URL credentials are not permitted.');
  }

  const host = parsed.hostname.toLowerCase();
  if (net.isIP(host)) {
    throw new Error(`Direct IP footage URLs are blocked: ${host}`);
  }

  if (kind === 'api') {
    if (!ALLOWED_API_HOSTS.has(host)) {
      throw new Error(`Disallowed footage API host: ${host}`);
    }
  } else {
    const allowed = ALLOWED_MEDIA_HOST_PATTERNS.some((rx) => rx.test(host));
    if (!allowed) {
      throw new Error(`Disallowed footage media CDN host: ${host}`);
    }
  }

  if (!options?.skipDnsCheck) {
    const resolved = await dns.lookup(host, { all: true }).catch(() => []);
    if (!resolved.length) {
      throw new Error(`DNS resolution failed for footage host: ${host}`);
    }
    for (const entry of resolved) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new Error(`Blocked private/loopback address resolved for ${host}`);
      }
    }
  }

  return parsed;
}

async function fetchWithSafeRedirects(params: {
  url: string;
  kind: 'api' | 'media';
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
  fetchFn?: FetchLike;
  skipDnsCheck?: boolean;
}): Promise<Response> {
  const fetcher = params.fetchFn || (globalThis.fetch as FetchLike);
  const maxRedirects = params.maxRedirects ?? 3;
  let currentUrl = params.url;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    await validateExternalFootageUrl(currentUrl, params.kind, {
      skipDnsCheck: params.skipDnsCheck,
    });

    const resp = await fetcher(currentUrl, {
      method: 'GET',
      headers: params.headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(params.timeoutMs ?? 15000),
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) {
        throw new Error(`Redirect response (${resp.status}) missing location header.`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = nextUrl;
      continue;
    }

    return resp;
  }

  throw new Error('Exceeded maximum safe redirect hops while fetching footage.');
}

async function fetchWithRetry(params: {
  url: string;
  kind: 'api' | 'media';
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  fetchFn?: FetchLike;
  skipDnsCheck?: boolean;
}): Promise<Response> {
  const maxRetries = params.maxRetries ?? 2;
  let lastErr: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetchWithSafeRedirects(params);
      if (resp.status === 429 || resp.status >= 500) {
        if (attempt < maxRetries) {
          const delayMs = 350 * Math.pow(2, attempt);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
      }
      return resp;
    } catch (err: any) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 300 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastErr || new Error('Footage request failed.');
}

function targetOrientationFromAspect(aspectRatio: '9:16' | '16:9' | '1:1'): 'portrait' | 'landscape' | 'square' {
  if (aspectRatio === '9:16') return 'portrait';
  if (aspectRatio === '16:9') return 'landscape';
  return 'square';
}

function classifyDimensions(width: number, height: number): 'portrait' | 'landscape' | 'square' {
  if (!width || !height) return 'landscape';
  const ratio = width / height;
  if (ratio < 0.88) return 'portrait';
  if (ratio > 1.15) return 'landscape';
  return 'square';
}

function pickBestPexelsVideoFile(
  files: Array<{
    id?: number;
    quality?: string;
    file_type?: string;
    width?: number;
    height?: number;
    fps?: number;
    link?: string;
  }>,
  targetOrientation: 'portrait' | 'landscape' | 'square'
) {
  const mp4s = files.filter(
    (f) =>
      f.link &&
      (!f.file_type || f.file_type.toLowerCase().includes('mp4')) &&
      (f.width || 0) >= 480 &&
      (f.height || 0) >= 480
  );
  if (!mp4s.length) return null;

  return [...mp4s].sort((a, b) => {
    const scoreFile = (f: typeof a) => {
      const w = f.width || 0;
      const h = f.height || 0;
      const ori = classifyDimensions(w, h);
      let s = 0;
      if (ori === targetOrientation) s += 45;
      else if (targetOrientation === 'square' || ori === 'square') s += 15;
      const minSide = Math.min(w, h);
      const maxSide = Math.max(w, h);
      if (minSide >= 1080 && maxSide <= 2160) s += 35; // Ideal 1080p Full HD
      else if (minSide >= 720 && maxSide <= 1920) s += 30; // Ideal 720p HD
      else if (minSide > 1440) s += 18; // 4K usable but heavier download
      else s += 8;
      if ((f.quality || '').toLowerCase() === 'hd') s += 8;
      return s;
    };
    return scoreFile(b) - scoreFile(a);
  })[0];
}

function computeKeywordRelevance(textBlob: string, keywords: string[]): number {
  const normText = textBlob.toLowerCase();
  const tokens = keywords
    .flatMap((k) => k.toLowerCase().split(/[^a-z0-9\u0900-\u097f]+/i))
    .filter((w) => w.length >= 3);
  if (!tokens.length) return 0.55;
  const uniqueTokens = Array.from(new Set(tokens));
  let matched = 0;
  for (const t of uniqueTokens) {
    if (normText.includes(t)) matched++;
  }
  const ratio = matched / uniqueTokens.length;
  return Number(Math.min(1, 0.35 + ratio * 0.65).toFixed(3));
}

function computeTechnicalScore(params: {
  width: number;
  height: number;
  durationSec: number;
  targetAspectRatio: '9:16' | '16:9' | '1:1';
  targetDurationSec: number;
}): number {
  const targetOri = targetOrientationFromAspect(params.targetAspectRatio);
  const clipOri = classifyDimensions(params.width, params.height);

  let oriScore = 0.35;
  if (clipOri === targetOri) oriScore = 1.0;
  else if (clipOri === 'square' || targetOri === 'square') oriScore = 0.65;

  const minSide = Math.min(params.width || 0, params.height || 0);
  const resScore = minSide >= 1080 ? 1.0 : minSide >= 720 ? 0.85 : minSide >= 540 ? 0.55 : 0.25;

  const dur = Math.max(1, params.durationSec || 0);
  const target = Math.max(2, params.targetDurationSec || 4);
  const durScore = dur >= target ? 1.0 : dur >= target * 0.7 ? 0.8 : dur >= 2 ? 0.5 : 0.2;

  return Number((oriScore * 0.45 + resScore * 0.35 + durScore * 0.2).toFixed(3));
}

export async function searchPexelsVideos(params: {
  query: string;
  keywords?: string[];
  aspectRatio: '9:16' | '16:9' | '1:1';
  targetDurationSec?: number;
  perPage?: number;
  apiKey: string;
  fetchFn?: FetchLike;
  skipDnsCheck?: boolean;
}): Promise<{
  candidates: FootageClipCandidate[];
  rateLimitRemaining?: number;
  error?: string;
}> {
  const orientation = targetOrientationFromAspect(params.aspectRatio);
  const perPage = Math.max(3, Math.min(20, params.perPage ?? 8));
  const url = new URL('https://api.pexels.com/v1/videos/search');
  url.searchParams.set('query', params.query.trim());
  url.searchParams.set('orientation', orientation);
  url.searchParams.set('size', 'medium');
  url.searchParams.set('per_page', String(perPage));

  const resp = await fetchWithRetry({
    url: url.toString(),
    kind: 'api',
    headers: {
      Authorization: params.apiKey.trim(),
      Accept: 'application/json',
    },
    timeoutMs: 12000,
    fetchFn: params.fetchFn,
    skipDnsCheck: params.skipDnsCheck,
  });

  if (resp.status === 401 || resp.status === 403) {
    return { candidates: [], error: 'Pexels API key was rejected (HTTP 401/403).' };
  }
  if (resp.status === 429) {
    return { candidates: [], error: 'Pexels API rate limit reached (HTTP 429).' };
  }
  if (!resp.ok) {
    return { candidates: [], error: `Pexels API error (HTTP ${resp.status}).` };
  }

  const remainingHeader = resp.headers.get('X-Ratelimit-Remaining');
  const rateLimitRemaining = remainingHeader ? Number(remainingHeader) : undefined;
  const json = (await resp.json()) as {
    videos?: Array<{
      id: number;
      width?: number;
      height?: number;
      url?: string;
      image?: string;
      duration?: number;
      user?: { id?: number; name?: string; url?: string };
      video_files?: Array<{
        id?: number;
        quality?: string;
        file_type?: string;
        width?: number;
        height?: number;
        fps?: number;
        link?: string;
      }>;
    }>;
  };

  const kw = params.keywords?.length ? params.keywords : [params.query];
  const candidates: FootageClipCandidate[] = [];
  for (const v of json.videos || []) {
    const file = pickBestPexelsVideoFile(v.video_files || [], orientation);
    if (!file?.link) continue;
    const width = file.width || v.width || 1280;
    const height = file.height || v.height || 720;
    const durationSec = Math.max(1, Number(v.duration) || 6);
    const slugTitle = (v.url || '')
      .replace(/https?:\/\/www\.pexels\.com\/video\//i, '')
      .replace(/[-/]+/g, ' ')
      .replace(/\d+/g, '')
      .trim();
    const title = slugTitle || `${params.query} documentary clip`;
    const relevanceScore = computeKeywordRelevance(`${title} ${params.query}`, kw);
    const technicalScore = computeTechnicalScore({
      width,
      height,
      durationSec,
      targetAspectRatio: params.aspectRatio,
      targetDurationSec: params.targetDurationSec ?? 4,
    });
    const combinedScore = Number((relevanceScore * 0.55 + technicalScore * 0.45).toFixed(3));

    candidates.push({
      id: `pexels_${v.id}`,
      provider: 'pexels',
      providerClipId: String(v.id),
      title,
      tags: slugTitle ? slugTitle.split(/\s+/).filter((w) => w.length > 2) : [],
      creatorName: v.user?.name || 'Pexels Creator',
      creatorUrl: v.user?.url || 'https://www.pexels.com',
      sourcePageUrl: v.url || `https://www.pexels.com/video/${v.id}/`,
      licenseLabel: 'Pexels Free Video License',
      downloadUrl: file.link,
      previewUrl: file.link,
      thumbnailUrl: v.image || '',
      width,
      height,
      durationSec,
      fps: Number(file.fps) || 30,
      mimeType: file.file_type || 'video/mp4',
      relevanceScore,
      technicalScore,
      combinedScore,
      orientation: classifyDimensions(width, height),
    });
  }

  candidates.sort((a, b) => b.combinedScore - a.combinedScore);
  return { candidates, rateLimitRemaining };
}

function pickBestPixabayVariant(
  videos: Record<
    string,
    { url?: string; width?: number; height?: number; size?: number } | undefined
  >,
  targetOrientation: 'portrait' | 'landscape' | 'square'
) {
  const ordered = [videos.large, videos.medium, videos.small, videos.tiny].filter(
    (v): v is { url: string; width?: number; height?: number; size?: number } =>
      Boolean(v?.url && (v.width || 0) >= 480 && (v.height || 0) >= 480)
  );
  if (!ordered.length) return null;

  return [...ordered].sort((a, b) => {
    const score = (v: typeof a) => {
      const w = v.width || 0;
      const h = v.height || 0;
      const ori = classifyDimensions(w, h);
      let s = ori === targetOrientation ? 40 : 12;
      const minSide = Math.min(w, h);
      if (minSide >= 1080) s += 35;
      else if (minSide >= 720) s += 30;
      else s += 10;
      return s;
    };
    return score(b) - score(a);
  })[0];
}

export async function searchPixabayVideos(params: {
  query: string;
  keywords?: string[];
  aspectRatio: '9:16' | '16:9' | '1:1';
  targetDurationSec?: number;
  perPage?: number;
  apiKey: string;
  fetchFn?: FetchLike;
  skipDnsCheck?: boolean;
}): Promise<{
  candidates: FootageClipCandidate[];
  rateLimitRemaining?: number;
  error?: string;
}> {
  const orientation = targetOrientationFromAspect(params.aspectRatio);
  const perPage = Math.max(3, Math.min(20, params.perPage ?? 8));
  const url = new URL('https://pixabay.com/api/videos/');
  url.searchParams.set('key', params.apiKey.trim());
  url.searchParams.set('q', params.query.trim());
  url.searchParams.set('video_type', 'film');
  url.searchParams.set('safesearch', 'true');
  url.searchParams.set('order', 'popular');
  url.searchParams.set('per_page', String(perPage));

  const resp = await fetchWithRetry({
    url: url.toString(),
    kind: 'api',
    headers: { Accept: 'application/json' },
    timeoutMs: 12000,
    fetchFn: params.fetchFn,
    skipDnsCheck: params.skipDnsCheck,
  });

  if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
    return { candidates: [], error: 'Pixabay API key was rejected or invalid.' };
  }
  if (resp.status === 429) {
    return { candidates: [], error: 'Pixabay API rate limit reached (HTTP 429).' };
  }
  if (!resp.ok) {
    return { candidates: [], error: `Pixabay API error (HTTP ${resp.status}).` };
  }

  const remainingHeader = resp.headers.get('X-RateLimit-Remaining');
  const rateLimitRemaining = remainingHeader ? Number(remainingHeader) : undefined;
  const json = (await resp.json()) as {
    hits?: Array<{
      id: number;
      pageURL?: string;
      tags?: string;
      duration?: number;
      picture_id?: string;
      videos?: Record<string, { url?: string; width?: number; height?: number; size?: number }>;
      user?: string;
      user_id?: number;
    }>;
  };

  const kw = params.keywords?.length ? params.keywords : [params.query];
  const candidates: FootageClipCandidate[] = [];
  for (const h of json.hits || []) {
    const variant = pickBestPixabayVariant(h.videos || {}, orientation);
    if (!variant?.url) continue;
    const width = variant.width || 1280;
    const height = variant.height || 720;
    const durationSec = Math.max(1, Number(h.duration) || 6);
    const tags = (h.tags || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const title = tags.slice(0, 4).join(', ') || `${params.query} clip`;
    const relevanceScore = computeKeywordRelevance(`${h.tags || ''} ${params.query}`, kw);
    const technicalScore = computeTechnicalScore({
      width,
      height,
      durationSec,
      targetAspectRatio: params.aspectRatio,
      targetDurationSec: params.targetDurationSec ?? 4,
    });
    const combinedScore = Number((relevanceScore * 0.55 + technicalScore * 0.45).toFixed(3));

    candidates.push({
      id: `pixabay_${h.id}`,
      provider: 'pixabay',
      providerClipId: String(h.id),
      title,
      tags,
      creatorName: h.user || 'Pixabay Creator',
      creatorUrl: h.user_id
        ? `https://pixabay.com/users/${h.user || 'creator'}-${h.user_id}/`
        : 'https://pixabay.com',
      sourcePageUrl: h.pageURL || `https://pixabay.com/videos/id-${h.id}/`,
      licenseLabel: 'Pixabay Content License (Free Commercial Use)',
      downloadUrl: variant.url,
      previewUrl: variant.url,
      thumbnailUrl: h.picture_id
        ? `https://i.vimeocdn.com/video/${h.picture_id}_640x360.jpg`
        : '',
      width,
      height,
      durationSec,
      fps: 30,
      mimeType: 'video/mp4',
      relevanceScore,
      technicalScore,
      combinedScore,
      orientation: classifyDimensions(width, height),
    });
  }

  candidates.sort((a, b) => b.combinedScore - a.combinedScore);
  return { candidates, rateLimitRemaining };
}

/* ============================================================================
 * STRUCTURED QUERY + CLIP CACHE (`data/footage-cache/`)
 * ============================================================================ */

interface CacheIndex {
  queries: Record<
    string,
    {
      cachedAt: string;
      expiresAt: number;
      candidates: FootageClipCandidate[];
    }
  >;
  clips: Record<
    string,
    {
      clipId: string;
      provider: FootageProviderId;
      filePath: string;
      fileName: string;
      creatorName: string;
      sourcePageUrl: string;
      licenseLabel: string;
      width: number;
      height: number;
      durationSec: number;
      sizeBytes: number;
      cachedAt: string;
      lastUsedAt: string;
    }
  >;
}

function cachePaths(cacheRoot = FOOTAGE_CACHE_ROOT) {
  return {
    root: path.resolve(cacheRoot),
    clipsDir: path.join(path.resolve(cacheRoot), 'clips'),
    indexFile: path.join(path.resolve(cacheRoot), 'index.json'),
  };
}

async function readCacheIndex(cacheRoot = FOOTAGE_CACHE_ROOT): Promise<CacheIndex> {
  const { indexFile } = cachePaths(cacheRoot);
  try {
    const raw = await fs.readFile(indexFile, 'utf-8');
    const parsed = JSON.parse(raw) as CacheIndex;
    return {
      queries: parsed.queries || {},
      clips: parsed.clips || {},
    };
  } catch {
    return { queries: {}, clips: {} };
  }
}

async function writeCacheIndex(idx: CacheIndex, cacheRoot = FOOTAGE_CACHE_ROOT): Promise<void> {
  const { root, clipsDir, indexFile } = cachePaths(cacheRoot);
  await fs.mkdir(clipsDir, { recursive: true });
  const tmp = path.join(root, `index.${Date.now()}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(idx, null, 2));
  await fs.rename(tmp, indexFile);
}

export function buildQueryCacheKey(
  provider: 'pexels' | 'pixabay',
  query: string,
  aspectRatio: '9:16' | '16:9' | '1:1'
): string {
  return crypto
    .createHash('sha256')
    .update(`${provider}:${aspectRatio}:${query.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 24);
}

export async function validateVideoFileWithFfprobe(filePath: string): Promise<{
  valid: boolean;
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  reason?: string;
}> {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size < 4096) {
      return { valid: false, width: 0, height: 0, durationSec: 0, fps: 0, reason: 'File too small to be video' };
    }
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height,r_frame_rate,codec_type:format=duration',
        '-of',
        'json',
        filePath,
      ],
      { timeout: 10000 }
    );
    const parsed = JSON.parse(stdout || '{}') as {
      streams?: Array<{ width?: number; height?: number; r_frame_rate?: string; codec_type?: string }>;
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0];
    if (!stream || stream.codec_type !== 'video' || !stream.width || !stream.height) {
      return { valid: false, width: 0, height: 0, durationSec: 0, fps: 0, reason: 'No valid video stream' };
    }
    const dur = Number.parseFloat(parsed.format?.duration || '0');
    if (!Number.isFinite(dur) || dur < 0.8) {
      return { valid: false, width: stream.width, height: stream.height, durationSec: dur || 0, fps: 0, reason: 'Duration too short' };
    }
    let fps = 30;
    if (stream.r_frame_rate && stream.r_frame_rate.includes('/')) {
      const [num, den] = stream.r_frame_rate.split('/').map(Number);
      if (den > 0 && Number.isFinite(num / den)) {
        fps = Number((num / den).toFixed(2));
      }
    }
    return {
      valid: true,
      width: stream.width,
      height: stream.height,
      durationSec: Number(dur.toFixed(2)),
      fps,
    };
  } catch (err: any) {
    return {
      valid: false,
      width: 0,
      height: 0,
      durationSec: 0,
      fps: 0,
      reason: err?.message || 'ffprobe validation failed',
    };
  }
}

export async function downloadAndCacheFootageClip(params: {
  candidate: FootageClipCandidate;
  cacheRoot?: string;
  fetchFn?: FetchLike;
  skipDnsCheck?: boolean;
}): Promise<{
  filePath: string;
  localStreamUrl: string;
  width: number;
  height: number;
  durationSec: number;
  fromCache: boolean;
}> {
  const { clipsDir } = cachePaths(params.cacheRoot);
  await fs.mkdir(clipsDir, { recursive: true });
  const safeClipId = params.candidate.id.replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileName = `${safeClipId}.mp4`;
  const targetPath = path.join(clipsDir, fileName);

  // Security check: confine path inside clipsDir
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(path.resolve(clipsDir) + path.sep)) {
    throw new Error('Blocked unsafe footage cache path traversal.');
  }

  // Return cached file if already on disk and valid
  try {
    const probe = await validateVideoFileWithFfprobe(resolvedTarget);
    if (probe.valid) {
      const idx = await readCacheIndex(params.cacheRoot);
      if (idx.clips[safeClipId]) {
        idx.clips[safeClipId].lastUsedAt = new Date().toISOString();
        await writeCacheIndex(idx, params.cacheRoot);
      }
      return {
        filePath: resolvedTarget,
        localStreamUrl: `/api/media/footage-cache/${fileName}`,
        width: probe.width,
        height: probe.height,
        durationSec: probe.durationSec,
        fromCache: true,
      };
    }
  } catch {
    // Re-download below
  }

  const resp = await fetchWithRetry({
    url: params.candidate.downloadUrl,
    kind: 'media',
    timeoutMs: 35000,
    maxRetries: 2,
    fetchFn: params.fetchFn,
    skipDnsCheck: params.skipDnsCheck,
  });

  if (!resp.ok) {
    throw new Error(`Failed to download clip ${params.candidate.id} (HTTP ${resp.status}).`);
  }

  const contentLength = Number(resp.headers.get('content-length') || '0');
  if (contentLength > MAX_VIDEO_DOWNLOAD_BYTES) {
    throw new Error(`Footage clip exceeded ${MAX_VIDEO_DOWNLOAD_BYTES / (1024 * 1024)}MB size cap.`);
  }

  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length > MAX_VIDEO_DOWNLOAD_BYTES || buf.length < 4096) {
    throw new Error('Downloaded footage clip failed byte-size integrity checks.');
  }

  const tmpPath = `${resolvedTarget}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, buf);
  const probe = await validateVideoFileWithFfprobe(tmpPath);
  if (!probe.valid) {
    await fs.unlink(tmpPath).catch(() => {});
    throw new Error(`Downloaded clip failed ffprobe verification: ${probe.reason}`);
  }

  await fs.rename(tmpPath, resolvedTarget);

  const idx = await readCacheIndex(params.cacheRoot);
  idx.clips[safeClipId] = {
    clipId: safeClipId,
    provider: params.candidate.provider,
    filePath: resolvedTarget,
    fileName,
    creatorName: params.candidate.creatorName,
    sourcePageUrl: params.candidate.sourcePageUrl,
    licenseLabel: params.candidate.licenseLabel,
    width: probe.width,
    height: probe.height,
    durationSec: probe.durationSec,
    sizeBytes: buf.length,
    cachedAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  };

  // LRU prune if exceeding MAX_CACHE_CLIPS
  const entries = Object.values(idx.clips);
  if (entries.length > MAX_CACHE_CLIPS) {
    entries.sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt));
    const toRemove = entries.slice(0, entries.length - MAX_CACHE_CLIPS);
    for (const victim of toRemove) {
      delete idx.clips[victim.clipId];
      await fs.unlink(victim.filePath).catch(() => {});
    }
  }
  await writeCacheIndex(idx, params.cacheRoot);

  return {
    filePath: resolvedTarget,
    localStreamUrl: `/api/media/footage-cache/${fileName}`,
    width: probe.width,
    height: probe.height,
    durationSec: probe.durationSec,
    fromCache: false,
  };
}

export async function searchFootageWithProviderOrder(params: {
  queries: string[];
  aspectRatio: '9:16' | '16:9' | '1:1';
  targetDurationSec: number;
  pexelsApiKey?: string | null;
  pixabayApiKey?: string | null;
  usedClipIds?: Set<string>;
  usedCreators?: Set<string>;
  cacheRoot?: string;
  fetchFn?: FetchLike;
  skipDnsCheck?: boolean;
}): Promise<{
  selected: FootageClipCandidate | null;
  alternatives: FootageClipCandidate[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  const usedClipIds = params.usedClipIds || new Set<string>();
  const usedCreators = params.usedCreators || new Set<string>();
  const idx = await readCacheIndex(params.cacheRoot);
  const now = Date.now();
  const pool: FootageClipCandidate[] = [];

  const runCachedSearch = async (provider: 'pexels' | 'pixabay', query: string, apiKey: string) => {
    const cacheKey = buildQueryCacheKey(provider, query, params.aspectRatio);
    const hit = idx.queries[cacheKey];
    if (hit && hit.expiresAt > now && hit.candidates.length > 0) {
      return { candidates: hit.candidates, error: undefined };
    }
    const res =
      provider === 'pexels'
        ? await searchPexelsVideos({
            query,
            keywords: params.queries,
            aspectRatio: params.aspectRatio,
            targetDurationSec: params.targetDurationSec,
            apiKey,
            fetchFn: params.fetchFn,
            skipDnsCheck: params.skipDnsCheck,
          })
        : await searchPixabayVideos({
            query,
            keywords: params.queries,
            aspectRatio: params.aspectRatio,
            targetDurationSec: params.targetDurationSec,
            apiKey,
            fetchFn: params.fetchFn,
            skipDnsCheck: params.skipDnsCheck,
          });
    if (res.candidates.length > 0) {
      idx.queries[cacheKey] = {
        cachedAt: new Date().toISOString(),
        expiresAt: now + QUERY_CACHE_TTL_MS,
        candidates: res.candidates,
      };
      await writeCacheIndex(idx, params.cacheRoot);
    }
    return res;
  };

  // Step 1: Search Pexels primary across queries until a fresh unused candidate is found
  if (params.pexelsApiKey) {
    for (const q of params.queries.slice(0, 4)) {
      try {
        const res = await runCachedSearch('pexels', q, params.pexelsApiKey);
        if (res.error) warnings.push(res.error);
        pool.push(...res.candidates);
        const bestFresh = pool
          .filter((c) => c.provider === 'pexels' && !usedClipIds.has(c.id))
          .sort((a, b) => b.combinedScore - a.combinedScore)[0];
        if (bestFresh && bestFresh.combinedScore >= 0.72) break;
      } catch (err: any) {
        warnings.push(`Pexels lookup issue: ${err?.message || 'request failed'}`);
      }
    }
  } else {
    warnings.push('Pexels API key is not configured.');
  }

  // Evaluate best unused Pexels candidate before deciding on Pixabay
  const bestPexelsUnused = pool
    .filter((c) => c.provider === 'pexels' && !usedClipIds.has(c.id))
    .sort((a, b) => b.combinedScore - a.combinedScore)[0];

  // Step 2: Search Pixabay if Pexels was absent, weak (<0.68), or sparse (<2 unused hits)
  const needsPixabay =
    Boolean(params.pixabayApiKey) &&
    (!bestPexelsUnused ||
      bestPexelsUnused.combinedScore < 0.68 ||
      pool.filter((c) => !usedClipIds.has(c.id)).length < 2);

  if (needsPixabay && params.pixabayApiKey) {
    for (const q of params.queries.slice(0, 4)) {
      try {
        const res = await runCachedSearch('pixabay', q, params.pixabayApiKey);
        if (res.error) warnings.push(res.error);
        pool.push(...res.candidates);
        if (res.candidates.some((c) => !usedClipIds.has(c.id) && c.combinedScore >= 0.7)) break;
      } catch (err: any) {
        warnings.push(`Pixabay lookup issue: ${err?.message || 'request failed'}`);
      }
    }
  } else if (!params.pixabayApiKey && !bestPexelsUnused) {
    warnings.push('Pixabay API key is not configured.');
  }

  // Step 3: Deduplicate and re-rank against timeline usage
  const dedupedMap = new Map<string, FootageClipCandidate>();
  for (const c of pool) {
    if (!dedupedMap.has(c.id)) {
      const creatorPenalty = usedCreators.has(c.creatorName.toLowerCase()) ? 0.06 : 0;
      const repeatPenalty = usedClipIds.has(c.id) ? 0.45 : 0;
      const adjustedScore = Number(Math.max(0, c.combinedScore - creatorPenalty - repeatPenalty).toFixed(3));
      dedupedMap.set(c.id, { ...c, combinedScore: adjustedScore });
    }
  }

  const ranked = Array.from(dedupedMap.values()).sort((a, b) => b.combinedScore - a.combinedScore);
  const selected = ranked.find((c) => !usedClipIds.has(c.id)) || null;
  if (selected) {
    usedClipIds.add(selected.id);
    if (selected.creatorName) usedCreators.add(selected.creatorName.toLowerCase());
  }

  const alternatives = ranked.filter((c) => c.id !== selected?.id).slice(0, 4);
  return { selected, alternatives, warnings: Array.from(new Set(warnings)) };
}

export async function testFootageProviderApiKey(params: {
  provider: 'pexels' | 'pixabay';
  apiKey: string;
  fetchFn?: FetchLike;
  skipDnsCheck?: boolean;
}): Promise<{ ok: boolean; message: string; sampleCount: number }> {
  if (!params.apiKey?.trim()) {
    return { ok: false, message: `No ${params.provider} API key provided.`, sampleCount: 0 };
  }
  try {
    if (params.provider === 'pexels') {
      const res = await searchPexelsVideos({
        query: 'city skyline',
        aspectRatio: '16:9',
        perPage: 3,
        apiKey: params.apiKey,
        fetchFn: params.fetchFn,
        skipDnsCheck: params.skipDnsCheck,
      });
      if (res.error) return { ok: false, message: res.error, sampleCount: 0 };
      return {
        ok: res.candidates.length > 0,
        message:
          res.candidates.length > 0
            ? `Pexels connected (${res.candidates.length} HD clips sampled${res.rateLimitRemaining !== undefined ? `, ${res.rateLimitRemaining} quota remaining` : ''}).`
            : 'Pexels reachable, returned 0 clips for test query.',
        sampleCount: res.candidates.length,
      };
    }

    const res = await searchPixabayVideos({
      query: 'nature mountain',
      aspectRatio: '16:9',
      perPage: 3,
      apiKey: params.apiKey,
      fetchFn: params.fetchFn,
      skipDnsCheck: params.skipDnsCheck,
    });
    if (res.error) return { ok: false, message: res.error, sampleCount: 0 };
    return {
      ok: res.candidates.length > 0,
      message:
        res.candidates.length > 0
          ? `Pixabay connected (${res.candidates.length} HD clips sampled${res.rateLimitRemaining !== undefined ? `, ${res.rateLimitRemaining} quota remaining` : ''}).`
          : 'Pixabay reachable, returned 0 clips for test query.',
      sampleCount: res.candidates.length,
    };
  } catch (err: any) {
    return { ok: false, message: err?.message || 'Connection test failed.', sampleCount: 0 };
  }
}

export async function listCachedFootageMetadata(cacheRoot = FOOTAGE_CACHE_ROOT) {
  const idx = await readCacheIndex(cacheRoot);
  return Object.values(idx.clips).sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

export async function deleteCachedFootageClip(clipId: string, cacheRoot = FOOTAGE_CACHE_ROOT) {
  const idx = await readCacheIndex(cacheRoot);
  const existing = idx.clips[clipId];
  if (!existing) return false;
  delete idx.clips[clipId];
  await fs.unlink(existing.filePath).catch(() => {});
  await writeCacheIndex(idx, cacheRoot);
  return true;
}
