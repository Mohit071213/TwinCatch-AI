import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { XMLParser } from 'fast-xml-parser';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import type {
  AccountVaultSummary,
  AnimationPresetMode,
  AssetCategory,
  AssetProvenanceSource,
  ColorGradePreset,
  ConnectorAuthType,
  ConnectorHttpMethod,
  CostEstimate,
  CustomVoiceProfile,
  FaceCategory,
  IntegrationConnector,
  PresenterVisualMode,
  ProductionStyle,
  PublicUserAccount,
  PublishingDraft,
  QualityTier,
  RewriteAction,
  ScriptGenre,
  ShootingAnglePreset,
  TransitionStylePreset,
  TrendCategory,
  TrendItem,
  TwinLanguage,
  UnifiedAssetRecord,
  VideoFormatType,
  VideoRenderJob,
  VisualProviderId,
  VoicePitchWarmth,
  VoiceProsodyPreset,
  VoiceProviderId,
  VoiceWarmthEqProfile,
  WorkspaceMode,
  WorkspaceState,
  WritingStyleMode,
  YouTubeConnectionSummary,
  YouTubePublishSession,
} from './src/types.ts';
import { decryptSecretSafe, sha256BufferHex } from './server/cryptoVault.ts';
import {
  fetchOnlineViralIdeas,
  generateIntelligenceScripts,
  generatePremiumVeoClip,
  isGeminiConfigured,
  rewriteScriptVariant,
  synthesizeGeminiSpeechWav,
  testGeminiApiKey,
  transcribeUploadedAudio,
} from './server/gemini.ts';
import {
  MIN_VIDEO_DURATION_SEC,
  analyzeVoiceSampleAcoustics,
  createUploadImageThumbnail,
  getMediaDurationSec,
  muxAudioAndWatermarkOnVideoFFmpeg,
  optimizeUploadedMedia1080p,
  renderTwinVideoFFmpeg,
  resolveStudioVoiceProfile,
  synthesizeAmbientStudioWav,
  synthesizeEdgeNeuralSpeechWav,
  transcodeUploadedVideoFFmpeg,
} from './server/media.ts';
import {
  AUDIO_DIR,
  COVERS_DIR,
  DEMO_ASSETS_DIR,
  UPLOADS_DIR,
  VIDEOS_DIR,
  appendAuditLog,
  ensureInitialized,
  readWorkspace,
  resetLiveWorkspace,
  writeWorkspace,
} from './server/store.ts';
import { VISUAL_PROMPT_LIBRARY } from './src/lib/promptLibrary.ts';
import { SCENE_CACHE_DIR, planAndFetchScriptVisuals } from './server/visualDirector.ts';
import { validateRenderedDocumentaryMp4 } from './server/documentaryRenderer.ts';
import { registerDocumentaryRoutes } from './server/documentaryRunner.ts';
import {
  authenticateEmailAccount,
  checkAuthRateLimit,
  clearAuthAttemptBucket,
  clearAuthSessionCookie,
  extractAuthClientKey,
  extractAuthTokenFromRequest,
  issueAuthSessionToken,
  recordAuthAttemptFailure,
  registerEmailAccount,
  resolveAccountOwnerKey,
  resolveAuthenticatedAccount,
  revokeAuthSessionToken,
  setAuthSessionCookie,
  verifyCookieMutationCsrf,
} from './server/auth.ts';
import {
  getFootageCredentialsSummary,
  getPersonalGeminiCredentialStatus,
  recordPersonalGeminiTestResult,
  resolvePersonalGeminiApiKey,
  sanitizeWorkspaceForClient,
  setPersonalGeminiApiKey,
} from './server/providerSecrets.ts';
import {
  consumeFreeGeminiQuota,
  evaluatePaidVeoAccess,
  getBillingProtectionStatus,
  inspectFreeGeminiQuota,
  isOwnerAuthorized,
  isPaidVeoFlagEnabled,
  resolveSessionId,
} from './server/billing.ts';
import { safeOutboundFetch, validateSafeOutboundUrl } from './server/networkGuard.ts';
import {
  YOUTUBE_COST_CHANNELS_LIST,
  YOUTUBE_COST_VIDEOS_INSERT,
  YOUTUBE_SCOPE_READONLY,
  YOUTUBE_SCOPE_UPLOAD,
  YouTubeApiError,
  encryptYouTubeRefreshToken,
  ensureYouTubeQuotaAvailable,
  exchangeBackendOAuthCode,
  executeYouTubeResumableUpload,
  getBackendOAuthConfig,
  getYouTubeSetupGuide,
  normalizeYouTubeQuota,
  recordYouTubeQuotaUsage,
  refreshBackendYouTubeAccessToken,
  revokeGoogleOAuthTokenBestEffort,
  validateYouTubePublishInput,
  verifyYouTubeChannelFromAccessToken,
} from './server/youtube.ts';

const RUNTIME_WEBHOOK_FALLBACK_KEY = crypto.randomBytes(32).toString('hex');
const YT_OAUTH_STATE_COOKIE = 'realm_yt_oauth_state';
const activeYouTubeUploads = new Map<string, YouTubePublishSession>();
const META_ID_REGEX = /^[a-zA-Z0-9._-]{3,80}$/;
const INTERNAL_CONNECTOR_IDS = new Set([
  'free_hindi_neural',
  'gemini_intelligence',
  'free_canvas_animator',
  'ffmpeg_local',
  'gemini_omni_veo',
]);
const ALLOWED_UPLOAD_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.jfif',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
  '.avif',
  '.heic',
  '.heif',
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.ogg',
  '.flac',
  '.webm',
  '.mp4',
  '.mov',
]);
const IMAGE_THUMB_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.jfif',
  '.png',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.avif',
  '.heic',
  '.heif',
]);
const pendingThumbJobs = new Map<string, Promise<boolean>>();
const BLOCKED_UPLOAD_EXTS = new Set([
  '.svg',
  '.html',
  '.htm',
  '.xhtml',
  '.xml',
  '.js',
  '.mjs',
  '.cjs',
  '.php',
  '.sh',
  '.bat',
  '.cmd',
]);

function resolveMode(req: express.Request): WorkspaceMode {
  const header = req.headers['x-workspace-mode'];
  const q = req.query.mode;
  if (header === 'demo' || q === 'demo') return 'demo';
  return 'live';
}

function applyAccountStateToWorkspace(
  state: WorkspaceState,
  personalGemini: { apiKey: string | null; isPersonalByo: boolean; maskedKey: string }
): WorkspaceState {
  const effectiveGeminiOk = isGeminiConfigured(personalGemini.apiKey);
  state.capabilities.geminiConfigured = effectiveGeminiOk;

  const geminiInt = state.integrations.find((i) => i.id === 'gemini_intelligence');
  if (geminiInt) {
    geminiInt.configured = effectiveGeminiOk;
    geminiInt.status = effectiveGeminiOk ? 'connected' : 'unconfigured';
    geminiInt.notes = personalGemini.isPersonalByo
      ? `Using your personal Gemini key (${personalGemini.maskedKey}) from Account Vault ($0.00 developer cost).`
      : geminiInt.notes;
  }

  const veoInt = state.integrations.find((i) => i.id === 'gemini_omni_veo');
  if (veoInt) {
    const unlockedByHost = isPaidVeoFlagEnabled();
    veoInt.configured = personalGemini.isPersonalByo || (effectiveGeminiOk && unlockedByHost);
    veoInt.status = personalGemini.isPersonalByo || (effectiveGeminiOk && unlockedByHost) ? 'connected' : 'unconfigured';
    veoInt.notes = personalGemini.isPersonalByo
      ? `Unlocked with your personal Gemini API key (${personalGemini.maskedKey}). Veo renders bill strictly to your own Google API account ($0.00 developer bill).`
      : unlockedByHost
        ? 'Host-unlocked for owner key.'
        : 'LOCKED by Developer Zero-Bill Shield ($0.00 risk). Sign in and add your own Gemini API key in Account Vault, or use Free Documentary FFmpeg / Canvas ($0.00).';
  }

  return state;
}

async function readReqWorkspace(req: express.Request): Promise<{
  mode: WorkspaceMode;
  sessionId: string | null;
  ownerKey: string | null;
  authUser: PublicUserAccount | null;
  personalGemini: { apiKey: string | null; isPersonalByo: boolean; maskedKey: string };
  state: WorkspaceState;
}> {
  const mode = resolveMode(req);
  const sessionId = resolveSessionId(req);
  const authUser = await resolveAuthenticatedAccount(req);
  const ownerKey = resolveAccountOwnerKey(authUser, sessionId);
  const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
  const state = await readWorkspace(mode, ownerKey);
  state.capabilities.billingProtection = await getBillingProtectionStatus({
    req,
    sessionId,
    authenticatedUser: authUser,
    hasPersonalGeminiKey: personalGemini.isPersonalByo,
    personalGeminiMaskedKey: personalGemini.maskedKey,
  });
  applyAccountStateToWorkspace(state, personalGemini);
  return { mode, sessionId, ownerKey, authUser, personalGemini, state };
}

async function writeReqWorkspace(
  req: express.Request,
  state: WorkspaceState
): Promise<WorkspaceState> {
  const mode = resolveMode(req);
  const sessionId = resolveSessionId(req);
  const authUser = await resolveAuthenticatedAccount(req);
  const ownerKey = resolveAccountOwnerKey(authUser, sessionId);
  const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
  const saved = await writeWorkspace(mode, state, ownerKey);
  saved.capabilities.billingProtection = await getBillingProtectionStatus({
    req,
    sessionId,
    authenticatedUser: authUser,
    hasPersonalGeminiKey: personalGemini.isPersonalByo,
    personalGeminiMaskedKey: personalGemini.maskedKey,
  });
  applyAccountStateToWorkspace(saved, personalGemini);
  return sanitizeWorkspaceForClient(saved);
}

function safeFilename(original: string): string {
  const ext = path.extname(original).replace(/[^a-zA-Z0-9.]/g, '') || '.bin';
  return `${Date.now()}_${crypto.randomUUID().slice(0, 6)}${ext}`;
}

function resolveLocalAssetPath(mediaUrl: string | undefined): string | null {
  if (!mediaUrl) return null;
  if (mediaUrl.startsWith('/api/media/demo/')) {
    return path.join(DEMO_ASSETS_DIR, path.basename(mediaUrl));
  }
  if (mediaUrl.startsWith('/api/media/uploads/')) {
    return path.join(UPLOADS_DIR, path.basename(mediaUrl));
  }
  if (mediaUrl.startsWith('/api/media/audio/')) {
    return path.join(AUDIO_DIR, path.basename(mediaUrl));
  }
  if (mediaUrl.startsWith('/api/media/videos/')) {
    return path.join(VIDEOS_DIR, path.basename(mediaUrl));
  }
  if (mediaUrl.startsWith('/api/media/covers/')) {
    return path.join(COVERS_DIR, path.basename(mediaUrl));
  }
  return null;
}

function extractGoogleAccessTokenHeader(req: express.Request): string {
  const raw = req.headers['x-google-access-token'];
  return typeof raw === 'string' ? raw.trim() : '';
}

async function resolveYouTubeAccessToken(
  req: express.Request,
  connection?: YouTubeConnectionSummary | null
): Promise<string | null> {
  const headerTok = extractGoogleAccessTokenHeader(req);
  if (headerTok) return headerTok;
  if (connection?.encryptedRefreshToken) {
    return refreshBackendYouTubeAccessToken(connection);
  }
  return null;
}

function estimateJobCost(
  state: WorkspaceState,
  qualityTier: QualityTier,
  voiceProvider: VoiceProviderId,
  visualProvider: VisualProviderId,
  durationSec: number,
  veoGate?: { allowed: boolean; billedTo: 'owner' | 'user_byo_gemini' | 'blocked'; reason?: string }
): CostEstimate {
  const mins = Math.max(0.5, durationSec / 60);

  let voiceRate = 0;
  // Standard Gemini 3.8 TTS models (Lite & Flash) run on free-tier eligible standard GEMINI_API_KEY
  if (voiceProvider === 'elevenlabs_webhook') voiceRate = 0.18;

  let visualRate = 0;
  if (visualProvider === 'gemini_omni_veo') visualRate = 0.45;
  else if (visualProvider === 'liveportrait_webhook') visualRate = 0.14;
  else if (visualProvider === 'heygen_webhook') visualRate = 0.6;
  else if (visualProvider === 'custom_paid_video_webhook') visualRate = 0.25;

  const estimatedVoiceUsd = Number((voiceRate * mins).toFixed(4));
  const estimatedVisualUsd = Number((visualRate * mins).toFixed(4));
  const estimatedTotalUsd = Number((estimatedVoiceUsd + estimatedVisualUsd).toFixed(4));

  const isFreeVisual =
    visualProvider === 'ffmpeg_documentary' ||
    visualProvider === 'free_canvas_animator' ||
    visualProvider === 'ffmpeg_local' ||
    visualProvider === 'free_hf_space';

  const isByoPaidProvider =
    voiceProvider === 'elevenlabs_webhook' ||
    visualProvider === 'liveportrait_webhook' ||
    visualProvider === 'heygen_webhook' ||
    visualProvider === 'custom_paid_video_webhook';

  const paidVeoBlockedByServer =
    visualProvider === 'gemini_omni_veo' && veoGate ? !veoGate.allowed : false;

  const billingResponsibility: CostEstimate['billingResponsibility'] =
    paidVeoBlockedByServer
      ? 'blocked_developer_shield'
      : visualProvider === 'gemini_omni_veo'
        ? veoGate?.billedTo === 'owner'
          ? 'owner_authorized'
          : 'user_byo_gemini'
        : isByoPaidProvider
          ? 'tester_byo_provider'
          : 'free_zero_cost';

  const requiresExplicitPaidApproval =
    qualityTier === 'premium' ||
    !isFreeVisual ||
    voiceProvider === 'elevenlabs_webhook' ||
    (state.settings.requireExplicitPaidApproval && estimatedTotalUsd > 0);

  let qualityAdvisory =
    'Gemini 3.8 TTS (Free Tier Eligible) paired with Cinema Multi-Scene FFmpeg Motion Director (>=30s).';
  let recommendedUpgradeTier: QualityTier | undefined;
  let recommendedUpgradeReason: string | undefined;

  if (paidVeoBlockedByServer) {
    qualityAdvisory =
      veoGate?.reason ||
      'Zero-Bill Shield Active ($0.00 developer cost). Sign in with your Email Account and add your own Gemini API key in Account Vault, or use Free Documentary FFmpeg / Canvas ($0.00).';
  } else if (visualProvider === 'gemini_omni_veo' && veoGate?.billedTo === 'user_byo_gemini') {
    qualityAdvisory =
      'Personal Gemini API Key active: Gemini Omni / Veo runs directly against YOUR Google Gemini account ($0.00 developer bill).';
  } else if (isByoPaidProvider) {
    qualityAdvisory =
      'Bring-Your-Own Paid API active: calls authenticate with YOUR token in Integrations so your own provider account gets billed directly ($0.00 developer cost).';
  } else if (visualProvider === 'ffmpeg_documentary') {
    qualityAdvisory =
      'Real Documentary B-Roll Engine active: Pexels + Pixabay moving MP4 footage, dynamic multi-clip pacing, highlighted ASS captions, and ducked ambient bed at $0.00 cost.';
  } else if (qualityTier === 'local_free') {
    const freeVoiceLabel =
      voiceProvider === 'free_hindi_neural'
        ? 'Free Natural Hindi / Indian Neural Voice ($0.00)'
        : voiceProvider === 'gemini_lite_tts' || voiceProvider === 'gemini_flash_tts'
          ? 'Free-Tier Gemini 3.8 Speech Persona ($0.00)'
          : 'Free Studio Audio ($0.00)';
    qualityAdvisory =
      visualProvider === 'free_canvas_animator'
        ? `${freeVoiceLabel} + Cinema Canvas Director active — layered DoF frames, shooting angles, LUT grading, waveform, and >=30s captions at $0.00 cost.`
        : visualProvider === 'free_hf_space'
          ? `${freeVoiceLabel} + Hugging Face ZeroGPU Space adapter selected. Ensure your Gradio Space URL is connected in Integrations.`
          : `${freeVoiceLabel} + 6-Shot FFmpeg Cinema Director active — renders minimum 30s multi-angle cuts, LUT color grades, xfade transitions, and subtitles at $0.00 cost.`;
  } else if (qualityTier === 'balanced' && isFreeVisual) {
    qualityAdvisory =
      'Balanced Mode pairs expressive Gemini 3.8 TTS voiceover (Free-Tier Gemini API Eligible) with multi-angle cinema cuts (>=30s) at $0.00 cost.';
  } else if (qualityTier === 'premium') {
    qualityAdvisory =
      'Premium Realism Mode pairs photorealistic generative/neural motion with local FFmpeg audio muxing, captions, and provenance watermarking.';
  }

  return {
    qualityTier,
    voiceProvider,
    visualProvider,
    estimatedVoiceUsd,
    estimatedVisualUsd,
    estimatedTotalUsd,
    requiresExplicitPaidApproval,
    estimatedProcessingSec: visualProvider === 'gemini_omni_veo' ? 45 : 5,
    qualityAdvisory,
    recommendedUpgradeTier,
    recommendedUpgradeReason,
    paidVeoBlockedByServer,
    billingResponsibility,
    blockReason: paidVeoBlockedByServer ? veoGate?.reason : undefined,
  };
}

function buildHttpNodeRequestConfig(connector: IntegrationConnector): {
  url: string;
  headers: Record<string, string>;
  method: ConnectorHttpMethod;
} {
  let url = (connector.endpointUrl || '').trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (connector.customHeadersJson?.trim()) {
    try {
      const parsed = JSON.parse(connector.customHeadersJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (k.trim() && v !== undefined && v !== null) {
            headers[k.trim()] = String(v);
          }
        }
      }
    } catch {
      // Keep default headers if custom JSON is malformed
    }
  }

  const token = (connector.apiToken || '').trim();
  const authType: ConnectorAuthType = connector.authType || 'bearer';
  const authHeaderName = (connector.authHeaderName || 'Authorization').trim() || 'Authorization';

  if (token) {
    if (authType === 'bearer') {
      headers[authHeaderName] = token.toLowerCase().startsWith('bearer ') ? token : `Bearer ${token}`;
    } else if (authType === 'header_key') {
      headers[authHeaderName] = token;
    } else if (authType === 'basic') {
      headers[authHeaderName] = token.toLowerCase().startsWith('basic ')
        ? token
        : `Basic ${Buffer.from(token).toString('base64')}`;
    } else if (authType === 'query_token' && url) {
      const sep = url.includes('?') ? '&' : '?';
      url = `${url}${sep}${encodeURIComponent(authHeaderName)}=${encodeURIComponent(token)}`;
    }
  }

  return {
    url,
    headers,
    method: connector.httpMethod || 'POST',
  };
}

function renderHttpNodePayload(
  templateJson: string | undefined,
  vars: Record<string, string>
): string {
  const raw = (templateJson || '').trim();
  if (!raw) {
    return JSON.stringify(vars);
  }
  return raw.replace(/\{\{(\w+)\}\}/g, (_match, key) => {
    const val = vars[key] ?? '';
    return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  });
}

function scoreNicheRelevance(text: string, niche: string): number {
  const cleanText = text.toLowerCase();
  const keywords = niche
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 3);
  const generalTerms = ['ai', 'creator', 'video', 'content', 'product', 'tech', 'founder', 'workflow', 'social', 'media'];
  const allTerms = Array.from(new Set([...keywords, ...generalTerms]));
  let hits = 0;
  for (const term of allTerms) {
    if (cleanText.includes(term)) hits += 1;
  }
  return Math.min(98, Math.max(58, 60 + hits * 7));
}

async function dispatchExternalPaidVideoWorker(params: {
  connector: IntegrationConnector;
  vars: Record<string, string>;
  defaultPayload: Record<string, any>;
  outputRawMp4Path: string;
}): Promise<void> {
  const { url, headers, method } = buildHttpNodeRequestConfig(params.connector);
  if (!url) {
    throw new Error(`${params.connector.name} endpoint URL is missing in Integrations.`);
  }
  const hasAuthHeader = Object.keys(headers).some(
    (k) => k.toLowerCase() !== 'content-type'
  );
  const hasQueryToken = url.includes('=') && Boolean(params.connector.apiToken?.trim());
  if (!params.connector.apiToken?.trim() && !hasAuthHeader && !hasQueryToken) {
    throw new Error(
      `${params.connector.name} requires YOUR own API Token / Authorization key in Integrations so the provider bills your account ($0.00 developer bill).`
    );
  }

  const bodyStr =
    method === 'GET'
      ? undefined
      : params.connector.payloadTemplateJson?.trim()
        ? renderHttpNodePayload(params.connector.payloadTemplateJson, params.vars)
        : JSON.stringify(params.defaultPayload);

  const resp = await safeOutboundFetch(
    url,
    {
      method,
      headers,
      body: bodyStr,
    },
    { timeoutMs: 45000, maxRedirects: 2 }
  );

  if (!resp.ok) {
    const errText = (await resp.text().catch(() => '')).slice(0, 220);
    throw new Error(
      `${params.connector.name} returned HTTP ${resp.status}${errText ? `: ${errText}` : ''}. Verify your token and billing balance with that provider.`
    );
  }

  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('video/') || contentType.includes('application/octet-stream')) {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.byteLength < 1024) {
      throw new Error(`${params.connector.name} returned an empty video payload.`);
    }
    await fs.writeFile(params.outputRawMp4Path, buf);
    return;
  }

  const data: any = await resp.json().catch(() => null);
  const remoteVideoUrl =
    data?.videoUrl ||
    data?.video_url ||
    data?.url ||
    data?.data?.video_url ||
    data?.result?.url ||
    (Array.isArray(data?.output) ? data.output[0] : undefined);

  if (!remoteVideoUrl || typeof remoteVideoUrl !== 'string') {
    throw new Error(
      `${params.connector.name} responded HTTP ${resp.status}, but no MP4 stream or videoUrl/video_url JSON field was returned.`
    );
  }

  const dlResp = await safeOutboundFetch(remoteVideoUrl, {}, { timeoutMs: 30000, maxRedirects: 3 });
  if (!dlResp.ok) {
    throw new Error(`Failed to download rendered video from ${params.connector.name} (HTTP ${dlResp.status}).`);
  }
  const vidBuf = Buffer.from(await dlResp.arrayBuffer());
  if (vidBuf.byteLength < 1024) {
    throw new Error(`${params.connector.name} returned an invalid video URL payload.`);
  }
  await fs.writeFile(params.outputRawMp4Path, vidBuf);
}

async function startServer() {
  await ensureInitialized();

  const app = express();
  app.use(express.json({ limit: '25mb' }));

  // CSRF check for cookie-authenticated API mutations
  app.use('/api', (req, res, next) => {
    if (!verifyCookieMutationCsrf(req)) {
      return res.status(403).json({ error: 'Cross-site mutation blocked by CSRF verification.' });
    }
    next();
  });

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
      filename: (_req, file, cb) => cb(null, safeFilename(file.originalname)),
    }),
    limits: { fileSize: 100 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      const mime = String(file.mimetype || '').toLowerCase();
      if (BLOCKED_UPLOAD_EXTS.has(ext) || mime.includes('svg') || mime.includes('html') || mime.includes('javascript')) {
        return cb(new Error('Unsupported or unsafe file type for media upload.'));
      }
      const mimeOk =
        mime.startsWith('image/') ||
        mime.startsWith('audio/') ||
        mime.startsWith('video/') ||
        mime === 'application/octet-stream';
      const extOk = !ext || ALLOWED_UPLOAD_EXTS.has(ext);
      if (!mimeOk || !extOk) {
        return cb(new Error('Only image, audio, and MP4/WebM/MOV media files are accepted.'));
      }
      cb(null, true);
    },
  });

  const ensureWorkspaceSessionCookie = (req: express.Request, res: express.Response) => {
    const sid = resolveSessionId(req);
    if (!sid) return;
    const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
    const isHttps = req.secure || xfProto.includes('https');
    res.setHeader(
      'Set-Cookie',
      [
        `tf_workspace_session=${encodeURIComponent(sid)}`,
        'Path=/',
        'Max-Age=1209600',
        'HttpOnly',
        ...(isHttps ? ['Secure', 'SameSite=None', 'Partitioned'] : ['SameSite=Lax']),
      ].join('; ')
    );
  };

  const extractWorkspaceCookie = (req: express.Request): string | null => {
    const cookieHeader = String(req.headers.cookie || '');
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      if (part.slice(0, idx).trim() === 'tf_workspace_session') {
        const val = decodeURIComponent(part.slice(idx + 1).trim());
        if (/^[a-zA-Z0-9_-]{8,64}$/.test(val)) return val;
      }
    }
    return null;
  };

  const guardMediaAccess = async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const cleanFile = path.basename(req.path || '');
    if (cleanFile.startsWith('demo_')) {
      return next();
    }
    const authUser = await resolveAuthenticatedAccount(req);
    const sid = resolveSessionId(req) || extractWorkspaceCookie(req);
    if (!authUser && !sid) {
      return res.status(401).json({ error: 'Workspace session or sign-in required for media access.' });
    }
    if (authUser) {
      const [liveWs, demoWs] = await Promise.all([
        readWorkspace('live', authUser.id).catch(() => null),
        readWorkspace('demo', authUser.id).catch(() => null),
      ]);
      const ownsFile = [liveWs, demoWs].some((ws) => {
        if (!ws) return false;
        const urls = [
          ...ws.twin.faceAssets.map((f) => f.url),
          ...ws.twin.voiceSamples.map((v) => v.url),
          ...(ws.assets || []).map((a) => a.url),
          ...ws.videos.flatMap((v) => [v.videoUrl, v.thumbnailUrl, v.audioUrl || '']),
          ...ws.auditions.map((a) => a.audioUrl),
        ];
        return urls.some((u) => u && path.basename(u) === cleanFile);
      });
      if (!ownsFile) {
        return res.status(403).json({ error: 'You do not have access to this media asset.' });
      }
    }
    next();
  };

  // Safe local media static routes with nosniff & owner verification
  await fs.mkdir(SCENE_CACHE_DIR, { recursive: true });
  const UPLOAD_THUMBS_DIR = path.join(UPLOADS_DIR, 'thumbs');
  await fs.mkdir(UPLOAD_THUMBS_DIR, { recursive: true });
  app.use('/api/media/uploads', guardMediaAccess, async (req, res, next) => {
    if (req.query.thumb !== '1') return next();
    const cleanFile = path.basename(req.path || '');
    const ext = path.extname(cleanFile).toLowerCase();
    if (!cleanFile || !IMAGE_THUMB_EXTS.has(ext)) return next();

    const srcPath = path.join(UPLOADS_DIR, cleanFile);
    const thumbPath = path.join(UPLOAD_THUMBS_DIR, `${cleanFile}.jpg`);
    try {
      await fs.access(srcPath);
      const hasThumb = await fs
        .access(thumbPath)
        .then(() => true)
        .catch(() => false);
      if (!hasThumb) {
        let inflight = pendingThumbJobs.get(cleanFile);
        if (!inflight) {
          inflight = createUploadImageThumbnail(srcPath, thumbPath).finally(() => {
            pendingThumbJobs.delete(cleanFile);
          });
          pendingThumbJobs.set(cleanFile, inflight);
        }
        const ok = await inflight;
        if (!ok) return next();
      }
      res.setHeader('Cache-Control', 'private, max-age=86400');
      return res.sendFile(thumbPath);
    } catch {
      return next();
    }
  });
  app.use('/api', (req, res, next) => {
    const headerSid = resolveSessionId(req);
    if (headerSid && extractWorkspaceCookie(req) !== headerSid) {
      ensureWorkspaceSessionCookie(req, res);
    }
    next();
  });

  app.use('/api/media/uploads', guardMediaAccess, express.static(UPLOADS_DIR));
  app.use('/api/media/audio', guardMediaAccess, express.static(AUDIO_DIR));
  app.use('/api/media/videos', guardMediaAccess, async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const cleanFile = path.basename(req.path || '');
    if (!cleanFile || !cleanFile.endsWith('.mp4')) return next();

    const filePath = path.join(VIDEOS_DIR, cleanFile);
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) return next();
      const fileSize = stat.size;
      const MAX_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB chunks keep every 206 response far below Cloud Run's 32 MB ceiling

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      if (req.query.download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="${cleanFile}"`);
      }

      const rangeHeader = String(req.headers.range || '');
      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d*)-(\d*)/i);
        if (!match) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).end();
        }
        let start = match[1] ? Number.parseInt(match[1], 10) : 0;
        let end = match[2] ? Number.parseInt(match[2], 10) : fileSize - 1;
        if (!match[1] && match[2]) {
          const suffix = Number.parseInt(match[2], 10);
          start = Math.max(0, fileSize - suffix);
          end = fileSize - 1;
        }
        if (Number.isNaN(start) || Number.isNaN(end) || start >= fileSize || start < 0 || end < start) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).end();
        }
        end = Math.min(end, fileSize - 1, start + MAX_CHUNK_BYTES - 1);
        const chunkLen = end - start + 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
        res.setHeader('Content-Length', String(chunkLen));
        if (req.method === 'HEAD') return res.end();
        return fsSync.createReadStream(filePath, { start, end }).pipe(res);
      }

      res.setHeader('Content-Length', String(fileSize));
      if (req.method === 'HEAD') return res.end();
      return fsSync.createReadStream(filePath).pipe(res);
    } catch {
      return next();
    }
  });
  app.use('/api/media/videos', guardMediaAccess, express.static(VIDEOS_DIR));
  app.use('/api/media/covers', guardMediaAccess, express.static(COVERS_DIR));
  app.use('/api/media/scenes', guardMediaAccess, express.static(SCENE_CACHE_DIR));
  app.use(
    '/api/media/demo',
    (_req, res, next) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      next();
    },
    express.static(DEMO_ASSETS_DIR)
  );

  // Health check endpoint
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, status: 'ready', uptimeSec: Math.round(process.uptime()) });
  });

  // Zero-Bill Status (Free Tier + Personal BYO Gemini status; Stripe completely removed)
  app.get('/api/billing/status', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const sessionId = resolveSessionId(req);
      const ownerKey = resolveAccountOwnerKey(authUser, sessionId);
      const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
      res.json(
        await getBillingProtectionStatus({
          req,
          sessionId,
          authenticatedUser: authUser,
          hasPersonalGeminiKey: personalGemini.isPersonalByo,
          personalGeminiMaskedKey: personalGemini.maskedKey,
        })
      );
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Built-in Email & Password Accounts (HttpOnly cookie session — never echoes tokens in /me JSON)
  app.get('/api/auth/me', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      res.json({
        authenticated: Boolean(authUser),
        user: authUser,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to inspect auth session.' });
    }
  });

  app.post('/api/auth/register', async (req, res) => {
    const { email, password, displayName } = req.body || {};
    const emailStr = String(email || '');
    const ipKey = extractAuthClientKey(req);
    const emailKey = extractAuthClientKey(req, emailStr);
    const ipLimit = checkAuthRateLimit(ipKey, { maxAttempts: 20 });
    const emailLimit = checkAuthRateLimit(emailKey, { maxAttempts: 10 });
    if (!ipLimit.allowed || !emailLimit.allowed) {
      const waitSec = ipLimit.retryAfterSec || emailLimit.retryAfterSec || 60;
      return res.status(429).json({
        error: `Too many account registration attempts. Please try again in ${Math.ceil(waitSec / 60)} minute(s).`,
      });
    }
    try {
      const user = await registerEmailAccount({
        email: emailStr,
        password: String(password || ''),
        displayName: typeof displayName === 'string' ? displayName : undefined,
      });
      clearAuthAttemptBucket(emailKey);
      const { token } = await issueAuthSessionToken(user.id);
      setAuthSessionCookie(res, req, token);

      const mode = resolveMode(req);
      const liveState = await readWorkspace('live', user.id);
      liveState.settings.creatorEmail = user.email;
      if (!liveState.twin.personality.creatorName) {
        liveState.twin.personality.creatorName = user.displayName;
      }
      appendAuditLog(liveState, {
        actor: user.displayName,
        category: 'security',
        action: 'Email Account Created ($0.00 Free Store)',
        detail: `Registered ${user.email} with isolated workspace & personal API Key Vault.`,
      });
      await writeWorkspace('live', liveState, user.id);

      const activeState = mode === 'live' ? liveState : await readWorkspace('demo', user.id);
      const sessionId = resolveSessionId(req);
      const personalGemini = await resolvePersonalGeminiApiKey(user.id);
      activeState.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: user,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey,
      });
      applyAccountStateToWorkspace(activeState, personalGemini);

      res.status(201).json({ user, token, workspace: sanitizeWorkspaceForClient(activeState) });
    } catch (err: any) {
      recordAuthAttemptFailure(ipKey);
      recordAuthAttemptFailure(emailKey);
      res.status(err?.status || 400).json({ error: err.message || 'Registration failed.' });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    const { email, password } = req.body || {};
    const emailStr = String(email || '');
    const ipKey = extractAuthClientKey(req);
    const emailKey = extractAuthClientKey(req, emailStr);
    const ipLimit = checkAuthRateLimit(ipKey, { maxAttempts: 25 });
    const emailLimit = checkAuthRateLimit(emailKey, { maxAttempts: 10 });
    if (!ipLimit.allowed || !emailLimit.allowed) {
      const waitSec = ipLimit.retryAfterSec || emailLimit.retryAfterSec || 60;
      return res.status(429).json({
        error: `Too many sign-in attempts. Please try again in ${Math.ceil(waitSec / 60)} minute(s).`,
      });
    }
    try {
      const user = await authenticateEmailAccount({
        email: emailStr,
        password: String(password || ''),
      });
      clearAuthAttemptBucket(emailKey);
      const { token } = await issueAuthSessionToken(user.id);
      setAuthSessionCookie(res, req, token);

      const mode = resolveMode(req);
      const sessionId = resolveSessionId(req);
      const personalGemini = await resolvePersonalGeminiApiKey(user.id);
      const workspace = await readWorkspace(mode, user.id);
      workspace.settings.creatorEmail = user.email;
      workspace.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: user,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey,
      });
      applyAccountStateToWorkspace(workspace, personalGemini);

      res.json({ user, token, workspace: sanitizeWorkspaceForClient(workspace) });
    } catch (err: any) {
      recordAuthAttemptFailure(ipKey);
      recordAuthAttemptFailure(emailKey);
      res.status(err?.status || 401).json({ error: err.message || 'Sign in failed.' });
    }
  });

  app.post('/api/auth/logout', async (req, res) => {
    try {
      const { token } = extractAuthTokenFromRequest(req);
      await revokeAuthSessionToken(token);
      clearAuthSessionCookie(res, req);

      const mode = resolveMode(req);
      const sessionId = resolveSessionId(req);
      const personalGemini = await resolvePersonalGeminiApiKey(sessionId);
      const workspace = await readWorkspace(mode, sessionId);
      workspace.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: null,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey,
      });
      applyAccountStateToWorkspace(workspace, personalGemini);

      res.json({ ok: true, workspace: sanitizeWorkspaceForClient(workspace) });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Logout failed.' });
    }
  });

  // Personal API Key Vault (Per-Account Encrypted/Isolated Server Store — Never Echoes Raw Keys)
  app.get('/api/account/vault', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const [gemini, footage] = await Promise.all([
        getPersonalGeminiCredentialStatus(ownerKey),
        getFootageCredentialsSummary(ownerKey),
      ]);
      const vault: AccountVaultSummary = {
        signedIn: Boolean(authUser),
        account: authUser,
        gemini,
        footage,
      };
      res.json(vault);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to read Account Vault.' });
    }
  });

  app.put('/api/account/vault/gemini', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      if (!authUser) {
        return res.status(401).json({
          error: 'Sign in with an email account first to save your personal Gemini API key.',
        });
      }
      const apiKey = String(req.body?.apiKey || '');
      const geminiStatus = await setPersonalGeminiApiKey({
        ownerKey: authUser.id,
        apiKey,
      });
      const mode = resolveMode(req);
      const sessionId = resolveSessionId(req);
      const personalGemini = await resolvePersonalGeminiApiKey(authUser.id);
      const state = await readWorkspace(mode, authUser.id);
      appendAuditLog(state, {
        actor: authUser.displayName,
        category: 'security',
        action: apiKey.trim()
          ? 'Saved Personal Gemini API Key (Account Vault)'
          : 'Cleared Personal Gemini API Key',
        detail: apiKey.trim()
          ? `Masked key ${geminiStatus.maskedKey} stored server-only. Veo & Gemini features bill your own key.`
          : 'Reverted to free-tier protected preview defaults.',
      });
      const savedWorkspace = await writeWorkspace(mode, state, authUser.id);
      savedWorkspace.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: authUser,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey,
      });
      applyAccountStateToWorkspace(savedWorkspace, personalGemini);

      const vault: AccountVaultSummary = {
        signedIn: true,
        account: authUser,
        gemini: geminiStatus,
        footage: await getFootageCredentialsSummary(authUser.id),
      };
      res.json({ vault, workspace: sanitizeWorkspaceForClient(savedWorkspace) });
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Could not update personal Gemini API key.' });
    }
  });

  app.post('/api/account/vault/gemini/test', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      if (!authUser) {
        return res.status(401).json({
          error: 'Sign in with an email account first to test and verify your personal Gemini key.',
        });
      }
      const pendingRaw = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
      let keyToTest = pendingRaw;
      if (!keyToTest) {
        const stored = await resolvePersonalGeminiApiKey(authUser.id);
        keyToTest = stored.apiKey || '';
      }
      if (!keyToTest) {
        return res.status(400).json({ error: 'Enter or save a personal Gemini API key before testing.' });
      }

      const result = await testGeminiApiKey(keyToTest);
      const geminiStatus = await recordPersonalGeminiTestResult({
        ownerKey: authUser.id,
        ok: result.ok,
        message: result.message,
      });
      res.json({
        ok: result.ok,
        message: result.message,
        gemini: geminiStatus,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Personal Gemini API key check failed.' });
    }
  });

  // Get workspace state (also binds HttpOnly workspace session cookie for media tags)
  app.get('/api/workspace', async (req, res) => {
    try {
      ensureWorkspaceSessionCookie(req, res);
      const { state } = await readReqWorkspace(req);
      res.json(sanitizeWorkspaceForClient(state));
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to load workspace.' });
    }
  });

  // Unified 15-Category Asset & Identity Vault (Module A, C05, C11)
  const VALID_ASSET_CATEGORIES = new Set<AssetCategory>([
    'face_photo',
    'reference_video',
    'voice_sample',
    'cloned_voice_profile',
    'avatar_preset',
    'background_plate',
    'stock_video',
    'stock_image',
    'music_track',
    'sound_effect',
    'brand_logo',
    'watermark_badge',
    'rendered_video',
    'thumbnail',
    'caption_template',
  ]);

  app.get('/api/assets', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const cat = typeof req.query.category === 'string' ? req.query.category.trim() : '';
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
      let items = state.assets || [];
      if (cat && cat !== 'all') {
        items = items.filter((a) => a.category === cat);
      }
      if (q) {
        items = items.filter(
          (a) =>
            a.title.toLowerCase().includes(q) ||
            a.licenseLabel.toLowerCase().includes(q) ||
            a.ownerName.toLowerCase().includes(q)
        );
      }
      res.json({ assets: items });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to list assets.' });
    }
  });

  app.post('/api/assets/upload', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No media file received.' });
      const rawCategory = String(req.body.category || 'face_photo').trim() as AssetCategory;
      const category: AssetCategory = VALID_ASSET_CATEGORIES.has(rawCategory)
        ? rawCategory
        : 'face_photo';
      const title = String(req.body.title || req.body.label || req.file.originalname).trim().slice(0, 140);

      const uploadKind: 'image' | 'video' | 'audio' =
        req.file.mimetype.startsWith('video/') || category === 'reference_video' || category === 'stock_video' || category === 'rendered_video'
          ? 'video'
          : req.file.mimetype.startsWith('audio/') || category === 'voice_sample' || category === 'music_track' || category === 'sound_effect'
            ? 'audio'
            : 'image';

      const opt = await optimizeUploadedMedia1080p({
        filePath: req.file.path,
        mimeType: req.file.mimetype,
        originalName: req.file.originalname,
        kind: uploadKind,
      });

      const fileBytes = await fs.readFile(opt.finalPath);
      const sha256 = sha256BufferHex(fileBytes);

      const { state, authUser } = await readReqWorkspace(req);
      const existingDup = (state.assets || []).find(
        (a) => a.sha256 === sha256 && a.category === category
      );
      if (existingDup) {
        await fs.unlink(opt.finalPath).catch(() => {});
        return res.json({
          duplicateDetected: true,
          asset: existingDup,
          optimization: opt,
          workspace: { ...sanitizeWorkspaceForClient(state), lastUploadOptimization: opt },
        });
      }

      const url = `/api/media/uploads/${opt.finalFilename}`;
      const durationSec =
        opt.durationSec ??
        (uploadKind !== 'image' ? await getMediaDurationSec(opt.finalPath).catch(() => undefined) : undefined);
      const now = new Date().toISOString();
      const ownerName =
        String(req.body.ownerName || state.twin.personality.creatorName || authUser?.displayName || 'Creator')
          .trim()
          .slice(0, 100);
      const commercialUsePermitted = String(req.body.commercialUsePermitted ?? 'true') !== 'false';
      const attributionRequired = String(req.body.attributionRequired ?? 'false') === 'true';
      const attributionText = String(req.body.attributionText || '').trim().slice(0, 240);
      const licenseLabel =
        String(req.body.licenseLabel || 'Creator Uploaded Commercial Asset').trim().slice(0, 140);
      const sourceType = (['user_upload', 'stock_pexels', 'stock_pixabay', 'studio_render', 'system_preset'].includes(
        String(req.body.sourceType || '')
      )
        ? req.body.sourceType
        : 'user_upload') as AssetProvenanceSource;

      let linkedTwinId: string | undefined;
      if (category === 'face_photo' || category === 'reference_video') {
        const faceId = `face_${crypto.randomUUID().slice(0, 8)}`;
        const faceCat = (req.body.faceCategory ||
          (category === 'reference_video' ? 'reference_video' : 'front')) as FaceCategory;
        state.twin.faceAssets.unshift({
          id: faceId,
          category: faceCat,
          label: title,
          url,
          mimeType: opt.mimeType,
          filename: req.file.originalname,
          sizeBytes: opt.finalBytes,
          width: opt.width,
          height: opt.height,
          uploadedAt: now,
        });
        linkedTwinId = `face:${faceId}`;
      } else if (category === 'voice_sample') {
        const voiceId = `voice_${crypto.randomUUID().slice(0, 8)}`;
        state.twin.voiceSamples.unshift({
          id: voiceId,
          label: title,
          language: (req.body.language || state.twin.personality.primaryLanguage || 'English') as TwinLanguage,
          emotion: (req.body.emotion || 'Conversational') as any,
          url,
          mimeType: opt.mimeType,
          filename: req.file.originalname,
          sizeBytes: opt.finalBytes,
          durationSec,
          verified: false,
          uploadedAt: now,
        });
        linkedTwinId = `voice:${voiceId}`;
      }

      const record: UnifiedAssetRecord = {
        id: `ast_${crypto.randomUUID().slice(0, 10)}`,
        category,
        title,
        url,
        mimeType: opt.mimeType,
        filename: req.file.originalname,
        sizeBytes: opt.finalBytes,
        sha256,
        width: opt.width,
        height: opt.height,
        durationSec,
        ownerName,
        sourceType,
        licenseLabel,
        commercialUsePermitted,
        attributionRequired,
        attributionText: attributionText || undefined,
        consentAttested: Boolean(state.twin.consent.attested),
        usedInVideoIds: [],
        linkedTwinId,
        createdAt: now,
        updatedAt: now,
      };
      state.assets = [record, ...(state.assets || [])];

      appendAuditLog(state, {
        actor: ownerName,
        category: 'identity',
        action: `Asset Uploaded (${category})`,
        detail: `${title} · ${opt.summary} · SHA-256 ${sha256.slice(0, 12)}`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.status(201).json({
        duplicateDetected: false,
        asset: record,
        optimization: opt,
        workspace: { ...saved, lastUploadOptimization: opt },
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Asset upload failed.' });
    }
  });

  app.patch('/api/assets/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const asset = (state.assets || []).find((a) => a.id === req.params.id);
      if (!asset) return res.status(404).json({ error: 'Asset not found.' });
      const b = req.body || {};
      if (typeof b.title === 'string' && b.title.trim()) asset.title = b.title.trim().slice(0, 140);
      if (typeof b.licenseLabel === 'string' && b.licenseLabel.trim()) {
        asset.licenseLabel = b.licenseLabel.trim().slice(0, 140);
      }
      if (typeof b.commercialUsePermitted === 'boolean') {
        asset.commercialUsePermitted = b.commercialUsePermitted;
      }
      if (typeof b.attributionRequired === 'boolean') {
        asset.attributionRequired = b.attributionRequired;
      }
      if (typeof b.attributionText === 'string') {
        asset.attributionText = b.attributionText.trim().slice(0, 240) || undefined;
      }
      asset.updatedAt = new Date().toISOString();
      const saved = await writeReqWorkspace(req, state);
      res.json({ asset, workspace: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Could not update asset.' });
    }
  });

  app.delete('/api/assets/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const target = (state.assets || []).find((a) => a.id === req.params.id);
      if (!target) return res.status(404).json({ error: 'Asset not found.' });

      const forceDelete = String(req.query.force || '') === 'true';
      const dependentVideos = state.videos.filter(
        (v) =>
          target.usedInVideoIds.includes(v.id) ||
          v.videoUrl === target.url ||
          v.thumbnailUrl === target.url ||
          v.audioUrl === target.url
      );
      const dependentDrafts = state.publishingDrafts.filter(
        (d) => d.videoUrl === target.url || d.thumbnailUrl === target.url
      );

      if ((dependentVideos.length > 0 || dependentDrafts.length > 0) && !forceDelete) {
        return res.status(409).json({
          error: `Asset is referenced by ${dependentVideos.length} video(s) and ${dependentDrafts.length} publishing draft(s). Pass ?force=true to confirm removal.`,
          dependencies: {
            videos: dependentVideos.map((v) => ({ id: v.id, title: v.title })),
            drafts: dependentDrafts.map((d) => ({ id: d.id, title: d.videoTitle })),
          },
        });
      }

      state.assets = (state.assets || []).filter((a) => a.id !== req.params.id);
      if (target.linkedTwinId?.startsWith('face:')) {
        const fid = target.linkedTwinId.slice('face:'.length);
        state.twin.faceAssets = state.twin.faceAssets.filter((f) => f.id !== fid);
      } else if (target.linkedTwinId?.startsWith('voice:')) {
        const vid = target.linkedTwinId.slice('voice:'.length);
        state.twin.voiceSamples = state.twin.voiceSamples.filter((v) => v.id !== vid);
      }
      if (target.url.startsWith('/api/media/uploads/')) {
        const fname = path.basename(target.url);
        await fs.unlink(path.join(UPLOADS_DIR, fname)).catch(() => {});
        await fs.unlink(path.join(UPLOAD_THUMBS_DIR, `${fname}.jpg`)).catch(() => {});
      }

      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'identity',
        action: 'Asset Removed',
        detail: `${target.title} (${target.category}) removed${forceDelete ? ' (forced)' : ''}.`,
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Upload Face / Reference Clip (1080p Full HD auto-optimized, SHA-256 deduplicated & synced with Asset Vault)
  app.post('/api/twin/upload-face', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No image or video file received.' });
      const category = (req.body.category || 'front') as FaceCategory;
      const label = String(req.body.label || req.file.originalname);
      const uploadKind =
        category === 'reference_video' || req.file.mimetype.startsWith('video/') ? 'video' : 'image';

      const opt = await optimizeUploadedMedia1080p({
        filePath: req.file.path,
        mimeType: req.file.mimetype,
        originalName: req.file.originalname,
        kind: uploadKind,
      });

      const fileBytes = await fs.readFile(opt.finalPath);
      const sha256 = sha256BufferHex(fileBytes);

      const { state } = await readReqWorkspace(req);
      const faceId = `face_${crypto.randomUUID().slice(0, 8)}`;
      const url = `/api/media/uploads/${opt.finalFilename}`;
      const now = new Date().toISOString();
      state.twin.faceAssets.unshift({
        id: faceId,
        category,
        label,
        url,
        mimeType: opt.mimeType,
        filename: req.file.originalname,
        sizeBytes: opt.finalBytes,
        width: opt.width,
        height: opt.height,
        uploadedAt: now,
      });

      const assetCat: AssetCategory = uploadKind === 'video' ? 'reference_video' : 'face_photo';
      state.assets = [
        {
          id: `ast_${faceId}`,
          linkedTwinId: `face:${faceId}`,
          category: assetCat,
          title: label,
          url,
          mimeType: opt.mimeType,
          filename: req.file.originalname,
          sizeBytes: opt.finalBytes,
          sha256,
          width: opt.width,
          height: opt.height,
          durationSec: opt.durationSec,
          faceCategory: category,
          ownerName: state.twin.personality.creatorName || 'Creator',
          sourceType: 'user_upload',
          licenseLabel: 'Creator Owned Biometric / Reference Asset',
          commercialUsePermitted: true,
          attributionRequired: false,
          consentAttested: Boolean(state.twin.consent.attested),
          usedInVideoIds: [],
          createdAt: now,
          updatedAt: now,
        },
        ...(state.assets || []),
      ];

      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'identity',
        action: 'Face Reference Added',
        detail: `${label} (${category}) · ${opt.summary} · SHA-256 ${sha256.slice(0, 12)}.`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ ...saved, lastUploadOptimization: opt });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Face upload failed.' });
    }
  });

  // Browse Demo Mode face assets from Live Workspace for selective or 1-click import
  app.get('/api/twin/demo-assets', async (req, res) => {
    try {
      const { ownerKey, state: currentState } = await readReqWorkspace(req);
      const demoWs = await readWorkspace('demo', ownerKey);
      const existingShas = new Set((currentState.assets || []).map((a) => a.sha256).filter(Boolean));
      const existingLabels = new Set(
        currentState.twin.faceAssets.map((f) => `${f.category}:${f.filename}`.toLowerCase())
      );

      const assets = await Promise.all(
        demoWs.twin.faceAssets.map(async (f) => {
          const diskPath = resolveLocalAssetPath(f.url);
          let availableOnDisk = false;
          let sha = '';
          if (diskPath) {
            try {
              const buf = await fs.readFile(diskPath);
              availableOnDisk = buf.length > 0;
              sha = sha256BufferHex(buf);
            } catch {
              availableOnDisk = false;
            }
          }
          const alreadyImported =
            (Boolean(sha) && existingShas.has(sha)) ||
            existingLabels.has(`${f.category}:${f.filename}`.toLowerCase());
          return {
            ...f,
            availableOnDisk,
            alreadyImported,
          };
        })
      );

      res.json({ assets: assets.filter((a) => a.availableOnDisk) });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to read Demo Mode assets.' });
    }
  });

  // Copy selected (or all) Demo Mode images/clips safely into Live Workspace vault
  app.post('/api/twin/import-demo-assets', async (req, res) => {
    try {
      const { ownerKey, state } = await readReqWorkspace(req);
      const demoWs = await readWorkspace('demo', ownerKey);
      const assetIds: string[] = Array.isArray(req.body?.assetIds)
        ? req.body.assetIds.map((x: unknown) => String(x || ''))
        : [];
      const importAll = Boolean(req.body?.importAll);

      const candidates = importAll
        ? demoWs.twin.faceAssets
        : demoWs.twin.faceAssets.filter((f) => assetIds.includes(f.id));

      if (candidates.length === 0) {
        return res.status(400).json({ error: 'Select at least one Demo Mode image or click Import All.' });
      }

      const existingShas = new Set((state.assets || []).map((a) => a.sha256).filter(Boolean));
      let importedCount = 0;
      let skippedDuplicates = 0;
      const now = new Date().toISOString();

      for (const item of candidates) {
        const srcPath = resolveLocalAssetPath(item.url);
        if (!srcPath) continue;
        let bytes: Buffer;
        try {
          bytes = await fs.readFile(srcPath);
        } catch {
          continue;
        }
        if (bytes.length === 0) continue;

        const sha256 = sha256BufferHex(bytes);
        if (existingShas.has(sha256)) {
          skippedDuplicates++;
          continue;
        }
        existingShas.add(sha256);

        const ext = path.extname(item.filename || srcPath) || '.jpg';
        const destName = `imp_${Date.now()}_${crypto.randomUUID().slice(0, 6)}${ext}`;
        const destPath = path.join(UPLOADS_DIR, destName);
        await fs.copyFile(srcPath, destPath);

        const faceId = `face_${crypto.randomUUID().slice(0, 8)}`;
        const url = `/api/media/uploads/${destName}`;
        const isVid = item.mimeType?.startsWith('video/') || item.category === 'reference_video';

        state.twin.faceAssets.unshift({
          id: faceId,
          category: item.category,
          label: item.label,
          url,
          mimeType: item.mimeType || 'image/jpeg',
          filename: item.filename || destName,
          sizeBytes: bytes.length,
          width: item.width,
          height: item.height,
          uploadedAt: now,
        });

        state.assets = [
          {
            id: `ast_${faceId}`,
            linkedTwinId: `face:${faceId}`,
            category: isVid ? 'reference_video' : 'face_photo',
            title: item.label,
            url,
            mimeType: item.mimeType || 'image/jpeg',
            filename: item.filename || destName,
            sizeBytes: bytes.length,
            sha256,
            width: item.width,
            height: item.height,
            faceCategory: item.category,
            ownerName: state.twin.personality.creatorName || 'Creator',
            sourceType: 'user_upload',
            licenseLabel: 'Imported from Demo Mode Showcase',
            commercialUsePermitted: true,
            attributionRequired: false,
            consentAttested: Boolean(state.twin.consent.attested),
            usedInVideoIds: [],
            createdAt: now,
            updatedAt: now,
          },
          ...(state.assets || []),
        ];
        importedCount++;
      }

      if (importedCount > 0) {
        appendAuditLog(state, {
          actor: state.twin.personality.creatorName || 'Creator',
          category: 'identity',
          action: 'Imported Demo Mode Photos',
          detail: `Imported ${importedCount} Demo Mode asset(s) into Live Workspace (${skippedDuplicates} duplicate(s) skipped).`,
        });
      }

      const saved = await writeReqWorkspace(req, state);
      res.json({ importedCount, skippedDuplicates, workspace: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Demo asset import failed.' });
    }
  });

  app.delete('/api/twin/face/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const target = state.twin.faceAssets.find((f) => f.id === req.params.id);
      state.twin.faceAssets = state.twin.faceAssets.filter((f) => f.id !== req.params.id);
      state.assets = (state.assets || []).filter(
        (a) => a.linkedTwinId !== `face:${req.params.id}` && a.id !== `ast_${req.params.id}`
      );
      if (target && target.url.startsWith('/api/media/uploads/')) {
        const fname = path.basename(target.url);
        await fs.unlink(path.join(UPLOADS_DIR, fname)).catch(() => {});
        await fs.unlink(path.join(UPLOAD_THUMBS_DIR, `${fname}.jpg`)).catch(() => {});
      }
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'identity',
        action: 'Face Reference Removed',
        detail: `Removed face reference ${target?.label || req.params.id}.`,
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Upload Voice Sample (file or mic recording) with automatic speech-clear AAC compression
  app.post('/api/twin/upload-voice', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No audio recording received.' });

      const label = String(req.body.label || req.file.originalname || 'Voice Sample');
      const language = (req.body.language || 'English') as TwinLanguage;
      const emotion = req.body.emotion || 'Conversational';

      const opt = await optimizeUploadedMedia1080p({
        filePath: req.file.path,
        mimeType: req.file.mimetype || 'audio/webm',
        originalName: req.file.originalname,
        kind: 'audio',
      });
      const durationSec = opt.durationSec || (await getMediaDurationSec(opt.finalPath));

      const { state } = await readReqWorkspace(req);
      state.twin.voiceSamples.unshift({
        id: `voice_${crypto.randomUUID().slice(0, 8)}`,
        label,
        language,
        emotion,
        url: `/api/media/uploads/${opt.finalFilename}`,
        mimeType: opt.mimeType,
        filename: req.file.originalname,
        sizeBytes: opt.finalBytes,
        durationSec: durationSec || undefined,
        verified: false,
        uploadedAt: new Date().toISOString(),
      });

      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'identity',
        action: 'Voice Sample Added',
        detail: `${label} (${language} · ${emotion}) · ${opt.summary}.`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ ...saved, lastUploadOptimization: opt });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Voice upload failed.' });
    }
  });

  // Build & save custom Own Voice Persona Engine from an uploaded/recorded sample
  app.post('/api/twin/custom-voice', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const {
        sampleId,
        name,
        language,
        baseVoiceId,
        pitchOffsetHz,
        warmthEqProfile,
        prosodyPreset,
        pace,
        naturalPauses,
      } = (req.body || {}) as {
        sampleId?: string;
        name?: string;
        language?: TwinLanguage;
        baseVoiceId?: string;
        pitchOffsetHz?: number;
        warmthEqProfile?: VoiceWarmthEqProfile;
        prosodyPreset?: VoiceProsodyPreset;
        pace?: number;
        naturalPauses?: boolean;
      };

      const sample =
        (sampleId ? state.twin.voiceSamples.find((v) => v.id === sampleId) : undefined) ||
        state.twin.voiceSamples[0];
      if (!sample) {
        return res.status(400).json({
          error: 'Upload or record at least one voice sample first so Own Voice can calibrate to your recording.',
        });
      }

      const localPath = resolveLocalAssetPath(sample.url);
      const acoustics = localPath
        ? await analyzeVoiceSampleAcoustics(localPath)
        : {
            durationSec: sample.durationSec || 10,
            rmsDb: -19,
            crestFactorDb: 12,
            pitchWarmth: 'warm' as VoicePitchWarmth,
            pitchOffsetHz: -3,
            warmthEqProfile: 'deep_warm' as VoiceWarmthEqProfile,
            recommendedPace: 0.98,
            recommendedProsodyPreset: 'warm_storyteller' as VoiceProsodyPreset,
            measuredSummary: `${sample.durationSec || 10}s sample · Studio warm baseline (-3Hz)`,
          };

      const effLanguage: TwinLanguage = language || sample.language || state.twin.personality.primaryLanguage || 'Hindi';
      const defaultBaseVoice =
        effLanguage === 'English'
          ? 'en-US-AvaMultilingualNeural'
          : effLanguage === 'Hindi'
            ? 'en-US-AndrewMultilingualNeural'
            : 'en-US-AndrewMultilingualNeural';

      const id = `ownvoice_${crypto.randomUUID().slice(0, 8)}`;
      const cleanName = String(name || `${sample.label} · Own Voice`).trim().slice(0, 80);
      const effEq: VoiceWarmthEqProfile =
        warmthEqProfile && ['deep_warm', 'balanced_studio', 'crisp_bright'].includes(warmthEqProfile)
          ? warmthEqProfile
          : acoustics.warmthEqProfile;
      const effPitchOffset =
        typeof pitchOffsetHz === 'number' && Number.isFinite(pitchOffsetHz)
          ? Math.max(-8, Math.min(8, Math.round(pitchOffsetHz)))
          : acoustics.pitchOffsetHz;
      const effWarmth: VoicePitchWarmth =
        effEq === 'deep_warm' || effPitchOffset <= -2
          ? 'warm'
          : effEq === 'crisp_bright' || effPitchOffset >= 2
            ? 'bright'
            : 'natural';
      const effPace =
        typeof pace === 'number' && Number.isFinite(pace)
          ? Math.max(0.85, Math.min(1.3, pace))
          : acoustics.recommendedPace;
      const effPreset: VoiceProsodyPreset = prosodyPreset || acoustics.recommendedProsodyPreset;
      const effPauses = typeof naturalPauses === 'boolean' ? naturalPauses : true;

      const profile: CustomVoiceProfile = {
        id,
        name: cleanName,
        sourceSampleId: sample.id,
        sourceSampleLabel: sample.label,
        baseProvider: 'free_hindi_neural',
        baseVoiceId: String(baseVoiceId || defaultBaseVoice),
        language: effLanguage,
        prosodyPreset: effPreset,
        pitchWarmth: effWarmth,
        pitchOffsetHz: effPitchOffset,
        pace: effPace,
        naturalPauses: effPauses,
        warmthEqProfile: effEq,
        measuredSummary: acoustics.measuredSummary,
        createdAt: new Date().toISOString(),
      };

      state.twin.customVoiceProfiles = [profile, ...(state.twin.customVoiceProfiles || [])];
      state.twin.personality.preferredVoiceProvider = 'free_hindi_neural';
      state.twin.personality.preferredVoiceId = `custom:${id}`;
      state.twin.personality.voiceProsodyPreset = profile.prosodyPreset;
      state.twin.personality.voicePitchWarmth = profile.pitchWarmth;
      state.twin.personality.voicePace = profile.pace;
      state.twin.personality.naturalPausesEnabled = profile.naturalPauses;

      const profileSha = sha256BufferHex(Buffer.from(JSON.stringify(profile)));
      const now = profile.createdAt;
      state.assets = [
        {
          id: `ast_${id}`,
          linkedTwinId: `ownvoice:${id}`,
          category: 'cloned_voice_profile',
          title: cleanName,
          url: sample.url || `/api/voice/profile/${id}`,
          mimeType: sample.mimeType || 'audio/mp4',
          filename: sample.filename,
          sizeBytes: sample.sizeBytes || 0,
          sha256: profileSha,
          durationSec: acoustics.durationSec,
          language: effLanguage,
          ownerName: state.twin.personality.creatorName || 'Creator',
          sourceType: 'user_upload',
          licenseLabel: 'Calibrated Own Voice Persona ($0.00)',
          commercialUsePermitted: true,
          attributionRequired: false,
          consentAttested: Boolean(state.twin.consent.attested),
          usedInVideoIds: [],
          createdAt: now,
          updatedAt: now,
        },
        ...(state.assets || []),
      ];

      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'identity',
        action: 'Custom Own Voice Profile Built',
        detail: `${cleanName} calibrated from "${sample.label}" (${acoustics.measuredSummary}).`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.status(201).json({ workspace: saved, profile });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Own Voice profile build failed.' });
    }
  });

  app.patch('/api/twin/custom-voice/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const profiles = state.twin.customVoiceProfiles || [];
      const idx = profiles.findIndex((p) => p.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'Custom voice profile not found.' });

      const cur = profiles[idx];
      const b = (req.body || {}) as Record<string, any>;
      const next: CustomVoiceProfile = {
        ...cur,
        name: typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 80) : cur.name,
        baseVoiceId: typeof b.baseVoiceId === 'string' && b.baseVoiceId.trim() ? b.baseVoiceId.trim() : cur.baseVoiceId,
        language: ['English', 'Hindi', 'Hinglish'].includes(b.language) ? b.language : cur.language,
        prosodyPreset: typeof b.prosodyPreset === 'string' ? (b.prosodyPreset as any) : cur.prosodyPreset,
        pitchWarmth: ['warm', 'natural', 'bright'].includes(b.pitchWarmth) ? b.pitchWarmth : cur.pitchWarmth,
        pitchOffsetHz:
          typeof b.pitchOffsetHz === 'number' && Number.isFinite(b.pitchOffsetHz)
            ? Math.max(-8, Math.min(8, Math.round(b.pitchOffsetHz)))
            : cur.pitchOffsetHz,
        pace:
          typeof b.pace === 'number' && Number.isFinite(b.pace)
            ? Math.max(0.85, Math.min(1.3, b.pace))
            : cur.pace,
        naturalPauses: typeof b.naturalPauses === 'boolean' ? b.naturalPauses : cur.naturalPauses,
        warmthEqProfile: ['deep_warm', 'balanced_studio', 'crisp_bright'].includes(b.warmthEqProfile)
          ? b.warmthEqProfile
          : cur.warmthEqProfile,
      };
      profiles[idx] = next;
      state.twin.customVoiceProfiles = profiles;

      if (state.twin.personality.preferredVoiceId === `custom:${next.id}`) {
        state.twin.personality.voiceProsodyPreset = next.prosodyPreset;
        state.twin.personality.voicePitchWarmth = next.pitchWarmth;
        state.twin.personality.voicePace = next.pace;
        state.twin.personality.naturalPausesEnabled = next.naturalPauses;
      }

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, profile: next });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Could not update Own Voice profile.' });
    }
  });

  app.delete('/api/twin/custom-voice/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const id = req.params.id;
      const target = (state.twin.customVoiceProfiles || []).find((p) => p.id === id);
      state.twin.customVoiceProfiles = (state.twin.customVoiceProfiles || []).filter((p) => p.id !== id);
      state.assets = (state.assets || []).filter((a) => a.linkedTwinId !== `ownvoice:${id}`);
      if (state.twin.personality.preferredVoiceId === `custom:${id}`) {
        state.twin.personality.preferredVoiceId = 'en-US-AndrewMultilingualNeural';
      }
      if (target) {
        appendAuditLog(state, {
          actor: state.twin.personality.creatorName || 'Creator',
          category: 'identity',
          action: 'Custom Own Voice Profile Removed',
          detail: `Removed "${target.name}".`,
        });
      }
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/twin/transcribe-voice/:id', async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const sample = state.twin.voiceSamples.find((v) => v.id === req.params.id);
      if (!sample) return res.status(404).json({ error: 'Voice sample not found.' });
      const localPath = resolveLocalAssetPath(sample.url);
      if (!localPath) {
        return res.status(400).json({ error: 'This sample has no audio file on disk to transcribe.' });
      }
      if (isGeminiConfigured(personalGemini.apiKey)) {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
      }
      const transcript = await transcribeUploadedAudio({
        audioFilePath: localPath,
        mimeType: sample.mimeType,
        languageHint: sample.language,
        geminiApiKey: personalGemini.apiKey,
      });
      sample.transcript = transcript || '(No clear speech detected)';
      sample.verified = Boolean(transcript && transcript.trim().length > 2);

      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'identity',
        action: 'Voice Sample Verified',
        detail: `Transcribed "${sample.label}" via Gemini 3.5 Transcribe.`,
      });

      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Voice transcription failed.' });
    }
  });

  app.post('/api/twin/verify-voice/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const sample = state.twin.voiceSamples.find((v) => v.id === req.params.id);
      if (!sample) return res.status(404).json({ error: 'Voice sample not found.' });
      const manualTranscript = String(req.body?.transcript || '').trim();
      if (manualTranscript) {
        sample.transcript = manualTranscript;
      } else if (!sample.transcript) {
        sample.transcript = `Verified studio voice reference (${sample.language} · ${sample.emotion})`;
      }
      sample.verified = true;
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'identity',
        action: 'Voice Sample Verified',
        detail: `Creator verified "${sample.label}" (${sample.language}).`,
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Voice verification failed.' });
    }
  });

  app.delete('/api/twin/voice/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const target = state.twin.voiceSamples.find((v) => v.id === req.params.id);
      state.twin.voiceSamples = state.twin.voiceSamples.filter((v) => v.id !== req.params.id);
      if (target && target.url.startsWith('/api/media/uploads/')) {
        await fs.unlink(path.join(UPLOADS_DIR, path.basename(target.url))).catch(() => {});
      }
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/twin/personality', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const b = (req.body || {}) as Record<string, any>;
      const cur = state.twin.personality;
      state.twin.personality = {
        ...cur,
        creatorName: typeof b.creatorName === 'string' ? b.creatorName.slice(0, 100) : cur.creatorName,
        handle: typeof b.handle === 'string' ? b.handle.slice(0, 80) : cur.handle,
        niche: typeof b.niche === 'string' ? b.niche.slice(0, 240) : cur.niche,
        speakingStyle: typeof b.speakingStyle === 'string' ? b.speakingStyle.slice(0, 500) : cur.speakingStyle,
        vocabularyNotes: typeof b.vocabularyNotes === 'string' ? b.vocabularyNotes.slice(0, 500) : cur.vocabularyNotes,
        humourStyle: typeof b.humourStyle === 'string' ? b.humourStyle.slice(0, 200) : cur.humourStyle,
        formalityLevel:
          ['Casual', 'Conversational Editorial', 'Authoritative', 'Executive'].includes(b.formalityLevel)
            ? b.formalityLevel
            : cur.formalityLevel,
        accentAndPronunciation:
          typeof b.accentAndPronunciation === 'string'
            ? b.accentAndPronunciation.slice(0, 300)
            : cur.accentAndPronunciation,
        catchphrases: Array.isArray(b.catchphrases)
          ? b.catchphrases.map((x: unknown) => String(x || '').trim()).filter(Boolean).slice(0, 20)
          : cur.catchphrases,
        primaryLanguage:
          ['English', 'Hindi', 'Hinglish'].includes(b.primaryLanguage)
            ? b.primaryLanguage
            : cur.primaryLanguage,
        preferredVoiceProvider:
          typeof b.preferredVoiceProvider === 'string' ? (b.preferredVoiceProvider as any) : cur.preferredVoiceProvider,
        preferredVoiceId:
          typeof b.preferredVoiceId === 'string' ? b.preferredVoiceId.slice(0, 120) : cur.preferredVoiceId,
        voiceProsodyPreset:
          typeof b.voiceProsodyPreset === 'string' ? (b.voiceProsodyPreset as any) : cur.voiceProsodyPreset,
        voicePitchWarmth:
          ['warm', 'natural', 'bright'].includes(b.voicePitchWarmth) ? b.voicePitchWarmth : cur.voicePitchWarmth,
        voicePace:
          typeof b.voicePace === 'number' && Number.isFinite(b.voicePace)
            ? Math.max(0.6, Math.min(1.6, b.voicePace))
            : cur.voicePace,
        naturalPausesEnabled:
          typeof b.naturalPausesEnabled === 'boolean' ? b.naturalPausesEnabled : cur.naturalPausesEnabled,
      };
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'identity',
        action: 'Personality Profile Updated',
        detail: `Updated speaking persona for ${state.twin.personality.creatorName || 'creator'} (${state.twin.personality.primaryLanguage}).`,
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/twin/consent', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { ownerFullName, likenessUsageScope, requireAiDisclosure, attested } = req.body;
      state.twin.consent = {
        attested: Boolean(attested),
        ownerFullName: String(ownerFullName || ''),
        attestedAt: attested ? new Date().toISOString() : null,
        likenessUsageScope: String(
          likenessUsageScope || 'Personal content creation owned by the verified creator only.'
        ),
        requireAiDisclosure: Boolean(requireAiDisclosure),
      };
      appendAuditLog(state, {
        actor: ownerFullName || 'Creator',
        category: 'consent',
        action: attested ? 'Biometric Likeness Consent Signed' : 'Consent Revoked',
        detail: `Owner: ${ownerFullName || 'Unspecified'} · AI Disclosure: ${requireAiDisclosure ? 'Required' : 'Optional'}`,
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Live RSS Trend Radar Fetch
  app.post('/api/trends/refresh', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
      const fetchedItems: TrendItem[] = [];
      const feedErrors: string[] = [];

      const enabledFeeds = state.settings.rssFeeds.filter((f) => f.enabled);
      await Promise.all(
        enabledFeeds.map(async (feed) => {
          try {
            const resp = await safeOutboundFetch(
              feed.url,
              {
                headers: { 'User-Agent': 'TwinForgeStudio/1.0 (+RSS-Reader)' },
              },
              { timeoutMs: 7000, maxRedirects: 2 }
            );
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const xml = await resp.text();
            const parsed = parser.parse(xml);

            const rssItems = parsed?.rss?.channel?.item;
            const atomEntries = parsed?.feed?.entry;
            const rawList = Array.isArray(rssItems)
              ? rssItems
              : rssItems
                ? [rssItems]
                : Array.isArray(atomEntries)
                  ? atomEntries
                  : atomEntries
                    ? [atomEntries]
                    : [];

            for (const entry of rawList.slice(0, 4)) {
              const title = String(entry.title?.['#text'] || entry.title || '').replace(/<[^>]+>/g, '').trim();
              if (!title) continue;
              const rawLink =
                typeof entry.link === 'string'
                  ? entry.link
                  : entry.link?.['@_href'] || entry.link?.[0]?.['@_href'] || feed.url;
              const desc = String(
                entry.description?.['#text'] ||
                  entry.description ||
                  entry.summary?.['#text'] ||
                  entry.summary ||
                  ''
              )
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 220);
              const pubDate = entry.pubDate || entry.published || entry.updated || new Date().toISOString();
              const rel = scoreNicheRelevance(`${title} ${desc}`, state.twin.personality.niche);

              fetchedItems.push({
                id: `trend_${crypto.createHash('md5').update(title).digest('hex').slice(0, 10)}`,
                topic: title,
                platform: 'RSS / News',
                category: feed.defaultCategory,
                sourceUrl: String(rawLink),
                sourceName: feed.name,
                sourceType: 'rss',
                discoveredAt: new Date(pubDate).toString() === 'Invalid Date' ? new Date().toISOString() : new Date(pubDate).toISOString(),
                summary: desc || 'Live public RSS headline imported without modification.',
                metrics: {
                  available: false,
                  note: 'Public RSS feeds do not expose view or engagement counts',
                },
                relevanceScore: rel,
                opportunityScore: Math.min(97, Math.round(rel * 0.96)),
              });
            }
          } catch (e: any) {
            feedErrors.push(`${feed.name}: ${e.message || 'fetch failed'}`);
          }
        })
      );

      // Deduplicate by topic while keeping manual/custom items
      const existingById = new Map(state.trends.map((t) => [t.id, t]));
      for (const item of fetchedItems) {
        existingById.set(item.id, item);
      }
      state.trends = Array.from(existingById.values())
        .sort((a, b) => new Date(b.discoveredAt).getTime() - new Date(a.discoveredAt).getTime())
        .slice(0, 40);

      appendAuditLog(state, {
        actor: 'Trend Radar',
        category: 'intelligence',
        action: 'Live RSS Sync Completed',
        detail: `Imported ${fetchedItems.length} live feed articles across ${enabledFeeds.length} sources.`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, fetchedCount: fetchedItems.length, feedErrors });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to refresh RSS feeds.' });
    }
  });

  app.post('/api/trends/import', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { topic, platform, category, sourceUrl, summary, views, engagementRate } = req.body;
      if (!topic || !String(topic).trim()) {
        return res.status(400).json({ error: 'Trend topic is required.' });
      }
      const rel = scoreNicheRelevance(`${topic} ${summary || ''}`, state.twin.personality.niche);
      const hasMetrics = Boolean((views && String(views).trim()) || (engagementRate && String(engagementRate).trim()));

      let cleanSourceUrl = '';
      if (typeof sourceUrl === 'string' && sourceUrl.trim()) {
        try {
          const parsedUrl = new URL(sourceUrl.trim());
          if (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') {
            cleanSourceUrl = parsedUrl.toString();
          }
        } catch {
          cleanSourceUrl = '';
        }
      }

      const item: TrendItem = {
        id: `trend_${crypto.randomUUID().slice(0, 8)}`,
        topic: String(topic).trim(),
        platform: platform || 'Manual',
        category: (category || 'Rising') as TrendCategory,
        sourceUrl: cleanSourceUrl,
        sourceName: 'Creator Manual Import',
        sourceType: 'manual',
        discoveredAt: new Date().toISOString(),
        summary: String(summary || 'Manually curated creator trend brief.'),
        metrics: hasMetrics
          ? {
              available: true,
              views: views ? String(views) : undefined,
              engagementRate: engagementRate ? String(engagementRate) : undefined,
              note: 'Observed metrics supplied manually by creator',
            }
          : {
              available: false,
              note: 'No external platform metrics attached',
            },
        relevanceScore: rel,
        opportunityScore: Math.min(98, rel + 2),
      };

      state.trends.unshift(item);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'intelligence',
        action: 'Trend Imported Manually',
        detail: `${item.topic} (${item.platform} · ${item.category})`,
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Online Viral Ideas Search (Google Search Grounding across Comedy, Science, Knowledge, etc.)
  app.post('/api/intelligence/fetch-online', async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const { genre, query, language, alsoImportToRadar } = req.body as {
        genre?: ScriptGenre;
        query?: string;
        language?: TwinLanguage;
        alsoImportToRadar?: boolean;
      };

      const targetGenre: ScriptGenre = genre || 'Knowledge';
      const targetLang: TwinLanguage =
        language || state.twin.personality.primaryLanguage || 'Hindi';

      if (isGeminiConfigured(personalGemini.apiKey)) {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
      }

      const { ideas, groundingSources } = await fetchOnlineViralIdeas({
        genre: targetGenre,
        query: query ? String(query) : undefined,
        language: targetLang,
        personality: state.twin.personality,
        geminiApiKey: personalGemini.apiKey,
      });

      const existing = Array.isArray(state.onlineIdeas) ? state.onlineIdeas : [];
      state.onlineIdeas = [...ideas, ...existing].slice(0, 30);

      if (alsoImportToRadar) {
        const mappedCat: TrendCategory =
          targetGenre === 'Comedy'
            ? 'Comedy'
            : targetGenre === 'Science'
              ? 'Science'
              : targetGenre === 'Knowledge' || targetGenre === 'History & Facts'
                ? 'Knowledge'
                : targetGenre === 'Tech & AI'
                  ? 'Technology'
                  : targetGenre === 'Business & Finance'
                    ? 'Business'
                    : 'Viral';

        for (const idea of ideas.slice(0, 4)) {
          const id = `trend_${crypto.createHash('md5').update(idea.title).digest('hex').slice(0, 10)}`;
          if (!state.trends.some((t) => t.id === id)) {
            state.trends.unshift({
              id,
              topic: idea.title,
              platform: 'Online Search',
              category: mappedCat,
              sourceUrl: idea.sourceUrl || '',
              sourceName: idea.sourceTitle || 'Google Search Grounded Discovery',
              sourceType: 'web_search',
              discoveredAt: idea.fetchedAt,
              summary: `${idea.hookIdea} — ${idea.suggestedAngle}`,
              metrics: {
                available: false,
                note: `Web-grounded ${targetGenre} idea · ${idea.viralTrigger}`,
              },
              relevanceScore: 91,
              opportunityScore: 93,
            });
          }
        }
      }

      appendAuditLog(state, {
        actor: 'Gemini Web Search',
        category: 'intelligence',
        action: `Fetched Online Viral Ideas (${targetGenre})`,
        detail: `Discovered ${ideas.length} grounded ${targetGenre} ideas (${groundingSources.length} web sources).`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, ideas, groundingSources });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to fetch online viral ideas.' });
    }
  });

  // Create Blank / Manual Script Pack for Custom Writing & AI Assist
  app.post('/api/intelligence/create-blank', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { title, trendTopic, genre, writingStyle, language, hook3s, body, cta } = req.body as {
        title?: string;
        trendTopic?: string;
        genre?: ScriptGenre;
        writingStyle?: WritingStyleMode;
        language?: TwinLanguage;
        hook3s?: string;
        body?: string;
        cta?: string;
      };

      const lang: TwinLanguage = language || state.twin.personality.primaryLanguage || 'Hindi';
      const topicTitle = String(title || trendTopic || '').trim() || `Custom ${genre || 'Creator'} Script`;
      const h = String(hook3s || '').trim() || 'Wait — what if everything you assumed about this was upside down?';
      const b =
        String(body || '').trim() ||
        'Write or paste your full monologue here (target 75+ words for a 30+ second video), or use the AI Writing Tools above to punch up your hook, add comedy or science facts, and translate into natural Hindi or Hinglish.';
      const c = String(cta || '').trim() || 'Follow and comment your favorite part below.';
      const wc = `${h} ${b} ${c}`.trim().split(/\s+/).filter(Boolean).length;
      const varId = `var_${Date.now()}_0`;
      const now = new Date().toISOString();

      const pack = {
        id: `scr_${crypto.randomUUID().slice(0, 8)}`,
        trendTopic: topicTitle,
        genre: genre || 'Knowledge',
        writingStyle: writingStyle || 'Viral Hook & Curiosity',
        language: lang,
        recommendedFormat: 'Talking-Head' as const,
        thesis: 'Creator original script authored directly inside Content Intelligence.',
        audiencePainPoint: 'Custom creator angle.',
        ctaStrategy: c,
        selectedVariantId: varId,
        variants: [
          {
            id: varId,
            toneName: 'Natural & Conversational' as const,
            hook3s: h,
            body: b,
            cta: c,
            wordCount: wc,
            estimatedDurationSec: Math.max(30, Math.round(wc / 2.3)),
          },
        ],
        approvalStatus: 'draft' as const,
        createdAt: now,
        updatedAt: now,
      };

      state.scripts.unshift(pack);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'intelligence',
        action: 'Created Custom Script Draft',
        detail: `${topicTitle} (${pack.genre} · ${lang})`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, scriptId: pack.id });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to create blank script.' });
    }
  });

  // Content Intelligence Script Generation
  app.post('/api/intelligence/generate', async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const {
        trendId,
        trendTopic,
        trendSummary,
        language,
        targetDurationSec,
        genre,
        writingStyle,
        sourceUrl,
      } = req.body as {
        trendId?: string;
        trendTopic: string;
        trendSummary?: string;
        language?: TwinLanguage;
        targetDurationSec?: number;
        genre?: ScriptGenre;
        writingStyle?: WritingStyleMode;
        sourceUrl?: string;
      };
      if (!trendTopic) return res.status(400).json({ error: 'A trend topic or prompt is required.' });

      if (isGeminiConfigured(personalGemini.apiKey)) {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
      }

      const result = await generateIntelligenceScripts({
        trendTopic: String(trendTopic),
        trendSummary: String(trendSummary || trendTopic),
        language: (language || state.twin.personality.primaryLanguage || 'English') as TwinLanguage,
        personality: state.twin.personality,
        targetDurationSec: Math.max(MIN_VIDEO_DURATION_SEC, Number(targetDurationSec) || 35),
        genre,
        writingStyle,
        sourceUrl,
        geminiApiKey: personalGemini.apiKey,
      });

      const pack = {
        id: `scr_${crypto.randomUUID().slice(0, 8)}`,
        trendId: trendId || undefined,
        ...result,
        approvalStatus: 'draft' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      state.scripts.unshift(pack);
      appendAuditLog(state, {
        actor: 'Gemini 4 Hydrogen',
        category: 'intelligence',
        action: `Generated ${pack.variants.length} ${pack.genre || 'Viral'} Scripts`,
        detail: `${pack.trendTopic.slice(0, 56)} (${pack.language})`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, scriptId: pack.id });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Script generation failed.' });
    }
  });

  // AI Writing Assist / Rewrite on an active script variant
  app.post('/api/intelligence/:id/rewrite', async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const pack = state.scripts.find((s) => s.id === req.params.id);
      if (!pack) return res.status(404).json({ error: 'Script pack not found.' });

      const { variantId, action } = req.body as { variantId?: string; action: RewriteAction };
      const targetVar =
        pack.variants.find((v) => v.id === variantId) ||
        pack.variants.find((v) => v.id === pack.selectedVariantId) ||
        pack.variants[0];
      if (!targetVar) return res.status(404).json({ error: 'Script variant not found.' });

      if (isGeminiConfigured(personalGemini.apiKey)) {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
      }

      const rewritten = await rewriteScriptVariant({
        hook3s: targetVar.hook3s,
        body: targetVar.body,
        cta: targetVar.cta,
        action,
        genre: pack.genre,
        writingStyle: pack.writingStyle,
        language: pack.language,
        personality: state.twin.personality,
        geminiApiKey: personalGemini.apiKey,
      });

      targetVar.hook3s = rewritten.hook3s;
      targetVar.body = rewritten.body;
      targetVar.cta = rewritten.cta;
      targetVar.wordCount = rewritten.wordCount;
      targetVar.estimatedDurationSec = rewritten.estimatedDurationSec;
      if (action === 'to_hindi') pack.language = 'Hindi';
      else if (action === 'to_hinglish') pack.language = 'Hinglish';
      else if (action === 'to_english') pack.language = 'English';
      pack.updatedAt = new Date().toISOString();

      appendAuditLog(state, {
        actor: 'Gemini Writing Assistant',
        category: 'intelligence',
        action: `Script Rewritten (${action})`,
        detail: `${pack.trendTopic.slice(0, 54)} (${rewritten.wordCount} words)`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, action });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Script rewrite failed.' });
    }
  });

  app.put('/api/intelligence/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const idx = state.scripts.findIndex((s) => s.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'Script pack not found.' });

      const cur = state.scripts[idx];
      const b = (req.body || {}) as Record<string, any>;
      const approvalStatus = ['draft', 'approved', 'rejected'].includes(b.approvalStatus)
        ? b.approvalStatus
        : cur.approvalStatus;

      state.scripts[idx] = {
        ...cur,
        trendTopic: typeof b.trendTopic === 'string' ? b.trendTopic.slice(0, 240) : cur.trendTopic,
        thesis: typeof b.thesis === 'string' ? b.thesis.slice(0, 600) : cur.thesis,
        audiencePainPoint:
          typeof b.audiencePainPoint === 'string' ? b.audiencePainPoint.slice(0, 600) : cur.audiencePainPoint,
        ctaStrategy: typeof b.ctaStrategy === 'string' ? b.ctaStrategy.slice(0, 400) : cur.ctaStrategy,
        language: ['English', 'Hindi', 'Hinglish'].includes(b.language) ? b.language : cur.language,
        selectedVariantId:
          typeof b.selectedVariantId === 'string' ? b.selectedVariantId.slice(0, 80) : cur.selectedVariantId,
        variants: Array.isArray(b.variants) ? b.variants.slice(0, 6) : cur.variants,
        approvalStatus,
        updatedAt: new Date().toISOString(),
      };

      if (approvalStatus === 'approved' && cur.approvalStatus !== 'approved') {
        appendAuditLog(state, {
          actor: state.twin.personality.creatorName || 'Creator',
          category: 'intelligence',
          action: 'Script Approved for Studio',
          detail: state.scripts[idx].trendTopic.slice(0, 72),
        });
      }

      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Voice Engine Audition
  app.post('/api/voice/audition', async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const {
        text,
        provider,
        voiceIdentity,
        language,
        emotion,
        speakingSpeed,
        prosodyPreset,
        pitchWarmth,
        naturalPauses,
        productionStyle,
      } = req.body as {
        text: string;
        provider: VoiceProviderId;
        voiceIdentity: string;
        language: TwinLanguage;
        emotion: string;
        speakingSpeed?: number;
        prosodyPreset?: any;
        pitchWarmth?: any;
        naturalPauses?: boolean;
        productionStyle?: ProductionStyle;
      };

      if (!text || !text.trim()) {
        return res.status(400).json({ error: 'Audition script text is required.' });
      }

      const filename = `audition_${Date.now()}_${crypto.randomUUID().slice(0, 5)}.wav`;
      const outPath = path.join(AUDIO_DIR, filename);

      const resolvedVoice = resolveStudioVoiceProfile({
        state,
        requestedProvider: provider,
        requestedVoiceIdentity: voiceIdentity,
        requestedSpeakingSpeed: speakingSpeed,
        requestedProsodyPreset: prosodyPreset,
        requestedPitchWarmth: pitchWarmth,
        requestedNaturalPauses: naturalPauses,
      });

      let actualTtsModel = '';
      let resolvedProvider: VoiceProviderId = resolvedVoice.provider;
      let resolvedVoiceLabel = resolvedVoice.displayLabel || 'en-US-AndrewMultilingualNeural';
      let fallbackNotice: string | undefined;

      if (resolvedProvider === 'free_hindi_neural') {
        try {
          const isComedy = productionStyle === 'comedy_skit';
          const effectiveSpeed = isComedy
            ? Math.max(1.12, resolvedVoice.speakingSpeed || 1.14)
            : resolvedVoice.speakingSpeed || 1.05;
          const effectivePreset =
            prosodyPreset || (isComedy ? 'lively_creator' : resolvedVoice.prosodyPreset || 'friendly_explainer');
          const edgeRes = await synthesizeEdgeNeuralSpeechWav({
            text: text.slice(0, 2200),
            voiceIdentity: resolvedVoice.voiceIdentity,
            language: language || resolvedVoice.customProfile?.language || 'Hindi',
            speakingSpeed: effectiveSpeed,
            prosodyPreset: effectivePreset,
            pitchWarmth: pitchWarmth || (isComedy ? 'bright' : resolvedVoice.pitchWarmth || 'warm'),
            pitchOffsetHz: resolvedVoice.pitchOffsetHz,
            warmthEqProfile: resolvedVoice.warmthEqProfile,
            naturalPauses: resolvedVoice.naturalPauses,
            outputWavPath: outPath,
          });
          actualTtsModel = edgeRes.voiceUsed;
          resolvedVoiceLabel = resolvedVoice.customProfile
            ? `${resolvedVoice.customProfile.name} (Calibrated Own Voice · $0.00)`
            : `${edgeRes.voiceUsed} (Free Conversational Hindi Neural)`;
        } catch (edgeErr: any) {
          // Explicit documented fallback to Gemini Lite TTS if Edge TTS endpoint is temporarily unreachable
          const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
          if (!q.ok) {
            return res.status(429).json({
              error: `Free Edge TTS stream temporarily unreachable (${edgeErr.message || 'network'}) and ${q.error}`,
            });
          }
          const ttsResult = await synthesizeGeminiSpeechWav({
            text: text.slice(0, 900),
            provider: 'gemini_lite_tts',
            voiceIdentity: 'Charon',
            language: language || 'Hindi',
            emotion: emotion || 'Conversational Editorial',
            outputWavPath: outPath,
            geminiApiKey: personalGemini.apiKey,
          });
          resolvedProvider = 'gemini_lite_tts';
          actualTtsModel = ttsResult.modelUsed;
          resolvedVoiceLabel = `Charon (${ttsResult.modelUsed} Fallback)`;
          fallbackNotice = `Free Edge Hindi Neural stream unavailable (${edgeErr.message || 'network'}); synthesized via ${ttsResult.modelUsed}.`;
        }
      } else if (provider === 'ambient_studio') {
        const words = text.trim().split(/\s+/).filter(Boolean).length;
        const dur = Math.max(8, Math.min(45, Math.round(words / 2.3) || 10));
        await synthesizeAmbientStudioWav({ durationSec: dur, outputWavPath: outPath });
        resolvedVoiceLabel = 'Studio Harmonic Beat ($0.00)';
      } else if (provider === 'kokoro_local' || provider === 'piper_local') {
        const connector = state.integrations.find((i) => i.id === 'kokoro_local');
        if (!connector?.endpointUrl) {
          return res.status(400).json({
            error:
              'Local Kokoro/Piper endpoint URL is not configured in Integrations. Switch to Free Natural Hindi Neural Voice ($0.00) or Gemini Speech.',
          });
        }
        const resp = await safeOutboundFetch(
          connector.endpointUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text, voice: voiceIdentity, language }),
          },
          { timeoutMs: 25000, maxRedirects: 2 }
        );
        if (!resp.ok) {
          return res.status(502).json({
            error: `TTS endpoint returned HTTP ${resp.status}. Never silently substituting a different voice.`,
          });
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        await fs.writeFile(outPath, buf);
        resolvedVoiceLabel = `${voiceIdentity || 'Kokoro External'} (Configured Endpoint)`;
      } else if (provider === 'elevenlabs_webhook') {
        const connector = state.integrations.find((i) => i.id === 'elevenlabs_webhook');
        if (!connector?.endpointUrl) {
          return res.status(400).json({
            error:
              'ElevenLabs Personal Voice Clone connector requires YOUR endpoint URL and API key in Integrations so ElevenLabs bills your account ($0.00 developer bill).',
          });
        }
        const { url, headers, method } = buildHttpNodeRequestConfig(connector);
        const resp = await safeOutboundFetch(
          url,
          {
            method: method === 'GET' ? 'POST' : method,
            headers,
            body: JSON.stringify({
              text,
              model_id: 'eleven_multilingual_v2',
              voiceIdentity,
              language,
              emotion,
            }),
          },
          { timeoutMs: 25000, maxRedirects: 2 }
        );
        if (!resp.ok) {
          const errText = (await resp.text().catch(() => '')).slice(0, 180);
          return res.status(502).json({
            error: `ElevenLabs webhook returned HTTP ${resp.status}${errText ? `: ${errText}` : ''}. Verify your personal API token in Integrations.`,
          });
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        await fs.writeFile(outPath, buf);
        resolvedVoiceLabel = `${voiceIdentity || 'Authorized Cloned Voice'} (Your Token)`;
      } else {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) {
          return res.status(429).json({ error: q.error });
        }
        const ttsResult = await synthesizeGeminiSpeechWav({
          text: text.slice(0, 900),
          provider,
          voiceIdentity: voiceIdentity || 'Charon',
          language: language || 'English',
          emotion: emotion || 'Conversational Editorial',
          outputWavPath: outPath,
          geminiApiKey: personalGemini.apiKey,
        });
        actualTtsModel = ttsResult.modelUsed;
        resolvedVoiceLabel = `${voiceIdentity || 'Charon'} (${personalGemini.isPersonalByo ? 'Your Gemini Key' : 'Studio Preset — Non-Cloned'})`;
        fallbackNotice = `${actualTtsModel ? `Synthesized via ${actualTtsModel}. ` : ''}${personalGemini.isPersonalByo ? 'Billed strictly to your own Gemini API key.' : 'Using Gemini studio voice persona (not a personal voice clone). Configure ElevenLabs or your own Gemini key in Integrations.'}`;
      }

      const durationSec = (await getMediaDurationSec(outPath)) || Math.max(3, Math.round(text.split(/\s+/).length / 2.3));
      const estCost =
        resolvedProvider === 'elevenlabs_webhook'
          ? Number(((durationSec / 60) * 0.18).toFixed(4))
          : 0;

      const providerLabel =
        resolvedProvider === 'free_hindi_neural'
          ? 'Free Natural Hindi / Indian Neural Voice'
          : resolvedProvider === 'ambient_studio'
            ? 'Free Studio Rhythm Bed'
            : actualTtsModel === 'gemini-2.5-flash-preview-tts'
              ? 'Gemini 2.5 Flash Preview TTS'
              : resolvedProvider === 'gemini_flash_tts'
                ? 'Gemini 3.8 Flash TTS'
                : resolvedProvider === 'gemini_lite_tts'
                  ? 'Gemini 3.8 Flash Lite TTS'
                  : resolvedProvider === 'elevenlabs_webhook'
                    ? 'ElevenLabs Personal Clone (Your Token)'
                    : 'Local Kokoro / Piper';

      const audition = {
        id: `aud_${crypto.randomUUID().slice(0, 8)}`,
        provider: resolvedProvider,
        providerLabel,
        voiceIdentity: resolvedVoiceLabel,
        language,
        emotion,
        text: text.slice(0, 400),
        audioUrl: `/api/media/audio/${filename}`,
        durationSec,
        estimatedCostUsd: estCost,
        actualCostUsd: estCost,
        usedFallbackNotice: fallbackNotice,
        createdAt: new Date().toISOString(),
      };

      state.auditions.unshift(audition);
      state.settings.currentMonthSpendUsd = Number((state.settings.currentMonthSpendUsd + estCost).toFixed(4));
      appendAuditLog(state, {
        actor: providerLabel,
        category: 'cost',
        action: 'Voice Audition Generated',
        detail: `${durationSec}s WAV synthesized (${audition.voiceIdentity})`,
        costImpactUsd: estCost,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, audition });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Voice audition failed.' });
    }
  });

  // Pre-generation Cost Estimator & Quality Fallback Advisory
  app.post('/api/studio/estimate', async (req, res) => {
    try {
      const { personalGemini, state } = await readReqWorkspace(req);
      const { qualityTier, voiceProvider, visualProvider, durationSec } = req.body;
      const safeDur = Math.max(MIN_VIDEO_DURATION_SEC, Number(durationSec) || MIN_VIDEO_DURATION_SEC);
      const qTier = (qualityTier || 'local_free') as QualityTier;
      const vProv = (voiceProvider || 'free_hindi_neural') as VoiceProviderId;
      const visProv = (visualProvider || 'ffmpeg_local') as VisualProviderId;
      const veoGate =
        visProv === 'gemini_omni_veo'
          ? await evaluatePaidVeoAccess({
              req,
              hasPersonalGeminiKey: personalGemini.isPersonalByo,
            })
          : undefined;
      const estimate = estimateJobCost(state, qTier, vProv, visProv, safeDur, veoGate);
      res.json(estimate);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Browsable structured Prompt-Library catalog for Video Studio scene selection
  app.get('/api/studio/prompt-library', (_req, res) => {
    res.json({ templates: VISUAL_PROMPT_LIBRARY });
  });

  // Plan script-matched backgrounds, prompt-library presets & diverse presenter visuals
  app.post('/api/studio/plan-visuals', async (req, res) => {
    try {
      const { mode, ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const {
        title,
        scriptText,
        language,
        format,
        genre,
        writingStyle,
        emotion,
        backgroundStyle,
        presenterMode,
        productionStyle,
        shootingAngle,
        voiceIdentity,
        portraitAssetId,
        beatTemplateOverrides,
      } = req.body as {
        title?: string;
        scriptText?: string;
        language?: TwinLanguage;
        format?: VideoFormatType;
        genre?: ScriptGenre;
        writingStyle?: WritingStyleMode;
        emotion?: string;
        backgroundStyle?: string;
        presenterMode?: PresenterVisualMode;
        productionStyle?: ProductionStyle;
        shootingAngle?: ShootingAnglePreset;
        voiceIdentity?: string;
        portraitAssetId?: string;
        beatTemplateOverrides?: Record<string, string>;
      };

      const normalizedOverrides: Record<number, string> = {};
      if (beatTemplateOverrides && typeof beatTemplateOverrides === 'object') {
        for (const [k, v] of Object.entries(beatTemplateOverrides)) {
          const num = Number(k);
          if (Number.isInteger(num) && num >= 0 && num < 6 && typeof v === 'string' && v.trim()) {
            normalizedOverrides[num] = v.trim();
          }
        }
      }

      const imageAssets = state.twin.faceAssets
        .filter((f) => !/\.(mp4|mov|webm)$/i.test(f.url))
        .map((f) => ({
          id: f.id,
          url: f.url,
          diskPath: resolveLocalAssetPath(f.url) || undefined,
        }));

      let allowGeminiVision = false;
      if (isGeminiConfigured(personalGemini.apiKey)) {
        if (personalGemini.isPersonalByo) {
          allowGeminiVision = true;
        } else {
          const q = await inspectFreeGeminiQuota(req, ownerKey);
          if (q.hourlyRemaining > 0 && q.dailyRemaining > 0) {
            allowGeminiVision = true;
            await consumeFreeGeminiQuota(req, ownerKey, 1, false);
          }
        }
      }

      const planned = await planAndFetchScriptVisuals({
        title: String(title || 'TwinForge Studio Production'),
        scriptText: String(scriptText || title || ''),
        language: language || state.twin.personality.primaryLanguage,
        format,
        genre,
        writingStyle,
        emotion,
        backgroundStyle: backgroundStyle || 'Auto-Match Script Theme',
        presenterMode: presenterMode || 'auto_match',
        productionStyle: productionStyle || 'auto_genre',
        shootingAngle: shootingAngle || 'auto_director',
        voiceIdentity: voiceIdentity || state.twin.personality.preferredVoiceId,
        mode,
        twinFaceImageAssets: allowGeminiVision ? imageAssets : [],
        preferredPortraitId: portraitAssetId,
        beatTemplateOverrides: normalizedOverrides,
        geminiApiKey: personalGemini.apiKey,
      });

      res.json({
        beats: planned.beats,
        presenterModeResolved: planned.presenter.presenterModeResolved,
        presenterLabel: planned.presenter.presenterLabel,
        presenterImageUrls: planned.presenter.presenterImageUrls,
        productionStyleResolved: planned.productionStyleResolved,
        visionAnalysisUsed: planned.visionAnalysisUsed,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Visual planning failed.' });
    }
  });

  // Video Render Pipeline (Local Free, Balanced, or BYO Personal Key)
  app.post('/api/studio/render', async (req, res) => {
    try {
      const { mode, ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const {
        title,
        scriptId,
        trendTopic,
        scriptText,
        qualityTier,
        voiceProvider,
        voiceIdentity,
        visualProvider,
        aspectRatio,
        format,
        language,
        emotion,
        framing,
        backgroundStyle,
        wardrobeNote,
        speakingSpeed,
        voiceIntensity,
        subtitlesEnabled,
        aiDisclosureWatermark,
        portraitAssetId,
        auditionAudioUrl,
        targetDurationSec,
        approvedPaidCharge,
      } = req.body as {
        title: string;
        scriptId?: string;
        trendTopic?: string;
        scriptText: string;
        qualityTier: QualityTier;
        voiceProvider: VoiceProviderId;
        voiceIdentity: string;
        visualProvider: VisualProviderId;
        aspectRatio: '9:16' | '1:1' | '16:9';
        format: VideoFormatType;
        language: TwinLanguage;
        emotion: string;
        framing: 'Close-Up Studio' | 'Medium Editorial' | 'Presenter Bust';
        backgroundStyle: string;
        presenterMode?: PresenterVisualMode;
        productionStyle?: ProductionStyle;
        wardrobeNote: string;
        speakingSpeed: number;
        voiceIntensity: 'Measured' | 'Balanced' | 'Dynamic';
        subtitlesEnabled: boolean;
        aiDisclosureWatermark: boolean;
        portraitAssetId?: string;
        auditionAudioUrl?: string;
        targetDurationSec?: number;
        approvedPaidCharge: boolean;
      };

      if (!state.twin.consent.attested) {
        return res.status(403).json({
          error: 'Biometric likeness consent must be attested in My Digital Twin before generating digital twin videos.',
        });
      }

      const words = (scriptText || title || '').trim().split(/\s+/).filter(Boolean).length;
      const estSec = Math.max(
        MIN_VIDEO_DURATION_SEC,
        Math.min(120, Math.round(Number(targetDurationSec) || Math.round(words / 2.2) || MIN_VIDEO_DURATION_SEC))
      );
      const veoGate =
        visualProvider === 'gemini_omni_veo'
          ? await evaluatePaidVeoAccess({
              req,
              hasPersonalGeminiKey: personalGemini.isPersonalByo,
            })
          : undefined;
      const costEst = estimateJobCost(state, qualityTier, voiceProvider, visualProvider, estSec, veoGate);

      // CRITICAL SERVER LOCK: Block developer-billed Paid Gemini Veo unconditionally unless user provides their own Gemini API key or host owner unlock
      if (visualProvider === 'gemini_omni_veo' && (!veoGate || !veoGate.allowed)) {
        return res.status(403).json({
          error:
            veoGate?.reason ||
            'Developer Zero-Bill Shield is ACTIVE: Server-hosted Gemini Omni / Veo is locked ($0.00 developer risk).',
          code: 'PAID_VEO_LOCKED_ZERO_DEV_BILL',
          estimate: costEst,
        });
      }

      if (costEst.requiresExplicitPaidApproval && !approvedPaidCharge) {
        return res.status(402).json({
          error: 'Explicit user cost authorization required before executing this render.',
          estimate: costEst,
        });
      }

      // Validate external BYO paid connectors BEFORE burning any voice synthesis or credits
      let externalPaidConnector: IntegrationConnector | undefined;
      if (
        visualProvider === 'liveportrait_webhook' ||
        visualProvider === 'heygen_webhook' ||
        visualProvider === 'custom_paid_video_webhook'
      ) {
        const lookupId =
          visualProvider === 'custom_paid_video_webhook'
            ? 'custom_paid_video_webhook'
            : 'liveportrait_heygen';
        externalPaidConnector = state.integrations.find((i) => i.id === lookupId);
        if (!externalPaidConnector?.endpointUrl) {
          return res.status(400).json({
            error: `${
              visualProvider === 'custom_paid_video_webhook'
                ? 'Custom Paid Video API'
                : 'External LivePortrait/HeyGen'
            } endpoint URL and YOUR API token must be configured in Integrations so you pay your own provider bill ($0.00 developer bill).`,
          });
        }
        const cfg = buildHttpNodeRequestConfig(externalPaidConnector);
        const hasAuth =
          Boolean(externalPaidConnector.apiToken?.trim()) ||
          Object.keys(cfg.headers).some((k) => k.toLowerCase() !== 'content-type');
        if (!hasAuth) {
          return res.status(400).json({
            error: `${externalPaidConnector.name} requires YOUR own API Token / Authorization key in Integrations before rendering ($0.00 developer cost).`,
          });
        }
      }

      // Plan script-matched backgrounds, prompt-library presets & diverse presenter via Gemini Vision
      const twinFaceImgAssets = state.twin.faceAssets
        .filter((f) => !/\.(mp4|mov|webm)$/i.test(f.url))
        .map((f) => ({
          id: f.id,
          url: f.url,
          diskPath: resolveLocalAssetPath(f.url) || undefined,
        }));

      const rawOverrides = (req.body as any).beatTemplateOverrides;
      const normalizedRenderOverrides: Record<number, string> = {};
      if (rawOverrides && typeof rawOverrides === 'object') {
        for (const [k, v] of Object.entries(rawOverrides)) {
          const num = Number(k);
          if (Number.isInteger(num) && num >= 0 && num < 6 && typeof v === 'string' && v.trim()) {
            normalizedRenderOverrides[num] = v.trim();
          }
        }
      }

      const plannedVisuals = await planAndFetchScriptVisuals({
        title: title || 'TwinForge Studio Production',
        scriptText: scriptText || title || '',
        language: language || state.twin.personality.primaryLanguage,
        format: format || 'Talking-Head',
        genre: (req.body as any).genre,
        writingStyle: (req.body as any).writingStyle,
        emotion,
        backgroundStyle: backgroundStyle || 'Auto-Match Script Theme',
        presenterMode: (req.body as any).presenterMode || 'auto_match',
        productionStyle: (req.body as any).productionStyle || 'auto_genre',
        shootingAngle: ((req.body as any).shootingAngle as ShootingAnglePreset) || 'auto_director',
        voiceIdentity: voiceIdentity || state.twin.personality.preferredVoiceId,
        mode,
        twinFaceImageAssets: twinFaceImgAssets,
        preferredPortraitId: portraitAssetId,
        beatTemplateOverrides: normalizedRenderOverrides,
        geminiApiKey: personalGemini.apiKey,
      });

      const chosenAsset =
        state.twin.faceAssets.find((f) => f.id === portraitAssetId) || state.twin.faceAssets[0];
      const portraitPath =
        plannedVisuals.presenter.presenterDiskPaths[0] ||
        resolveLocalAssetPath(chosenAsset?.url) ||
        plannedVisuals.beatDiskPaths.find((p): p is string => Boolean(p));

      if (!portraitPath) {
        return res.status(400).json({
          error: 'Please upload a portrait or select a presenter/faceless documentary mode before rendering.',
        });
      }

      const startMs = Date.now();
      let audioPath = resolveLocalAssetPath(auditionAudioUrl) || undefined;
      let actualVoiceCost = 0;

      // Synthesize speech if not supplied from audition
      const resolvedStudioVoice = resolveStudioVoiceProfile({
        state,
        requestedProvider: voiceProvider,
        requestedVoiceIdentity: voiceIdentity,
        requestedSpeakingSpeed: speakingSpeed,
        requestedProsodyPreset: (req.body as any).prosodyPreset,
        requestedPitchWarmth: (req.body as any).pitchWarmth,
        requestedNaturalPauses: (req.body as any).naturalPauses,
      });

      if (!audioPath && (scriptText?.trim() || title?.trim())) {
        const spokenText = (scriptText || title).trim();
        if (resolvedStudioVoice.provider === 'free_hindi_neural') {
          const wavName = `render_hindi_${Date.now()}_${crypto.randomUUID().slice(0, 4)}.wav`;
          const wavOut = path.join(AUDIO_DIR, wavName);
          const isComedy = plannedVisuals.productionStyleResolved === 'comedy_skit';
          const effectiveSpeed = isComedy
            ? Math.max(1.12, resolvedStudioVoice.speakingSpeed || 1.14)
            : resolvedStudioVoice.speakingSpeed || 1.05;
          const effectivePreset =
            (req.body as any).prosodyPreset ||
            (isComedy ? 'lively_creator' : resolvedStudioVoice.prosodyPreset || 'friendly_explainer');
          try {
            await synthesizeEdgeNeuralSpeechWav({
              text: spokenText.slice(0, 2200),
              voiceIdentity: resolvedStudioVoice.voiceIdentity,
              language: language || resolvedStudioVoice.customProfile?.language || 'Hindi',
              speakingSpeed: effectiveSpeed,
              prosodyPreset: effectivePreset,
              pitchWarmth: (req.body as any).pitchWarmth || (isComedy ? 'bright' : resolvedStudioVoice.pitchWarmth || 'warm'),
              pitchOffsetHz: resolvedStudioVoice.pitchOffsetHz,
              warmthEqProfile: resolvedStudioVoice.warmthEqProfile,
              naturalPauses: resolvedStudioVoice.naturalPauses,
              outputWavPath: wavOut,
            });
            audioPath = wavOut;
            actualVoiceCost = 0;
          } catch {
            // Fall back to Gemini Lite TTS if Edge TTS fails (only if free quota or BYO key allows)
            const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
            if (!q.ok) return res.status(429).json({ error: q.error });
            await synthesizeGeminiSpeechWav({
              text: spokenText.slice(0, 900),
              provider: 'gemini_lite_tts',
              voiceIdentity: 'Charon',
              language: language || 'Hindi',
              emotion: emotion || 'Conversational',
              outputWavPath: wavOut,
              geminiApiKey: personalGemini.apiKey,
            });
            audioPath = wavOut;
            actualVoiceCost = 0;
          }
        } else if (voiceProvider === 'elevenlabs_webhook') {
          const elConn = state.integrations.find((i) => i.id === 'elevenlabs_webhook');
          if (!elConn?.endpointUrl) {
            return res.status(400).json({
              error:
                'ElevenLabs Personal Voice Clone requires YOUR endpoint URL and API token in Integrations ($0.00 developer cost).',
            });
          }
          const { url, headers, method } = buildHttpNodeRequestConfig(elConn);
          const elResp = await safeOutboundFetch(
            url,
            {
              method: method === 'GET' ? 'POST' : method,
              headers,
              body: JSON.stringify({
                text: spokenText.slice(0, 1500),
                model_id: 'eleven_multilingual_v2',
                voiceIdentity,
                language,
                emotion,
              }),
            },
            { timeoutMs: 25000, maxRedirects: 2 }
          );
          if (!elResp.ok) {
            const errTxt = (await elResp.text().catch(() => '')).slice(0, 180);
            return res.status(502).json({
              error: `ElevenLabs webhook failed (HTTP ${elResp.status})${errTxt ? `: ${errTxt}` : ''}.`,
            });
          }
          const wavName = `render_el_${Date.now()}_${crypto.randomUUID().slice(0, 4)}.wav`;
          const wavOut = path.join(AUDIO_DIR, wavName);
          await fs.writeFile(wavOut, Buffer.from(await elResp.arrayBuffer()));
          audioPath = wavOut;
          actualVoiceCost = costEst.estimatedVoiceUsd;
        } else if (voiceProvider === 'gemini_flash_tts' || voiceProvider === 'gemini_lite_tts') {
          const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
          if (!q.ok) return res.status(429).json({ error: q.error });
          const wavName = `render_tts_${Date.now()}_${crypto.randomUUID().slice(0, 4)}.wav`;
          const wavOut = path.join(AUDIO_DIR, wavName);
          await synthesizeGeminiSpeechWav({
            text: spokenText.slice(0, 900),
            provider: voiceProvider,
            voiceIdentity: voiceIdentity || 'Charon',
            language: language || 'English',
            emotion: emotion || 'Editorial',
            outputWavPath: wavOut,
            geminiApiKey: personalGemini.apiKey,
          });
          audioPath = wavOut;
          actualVoiceCost = costEst.estimatedVoiceUsd;
        }
      }

      const jobId = `vid_${crypto.randomUUID().slice(0, 8)}`;
      const outVideoName = `${jobId}.mp4`;
      const outThumbName = `${jobId}.jpg`;
      const outVideoPath = path.join(VIDEOS_DIR, outVideoName);
      const outThumbPath = path.join(COVERS_DIR, outThumbName);

      let actualVisualCost = 0;
      let durationSec = estSec;
      let provenanceNote = '';
      let costBilledTo: VideoRenderJob['costBilledTo'] =
        voiceProvider === 'elevenlabs_webhook'
          ? 'tester_byo_token'
          : personalGemini.isPersonalByo &&
              (voiceProvider === 'gemini_flash_tts' || voiceProvider === 'gemini_lite_tts')
            ? 'user_byo_gemini'
            : 'free';

      if (visualProvider === 'gemini_omni_veo') {
        const rawVeoPath = path.join(VIDEOS_DIR, `${jobId}_raw_veo.mp4`);
        const veoAspect = aspectRatio === '16:9' ? '16:9' : '9:16';
        await generatePremiumVeoClip({
          portraitImagePath: portraitPath,
          prompt: `Photorealistic studio talking-head creator speaking calmly with natural blinking, subtle head movement, and ${emotion} expression. Framing: ${framing}. Lighting: warm architectural studio. Wardrobe: ${wardrobeNote || 'tailored blazer'}.`,
          aspectRatio: veoAspect,
          durationSec: Math.min(10, Math.max(4, Math.round(estSec))),
          outputRawMp4Path: rawVeoPath,
          geminiApiKey: veoGate?.billedTo === 'owner' ? undefined : personalGemini.apiKey,
        });
        // Preserve local FFmpeg mastering on top of Gemini Omni/Veo output
        const mastered = await muxAudioAndWatermarkOnVideoFFmpeg({
          sourceVideoPath: rawVeoPath,
          audioPath,
          aiDisclosureWatermark,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: outVideoPath,
          outputThumbPath: outThumbPath,
        });
        durationSec = mastered.durationSec;
        actualVisualCost = costEst.estimatedVisualUsd;
        costBilledTo = veoGate?.billedTo === 'owner' ? 'owner' : 'user_byo_gemini';
        provenanceNote =
          veoGate?.billedTo === 'owner'
            ? 'Gemini Omni / Veo Motion (Owner Unlocked) + Local FFmpeg Mastering'
            : 'Gemini Omni / Veo Motion (Your Personal Gemini Key) + Local FFmpeg Mastering';
      } else if (externalPaidConnector) {
        const reqOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
        const rawWorkerMp4 = path.join(VIDEOS_DIR, `${jobId}_raw_worker.mp4`);
        const publicPortraitUrl = chosenAsset?.url ? `${reqOrigin}${chosenAsset.url}` : '';
        const publicAudioUrl = audioPath ? `${reqOrigin}/api/media/audio/${path.basename(audioPath)}` : '';
        await dispatchExternalPaidVideoWorker({
          connector: externalPaidConnector,
          vars: {
            id: jobId,
            title: title || 'TwinForge Production',
            scriptText: scriptText || title || '',
            aspectRatio: aspectRatio || '9:16',
            emotion: emotion || 'Conversational',
            portraitUrl: publicPortraitUrl,
            audioUrl: publicAudioUrl,
            durationSec: String(estSec),
          },
          defaultPayload: {
            jobId,
            provider: visualProvider,
            title,
            scriptText,
            aspectRatio: aspectRatio || '9:16',
            emotion,
            durationSec: estSec,
            portraitUrl: publicPortraitUrl,
            audioUrl: publicAudioUrl,
          },
          outputRawMp4Path: rawWorkerMp4,
        });
        const mastered = await muxAudioAndWatermarkOnVideoFFmpeg({
          sourceVideoPath: rawWorkerMp4,
          audioPath,
          aiDisclosureWatermark,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: outVideoPath,
          outputThumbPath: outThumbPath,
        });
        durationSec = mastered.durationSec;
        actualVisualCost = costEst.estimatedVisualUsd;
        costBilledTo = 'tester_byo_token';
        provenanceNote = `${externalPaidConnector.name} (Tester BYO Token) + Local FFmpeg Mastering`;
      } else {
        if (visualProvider === 'free_hf_space') {
          const connector = state.integrations.find((i) => i.id === 'free_hf_space');
          if (!connector?.endpointUrl) {
            return res.status(400).json({
              error:
                'Free Hugging Face ZeroGPU Space URL is not configured in Integrations. Add a Gradio Space URL or choose Free Live Motion Animator / Multi-Scene FFmpeg Director.',
            });
          }
          const resp = await safeOutboundFetch(
            connector.endpointUrl,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                title,
                scriptText,
                aspectRatio,
                emotion,
                portraitUrl: chosenAsset?.url,
              }),
            },
            { timeoutMs: 20000, maxRedirects: 2 }
          );
          if (!resp.ok) {
            return res.status(502).json({
              error: `Hugging Face Space returned HTTP ${resp.status}. Switch to Free Live Motion Animator or Multi-Scene FFmpeg Director for instant $0.00 output.`,
            });
          }
        }
        const sceneImagePaths = plannedVisuals.presenter.presenterDiskPaths;
        const sceneBackgroundPaths = plannedVisuals.beatDiskPaths.filter((p): p is string => Boolean(p));
        const requestedAngle: ShootingAnglePreset = (req.body as any).shootingAngle || 'auto_director';
        const requestedGrade: ColorGradePreset = (req.body as any).colorGrade || 'teal_amber_cinema';
        const requestedAnimMode: AnimationPresetMode = (req.body as any).animationMode || 'cinematic_layered';
        const requestedTransition: TransitionStylePreset = (req.body as any).transitionStyle || 'whip_pan';

        const rendered = await renderTwinVideoFFmpeg({
          portraitPath,
          sceneImagePaths,
          sceneBackgroundPaths,
          presenterMode: plannedVisuals.presenter.presenterModeResolved,
          productionStyle: plannedVisuals.productionStyleResolved,
          shootingAngle: requestedAngle,
          colorGrade: requestedGrade,
          animationMode: requestedAnimMode,
          transitionStyle: requestedTransition,
          beatOverlays: plannedVisuals.beats.map((b) => ({
            headline: b.headline,
            calloutText: b.calloutText,
            subBadge: b.subBadge,
            isPunchline: b.isPunchline,
            motionGraphicPreset: b.motionGraphicPreset,
            cameraMotion: b.cameraMotion,
            shootingAngle: b.shootingAngle,
            colorAccent: b.accentHex,
            startPct: b.startPct,
            endPct: b.endPct,
          })),
          audioPath,
          durationSec: estSec,
          aspectRatio: aspectRatio || '9:16',
          framing: framing || 'Close-Up Studio',
          speakingSpeed: Number(speakingSpeed) || 1.0,
          title: title || 'TwinForge Production',
          captionExcerpt: scriptText || title,
          backgroundStyle: backgroundStyle || 'Auto-Match Script Theme',
          subtitlesEnabled: Boolean(subtitlesEnabled),
          aiDisclosureWatermark: Boolean(aiDisclosureWatermark),
          watermarkText: state.settings.watermarkText,
          outputVideoPath: outVideoPath,
          outputThumbPath: outThumbPath,
        });
        durationSec = rendered.durationSec;
        const visionTag = plannedVisuals.visionAnalysisUsed ? ' · Gemini Vision Prompt Library' : ' · Prompt Library';
        provenanceNote =
          qualityTier === 'local_free'
            ? voiceProvider === 'free_hindi_neural'
              ? `Free Natural Hindi Neural (${voiceIdentity || 'Andrew'}) · ${plannedVisuals.productionStyleResolved.replace('_', ' ')}${visionTag} ($0.00)`
              : voiceProvider === 'gemini_lite_tts' || voiceProvider === 'gemini_flash_tts'
                ? `Free-Tier Gemini 3.8 TTS (${voiceIdentity || 'Kore'}) · ${plannedVisuals.productionStyleResolved.replace('_', ' ')}${visionTag} ($0.00)`
                : `Free 6-Shot ${plannedVisuals.productionStyleResolved.replace('_', ' ')} Cinema Director${visionTag} ($0.00)`
            : `Balanced Cinema Mode · ${plannedVisuals.productionStyleResolved.replace('_', ' ')}${visionTag}`;
      }

      const processingMs = Date.now() - startMs;
      const actualCostUsd = Number((actualVoiceCost + actualVisualCost).toFixed(4));

      const studioQc = await validateRenderedDocumentaryMp4({
        videoPath: outVideoPath,
        expectAudio: Boolean(audioPath),
        expectedAspectRatio: aspectRatio || '9:16',
        minDurationSec: Math.max(2, Math.min(durationSec - 1.5, 4)),
      });

      const job: VideoRenderJob = {
        id: jobId,
        title: title || 'Untitled Twin Production',
        scriptId,
        trendTopic: trendTopic || 'Custom Studio Script',
        qualityTier: qualityTier || 'balanced',
        voiceProvider,
        voiceIdentity: voiceIdentity || 'Kore',
        visualProvider,
        aspectRatio: aspectRatio || '9:16',
        format: format || 'Talking-Head',
        language: language || 'English',
        emotion: emotion || 'Conversational',
        framing: framing || 'Close-Up Studio',
        backgroundStyle: backgroundStyle || 'Auto-Match Script Theme',
        presenterMode: plannedVisuals.presenter.presenterModeResolved,
        productionStyle: plannedVisuals.productionStyleResolved,
        shootingAngle: ((req.body as any).shootingAngle as ShootingAnglePreset) || 'auto_director',
        colorGrade: ((req.body as any).colorGrade as ColorGradePreset) || 'teal_amber_cinema',
        animationMode: ((req.body as any).animationMode as AnimationPresetMode) || 'cinematic_layered',
        transitionStyle: ((req.body as any).transitionStyle as TransitionStylePreset) || 'whip_pan',
        wardrobeNote: wardrobeNote || 'Studio Attire',
        speakingSpeed: Number(speakingSpeed) || 1.0,
        voiceIntensity: voiceIntensity || 'Balanced',
        subtitlesEnabled: Boolean(subtitlesEnabled),
        aiDisclosureWatermark: Boolean(aiDisclosureWatermark),
        estimatedCostUsd: costEst.estimatedTotalUsd,
        actualCostUsd,
        approvedPaidCharge: Boolean(approvedPaidCharge),
        costBilledTo,
        durationSec,
        processingMs,
        status: 'completed',
        reviewStatus: 'pending',
        videoUrl: `/api/media/videos/${outVideoName}`,
        thumbnailUrl: `/api/media/covers/${outThumbName}`,
        audioUrl: audioPath ? `/api/media/audio/${path.basename(audioPath)}` : undefined,
        provenanceNote,
        qualityValidation: studioQc,
        createdAt: new Date().toISOString(),
      };

      state.videos.unshift(job);
      state.settings.currentMonthSpendUsd = Number((state.settings.currentMonthSpendUsd + actualCostUsd).toFixed(4));
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'render',
        action: `Rendered ${job.aspectRatio} MP4 (${job.qualityTier})`,
        detail: `${job.title} · ${durationSec}s in ${(processingMs / 1000).toFixed(1)}s · Est $${costEst.estimatedTotalUsd.toFixed(3)} / Actual $${actualCostUsd.toFixed(3)} · Billed: ${costBilledTo}`,
        costImpactUsd: actualCostUsd,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, video: job });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Video render failed.' });
    }
  });

  // Upload & FFmpeg-master client-animated free Canvas render into H.264 MP4
  app.post('/api/studio/upload-rendered', upload.single('video'), async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      if (!state.twin.consent.attested) {
        return res.status(403).json({
          error: 'Biometric likeness consent must be attested in My Digital Twin before generating digital twin videos.',
        });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'Animated video recording payload is missing.' });
      }

      const startMs = Date.now();
      const meta = req.body as Record<string, string>;
      const jobId = `vid_${crypto.randomUUID().slice(0, 8)}`;
      const outVideoName = `${jobId}.mp4`;
      const outThumbName = `${jobId}.jpg`;
      const outVideoPath = path.join(VIDEOS_DIR, outVideoName);
      const outThumbPath = path.join(COVERS_DIR, outThumbName);
      const candidateAudioPath = resolveLocalAssetPath(meta.auditionAudioUrl);
      let audioPath: string | undefined;
      if (candidateAudioPath) {
        try {
          await fs.access(candidateAudioPath);
          audioPath = candidateAudioPath;
        } catch {
          audioPath = undefined;
        }
      }

      const requestedDur = Math.max(
        MIN_VIDEO_DURATION_SEC,
        Number(meta.targetDurationSec) || MIN_VIDEO_DURATION_SEC
      );

      const transcoded = await transcodeUploadedVideoFFmpeg({
        inputMediaPath: req.file.path,
        audioPath,
        targetDurationSec: requestedDur,
        outputVideoPath: outVideoPath,
        outputThumbPath: outThumbPath,
      });
      await fs.unlink(req.file.path).catch(() => {});

      const actualVoiceCost = Number(meta.actualVoiceCostUsd) || 0;
      const processingMs = Date.now() - startMs;

      const canvasQc = await validateRenderedDocumentaryMp4({
        videoPath: outVideoPath,
        expectAudio: Boolean(audioPath),
        expectedAspectRatio: (meta.aspectRatio as '9:16' | '1:1' | '16:9') || '9:16',
        minDurationSec: Math.max(2, Math.min(transcoded.durationSec - 1.5, 4)),
      });

      const job: VideoRenderJob = {
        id: jobId,
        title: meta.title || 'Free Live Motion Twin Video',
        scriptId: meta.scriptId || undefined,
        trendTopic: meta.trendTopic || 'Custom Studio Script',
        qualityTier: (meta.qualityTier as QualityTier) || 'local_free',
        voiceProvider: (meta.voiceProvider as VoiceProviderId) || 'free_hindi_neural',
        voiceIdentity: meta.voiceIdentity || 'hi-IN-MadhurNeural',
        visualProvider: 'free_canvas_animator',
        aspectRatio: (meta.aspectRatio as '9:16' | '1:1' | '16:9') || '9:16',
        format: (meta.format as VideoFormatType) || 'Talking-Head',
        language: (meta.language as TwinLanguage) || 'Hindi',
        emotion: meta.emotion || 'Conversational',
        framing: (meta.framing as any) || 'Close-Up Studio',
        backgroundStyle: meta.backgroundStyle || 'Auto-Match Script Theme',
        presenterMode: (meta.presenterMode as PresenterVisualMode) || 'auto_match',
        productionStyle: (meta.productionStyle as ProductionStyle) || 'auto_genre',
        shootingAngle: (meta.shootingAngle as ShootingAnglePreset) || 'auto_director',
        colorGrade: (meta.colorGrade as ColorGradePreset) || 'teal_amber_cinema',
        animationMode: (meta.animationMode as AnimationPresetMode) || 'cinematic_layered',
        transitionStyle: (meta.transitionStyle as TransitionStylePreset) || 'whip_pan',
        wardrobeNote: meta.wardrobeNote || 'Studio Attire',
        speakingSpeed: Number(meta.speakingSpeed) || 1.0,
        voiceIntensity: (meta.voiceIntensity as any) || 'Balanced',
        subtitlesEnabled: meta.subtitlesEnabled !== 'false',
        aiDisclosureWatermark: meta.aiDisclosureWatermark !== 'false',
        estimatedCostUsd: actualVoiceCost,
        actualCostUsd: actualVoiceCost,
        approvedPaidCharge: false,
        durationSec: transcoded.durationSec,
        processingMs,
        status: 'completed',
        reviewStatus: 'pending',
        videoUrl: `/api/media/videos/${outVideoName}`,
        thumbnailUrl: `/api/media/covers/${outThumbName}`,
        audioUrl: audioPath ? `/api/media/audio/${path.basename(audioPath)}` : undefined,
        provenanceNote:
          actualVoiceCost > 0
            ? 'Free Live Motion Animator ($0.00 Visual) + Gemini Speech + FFmpeg MP4 Master'
            : meta.voiceProvider === 'free_hindi_neural'
              ? `100% Free Hindi/Indian Neural Voice (${meta.voiceIdentity || 'Madhur'}) + Live Motion Animator ($0.00)`
              : '100% Free Live Motion & Expression Animator ($0.00) · FFmpeg H.264 Master',
        qualityValidation: canvasQc,
        createdAt: new Date().toISOString(),
      };

      state.videos.unshift(job);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'render',
        action: `Rendered Free Live Motion ${job.aspectRatio} MP4`,
        detail: `${job.title} · ${job.durationSec}s · Actual $${actualVoiceCost.toFixed(3)}`,
        costImpactUsd: actualVoiceCost,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, video: job });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to master animated recording.' });
    }
  });

  app.post('/api/library/:id/qc', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const video = state.videos.find((v) => v.id === req.params.id);
      if (!video) return res.status(404).json({ error: 'Video not found.' });
      const diskPath = resolveLocalAssetPath(video.videoUrl);
      if (!diskPath) {
        return res.status(400).json({ error: 'Local MP4 file missing for Quality Validation.' });
      }
      const qc = await validateRenderedDocumentaryMp4({
        videoPath: diskPath,
        expectAudio: false,
        expectedAspectRatio: video.aspectRatio || '9:16',
        minDurationSec: Math.max(2, Math.min((video.durationSec || 4) - 2, 4)),
      });
      video.qualityValidation = qc;
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'render',
        action: qc.passed ? 'Video QC PASS' : 'Video QC FAILED',
        detail: `${video.title} · ${qc.notes}`,
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ qualityValidation: qc, video, workspace: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Quality validation failed.' });
    }
  });

  app.put('/api/library/:id/review', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const video = state.videos.find((v) => v.id === req.params.id);
      if (!video) return res.status(404).json({ error: 'Video not found.' });
      const nextStatus = req.body?.reviewStatus;
      if (!['pending', 'approved', 'rejected'].includes(nextStatus)) {
        return res.status(400).json({ error: 'Invalid reviewStatus value.' });
      }
      video.reviewStatus = nextStatus;
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'render',
        action: `Video ${nextStatus}`,
        detail: video.title,
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/library/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const target = state.videos.find((v) => v.id === req.params.id);
      if (!target) return res.status(404).json({ error: 'Video not found.' });
      state.videos = state.videos.filter((v) => v.id !== req.params.id);
      if (target.videoUrl.startsWith('/api/media/videos/')) {
        await fs.unlink(path.join(VIDEOS_DIR, path.basename(target.videoUrl))).catch(() => {});
      }
      if (target.thumbnailUrl.startsWith('/api/media/covers/')) {
        await fs.unlink(path.join(COVERS_DIR, path.basename(target.thumbnailUrl))).catch(() => {});
      }
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'render',
        action: 'Video Deleted from Library',
        detail: target.title,
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Side-by-Side Provider Benchmark Runner
  app.post('/api/benchmarks/run', async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const { providerId, scriptExcerpt, approvedPaidCharge } = req.body;
      const bm = state.benchmarks.find((b) => b.providerId === providerId);
      if (!bm) return res.status(404).json({ error: 'Benchmark provider not found.' });

      const sampleScript =
        String(scriptExcerpt || '').trim() ||
        'Every creator assumes camera gear drives retention, when clarity in the first three seconds decides everything.';

      if (providerId === 'gemini_omni_veo') {
        const veoGate = await evaluatePaidVeoAccess({
          req,
          hasPersonalGeminiKey: personalGemini.isPersonalByo,
        });
        if (!veoGate.allowed) {
          return res.status(403).json({
            error:
              veoGate.reason ||
              'Developer Zero-Bill Shield is ACTIVE: Server-hosted Gemini Omni / Veo benchmark is locked ($0.00 developer risk).',
            code: 'PAID_VEO_LOCKED_ZERO_DEV_BILL',
          });
        }
      }

      if (bm.tier === 'premium' && !approvedPaidCharge) {
        return res.status(402).json({
          error: 'Explicit user cost approval required to run a paid-tier provider benchmark.',
        });
      }

      const startMs = Date.now();

      if (providerId === 'free_hindi_neural') {
        const fname = `bm_free_hindi_${Date.now()}.wav`;
        const out = path.join(AUDIO_DIR, fname);
        const edgeRes = await synthesizeEdgeNeuralSpeechWav({
          text:
            sampleScript ===
            'Every creator assumes camera gear drives retention, when clarity in the first three seconds decides everything.'
              ? 'नमस्ते, मैं आपका डिजिटल ट्विन हूँ। आज हम बिल्कुल प्राकृतिक हिंदी आवाज़ और कम से कम तीस सेकंड के वीडियो की गुणवत्ता जांच रहे हैं।'
              : sampleScript,
          voiceIdentity: state.twin.personality.preferredVoiceId || 'hi-IN-MadhurNeural',
          language: 'Hindi',
          outputWavPath: out,
        });
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/audio/${fname}`;
        bm.sampleType = 'audio';
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = new Date().toISOString();
        bm.notes = `Measured $0.00 Hindi neural synthesis (${edgeRes.voiceUsed}) in ${elapsed}ms. Audition for natural Hindi cadence & pronunciation.`;
      } else if (providerId === 'gemini_lite_tts' || providerId === 'gemini_flash_tts') {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
        const fname = `bm_${providerId}_${Date.now()}.wav`;
        const out = path.join(AUDIO_DIR, fname);
        await synthesizeGeminiSpeechWav({
          text: sampleScript,
          provider: providerId,
          voiceIdentity: 'Charon',
          language: state.twin.personality.primaryLanguage || 'English',
          emotion: 'Conversational Editorial',
          outputWavPath: out,
          geminiApiKey: personalGemini.apiKey,
        });
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/audio/${fname}`;
        bm.sampleType = 'audio';
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = new Date().toISOString();
        bm.notes = `Measured live WAV synthesis in ${elapsed}ms. Audition side-by-side to evaluate voice similarity & clarity.`;
      } else if (providerId === 'elevenlabs_webhook') {
        const elConn = state.integrations.find((i) => i.id === 'elevenlabs_webhook');
        if (!elConn?.endpointUrl || !elConn?.apiToken) {
          return res.status(400).json({
            error:
              'Configure YOUR ElevenLabs endpoint URL and API key in Integrations before running this benchmark ($0.00 developer cost).',
          });
        }
        const { url, headers, method } = buildHttpNodeRequestConfig(elConn);
        const resp = await safeOutboundFetch(
          url,
          {
            method: method === 'GET' ? 'POST' : method,
            headers,
            body: JSON.stringify({
              text: sampleScript,
              model_id: 'eleven_multilingual_v2',
              language: state.twin.personality.primaryLanguage || 'English',
            }),
          },
          { timeoutMs: 25000, maxRedirects: 2 }
        );
        if (!resp.ok) {
          return res.status(502).json({ error: `ElevenLabs benchmark returned HTTP ${resp.status}.` });
        }
        const fname = `bm_elevenlabs_${Date.now()}.wav`;
        await fs.writeFile(path.join(AUDIO_DIR, fname), Buffer.from(await resp.arrayBuffer()));
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/audio/${fname}`;
        bm.sampleType = 'audio';
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = new Date().toISOString();
        bm.notes = `Measured ElevenLabs BYO token synthesis in ${elapsed}ms (billed to your ElevenLabs key).`;
      } else if (providerId === 'ffmpeg_local') {
        const portrait = resolveLocalAssetPath(state.twin.faceAssets[0]?.url);
        if (!portrait) {
          return res.status(400).json({ error: 'Upload a portrait in My Digital Twin first to benchmark visual rendering.' });
        }
        const sceneImagePaths = [
          portrait,
          ...state.twin.faceAssets
            .map((a) => resolveLocalAssetPath(a.url))
            .filter((p): p is string => Boolean(p && p !== portrait)),
        ];
        const vName = `bm_ffmpeg_${Date.now()}.mp4`;
        const tName = `bm_ffmpeg_${Date.now()}.jpg`;
        const rendered = await renderTwinVideoFFmpeg({
          portraitPath: portrait,
          sceneImagePaths,
          durationSec: 6,
          aspectRatio: '9:16',
          title: 'Benchmark · Multi-Scene FFmpeg',
          captionExcerpt: sampleScript,
          backgroundStyle: 'Studio Ivory Linen',
          subtitlesEnabled: true,
          aiDisclosureWatermark: true,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: path.join(VIDEOS_DIR, vName),
          outputThumbPath: path.join(COVERS_DIR, tName),
        });
        bm.verified = true;
        bm.processingMs = rendered.processingMs;
        bm.sampleOutputUrl = `/api/media/videos/${vName}`;
        bm.sampleType = 'video';
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = new Date().toISOString();
        bm.notes = `Measured 4-scene FFmpeg Motion Director in ${rendered.processingMs}ms ($0.00). Inspect xfade cuts, audio waveform, and kinetic captions.`;
      } else if (providerId === 'gemini_omni_veo') {
        const portrait = resolveLocalAssetPath(state.twin.faceAssets[0]?.url);
        if (!portrait) {
          return res.status(400).json({ error: 'Upload a portrait first to benchmark Veo image-to-video.' });
        }
        const veoGate = await evaluatePaidVeoAccess({
          req,
          hasPersonalGeminiKey: personalGemini.isPersonalByo,
        });
        if (!veoGate.allowed) {
          return res.status(403).json({
            error: veoGate.reason || 'Zero-Bill Shield Active: Add your own Gemini API key in Account Vault.',
            code: 'PAID_VEO_LOCKED_ZERO_DEV_BILL',
          });
        }
        const rawVeo = path.join(VIDEOS_DIR, `bm_veo_raw_${Date.now()}.mp4`);
        const vName = `bm_veo_${Date.now()}.mp4`;
        const tName = `bm_veo_${Date.now()}.jpg`;
        await generatePremiumVeoClip({
          portraitImagePath: portrait,
          prompt: `Photorealistic studio creator speaking calmly with natural facial expressions and blinking. ${sampleScript}`,
          aspectRatio: '9:16',
          durationSec: 5,
          outputRawMp4Path: rawVeo,
          geminiApiKey: veoGate.billedTo === 'owner' ? undefined : personalGemini.apiKey,
        });
        await muxAudioAndWatermarkOnVideoFFmpeg({
          sourceVideoPath: rawVeo,
          aiDisclosureWatermark: true,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: path.join(VIDEOS_DIR, vName),
          outputThumbPath: path.join(COVERS_DIR, tName),
        });
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/videos/${vName}`;
        bm.sampleType = 'video';
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = new Date().toISOString();
        bm.notes = `Measured Gemini Omni/Veo (${veoGate.billedTo === 'owner' ? 'Owner' : 'Personal Key'}) + FFmpeg master in ${elapsed}ms.`;
      } else if (
        providerId === 'liveportrait_webhook' ||
        providerId === 'heygen_webhook' ||
        providerId === 'custom_paid_video_webhook'
      ) {
        const lookupId =
          providerId === 'custom_paid_video_webhook' ? 'custom_paid_video_webhook' : 'liveportrait_heygen';
        const conn = state.integrations.find((i) => i.id === lookupId);
        if (!conn?.endpointUrl || !conn?.apiToken) {
          return res.status(400).json({
            error: `Configure YOUR ${bm.providerName} endpoint URL & API token in Integrations before benchmarking ($0.00 developer cost).`,
          });
        }
        const reqOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
        const rawWorker = path.join(VIDEOS_DIR, `bm_worker_raw_${Date.now()}.mp4`);
        const vName = `bm_worker_${Date.now()}.mp4`;
        const tName = `bm_worker_${Date.now()}.jpg`;
        await dispatchExternalPaidVideoWorker({
          connector: conn,
          vars: {
            id: `bm_${Date.now()}`,
            title: `Benchmark · ${bm.providerName}`,
            scriptText: sampleScript,
            aspectRatio: '9:16',
            emotion: 'Editorial',
            portraitUrl: state.twin.faceAssets[0]?.url ? `${reqOrigin}${state.twin.faceAssets[0].url}` : '',
            audioUrl: '',
            durationSec: '5',
          },
          defaultPayload: {
            provider: providerId,
            scriptText: sampleScript,
            aspectRatio: '9:16',
            durationSec: 5,
            portraitUrl: state.twin.faceAssets[0]?.url ? `${reqOrigin}${state.twin.faceAssets[0].url}` : '',
          },
          outputRawMp4Path: rawWorker,
        });
        await muxAudioAndWatermarkOnVideoFFmpeg({
          sourceVideoPath: rawWorker,
          aiDisclosureWatermark: true,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: path.join(VIDEOS_DIR, vName),
          outputThumbPath: path.join(COVERS_DIR, tName),
        });
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/videos/${vName}`;
        bm.sampleType = 'video';
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = new Date().toISOString();
        bm.notes = `Measured ${bm.providerName} (Tester BYO token) + FFmpeg master in ${elapsed}ms.`;
      } else {
        return res.status(400).json({
          error: `${bm.providerName} requires a configured external endpoint in Integrations before benchmarking.`,
        });
      }

      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, benchmark: bm });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Benchmark execution failed.' });
    }
  });

  // Save user-observed quality ratings on a benchmarked provider
  app.put('/api/benchmarks/:id/rate', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const bm = state.benchmarks.find((b) => b.id === req.params.id);
      if (!bm) return res.status(404).json({ error: 'Benchmark not found.' });
      const rawMetrics = req.body?.metrics || {};
      const clampMetric = (v: unknown, cur: number | null) =>
        v === null ? null : typeof v === 'number' && Number.isFinite(v) ? Math.min(5, Math.max(1, v)) : cur;
      bm.metrics = {
        faceSimilarity: clampMetric(rawMetrics.faceSimilarity, bm.metrics.faceSimilarity),
        voiceSimilarity: clampMetric(rawMetrics.voiceSimilarity, bm.metrics.voiceSimilarity),
        lipSync: clampMetric(rawMetrics.lipSync, bm.metrics.lipSync),
        naturalExpressions: clampMetric(rawMetrics.naturalExpressions, bm.metrics.naturalExpressions),
        renderingQuality: clampMetric(rawMetrics.renderingQuality, bm.metrics.renderingQuality),
      };
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // n8n Automation & Webhook Dispatch
  app.post('/api/automation/dispatch', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { workflowName, eventType, targetWebhookUrl, payload } = req.body;
      const n8nIntegration = state.integrations.find((i) => i.id === 'n8n_webhook');
      const url = String(targetWebhookUrl || n8nIntegration?.endpointUrl || '').trim();
      const jobId = `job_${crypto.randomUUID().slice(0, 8)}`;
      const idempotencyKey = `idem_${crypto.randomUUID().slice(0, 12)}`;
      const bodyStr = JSON.stringify({ jobId, idempotencyKey, eventType, timestamp: new Date().toISOString(), payload });
      const sig = crypto
        .createHmac('sha256', process.env.WEBHOOK_SECRET?.trim() || RUNTIME_WEBHOOK_FALLBACK_KEY)
        .update(bodyStr)
        .digest('hex');

      const logs: string[] = [
        `[${new Date().toLocaleTimeString()}] Created job ${jobId} (idempotency=${idempotencyKey})`,
        `[${new Date().toLocaleTimeString()}] Signed payload HMAC-SHA256 (${sig.slice(0, 14)}...)`,
      ];

      let status: 'succeeded' | 'failed' | 'queued' = 'queued';
      let responseCode: number | undefined;

      if (!url) {
        status = 'failed';
        logs.push(`[${new Date().toLocaleTimeString()}] Dispatch halted: no target n8n webhook URL configured.`);
      } else {
        try {
          const resp = await safeOutboundFetch(
            url,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-TwinForge-Signature': `sha256=${sig}`,
                'X-Idempotency-Key': idempotencyKey,
              },
              body: bodyStr,
            },
            { timeoutMs: 12000, maxRedirects: 2 }
          );
          responseCode = resp.status;
          status = resp.ok ? 'succeeded' : 'failed';
          logs.push(`[${new Date().toLocaleTimeString()}] Target responded HTTP ${resp.status}`);
        } catch (err: any) {
          status = 'failed';
          logs.push(`[${new Date().toLocaleTimeString()}] Blocked or network error: ${err.message}`);
        }
      }

      state.automationJobs.unshift({
        id: jobId,
        workflowName: workflowName || 'Custom Workflow Trigger',
        eventType: eventType || 'manual.test',
        targetWebhookUrl: url || 'Unconfigured',
        idempotencyKey,
        payloadSummary: JSON.stringify(payload || {}).slice(0, 90),
        status,
        attempts: 1,
        maxAttempts: 3,
        signaturePreview: `sha256=${sig.slice(0, 12)}...`,
        responseCode,
        providerCostUsd: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        logs,
      });

      appendAuditLog(state, {
        actor: 'Automation Engine',
        category: 'automation',
        action: `Webhook ${status}`,
        detail: `${workflowName || eventType} -> ${url || 'No endpoint'}`,
      });

      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/automation/retry/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const job = state.automationJobs.find((j) => j.id === req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found.' });
      job.attempts += 1;
      job.updatedAt = new Date().toISOString();
      if (!job.targetWebhookUrl || job.targetWebhookUrl === 'Unconfigured') {
        job.status = 'failed';
        job.logs.push(`[${new Date().toLocaleTimeString()}] Retry #${job.attempts} failed: target webhook URL missing.`);
      } else {
        try {
          const resp = await safeOutboundFetch(
            job.targetWebhookUrl,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': job.idempotencyKey },
              body: JSON.stringify({ jobId: job.id, retryAttempt: job.attempts }),
            },
            { timeoutMs: 12000, maxRedirects: 2 }
          );
          job.responseCode = resp.status;
          job.status = resp.ok ? 'succeeded' : 'failed';
          job.logs.push(`[${new Date().toLocaleTimeString()}] Retry #${job.attempts} -> HTTP ${resp.status}`);
        } catch (err: any) {
          job.status = 'failed';
          job.logs.push(`[${new Date().toLocaleTimeString()}] Retry #${job.attempts} error: ${err.message}`);
        }
      }
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/automation/toggle/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const job = state.automationJobs.find((j) => j.id === req.params.id);
      if (!job) return res.status(404).json({ error: 'Job not found.' });
      job.status = job.status === 'paused' ? 'queued' : 'paused';
      job.updatedAt = new Date().toISOString();
      job.logs.push(`[${new Date().toLocaleTimeString()}] Operator set status to ${job.status}`);
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/automation/webhook/callback', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { jobId, status, detail } = req.body;
      const job = state.automationJobs.find((j) => j.id === jobId);
      if (job) {
        job.status = status || 'succeeded';
        job.updatedAt = new Date().toISOString();
        job.logs.push(`[${new Date().toLocaleTimeString()}] Inbound callback: ${detail || job.status}`);
        await writeReqWorkspace(req, state);
      }
      res.json({ received: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Publishing Drafts & Dispatch
  app.post('/api/publishing/draft', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { videoId, platform, caption, hashtags, scheduledFor } = req.body;
      const video = state.videos.find((v) => v.id === videoId);
      if (!video) return res.status(404).json({ error: 'Selected video not found in library.' });

      state.publishingDrafts.unshift({
        id: `pub_${crypto.randomUUID().slice(0, 8)}`,
        videoId: video.id,
        videoTitle: video.title,
        thumbnailUrl: video.thumbnailUrl,
        videoUrl: video.videoUrl,
        aspectRatio: video.aspectRatio,
        platform: platform || 'Instagram Reels',
        caption: caption || `${video.title} — produced with my authorized TwinForge digital twin.`,
        hashtags: Array.isArray(hashtags) ? hashtags : ['#DigitalTwin', '#CreatorStudio'],
        scheduledFor: scheduledFor || new Date(Date.now() + 86400000).toISOString().slice(0, 16),
        approvalStatus: 'awaiting_approval',
        publishStatus: 'draft',
        statusNote: 'Saved as draft. Human approval required prior to external delivery.',
      });

      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/publishing/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const idx = state.publishingDrafts.findIndex((p) => p.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: 'Publishing draft not found.' });
      const cur = state.publishingDrafts[idx];
      const b = (req.body || {}) as Record<string, any>;
      state.publishingDrafts[idx] = {
        ...cur,
        platform:
          ['YouTube', 'Instagram Reels', 'TikTok', 'Facebook Reels'].includes(b.platform) ? b.platform : cur.platform,
        caption: typeof b.caption === 'string' ? b.caption.slice(0, 2200) : cur.caption,
        hashtags: Array.isArray(b.hashtags)
          ? b.hashtags.map((h: unknown) => String(h || '').trim()).filter(Boolean).slice(0, 30)
          : cur.hashtags,
        scheduledFor: typeof b.scheduledFor === 'string' ? b.scheduledFor.slice(0, 40) : cur.scheduledFor,
        approvalStatus:
          ['awaiting_approval', 'approved', 'rejected'].includes(b.approvalStatus)
            ? b.approvalStatus
            : cur.approvalStatus,
        publishStatus:
          ['draft', 'scheduled', 'dispatched', 'published', 'failed'].includes(b.publishStatus)
            ? b.publishStatus
            : cur.publishStatus,
      };
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/publishing/:id/dispatch', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const draft = state.publishingDrafts.find((p) => p.id === req.params.id);
      if (!draft) return res.status(404).json({ error: 'Publishing draft not found.' });

      if (draft.approvalStatus !== 'approved') {
        return res.status(400).json({ error: 'Human approval is required before dispatching to publishing connectors.' });
      }

      const targetConnectorId = req.body?.targetConnectorId as string | undefined;
      const igConnector = state.integrations.find((i) => i.id === 'instagram_direct');
      const fbConnector = state.integrations.find((i) => i.id === 'facebook_direct');
      const httpNode = state.integrations.find((i) => i.id === 'n8n_http_node');
      const socialConnector = state.integrations.find((i) => i.id === 'social_graph_connector');
      const n8nConnector = state.integrations.find((i) => i.id === 'n8n_webhook');

      const chosenConnector =
        (targetConnectorId ? state.integrations.find((i) => i.id === targetConnectorId) : undefined) ||
        (draft.platform.toLowerCase().includes('instagram') && igConnector?.configured ? igConnector : undefined) ||
        (draft.platform.toLowerCase().includes('facebook') && fbConnector?.configured ? fbConnector : undefined) ||
        (httpNode?.configured ? httpNode : undefined) ||
        (socialConnector?.endpointUrl ? socialConnector : undefined) ||
        (n8nConnector?.endpointUrl ? n8nConnector : undefined);

      const reqOrigin = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
      const captionFull = `${draft.caption}\n\n${draft.hashtags.join(' ')}`.trim();

      if (!chosenConnector || (!chosenConnector.endpointUrl && !chosenConnector.apiToken)) {
        draft.publishStatus = 'scheduled';
        draft.statusNote =
          'No Instagram/Facebook Token or n8n HTTP Node URL configured yet. Kept as Scheduled Draft (never falsely marked Published).';
        return res.json(await writeReqWorkspace(req, state));
      }

      if (chosenConnector.id === 'instagram_direct') {
        const igUserId = (chosenConnector.accountId || '').trim();
        const token = (chosenConnector.apiToken || '').trim();
        if (!igUserId || !token || !META_ID_REGEX.test(igUserId)) {
          return res.status(400).json({
            error: 'Valid Instagram Business Account ID and Meta Access Token are required in Publishing or Integrations.',
          });
        }
        if (chosenConnector.publicMediaBaseUrl) {
          await validateSafeOutboundUrl(chosenConnector.publicMediaBaseUrl, { skipDnsCheck: true });
        }
        const mediaBase = (chosenConnector.publicMediaBaseUrl || reqOrigin).replace(/\/+$/, '');
        const publicVideoUrl = `${mediaBase}${draft.videoUrl}`;
        if (/localhost|127\.0\.0\.1|0\.0\.0\.0/.test(publicVideoUrl) && !chosenConnector.publicMediaBaseUrl) {
          draft.publishStatus = 'failed';
          draft.statusNote =
            'Instagram Graph API requires a public HTTPS video URL to fetch MP4 bytes. Open the Instagram Direct Connector drawer and set Public Media Base URL (or run via your *.run.app preview URL).';
          return res.json(await writeReqWorkspace(req, state));
        }

        const createUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`;
        const createResp = await safeOutboundFetch(
          createUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              media_type: 'REELS',
              video_url: publicVideoUrl,
              caption: captionFull,
              access_token: token,
            }),
          },
          { requireHttps: true, timeoutMs: 15000, maxRedirects: 1 }
        );
        const createData: any = await createResp.json().catch(() => ({}));
        if (!createResp.ok || !createData?.id) {
          draft.publishStatus = 'failed';
          draft.statusNote = `Instagram Graph API container error (HTTP ${createResp.status}): ${createData?.error?.message || JSON.stringify(createData).slice(0, 180)}`;
        } else {
          // Allow brief processing delay then publish container
          await new Promise((r) => setTimeout(r, 1500));
          const pubUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media_publish`;
          const pubResp = await safeOutboundFetch(
            pubUrl,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                creation_id: createData.id,
                access_token: token,
              }),
            },
            { requireHttps: true, timeoutMs: 15000, maxRedirects: 1 }
          );
          const pubData: any = await pubResp.json().catch(() => ({}));
          if (pubResp.ok && pubData?.id) {
            draft.publishStatus = 'published';
            draft.receiptId = String(pubData.id);
            draft.receiptConfirmedAt = new Date().toISOString();
            draft.statusNote = `Published to Instagram Reels via Graph API (Media ID: ${pubData.id}).`;
          } else {
            draft.publishStatus = 'scheduled';
            draft.receiptId = String(createData.id);
            draft.statusNote = `Instagram container created (${createData.id}); Graph publish status: ${pubData?.error?.message || `HTTP ${pubResp.status} (container still processing on Meta)`}.`;
          }
        }
      } else if (chosenConnector.id === 'facebook_direct') {
        const pageId = (chosenConnector.accountId || '').trim();
        const token = (chosenConnector.apiToken || '').trim();
        if (!pageId || !token || !META_ID_REGEX.test(pageId)) {
          return res.status(400).json({
            error: 'Valid Facebook Page ID and Page Access Token are required in Publishing or Integrations.',
          });
        }
        if (chosenConnector.publicMediaBaseUrl) {
          await validateSafeOutboundUrl(chosenConnector.publicMediaBaseUrl, { skipDnsCheck: true });
        }
        const mediaBase = (chosenConnector.publicMediaBaseUrl || reqOrigin).replace(/\/+$/, '');
        const publicVideoUrl = `${mediaBase}${draft.videoUrl}`;
        const fbUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/videos`;
        const fbResp = await safeOutboundFetch(
          fbUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              file_url: publicVideoUrl,
              title: draft.videoTitle,
              description: captionFull,
              access_token: token,
            }),
          },
          { requireHttps: true, timeoutMs: 15000, maxRedirects: 1 }
        );
        const fbData: any = await fbResp.json().catch(() => ({}));
        if (fbResp.ok && fbData?.id) {
          draft.publishStatus = 'published';
          draft.receiptId = String(fbData.id);
          draft.receiptConfirmedAt = new Date().toISOString();
          draft.statusNote = `Published to Facebook Page via Graph API (Video ID: ${fbData.id}).`;
        } else {
          draft.publishStatus = 'failed';
          draft.statusNote = `Facebook Graph API error (HTTP ${fbResp.status}): ${fbData?.error?.message || JSON.stringify(fbData).slice(0, 180)}`;
        }
      } else {
        // Configurable n8n HTTP Request Node / Custom Webhook Bridge
        const { url, headers, method } = buildHttpNodeRequestConfig(chosenConnector);
        if (!url) {
          draft.publishStatus = 'scheduled';
          draft.statusNote = 'HTTP Node Endpoint URL is blank. Saved as Scheduled Draft.';
          return res.json(await writeReqWorkspace(req, state));
        }

        if (chosenConnector.publicMediaBaseUrl) {
          await validateSafeOutboundUrl(chosenConnector.publicMediaBaseUrl, { skipDnsCheck: true });
        }
        const mediaBase = (chosenConnector.publicMediaBaseUrl || reqOrigin).replace(/\/+$/, '');
        const vars = {
          id: draft.id,
          title: draft.videoTitle,
          platform: draft.platform,
          videoUrl: `${mediaBase}${draft.videoUrl}`,
          thumbnailUrl: `${mediaBase}${draft.thumbnailUrl}`,
          caption: draft.caption,
          hashtags: draft.hashtags.join(' '),
          aspectRatio: draft.aspectRatio,
          scheduledFor: draft.scheduledFor,
        };
        const bodyStr =
          method === 'GET'
            ? undefined
            : chosenConnector.id === 'n8n_http_node'
              ? renderHttpNodePayload(chosenConnector.payloadTemplateJson, vars)
              : JSON.stringify({ ...draft, publicVideoUrl: vars.videoUrl });

        const resp = await safeOutboundFetch(
          url,
          {
            method,
            headers,
            body: bodyStr,
          },
          { timeoutMs: 12000, maxRedirects: 2 }
        );
        const respPreview = (await resp.text().catch(() => '')).slice(0, 180);

        if (resp.ok) {
          const receipt = `http_${crypto.randomUUID().slice(0, 8)}`;
          draft.publishStatus = 'published';
          draft.receiptId = receipt;
          draft.receiptConfirmedAt = new Date().toISOString();
          draft.statusNote = `HTTP ${resp.status} confirmed via ${chosenConnector.name} (${receipt})${respPreview ? ` · ${respPreview}` : ''}.`;
        } else {
          draft.publishStatus = 'failed';
          draft.statusNote = `${chosenConnector.name} returned HTTP ${resp.status}: ${respPreview || 'request failed'}`;
        }

        state.automationJobs.unshift({
          id: `job_${crypto.randomUUID().slice(0, 8)}`,
          workflowName: `${chosenConnector.name} -> ${draft.platform}`,
          eventType: 'publish.ready',
          targetWebhookUrl: url,
          idempotencyKey: `idem_${crypto.randomUUID().slice(0, 10)}`,
          payloadSummary: `${method} · ${draft.videoTitle.slice(0, 50)}`,
          status: resp.ok ? 'succeeded' : 'failed',
          attempts: 1,
          maxAttempts: 3,
          signaturePreview: `auth=${chosenConnector.authType || 'bearer'}`,
          responseCode: resp.status,
          providerCostUsd: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          logs: [`[${new Date().toLocaleTimeString()}] ${method} ${url} -> HTTP ${resp.status}`],
        });
      }

      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'publishing',
        action: `Publishing ${draft.publishStatus}`,
        detail: `${draft.platform} · ${draft.videoTitle} (${chosenConnector.name})`,
      });

      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // YouTube Official OAuth Connection, Verification, Disconnect & QC-Gated Resumable Publishing
  app.get('/api/integrations/youtube/status', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const quota = normalizeYouTubeQuota(state);
      const sanitized = sanitizeWorkspaceForClient(state);
      res.json({
        connections: sanitized.youtubeConnections || [],
        quota,
        backendOAuthEnabled: getBackendOAuthConfig().enabled,
        setupGuide: getYouTubeSetupGuide(),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/integrations/youtube/connect', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const accessToken = extractGoogleAccessTokenHeader(req);
      if (!accessToken) {
        return res.status(401).json({
          error: 'Google OAuth sign-in is required. Click "Connect YouTube" to authorize your channel.',
        });
      }

      const quotaCheck = ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_CHANNELS_LIST);
      if (!quotaCheck.ok) {
        return res.status(429).json({ error: quotaCheck.error });
      }

      const channel = await verifyYouTubeChannelFromAccessToken(accessToken);
      const quota = recordYouTubeQuotaUsage(state, YOUTUBE_COST_CHANNELS_LIST);

      const requestedScopes = Array.isArray(req.body?.scopes)
        ? req.body.scopes.map((s: unknown) => String(s || '').trim()).filter(Boolean)
        : [YOUTUBE_SCOPE_READONLY];
      const normalizedScopes = Array.from(new Set([YOUTUBE_SCOPE_READONLY, ...requestedScopes]));
      const uploadScopeGranted = normalizedScopes.includes(YOUTUBE_SCOPE_UPLOAD);
      const googleEmail =
        typeof req.body?.googleAccountEmail === 'string'
          ? req.body.googleAccountEmail.trim().slice(0, 160)
          : undefined;

      const list = state.youtubeConnections || [];
      const existingIdx = list.findIndex((c) => c.channelId === channel.channelId);
      const now = new Date().toISOString();
      const summary: YouTubeConnectionSummary = {
        id: existingIdx >= 0 ? list[existingIdx].id : `ytc_${crypto.randomUUID().slice(0, 8)}`,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        channelHandle: channel.channelHandle,
        thumbnailUrl: channel.thumbnailUrl,
        googleAccountEmail: googleEmail || (existingIdx >= 0 ? list[existingIdx].googleAccountEmail : undefined),
        authMode: existingIdx >= 0 && list[existingIdx].authMode === 'backend_oauth' ? 'backend_oauth' : 'hybrid_popup',
        status: 'connected',
        scopes: normalizedScopes,
        uploadScopeGranted: uploadScopeGranted || (existingIdx >= 0 ? list[existingIdx].uploadScopeGranted : false),
        lastCheckedAt: now,
        connectedAt: existingIdx >= 0 ? list[existingIdx].connectedAt : now,
        encryptedRefreshToken: existingIdx >= 0 ? list[existingIdx].encryptedRefreshToken : undefined,
      };

      if (existingIdx >= 0) {
        list[existingIdx] = summary;
      } else {
        list.unshift(summary);
      }
      state.youtubeConnections = list;

      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'publishing',
        action: 'YouTube Channel Connected',
        detail: `${summary.channelTitle} (${summary.channelId}) · Scopes: ${
          summary.uploadScopeGranted ? 'Read + Upload' : 'Read-Only'
        }`,
      });

      const saved = await writeReqWorkspace(req, state);
      const cleanConn = (saved.youtubeConnections || []).find((c) => c.channelId === channel.channelId);
      res.json({ connection: cleanConn, quota, workspace: saved });
    } catch (err: any) {
      const statusCode = err instanceof YouTubeApiError ? err.statusCode : 500;
      res.status(statusCode).json({ error: err.message || 'Failed to connect YouTube channel.' });
    }
  });

  app.post('/api/integrations/youtube/check/:connectionId', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const conn = (state.youtubeConnections || []).find(
        (c) => c.id === req.params.connectionId || c.channelId === req.params.connectionId
      );
      if (!conn) return res.status(404).json({ error: 'YouTube connection not found.' });

      const quotaCheck = ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_CHANNELS_LIST);
      if (!quotaCheck.ok) {
        return res.status(429).json({ error: quotaCheck.error });
      }

      const accessToken = await resolveYouTubeAccessToken(req, conn);
      if (!accessToken) {
        conn.status = 'expired';
        conn.lastCheckedAt = new Date().toISOString();
        const saved = await writeReqWorkspace(req, state);
        return res.status(401).json({
          ok: false,
          error: 'Google sign-in session expired in browser memory. Click Connect YouTube to refresh permissions.',
          connection: (saved.youtubeConnections || []).find((c) => c.id === conn.id),
          workspace: saved,
        });
      }

      try {
        const channel = await verifyYouTubeChannelFromAccessToken(accessToken);
        const quota = recordYouTubeQuotaUsage(state, YOUTUBE_COST_CHANNELS_LIST);
        conn.channelTitle = channel.channelTitle;
        conn.channelHandle = channel.channelHandle;
        conn.thumbnailUrl = channel.thumbnailUrl;
        conn.status = 'connected';
        conn.lastCheckedAt = new Date().toISOString();
        const saved = await writeReqWorkspace(req, state);
        return res.json({
          ok: true,
          message: `Verified active connection to ${channel.channelTitle} (${channel.channelId}).`,
          connection: (saved.youtubeConnections || []).find((c) => c.id === conn.id),
          quota,
          workspace: saved,
        });
      } catch (ytErr: any) {
        conn.status = ytErr?.code === 'PERMISSION_REVOKED' ? 'revoked' : 'expired';
        conn.lastCheckedAt = new Date().toISOString();
        const saved = await writeReqWorkspace(req, state);
        return res.status(ytErr?.statusCode || 401).json({
          ok: false,
          error: ytErr?.message || 'YouTube connection check failed.',
          connection: (saved.youtubeConnections || []).find((c) => c.id === conn.id),
          workspace: saved,
        });
      }
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/integrations/youtube/disconnect/:connectionId', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const list = state.youtubeConnections || [];
      const target = list.find(
        (c) => c.id === req.params.connectionId || c.channelId === req.params.connectionId
      );
      if (!target) return res.status(404).json({ error: 'YouTube connection not found.' });

      if (target.encryptedRefreshToken) {
        const rawRefresh = await decryptSecretSafe(target.encryptedRefreshToken);
        await revokeGoogleOAuthTokenBestEffort(rawRefresh);
        target.encryptedRefreshToken = undefined;
      }
      const headerTok = extractGoogleAccessTokenHeader(req);
      if (headerTok) {
        await revokeGoogleOAuthTokenBestEffort(headerTok);
      }

      state.youtubeConnections = list.filter((c) => c.id !== target.id);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'publishing',
        action: 'YouTube Channel Disconnected',
        detail: `Disconnected & revoked tokens for ${target.channelTitle} (${target.channelId})`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json({ ok: true, quota: normalizeYouTubeQuota(saved), workspace: saved });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/integrations/youtube/oauth/start', async (req, res) => {
    const cfg = getBackendOAuthConfig();
    if (!cfg.enabled) {
      return res.status(400).json({
        error: 'Fixed-domain backend OAuth env vars are not set. Hybrid Google popup auth is active.',
      });
    }
    const mode = resolveMode(req);
    const sessionId = resolveSessionId(req) || 'default';
    const wantUpload = req.query.upload === '1';
    const scopes = wantUpload ? `${YOUTUBE_SCOPE_READONLY} ${YOUTUBE_SCOPE_UPLOAD}` : YOUTUBE_SCOPE_READONLY;
    const nonce = crypto.randomBytes(16).toString('hex');
    const payload = Buffer.from(JSON.stringify({ nonce, mode, sessionId })).toString('base64url');
    const sig = crypto
      .createHmac('sha256', process.env.WEBHOOK_SECRET?.trim() || RUNTIME_WEBHOOK_FALLBACK_KEY)
      .update(payload)
      .digest('base64url');
    const stateParam = `${payload}.${sig}`;

    res.cookie(YT_OAUTH_STATE_COOKIE, nonce, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 10 * 60 * 1000,
    });

    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', cfg.clientId);
    authUrl.searchParams.set('redirect_uri', cfg.redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent select_account');
    authUrl.searchParams.set('include_granted_scopes', 'true');
    authUrl.searchParams.set('scope', scopes);
    authUrl.searchParams.set('state', stateParam);
    res.redirect(authUrl.toString());
  });

  app.get('/api/integrations/youtube/oauth/callback', async (req, res) => {
    try {
      const rawState = String(req.query.state || '');
      const code = String(req.query.code || '');
      const [payload, sig] = rawState.split('.');
      const expectedSig = crypto
        .createHmac('sha256', process.env.WEBHOOK_SECRET?.trim() || RUNTIME_WEBHOOK_FALLBACK_KEY)
        .update(payload || '')
        .digest('base64url');
      if (!payload || !sig || sig !== expectedSig) {
        return res.status(403).send('Invalid OAuth state signature.');
      }
      const parsedState = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const cookieNonce = String((req.cookies as Record<string, string> | undefined)?.[YT_OAUTH_STATE_COOKIE] || '');
      if (!cookieNonce || cookieNonce !== parsedState.nonce) {
        return res.status(403).send('OAuth browser state mismatch.');
      }
      res.clearCookie(YT_OAUTH_STATE_COOKIE, { path: '/' });
      if (!code) {
        return res.status(400).send('Authorization was cancelled or missing code.');
      }

      const tokens = await exchangeBackendOAuthCode(code);
      const channel = await verifyYouTubeChannelFromAccessToken(tokens.accessToken);
      const { ownerKey, state } = await readReqWorkspace(req);
      const list = state.youtubeConnections || [];
      const existingIdx = list.findIndex((c) => c.channelId === channel.channelId);
      const encryptedRefreshToken = await encryptYouTubeRefreshToken(tokens.refreshToken);
      const now = new Date().toISOString();
      const summary: YouTubeConnectionSummary = {
        id: existingIdx >= 0 ? list[existingIdx].id : `ytc_${crypto.randomUUID().slice(0, 8)}`,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        channelHandle: channel.channelHandle,
        thumbnailUrl: channel.thumbnailUrl,
        authMode: 'backend_oauth',
        status: 'connected',
        scopes: tokens.scopes,
        uploadScopeGranted: tokens.scopes.includes(YOUTUBE_SCOPE_UPLOAD),
        lastCheckedAt: now,
        connectedAt: existingIdx >= 0 ? list[existingIdx].connectedAt : now,
        encryptedRefreshToken:
          encryptedRefreshToken || (existingIdx >= 0 ? list[existingIdx].encryptedRefreshToken : undefined),
      };
      if (existingIdx >= 0) list[existingIdx] = summary;
      else list.unshift(summary);
      state.youtubeConnections = list;
      recordYouTubeQuotaUsage(state, YOUTUBE_COST_CHANNELS_LIST);
      await writeWorkspace(resolveMode(req), state, ownerKey);

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(
        '<!doctype html><html><body><script>if(window.opener){window.opener.postMessage({type:"realm:youtube-oauth-done",ok:true},"*");}window.close();</script><p>YouTube connected. You can close this window.</p></body></html>'
      );
    } catch (err: any) {
      res.status(400).send(String(err?.message || 'OAuth callback error').replace(/[<>&]/g, ''));
    }
  });

  app.get('/api/publishing/youtube/sessions', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const quota = normalizeYouTubeQuota(state);
      const sanitized = sanitizeWorkspaceForClient(state);
      const sessions = (sanitized.youtubePublishSessions || []).map((s) => {
        const live = activeYouTubeUploads.get(s.id);
        return live ? { ...s, ...live } : s;
      });
      res.json({
        sessions,
        quota,
        connections: sanitized.youtubeConnections || [],
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/publishing/youtube/sessions/:sessionId', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const quota = normalizeYouTubeQuota(state);
      const live = activeYouTubeUploads.get(req.params.sessionId);
      const stored = (state.youtubePublishSessions || []).find((s) => s.id === req.params.sessionId);
      const session = live || stored;
      if (!session) return res.status(404).json({ error: 'YouTube publish session not found.' });
      res.json({ session, quota });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  const launchYouTubeUploadBackground = (params: {
    mode: WorkspaceMode;
    ownerKey: string | null;
    session: YouTubePublishSession;
    videoDiskPath: string;
    thumbnailDiskPath?: string;
    accessToken: string;
    connectionId: string;
  }) => {
    const { mode, ownerKey, session, videoDiskPath, thumbnailDiskPath, accessToken, connectionId } = params;
    activeYouTubeUploads.set(session.id, { ...session });

    void (async () => {
      try {
        const result = await executeYouTubeResumableUpload({
          session,
          videoDiskPath,
          thumbnailDiskPath,
          accessToken,
          onProgress: (snap) => {
            activeYouTubeUploads.set(session.id, { ...snap });
          },
          onQuotaUnits: async (units) => {
            const latestState = await readWorkspace(mode, ownerKey);
            recordYouTubeQuotaUsage(latestState, units);
            await writeWorkspace(mode, latestState, ownerKey);
          },
        });

        const latestState = await readWorkspace(mode, ownerKey);
        const list = latestState.youtubePublishSessions || [];
        const idx = list.findIndex((s) => s.id === session.id);
        if (idx >= 0) list[idx] = { ...result.session };
        else list.unshift({ ...result.session });
        latestState.youtubePublishSessions = list;

        const conn = (latestState.youtubeConnections || []).find((c) => c.id === connectionId);
        if (conn) {
          conn.uploadScopeGranted = true;
          if (!conn.scopes.includes(YOUTUBE_SCOPE_UPLOAD)) {
            conn.scopes.push(YOUTUBE_SCOPE_UPLOAD);
          }
          conn.status = 'connected';
          conn.lastCheckedAt = new Date().toISOString();
        }

        if (result.session.status === 'published' && result.session.youtubeVideoId) {
          const matchedVid = latestState.videos.find((v) => v.id === result.session.videoId);
          latestState.publishingDrafts.unshift({
            id: `pub_${crypto.randomUUID().slice(0, 8)}`,
            videoId: result.session.videoId,
            videoTitle: result.session.title,
            thumbnailUrl: result.session.thumbnailUrl || matchedVid?.thumbnailUrl || '',
            videoUrl: matchedVid?.videoUrl || '',
            aspectRatio: matchedVid?.aspectRatio || '16:9',
            platform: 'YouTube',
            caption: result.session.description || result.session.title,
            hashtags: result.session.tags.map((t) => `#${t.replace(/^#/, '')}`),
            scheduledFor: result.session.publishAt || result.session.publishedAt || new Date().toISOString(),
            approvalStatus: 'approved',
            publishStatus: 'published',
            receiptId: result.session.youtubeVideoId,
            receiptConfirmedAt: result.session.publishedAt,
            statusNote:
              result.thumbnailWarning ||
              `Uploaded to YouTube (${result.session.visibility}) · ${result.session.youtubeWatchUrl}`,
          });
          appendAuditLog(latestState, {
            actor: latestState.twin.personality.creatorName || 'Creator',
            category: 'publishing',
            action: 'Published Video to YouTube',
            detail: `${result.session.title} -> ${result.session.youtubeWatchUrl} (${result.session.visibility})`,
          });
        }

        await writeWorkspace(mode, latestState, ownerKey);
        activeYouTubeUploads.set(session.id, { ...result.session });
      } catch (err: any) {
        session.status = 'failed';
        session.error = err?.message || 'YouTube upload failed.';
        session.updatedAt = new Date().toISOString();
        activeYouTubeUploads.set(session.id, { ...session });

        const latestState = await readWorkspace(mode, ownerKey).catch(() => null);
        if (latestState) {
          const list = latestState.youtubePublishSessions || [];
          const idx = list.findIndex((s) => s.id === session.id);
          if (idx >= 0) list[idx] = { ...session };
          else list.unshift({ ...session });
          latestState.youtubePublishSessions = list;

          const conn = (latestState.youtubeConnections || []).find((c) => c.id === connectionId);
          if (conn && err instanceof YouTubeApiError) {
            if (err.code === 'TOKEN_EXPIRED') conn.status = 'expired';
            if (err.code === 'PERMISSION_REVOKED') conn.status = 'revoked';
          }

          appendAuditLog(latestState, {
            actor: latestState.twin.personality.creatorName || 'Creator',
            category: 'publishing',
            action: 'YouTube Upload Failed',
            detail: `${session.title}: ${session.error}`,
          });
          await writeWorkspace(mode, latestState, ownerKey);
        }
      }
    })();
  };

  app.post('/api/publishing/youtube/upload', async (req, res) => {
    try {
      const { mode, ownerKey, state } = await readReqWorkspace(req);
      const validated = await validateYouTubePublishInput({
        state,
        body: (req.body || {}) as Record<string, any>,
        resolveVideoDiskPath: resolveLocalAssetPath,
        resolveCoverDiskPath: resolveLocalAssetPath,
      });

      const existing = (state.youtubePublishSessions || []).find(
        (s) => s.idempotencyKey === validated.idempotencyKey
      );
      if (existing) {
        const liveExisting = activeYouTubeUploads.get(existing.id) || existing;
        if (
          liveExisting.status === 'published' ||
          liveExisting.status === 'uploading' ||
          liveExisting.status === 'reconciling'
        ) {
          return res.json({
            duplicatePrevented: true,
            session: liveExisting,
            quota: normalizeYouTubeQuota(state),
            workspace: sanitizeWorkspaceForClient(state),
          });
        }
      }

      const accessToken = await resolveYouTubeAccessToken(req, validated.connection);
      if (!accessToken) {
        return res.status(401).json({
          code: 'UPLOAD_AUTH_REQUIRED',
          error: 'YouTube upload permission is required. Approve upload access in the Google popup.',
        });
      }

      const quotaCheck = ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_VIDEOS_INSERT);
      if (!quotaCheck.ok) {
        return res.status(429).json({ error: quotaCheck.error });
      }

      const now = new Date().toISOString();
      const session: YouTubePublishSession = {
        id: `ytp_${crypto.randomUUID().slice(0, 10)}`,
        idempotencyKey: validated.idempotencyKey,
        videoId: validated.video.id,
        channelId: validated.connection.channelId,
        channelTitle: validated.connection.channelTitle,
        title: validated.title,
        description: validated.description,
        tags: validated.tags,
        categoryId: validated.categoryId,
        visibility: validated.visibility,
        madeForKids: validated.madeForKids,
        publishAt: validated.publishAt,
        thumbnailUrl: validated.thumbnailUrl,
        qcPassedAtCreation: true,
        status: 'pending',
        progressPct: 0,
        bytesUploaded: 0,
        totalBytes: validated.totalBytes,
        quotaUnitsEstimated: 0,
        createdAt: now,
        updatedAt: now,
      };

      state.youtubePublishSessions = [session, ...(state.youtubePublishSessions || [])].slice(0, 60);
      const saved = await writeReqWorkspace(req, state);

      launchYouTubeUploadBackground({
        mode,
        ownerKey,
        session,
        videoDiskPath: validated.videoDiskPath,
        thumbnailDiskPath: validated.thumbnailDiskPath,
        accessToken,
        connectionId: validated.connection.id,
      });

      res.status(202).json({
        session,
        quota: normalizeYouTubeQuota(saved),
        workspace: saved,
      });
    } catch (err: any) {
      const statusCode = err instanceof YouTubeApiError ? err.statusCode : 500;
      res.status(statusCode).json({ error: err.message || 'Failed to start YouTube upload.' });
    }
  });

  app.post('/api/publishing/youtube/retry/:sessionId', async (req, res) => {
    try {
      const { mode, ownerKey, state } = await readReqWorkspace(req);
      const session = (state.youtubePublishSessions || []).find((s) => s.id === req.params.sessionId);
      if (!session) {
        return res.status(404).json({ error: 'YouTube publish session not found.' });
      }
      const liveSession = activeYouTubeUploads.get(session.id) || session;
      if (liveSession.status === 'published' && liveSession.youtubeVideoId) {
        return res.json({
          duplicatePrevented: true,
          session: liveSession,
          quota: normalizeYouTubeQuota(state),
          workspace: sanitizeWorkspaceForClient(state),
        });
      }
      if (liveSession.status === 'uploading' || liveSession.status === 'reconciling') {
        return res.json({
          duplicatePrevented: true,
          session: liveSession,
          quota: normalizeYouTubeQuota(state),
          workspace: sanitizeWorkspaceForClient(state),
        });
      }

      const video = state.videos.find((v) => v.id === session.videoId);
      if (!video || !video.qualityValidation?.passed) {
        return res.status(400).json({
          error: 'Target video must exist and hold a verified QC PASS status before retrying YouTube upload.',
        });
      }
      const videoDiskPath = resolveLocalAssetPath(video.videoUrl);
      if (!videoDiskPath) {
        return res.status(404).json({ error: 'Video MP4 file missing on disk.' });
      }
      const connection = (state.youtubeConnections || []).find((c) => c.channelId === session.channelId);
      if (!connection) {
        return res.status(400).json({ error: 'Connected YouTube channel was removed. Connect the channel again.' });
      }
      const accessToken = await resolveYouTubeAccessToken(req, connection);
      if (!accessToken) {
        return res.status(401).json({
          code: 'UPLOAD_AUTH_REQUIRED',
          error: 'Google upload permission session expired. Re-authorize in the popup to retry safely.',
        });
      }

      if (!session.resumableUploadUri) {
        const quotaCheck = ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_VIDEOS_INSERT);
        if (!quotaCheck.ok) return res.status(429).json({ error: quotaCheck.error });
      }

      session.status = 'reconciling';
      session.error = undefined;
      session.updatedAt = new Date().toISOString();
      const saved = await writeReqWorkspace(req, state);

      launchYouTubeUploadBackground({
        mode,
        ownerKey,
        session: structuredClone(session),
        videoDiskPath,
        thumbnailDiskPath: resolveLocalAssetPath(session.thumbnailUrl || video.thumbnailUrl) || undefined,
        accessToken,
        connectionId: connection.id,
      });

      res.status(202).json({
        session,
        quota: normalizeYouTubeQuota(saved),
        workspace: saved,
      });
    } catch (err: any) {
      const statusCode = err instanceof YouTubeApiError ? err.statusCode : 500;
      res.status(statusCode).json({ error: err.message || 'Failed to retry YouTube upload.' });
    }
  });

  // Analytics factual logging
  app.post('/api/analytics/log', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const b = req.body;
      const views = Math.max(0, Number(b.views) || 0);
      const shares = Math.max(0, Number(b.shares) || 0);
      const comments = Math.max(0, Number(b.comments) || 0);
      const saves = Math.max(0, Number(b.saves) || 0);
      const engagementRate = views > 0 ? Number((((shares + comments + saves) / views) * 100).toFixed(2)) : 0;

      state.analytics.unshift({
        id: `an_${crypto.randomUUID().slice(0, 8)}`,
        videoId: String(b.videoId || ''),
        title: String(b.title || 'Logged Video'),
        platform: b.platform || 'Instagram Reels',
        format: b.format || 'Talking-Head',
        language: b.language || 'English',
        hookType: String(b.hookType || 'Direct Hook'),
        aspectRatio: b.aspectRatio || '9:16',
        views,
        reach: Math.max(0, Number(b.reach) || views),
        avgWatchSec: Math.max(0, Number(b.avgWatchSec) || 0),
        retentionPct: Math.min(100, Math.max(0, Number(b.retentionPct) || 0)),
        shares,
        comments,
        saves,
        followerDelta: Number(b.followerDelta) || 0,
        engagementRate,
        productionCostUsd: Number(b.productionCostUsd) || 0,
        loggedAt: new Date().toISOString(),
      });

      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Auto-connect all built-in $0.00 free voice, animation, FFmpeg & free-tier Gemini engines
  app.post('/api/integrations/auto-connect-free', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const now = new Date().toISOString();

      state.settings.defaultQualityTier = 'local_free';
      if (state.twin.personality.preferredVoiceProvider === 'elevenlabs_webhook') {
        state.twin.personality.preferredVoiceProvider = 'free_hindi_neural';
      }

      const freeIds = ['free_hindi_neural', 'free_canvas_animator', 'ffmpeg_local', 'gemini_intelligence'];
      let connectedCount = 0;
      for (const id of freeIds) {
        const conn = state.integrations.find((i) => i.id === id);
        if (!conn) continue;
        const ok =
          id === 'ffmpeg_local'
            ? state.capabilities.ffmpegAvailable
            : id === 'gemini_intelligence'
              ? state.capabilities.geminiConfigured
              : true;
        conn.configured = ok;
        conn.status = ok ? 'connected' : id === 'gemini_intelligence' ? 'unconfigured' : 'unreachable';
        conn.lastCheckedAt = now;
        conn.lastTestResult = {
          ok,
          message: ok
            ? `Auto-connected free $0.00 engine (${conn.name}).`
            : id === 'gemini_intelligence'
              ? 'GEMINI_API_KEY secret not set yet; Free Hindi Voice & Canvas Animator remain connected.'
              : 'FFmpeg binary not detected on host.',
          testedAt: now,
        };
        if (ok) connectedCount++;
      }

      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'security',
        action: 'Auto-Connected Free Engines ($0.00)',
        detail: `Verified ${connectedCount} built-in free engines and defaulted Video Studio to Local Free Cinema.`,
      });

      const saved = await writeReqWorkspace(req, state);
      res.json(saved);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to auto-connect free engines.' });
    }
  });

  // Integrations update & reachability / live API test
  app.put('/api/integrations/:id', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const item = state.integrations.find((i) => i.id === req.params.id);
      if (!item) return res.status(404).json({ error: 'Integration not found.' });

      if (typeof req.body.endpointUrl === 'string' && !INTERNAL_CONNECTOR_IDS.has(item.id)) {
        const cleanEndpoint = req.body.endpointUrl.trim();
        if (cleanEndpoint) {
          try {
            await validateSafeOutboundUrl(cleanEndpoint, { skipDnsCheck: true });
          } catch (urlErr: any) {
            return res.status(400).json({ error: urlErr.message || 'Invalid external endpoint URL.' });
          }
        }
        item.endpointUrl = cleanEndpoint;
      }
      if (
        typeof req.body.httpMethod === 'string' &&
        ['POST', 'PUT', 'PATCH', 'GET'].includes(req.body.httpMethod)
      ) {
        item.httpMethod = req.body.httpMethod as ConnectorHttpMethod;
      }
      if (
        typeof req.body.authType === 'string' &&
        ['none', 'bearer', 'header_key', 'query_token', 'basic'].includes(req.body.authType)
      ) {
        item.authType = req.body.authType as ConnectorAuthType;
      }
      if (typeof req.body.authHeaderName === 'string') {
        item.authHeaderName = req.body.authHeaderName.trim().slice(0, 80);
      }
      if (req.body.clearApiToken === true) {
        item.apiToken = '';
      } else if (typeof req.body.apiToken === 'string') {
        const trimmedTok = req.body.apiToken.trim();
        if (trimmedTok && !trimmedTok.startsWith('••••')) {
          if (trimmedTok.length > 1024) {
            return res.status(400).json({ error: 'API token exceeds maximum allowed length.' });
          }
          item.apiToken = trimmedTok;
        }
      }
      if (typeof req.body.accountId === 'string') {
        const cleanAcc = req.body.accountId.trim();
        if (cleanAcc && !META_ID_REGEX.test(cleanAcc)) {
          return res.status(400).json({ error: 'Account ID contains invalid characters.' });
        }
        item.accountId = cleanAcc;
      }
      if (typeof req.body.publicMediaBaseUrl === 'string') {
        const cleanBase = req.body.publicMediaBaseUrl.trim();
        if (cleanBase) {
          try {
            await validateSafeOutboundUrl(cleanBase, { skipDnsCheck: true });
          } catch (baseErr: any) {
            return res.status(400).json({ error: baseErr.message || 'Invalid Public Media Base URL.' });
          }
        }
        item.publicMediaBaseUrl = cleanBase;
      }
      if (typeof req.body.customHeadersJson === 'string') {
        item.customHeadersJson = req.body.customHeadersJson.slice(0, 4000);
      }
      if (typeof req.body.payloadTemplateJson === 'string') {
        item.payloadTemplateJson = req.body.payloadTemplateJson.slice(0, 8000);
      }

      if (item.nodeKind === 'instagram_graph' || item.nodeKind === 'facebook_graph') {
        item.configured = Boolean(item.accountId && item.apiToken);
      } else if (!INTERNAL_CONNECTOR_IDS.has(item.id)) {
        item.configured = Boolean(item.endpointUrl);
      }
      item.status = item.configured ? 'connected' : 'unconfigured';
      item.lastCheckedAt = new Date().toISOString();

      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || 'Creator',
        category: 'security',
        action: 'Integration Node Updated',
        detail: `${item.name} (${item.configured ? 'Configured' : 'Cleared'})`,
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/integrations/:id/test', async (req, res) => {
    try {
      const { personalGemini, state } = await readReqWorkspace(req);
      const item = state.integrations.find((i) => i.id === req.params.id);
      if (!item) return res.status(404).json({ error: 'Integration not found.' });
      const now = new Date().toISOString();
      item.lastCheckedAt = now;

      if (item.id === 'gemini_intelligence') {
        const usable = isGeminiConfigured(personalGemini.apiKey);
        item.status = usable ? 'connected' : 'unconfigured';
        item.lastTestResult = {
          ok: usable,
          message: personalGemini.isPersonalByo
            ? `Personal Gemini API key verified (${personalGemini.maskedKey}). Calls bill your own Gemini account.`
            : usable
              ? 'Server-side Free-Tier Gemini preview active (quota protected). Add your own Gemini key in Account Vault for personal billing.'
              : 'GEMINI_API_KEY missing. Sign in and add your own Gemini API key in Account Vault.',
          testedAt: now,
        };
      } else if (item.id === 'gemini_omni_veo') {
        const flagOn = isPaidVeoFlagEnabled();
        const ownerOk = isOwnerAuthorized(req);
        const byoOk = personalGemini.isPersonalByo;
        const usable = byoOk || (state.capabilities.geminiConfigured && flagOn && ownerOk);
        item.status = usable ? 'connected' : 'unconfigured';
        item.lastTestResult = {
          ok: true,
          message: byoOk
            ? `Unlocked with your personal Gemini API key (${personalGemini.maskedKey}) — Veo bills your own Google API account ($0.00 developer cost).`
            : ownerOk && flagOn
              ? 'Paid Veo UNLOCKED for verified Developer Owner session.'
              : 'Server-Protected ($0.00 developer risk). Sign in with Email and add your own Gemini API key in Account Vault, or use Auto-Connected Free Cinema ($0.00).',
          testedAt: now,
        };
      } else if (item.id === 'ffmpeg_local') {
        item.status = state.capabilities.ffmpegAvailable ? 'connected' : 'unreachable';
        item.lastTestResult = {
          ok: state.capabilities.ffmpegAvailable,
          message: state.capabilities.ffmpegAvailable ? 'Local FFmpeg binary healthy.' : 'FFmpeg missing.',
          testedAt: now,
        };
      } else if (item.id === 'instagram_direct') {
        if (!item.accountId || !item.apiToken || !META_ID_REGEX.test(item.accountId)) {
          item.status = 'unconfigured';
          item.lastTestResult = {
            ok: false,
            message: 'Enter a valid IG Business Account ID and Meta Graph Access Token first.',
            testedAt: now,
          };
        } else {
          try {
            const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(item.accountId)}?fields=id,username,name&access_token=${encodeURIComponent(item.apiToken)}`;
            const resp = await safeOutboundFetch(url, {}, { requireHttps: true, timeoutMs: 8000, maxRedirects: 1 });
            const bodyText = await resp.text();
            item.status = resp.ok ? 'connected' : 'unreachable';
            item.lastTestResult = {
              ok: resp.ok,
              statusCode: resp.status,
              message: resp.ok
                ? 'Instagram Graph Account verified & ready for Reels publishing.'
                : `Meta Graph API returned HTTP ${resp.status}`,
              responsePreview: bodyText.slice(0, 260),
              testedAt: now,
            };
          } catch (netErr: any) {
            item.status = 'unreachable';
            item.lastTestResult = {
              ok: false,
              message: netErr.message || 'Failed contacting Meta Graph API',
              testedAt: now,
            };
          }
        }
      } else if (item.id === 'facebook_direct') {
        if (!item.accountId || !item.apiToken || !META_ID_REGEX.test(item.accountId)) {
          item.status = 'unconfigured';
          item.lastTestResult = {
            ok: false,
            message: 'Enter a valid Facebook Page ID and Page Access Token first.',
            testedAt: now,
          };
        } else {
          try {
            const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(item.accountId)}?fields=id,name&access_token=${encodeURIComponent(item.apiToken)}`;
            const resp = await safeOutboundFetch(url, {}, { requireHttps: true, timeoutMs: 8000, maxRedirects: 1 });
            const bodyText = await resp.text();
            item.status = resp.ok ? 'connected' : 'unreachable';
            item.lastTestResult = {
              ok: resp.ok,
              statusCode: resp.status,
              message: resp.ok
                ? 'Facebook Page Token verified & ready for video publishing.'
                : `Meta Graph API returned HTTP ${resp.status}`,
              responsePreview: bodyText.slice(0, 260),
              testedAt: now,
            };
          } catch (netErr: any) {
            item.status = 'unreachable';
            item.lastTestResult = {
              ok: false,
              message: netErr.message || 'Failed contacting Meta Graph API',
              testedAt: now,
            };
          }
        }
      } else if (!item.endpointUrl) {
        item.status = 'unconfigured';
        item.lastTestResult = {
          ok: false,
          message: 'No endpoint URL configured.',
          testedAt: now,
        };
      } else if (item.id === 'n8n_http_node' || item.nodeKind === 'http_node') {
        const { url, headers, method } = buildHttpNodeRequestConfig(item);
        const testVars = {
          id: 'test_draft_preview',
          title: 'TwinForge HTTP Node Connection Check',
          platform: 'Instagram Reels',
          videoUrl: 'https://example.com/demo.mp4',
          thumbnailUrl: 'https://example.com/thumb.jpg',
          caption: 'HTTP Node connectivity verification from TwinForge Studio',
          hashtags: '#TwinForge #Automation',
          aspectRatio: '9:16',
          scheduledFor: now.slice(0, 16),
        };
        const body =
          method === 'GET'
            ? undefined
            : renderHttpNodePayload(item.payloadTemplateJson, testVars);
        try {
          const resp = await safeOutboundFetch(
            url,
            {
              method,
              headers,
              body,
            },
            { timeoutMs: 8000, maxRedirects: 2 }
          );
          const respText = await resp.text().catch(() => '');
          item.status = resp.ok ? 'connected' : resp.status < 500 ? 'reachable' : 'unreachable';
          item.lastTestResult = {
            ok: resp.ok,
            statusCode: resp.status,
            message: `${method} ${url} -> HTTP ${resp.status}`,
            responsePreview: respText.slice(0, 280),
            testedAt: now,
          };
        } catch (errNet: any) {
          item.status = 'unreachable';
          item.lastTestResult = {
            ok: false,
            message: `${method} request failed: ${errNet.message}`,
            testedAt: now,
          };
        }
      } else if (
        item.id === 'elevenlabs_webhook' ||
        item.id === 'liveportrait_heygen' ||
        item.id === 'custom_paid_video_webhook'
      ) {
        const { url, headers } = buildHttpNodeRequestConfig(item);
        const hasAuth =
          Boolean(item.apiToken?.trim()) ||
          Object.keys(headers).some((k) => k.toLowerCase() !== 'content-type');
        if (!hasAuth) {
          item.status = 'unconfigured';
          item.lastTestResult = {
            ok: false,
            message: 'Enter YOUR personal API token / Authorization header so your provider bills your account ($0.00 developer cost).',
            testedAt: now,
          };
        } else {
          try {
            const resp = await safeOutboundFetch(
              url,
              { method: 'HEAD', headers },
              { timeoutMs: 6000, maxRedirects: 2 }
            );
            item.status = resp.ok || resp.status < 500 ? 'connected' : 'unreachable';
            item.lastTestResult = {
              ok: resp.ok || resp.status < 500,
              statusCode: resp.status,
              message: `BYO Token + Endpoint checked (HTTP ${resp.status}). Calls will bill your own account.`,
              testedAt: now,
            };
          } catch (errNet: any) {
            item.status = 'unreachable';
            item.lastTestResult = {
              ok: false,
              message: errNet.message || 'Endpoint unreachable',
              testedAt: now,
            };
          }
        }
      } else {
        try {
          const resp = await safeOutboundFetch(
            item.endpointUrl,
            { method: 'HEAD' },
            { timeoutMs: 6000, maxRedirects: 2 }
          );
          item.status = resp.ok || resp.status < 500 ? 'reachable' : 'unreachable';
          item.lastTestResult = {
            ok: resp.ok || resp.status < 500,
            statusCode: resp.status,
            message: `HEAD -> HTTP ${resp.status}`,
            testedAt: now,
          };
        } catch (errNet: any) {
          item.status = 'unreachable';
          item.lastTestResult = {
            ok: false,
            message: errNet.message || 'Endpoint unreachable',
            testedAt: now,
          };
        }
      }
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Settings, Full JSON Export & Live Reset
  app.put('/api/settings', async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const b = (req.body || {}) as Record<string, any>;
      const cur = state.settings;

      let validatedFeeds = cur.rssFeeds;
      if (Array.isArray(b.rssFeeds)) {
        const nextFeeds = [];
        for (const rawFeed of b.rssFeeds.slice(0, 25)) {
          if (!rawFeed || typeof rawFeed !== 'object') continue;
          const url = String(rawFeed.url || '').trim();
          if (!url) continue;
          try {
            await validateSafeOutboundUrl(url, { skipDnsCheck: true });
          } catch (feedErr: any) {
            return res.status(400).json({ error: `Invalid RSS feed URL: ${feedErr.message}` });
          }
          nextFeeds.push({
            id: String(rawFeed.id || `rss_${crypto.randomUUID().slice(0, 6)}`).slice(0, 60),
            name: String(rawFeed.name || 'RSS Feed').slice(0, 120),
            url,
            defaultCategory: (rawFeed.defaultCategory || 'Rising') as TrendCategory,
            enabled: Boolean(rawFeed.enabled),
          });
        }
        validatedFeeds = nextFeeds;
      }

      state.settings = {
        ...cur,
        monthlyBudgetCapUsd:
          typeof b.monthlyBudgetCapUsd === 'number' && Number.isFinite(b.monthlyBudgetCapUsd)
            ? Math.max(1, Math.min(10000, b.monthlyBudgetCapUsd))
            : cur.monthlyBudgetCapUsd,
        requireExplicitPaidApproval:
          typeof b.requireExplicitPaidApproval === 'boolean'
            ? b.requireExplicitPaidApproval
            : cur.requireExplicitPaidApproval,
        defaultQualityTier:
          ['local_free', 'balanced', 'premium'].includes(b.defaultQualityTier)
            ? b.defaultQualityTier
            : cur.defaultQualityTier,
        aiDisclosureDefault:
          typeof b.aiDisclosureDefault === 'boolean' ? b.aiDisclosureDefault : cur.aiDisclosureDefault,
        watermarkText:
          typeof b.watermarkText === 'string' ? b.watermarkText.slice(0, 120) : cur.watermarkText,
        sessionLockEnabled:
          typeof b.sessionLockEnabled === 'boolean' ? b.sessionLockEnabled : cur.sessionLockEnabled,
        creatorEmail:
          typeof b.creatorEmail === 'string' ? b.creatorEmail.trim().slice(0, 160) : cur.creatorEmail,
        rssFeeds: validatedFeeds,
      };
      res.json(await writeReqWorkspace(req, state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/settings/export', async (req, res) => {
    try {
      const { mode, state } = await readReqWorkspace(req);
      res.setHeader('Content-Disposition', `attachment; filename="twinforge_${mode}_export.json"`);
      res.json(sanitizeWorkspaceForClient(state));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/settings/reset-live', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const sessionId = resolveSessionId(req);
      const ownerKey = resolveAccountOwnerKey(authUser, sessionId);
      const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
      const fresh = await resetLiveWorkspace(ownerKey);
      if (authUser) {
        fresh.settings.creatorEmail = authUser.email;
        fresh.twin.personality.creatorName = authUser.displayName;
        await writeWorkspace('live', fresh, ownerKey);
      }
      fresh.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: authUser,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey,
      });
      applyAccountStateToWorkspace(fresh, personalGemini);
      res.json(sanitizeWorkspaceForClient(fresh));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  await registerDocumentaryRoutes(app);

  // Ensure Multer / upload / body-parser errors always return clean JSON instead of HTML 500
  app.use('/api', (err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const code = String(err?.code || '');
    if (code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: 'Uploaded file exceeds the 100 MB limit. Please upload a smaller or compressed file.',
      });
    }
    const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 400;
    return res.status(status).json({ error: err?.message || 'Upload or API request failed.' });
  });

  // Vite middleware in dev / static dist in production
  let viteServer: Awaited<ReturnType<typeof createViteServer>> | null = null;
  if (process.env.NODE_ENV !== 'production') {
    viteServer = await createViteServer({
      server: {
        middlewareMode: true,
        watch: {
          ignored: ['**/data/**', '**/.git/**', '**/node_modules/**'],
        },
      },
      appType: 'spa',
    });
    app.use(viteServer.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  const httpServer = app.listen(port, '0.0.0.0', () => {
    console.log(`TwinForge AI Studio listening on http://0.0.0.0:${port}`);
  });

  const shutdown = async () => {
    httpServer.close(() => {});
    if (viteServer) {
      await viteServer.close().catch(() => {});
    }
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
}

startServer().catch((err) => {
  console.error('Failed to start TwinForge AI server:', err);
  process.exit(1);
});
