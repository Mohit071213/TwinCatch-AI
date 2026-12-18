import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import type {
  AmbientMusicMood,
  AvatarPlacementMode,
  ColorGradePreset,
  DocumentaryCaptionStyle,
  DocumentaryPlanResponse,
  DocumentaryRenderProgress,
  DocumentaryRenderStageId,
  DocumentaryScenePlan,
  FootageProviderId,
  QualityTier,
  ScriptGenre,
  TwinLanguage,
  VideoFormatType,
  VideoRenderJob,
  VoiceProviderId,
  WorkspaceMode,
  WorkspaceState,
  WritingStyleMode,
} from '../src/types.ts';
import { resolveAccountOwnerKey, resolveAuthenticatedAccount } from './auth.ts';
import { consumeFreeGeminiQuota, resolveSessionId } from './billing.ts';
import { planDocumentaryProduction, swapDocumentarySceneClip } from './documentaryDirector.ts';
import { renderDocumentaryVideoFFmpeg } from './documentaryRenderer.ts';
import {
  FOOTAGE_CACHE_ROOT,
  deleteCachedFootageClip,
  downloadAndCacheFootageClip,
  listCachedFootageMetadata,
  testFootageProviderApiKey,
} from './footageProviders.ts';
import { synthesizeGeminiSpeechWav } from './gemini.ts';
import {
  getMediaDurationSec,
  resolveStudioVoiceProfile,
  synthesizeAmbientStudioWav,
  synthesizeEdgeNeuralSpeechWav,
} from './media.ts';
import {
  type StockFootageProvider,
  getFootageCredentialsSummary,
  recordFootageCredentialTestResult,
  resolveFootageApiKey,
  resolvePersonalGeminiApiKey,
  sanitizeWorkspaceForClient,
  setSessionFootageApiKey,
} from './providerSecrets.ts';
import {
  AUDIO_DIR,
  COVERS_DIR,
  DEMO_ASSETS_DIR,
  UPLOADS_DIR,
  VIDEOS_DIR,
  appendAuditLog,
  readWorkspace,
  writeWorkspace,
} from './store.ts';

const ACTIVE_RENDER_JOBS = new Map<string, DocumentaryRenderProgress>();
const JOB_OWNERS = new Map<string, string>();

const STAGE_META: Record<
  DocumentaryRenderStageId,
  { label: string; stepIndex: number; pct: number }
> = {
  planning_scenes: { label: 'Planning Documentary Scenes', stepIndex: 1, pct: 8 },
  generating_voiceover: { label: 'Generating Narration Voiceover', stepIndex: 2, pct: 20 },
  searching_footage: { label: 'Searching Pexels & Pixabay Footage', stepIndex: 3, pct: 34 },
  downloading_clips: { label: 'Downloading & Validating Video Clips', stepIndex: 4, pct: 50 },
  assembling_video: { label: 'Assembling Multi-Clip Timeline', stepIndex: 5, pct: 64 },
  generating_captions: { label: 'Generating Dynamic ASS Captions', stepIndex: 6, pct: 74 },
  mixing_audio: { label: 'Mixing Narration & Ducked Music Bed', stepIndex: 7, pct: 84 },
  encoding_mp4: { label: 'Encoding Final Documentary MP4', stepIndex: 8, pct: 92 },
  validating_output: { label: 'Running FFprobe Quality Checks', stepIndex: 9, pct: 97 },
  completed: { label: 'Completed', stepIndex: 9, pct: 100 },
  failed: { label: 'Failed', stepIndex: 0, pct: 0 },
};

function updateJobProgress(
  jobId: string,
  stage: DocumentaryRenderStageId,
  detail: string,
  extra?: Partial<DocumentaryRenderProgress>
) {
  const prev = ACTIVE_RENDER_JOBS.get(jobId);
  const meta = STAGE_META[stage];
  const now = new Date().toISOString();
  const next: DocumentaryRenderProgress = {
    jobId,
    stage,
    stageLabel: meta.label,
    stepIndex: meta.stepIndex,
    totalSteps: 9,
    pct: meta.pct,
    detail,
    startedAt: prev?.startedAt || now,
    updatedAt: now,
    ...extra,
  };
  ACTIVE_RENDER_JOBS.set(jobId, next);
  // Keep recent 40 jobs bounded
  if (ACTIVE_RENDER_JOBS.size > 40) {
    const oldest = ACTIVE_RENDER_JOBS.keys().next().value;
    if (oldest) {
      ACTIVE_RENDER_JOBS.delete(oldest);
      JOB_OWNERS.delete(oldest);
    }
  }
}

function resolveMode(req: express.Request): WorkspaceMode {
  const header = req.headers['x-workspace-mode'];
  const q = req.query.mode;
  if (header === 'demo' || q === 'demo') return 'demo';
  return 'live';
}

function resolvePortraitDiskPath(mediaUrl?: string): string | undefined {
  if (!mediaUrl) return undefined;
  if (mediaUrl.startsWith('/api/media/demo/')) {
    return path.join(DEMO_ASSETS_DIR, path.basename(mediaUrl));
  }
  if (mediaUrl.startsWith('/api/media/uploads/')) {
    return path.join(UPLOADS_DIR, path.basename(mediaUrl));
  }
  return undefined;
}

function resolveAudioDiskPath(mediaUrl?: string): string | undefined {
  if (!mediaUrl) return undefined;
  if (mediaUrl.startsWith('/api/media/audio/')) {
    return path.join(AUDIO_DIR, path.basename(mediaUrl));
  }
  if (mediaUrl.startsWith('/api/media/uploads/')) {
    return path.join(UPLOADS_DIR, path.basename(mediaUrl));
  }
  return undefined;
}

function rescaleScenesToAudioDuration(
  scenes: DocumentaryScenePlan[],
  actualAudioDurationSec: number
): DocumentaryScenePlan[] {
  if (!scenes.length || actualAudioDurationSec <= 2) return scenes;
  const currentTotal = scenes.reduce((s, sc) => s + sc.estimatedDurationSec, 0) || actualAudioDurationSec;
  const scale = actualAudioDurationSec / currentTotal;
  let cursor = 0;
  return scenes.map((sc, idx) => {
    const isLast = idx === scenes.length - 1;
    const rawDur = sc.estimatedDurationSec * scale;
    const dur = isLast
      ? Number(Math.max(1.4, actualAudioDurationSec - cursor).toFixed(2))
      : Number(Math.max(1.4, rawDur).toFixed(2));
    const startSec = Number(cursor.toFixed(2));
    const endSec = isLast
      ? Number(actualAudioDurationSec.toFixed(2))
      : Number((cursor + dur).toFixed(2));
    cursor = endSec;
    return {
      ...sc,
      startSec,
      endSec,
      estimatedDurationSec: Number(Math.max(1.4, endSec - startSec).toFixed(2)),
    };
  });
}

export async function registerDocumentaryRoutes(app: express.Application) {
  const clipsStaticDir = path.join(FOOTAGE_CACHE_ROOT, 'clips');
  await fs.mkdir(clipsStaticDir, { recursive: true });
  app.use('/api/media/footage-cache', async (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const authUser = await resolveAuthenticatedAccount(req);
    const hasCookieOrSession = Boolean(authUser || resolveSessionId(req) || req.headers.cookie);
    if (!hasCookieOrSession) {
      return res.status(401).json({ error: 'Authentication or active workspace session required.' });
    }
    next();
  }, express.static(clipsStaticDir));

  // Masked credentials status (never leaks raw API keys)
  app.get('/api/footage/credentials', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const summary = await getFootageCredentialsSummary(ownerKey);
      res.json(summary);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to read footage credentials.' });
    }
  });

  app.put('/api/footage/credentials', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const provider = req.body?.provider as StockFootageProvider;
      if (provider !== 'pexels' && provider !== 'pixabay') {
        return res.status(400).json({ error: 'Provider must be "pexels" or "pixabay".' });
      }
      const apiKey = String(req.body?.apiKey || '');
      const summary = await setSessionFootageApiKey({
        sessionId: ownerKey,
        provider,
        apiKey,
      });

      const mode = resolveMode(req);
      const state = await readWorkspace(mode, ownerKey);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || authUser?.displayName || 'Creator',
        category: 'security',
        action: apiKey.trim()
          ? `Saved ${provider.toUpperCase()} API Key (Server-Only)`
          : `Cleared Session ${provider.toUpperCase()} API Key`,
        detail: `Credential updated cleanly in isolated server store (masked).`,
      });
      await writeWorkspace(mode, state, ownerKey);

      res.json(summary);
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Could not update footage API key.' });
    }
  });

  app.post('/api/footage/credentials/test', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const provider = req.body?.provider as StockFootageProvider;
      if (provider !== 'pexels' && provider !== 'pixabay') {
        return res.status(400).json({ error: 'Provider must be "pexels" or "pixabay".' });
      }

      const candidateRaw = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
      let keyToTest = candidateRaw;
      if (!keyToTest) {
        const resolved = await resolveFootageApiKey(provider, ownerKey);
        keyToTest = resolved.apiKey || '';
      }
      if (!keyToTest) {
        return res.status(400).json({
          error: `No ${provider} API key saved in this account/session or server environment.`,
        });
      }

      const testRes = await testFootageProviderApiKey({
        provider,
        apiKey: keyToTest,
      });
      const summary = await recordFootageCredentialTestResult({
        sessionId: ownerKey,
        provider,
        ok: testRes.ok,
        message: testRes.message,
      });

      res.json({
        ok: testRes.ok,
        message: testRes.message,
        credentials: summary,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Footage API test failed.' });
    }
  });

  app.get('/api/footage/cache', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      if (!ownerKey) {
        return res.status(401).json({ error: 'Active workspace session or sign-in required.' });
      }
      const clips = await listCachedFootageMetadata();
      res.json({ clips });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/footage/cache/:clipId', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      if (!ownerKey) {
        return res.status(401).json({ error: 'Sign-in or active session required to remove cached clips.' });
      }
      const safeId = req.params.clipId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const deleted = await deleteCachedFootageClip(safeId);
      if (!deleted) return res.status(404).json({ error: 'Cached clip not found.' });
      res.json({ ok: true, clipId: safeId });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Dynamic AI Documentary Scene Planner + Real Video Footage Matcher
  app.post('/api/studio/plan-documentary', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const {
        title,
        scriptText,
        language,
        targetDurationSec,
        aspectRatio,
        avatarPlacement,
        genre,
        writingStyle,
      } = req.body as {
        title?: string;
        scriptText?: string;
        language?: TwinLanguage;
        targetDurationSec?: number;
        aspectRatio?: '9:16' | '16:9' | '1:1';
        avatarPlacement?: AvatarPlacementMode;
        genre?: ScriptGenre;
        writingStyle?: WritingStyleMode;
      };

      const words = String(scriptText || '').trim().split(/\s+/).filter(Boolean).length;
      const dur = Math.max(20, Math.min(120, Number(targetDurationSec) || Math.round(words / 2.2) || 32));

      const pexels = await resolveFootageApiKey('pexels', ownerKey);
      const pixabay = await resolveFootageApiKey('pixabay', ownerKey);
      const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);

      const plan: DocumentaryPlanResponse = await planDocumentaryProduction({
        title: (title || 'TwinCatch Documentary').trim(),
        scriptText: (scriptText || title || '').trim(),
        language: language || 'English',
        totalDurationSec: dur,
        aspectRatio: aspectRatio || '9:16',
        avatarPlacement: avatarPlacement || 'no_avatar',
        genre,
        writingStyle,
        pexelsApiKey: pexels.apiKey,
        pixabayApiKey: pixabay.apiKey,
        geminiApiKey: personalGemini.apiKey,
      });

      res.json(plan);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Documentary planning failed.' });
    }
  });

  // Swap / retry a single scene's video clip
  app.post('/api/studio/swap-scene-clip', async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const { query, aspectRatio, targetDurationSec, excludeClipIds } = req.body as {
        query?: string;
        aspectRatio?: '9:16' | '16:9' | '1:1';
        targetDurationSec?: number;
        excludeClipIds?: string[];
      };

      if (!query?.trim()) {
        return res.status(400).json({ error: 'Search query is required to swap scene footage.' });
      }

      const pexels = await resolveFootageApiKey('pexels', ownerKey);
      const pixabay = await resolveFootageApiKey('pixabay', ownerKey);

      const swapped = await swapDocumentarySceneClip({
        query: query.trim(),
        aspectRatio: aspectRatio || '9:16',
        targetDurationSec: Number(targetDurationSec) || 3.5,
        excludeClipIds: Array.isArray(excludeClipIds) ? excludeClipIds : [],
        pexelsApiKey: pexels.apiKey,
        pixabayApiKey: pixabay.apiKey,
      });

      res.json(swapped);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Could not swap scene clip.' });
    }
  });

  // Staged Documentary Render Pipeline (Real Moving Video Clips + Voice + ASS Captions + Quality Validation)
  app.post('/api/studio/render-documentary', async (req, res) => {
    try {
      const mode = resolveMode(req);
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const state = await readWorkspace(mode, ownerKey);

      const body = req.body as {
        title?: string;
        scriptId?: string;
        trendTopic?: string;
        scriptText?: string;
        qualityTier?: QualityTier;
        voiceProvider?: VoiceProviderId;
        voiceIdentity?: string;
        aspectRatio?: '9:16' | '16:9' | '1:1';
        format?: VideoFormatType;
        genre?: ScriptGenre;
        writingStyle?: WritingStyleMode;
        language?: TwinLanguage;
        emotion?: string;
        colorGrade?: ColorGradePreset;
        speakingSpeed?: number;
        targetDurationSec?: number;
        subtitlesEnabled?: boolean;
        captionStyle?: DocumentaryCaptionStyle;
        musicMood?: AmbientMusicMood;
        avatarPlacement?: AvatarPlacementMode;
        portraitAssetId?: string;
        aiDisclosureWatermark?: boolean;
        auditionAudioUrl?: string;
        plannedScenes?: DocumentaryScenePlan[];
      };

      const avatarPlacement: AvatarPlacementMode = body.avatarPlacement || 'no_avatar';
      if (avatarPlacement !== 'no_avatar' && !state.twin.consent.attested) {
        return res.status(403).json({
          error:
            'Biometric likeness consent must be attested in My Digital Twin to overlay your avatar, or keep Avatar Placement set to "No Avatar (Faceless Documentary)".',
        });
      }

      const voiceProvider: VoiceProviderId = body.voiceProvider || 'free_hindi_neural';
      if (voiceProvider === 'elevenlabs_webhook') {
        const elConn = state.integrations.find((i) => i.id === 'elevenlabs_webhook');
        if (!elConn?.endpointUrl || !elConn?.apiToken) {
          return res.status(400).json({
            error: 'ElevenLabs Personal Voice Clone requires your own URL and API key in Integrations.',
          });
        }
      }

      const jobId = `vid_${crypto.randomUUID().slice(0, 8)}`;
      JOB_OWNERS.set(jobId, ownerKey || '__shared__');
      updateJobProgress(jobId, 'planning_scenes', 'Initializing documentary production pipeline');

      // Launch background render task and return 202 with pollable jobId
      void (async () => {
        const startMs = Date.now();
        try {
          const pexelsKey = await resolveFootageApiKey('pexels', ownerKey);
          const pixabayKey = await resolveFootageApiKey('pixabay', ownerKey);
          const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);

          const aspectRatio = body.aspectRatio || '9:16';
          const language = body.language || state.twin.personality.primaryLanguage || 'English';
          const title = (body.title || 'TwinCatch Documentary').trim();
          const spokenText = (body.scriptText || title).trim();
          const words = spokenText.split(/\s+/).filter(Boolean).length;
          const estDur = Math.max(
            20,
            Math.min(120, Number(body.targetDurationSec) || Math.round(words / 2.2) || 32)
          );

          // Step 1 & 2 IN PARALLEL: Scene planning + Pexels/Pixabay search AND Narration Voiceover
          updateJobProgress(
            jobId,
            'searching_footage',
            'Planning scenes, searching stock footage & generating narration voiceover in parallel',
            { pct: 18 }
          );

          const hasUserPlannedScenes = Array.isArray(body.plannedScenes) && body.plannedScenes.length > 0;

          const planPromise: Promise<DocumentaryScenePlan[]> = hasUserPlannedScenes
            ? Promise.resolve(body.plannedScenes!)
            : planDocumentaryProduction({
                title,
                scriptText: spokenText,
                language,
                totalDurationSec: estDur,
                aspectRatio,
                avatarPlacement,
                genre: body.genre,
                writingStyle: body.writingStyle,
                pexelsApiKey: pexelsKey.apiKey,
                pixabayApiKey: pixabayKey.apiKey,
                geminiApiKey: personalGemini.apiKey,
              }).then((plan) => {
                updateJobProgress(
                  jobId,
                  'searching_footage',
                  `Matched ${plan.sceneCount - plan.missingFootageCount}/${plan.sceneCount} documentary clips`,
                  { pct: 32 }
                );
                return plan.scenes;
              });

          const voicePromise = (async (): Promise<{
            audioPath?: string;
            usedByoGeminiAudio: boolean;
          }> => {
            let resolvedAudio = resolveAudioDiskPath(body.auditionAudioUrl);
            if (resolvedAudio) {
              try {
                await fs.access(resolvedAudio);
              } catch {
                resolvedAudio = undefined;
              }
            }
            let usedByo = false;
            if (!resolvedAudio && spokenText) {
              const wavName = `doc_voice_${Date.now()}_${crypto.randomUUID().slice(0, 4)}.wav`;
              const wavOut = path.join(AUDIO_DIR, wavName);
              const resolvedDocVoice = resolveStudioVoiceProfile({
                state,
                requestedProvider: voiceProvider,
                requestedVoiceIdentity: body.voiceIdentity,
                requestedSpeakingSpeed: body.speakingSpeed ? Number(body.speakingSpeed) : undefined,
              });
              if (resolvedDocVoice.provider === 'free_hindi_neural') {
                try {
                  await synthesizeEdgeNeuralSpeechWav({
                    text: spokenText.slice(0, 2200),
                    voiceIdentity: resolvedDocVoice.voiceIdentity,
                    language,
                    speakingSpeed: resolvedDocVoice.speakingSpeed,
                    prosodyPreset: resolvedDocVoice.prosodyPreset,
                    pitchWarmth: resolvedDocVoice.pitchWarmth,
                    pitchOffsetHz: resolvedDocVoice.pitchOffsetHz,
                    warmthEqProfile: resolvedDocVoice.warmthEqProfile,
                    naturalPauses: resolvedDocVoice.naturalPauses,
                    outputWavPath: wavOut,
                  });
                  resolvedAudio = wavOut;
                } catch {
                  const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
                  if (!q.ok) throw new Error(q.error);
                  await synthesizeGeminiSpeechWav({
                    text: spokenText.slice(0, 900),
                    provider: 'gemini_lite_tts',
                    voiceIdentity: 'Charon',
                    language,
                    emotion: body.emotion || 'Documentary Editorial',
                    outputWavPath: wavOut,
                    geminiApiKey: personalGemini.apiKey,
                  });
                  usedByo = personalGemini.isPersonalByo;
                  resolvedAudio = wavOut;
                }
              } else if (voiceProvider === 'gemini_flash_tts' || voiceProvider === 'gemini_lite_tts') {
                const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
                if (!q.ok) throw new Error(q.error);
                await synthesizeGeminiSpeechWav({
                  text: spokenText.slice(0, 900),
                  provider: voiceProvider,
                  voiceIdentity: body.voiceIdentity || 'Charon',
                  language,
                  emotion: body.emotion || 'Documentary Editorial',
                  outputWavPath: wavOut,
                  geminiApiKey: personalGemini.apiKey,
                });
                usedByo = personalGemini.isPersonalByo;
                resolvedAudio = wavOut;
              } else {
                await synthesizeAmbientStudioWav({
                  durationSec: estDur,
                  outputWavPath: wavOut,
                });
                resolvedAudio = wavOut;
              }
            }
            return { audioPath: resolvedAudio, usedByoGeminiAudio: usedByo };
          })();

          const [plannedScenesResult, voiceResult] = await Promise.all([planPromise, voicePromise]);
          let scenes = plannedScenesResult;
          const audioPath = voiceResult.audioPath;
          const actualVoiceCost = 0;
          const usedByoGeminiAudio = voiceResult.usedByoGeminiAudio;

          if (audioPath) {
            const audioDur = await getMediaDurationSec(audioPath);
            if (audioDur >= 3) {
              scenes = rescaleScenesToAudioDuration(scenes, Math.max(audioDur, estDur * 0.85));
            }
          }

          // Step 3 & 4: Bounded 4-worker clip download with alternative fallback, 48s overall budget & per-clip progress
          const scenesWithClips = scenes.filter((s) => s.selectedClip).length;
          updateJobProgress(
            jobId,
            'downloading_clips',
            scenesWithClips > 0
              ? `Downloading 0/${scenesWithClips} stock video clips...`
              : 'Preparing local motion backgrounds',
            { pct: 36 }
          );

          const clipDiskPaths = new Array<string | undefined>(scenes.length);
          const clipDurationsSec = new Array<number | undefined>(scenes.length);
          let downloadedCount = 0;
          const dlPhaseStart = Date.now();
          const DL_PHASE_BUDGET_MS = 48000;

          let nextSceneCursor = 0;
          const dlWorkerCount = Math.min(4, Math.max(1, scenesWithClips));
          await Promise.all(
            Array.from({ length: dlWorkerCount }, async () => {
              while (true) {
                const idx = nextSceneCursor++;
                if (idx >= scenes.length) break;
                const scene = scenes[idx];
                if (!scene.selectedClip) continue;

                const remainingBudget = DL_PHASE_BUDGET_MS - (Date.now() - dlPhaseStart);
                if (remainingBudget < 2500) {
                  scene.usedFallback = true;
                  scene.fallbackReason = 'Download phase budget reached; used fast local motion clip.';
                  continue;
                }

                const perClipTimeout = Math.min(12000, Math.max(4500, remainingBudget));
                let resolved = false;
                try {
                  const dl = await downloadAndCacheFootageClip({
                    candidate: scene.selectedClip,
                    timeoutMs: perClipTimeout,
                  });
                  scene.selectedClip.cachedDiskPath = dl.filePath;
                  scene.selectedClip.localStreamUrl = dl.localStreamUrl;
                  clipDiskPaths[idx] = dl.filePath;
                  clipDurationsSec[idx] = dl.durationSec;
                  resolved = true;
                } catch {
                  // Try top alternative clip quickly if primary stalled/failed
                  const alt = scene.alternativeCandidates?.[0];
                  const altBudget = DL_PHASE_BUDGET_MS - (Date.now() - dlPhaseStart);
                  if (alt && altBudget >= 4000) {
                    try {
                      const dlAlt = await downloadAndCacheFootageClip({
                        candidate: alt,
                        timeoutMs: Math.min(9000, altBudget),
                      });
                      alt.cachedDiskPath = dlAlt.filePath;
                      alt.localStreamUrl = dlAlt.localStreamUrl;
                      scene.selectedClip = alt;
                      scene.usedFallback = false;
                      clipDiskPaths[idx] = dlAlt.filePath;
                      clipDurationsSec[idx] = dlAlt.durationSec;
                      resolved = true;
                    } catch {
                      resolved = false;
                    }
                  }
                }

                if (!resolved) {
                  scene.usedFallback = true;
                  scene.fallbackReason = 'Clip download timed out or failed verification; used fast local fallback.';
                }

                downloadedCount++;
                const dlPct = Math.min(
                  55,
                  36 + Math.round((downloadedCount / Math.max(1, scenesWithClips)) * 19)
                );
                updateJobProgress(
                  jobId,
                  'downloading_clips',
                  `Verified ${downloadedCount}/${Math.max(1, scenesWithClips)} stock video clips`,
                  { pct: dlPct }
                );
              }
            })
          );

          // Optional Digital Twin portrait or real presenter video clip (C05)
          let portraitDiskPath: string | undefined;
          let presenterIsVideo = false;
          if (avatarPlacement !== 'no_avatar') {
            const explicitAsset = body.portraitAssetId
              ? state.twin.faceAssets.find((f) => f.id === body.portraitAssetId) ||
                state.assets?.find((a) => a.id === body.portraitAssetId)
              : undefined;
            const referenceClipAsset = state.twin.faceAssets.find(
              (f) => f.category === 'reference_video' || /\.(mp4|mov|webm)$/i.test(f.url)
            );
            const fallbackFaceAsset = state.twin.faceAssets[0];
            const chosen = explicitAsset || referenceClipAsset || fallbackFaceAsset;
            portraitDiskPath = resolvePortraitDiskPath(chosen?.url);
            if (chosen && portraitDiskPath) {
              presenterIsVideo =
                chosen.mimeType?.startsWith('video/') || /\.(mp4|mov|webm)$/i.test(chosen.url);
            }
          }

          const outVideoName = `${jobId}.mp4`;
          const outThumbName = `${jobId}.jpg`;
          const outVideoPath = path.join(VIDEOS_DIR, outVideoName);
          const outThumbPath = path.join(COVERS_DIR, outThumbName);

          const rendered = await renderDocumentaryVideoFFmpeg({
            scenes,
            clipDiskPaths,
            clipDurationsSec,
            portraitDiskPath,
            presenterIsVideo,
            audioPath,
            aspectRatio,
            colorGrade: body.colorGrade || 'teal_amber_cinema',
            subtitlesEnabled: body.subtitlesEnabled !== false,
            captionStyle: body.captionStyle || 'ass_word_highlight',
            musicMood: body.musicMood || 'warm_investigative',
            aiDisclosureWatermark: body.aiDisclosureWatermark !== false,
            watermarkText: state.settings.watermarkText,
            outputVideoPath: outVideoPath,
            outputThumbPath: outThumbPath,
            onStage: (stage, detail, pctOverride) =>
              updateJobProgress(jobId, stage, detail, pctOverride ? { pct: pctOverride } : undefined),
          });

          if (!rendered.quality.passed) {
            throw new Error(`Post-render quality validation failed: ${rendered.quality.notes}`);
          }

          const providersUsed = Array.from(
            new Set(
              scenes.map((s) =>
                s.selectedClip && !s.usedFallback ? s.selectedClip.provider : ('local_fallback' as FootageProviderId)
              )
            )
          );

          const processingMs = Date.now() - startMs;
          const job: VideoRenderJob = {
            id: jobId,
            title,
            scriptId: body.scriptId,
            trendTopic: body.trendTopic || title,
            qualityTier: body.qualityTier || 'local_free',
            voiceProvider,
            voiceIdentity: body.voiceIdentity || 'en-US-AndrewMultilingualNeural',
            visualProvider: 'ffmpeg_documentary',
            aspectRatio,
            format: body.format || 'Educational',
            language,
            emotion: body.emotion || 'Documentary Editorial',
            framing: 'Medium Editorial',
            backgroundStyle: 'Documentary Real Footage',
            presenterMode: avatarPlacement === 'no_avatar' ? 'faceless_broll' : 'twin_owner',
            productionStyle: 'story_cinema',
            colorGrade: body.colorGrade || 'teal_amber_cinema',
            wardrobeNote: 'Documentary',
            speakingSpeed: Number(body.speakingSpeed) || 1.04,
            voiceIntensity: 'Balanced',
            subtitlesEnabled: body.subtitlesEnabled !== false,
            aiDisclosureWatermark: body.aiDisclosureWatermark !== false,
            estimatedCostUsd: actualVoiceCost,
            actualCostUsd: actualVoiceCost,
            approvedPaidCharge: false,
            costBilledTo: usedByoGeminiAudio ? 'user_byo_gemini' : 'free',
            durationSec: rendered.durationSec,
            processingMs,
            status: 'completed',
            reviewStatus: 'pending',
            videoUrl: `/api/media/videos/${outVideoName}`,
            thumbnailUrl: `/api/media/covers/${outThumbName}`,
            audioUrl: audioPath ? `/api/media/audio/${path.basename(audioPath)}` : undefined,
            provenanceNote: `Documentary Engine · ${rendered.realFootageSceneCount}/${scenes.length} Real Stock Clips (${providersUsed.join(', ')}) · ASS Captions ($0.00)`,
            qualityValidation: rendered.quality,
            documentarySummary: {
              sceneCount: scenes.length,
              realFootageSceneCount: rendered.realFootageSceneCount,
              fallbackSceneCount: rendered.fallbackSceneCount,
              avatarPlacement,
              musicMood: body.musicMood || 'warm_investigative',
              captionStyle: body.captionStyle || 'ass_word_highlight',
              providersUsed,
            },
            createdAt: new Date().toISOString(),
          };

          const latestState = await readWorkspace(mode, ownerKey);
          latestState.videos.unshift(job);
          appendAuditLog(latestState, {
            actor: latestState.twin.personality.creatorName || authUser?.displayName || 'Creator',
            category: 'render',
            action: `Rendered Documentary ${aspectRatio} MP4`,
            detail: `${title} · ${rendered.realFootageSceneCount}/${scenes.length} moving clips · ${rendered.durationSec}s · ${rendered.quality.notes}`,
            costImpactUsd: actualVoiceCost,
          });
          const savedWorkspace: WorkspaceState = await writeWorkspace(mode, latestState, ownerKey);

          updateJobProgress(jobId, 'completed', 'Documentary MP4 ready for playback', {
            video: job,
            workspace: sanitizeWorkspaceForClient(savedWorkspace),
          });
        } catch (err: any) {
          updateJobProgress(jobId, 'failed', err?.message || 'Documentary render failed', {
            error: err?.message || 'Documentary render failed',
          });
        }
      })();

      res.status(202).json({
        jobId,
        progress: ACTIVE_RENDER_JOBS.get(jobId),
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Could not start documentary render.' });
    }
  });

  app.get('/api/studio/render-jobs/:jobId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const job = ACTIVE_RENDER_JOBS.get(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Render job not found or expired.' });
    }
    const authUser = await resolveAuthenticatedAccount(req);
    const callerOwner = resolveAccountOwnerKey(authUser, resolveSessionId(req)) || '__shared__';
    const jobOwner = JOB_OWNERS.get(req.params.jobId) || '__shared__';
    if (jobOwner !== callerOwner) {
      return res.status(403).json({ error: 'You do not have permission to inspect this render job.' });
    }
    res.json(job);
  });
}
