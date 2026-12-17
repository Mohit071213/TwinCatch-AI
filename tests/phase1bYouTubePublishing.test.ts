import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  YOUTUBE_COST_THUMBNAILS_SET,
  YOUTUBE_COST_VIDEOS_INSERT,
  YOUTUBE_DAILY_FREE_QUOTA_LIMIT,
  YouTubeApiError,
  ensureYouTubeQuotaAvailable,
  executeYouTubeResumableUpload,
  normalizeYouTubeQuota,
  recordYouTubeQuotaUsage,
  validateYouTubePublishInput,
  verifyYouTubeChannelFromAccessToken,
  type FetchLike,
} from '../server/youtube.ts';
import type { WorkspaceState, YouTubePublishSession } from '../src/types.ts';

function mockWorkspaceBase(overrides?: Partial<WorkspaceState>): WorkspaceState {
  const now = new Date().toISOString();
  return {
    mode: 'live',
    twin: {
      faceAssets: [],
      voiceSamples: [],
      personality: {
        creatorName: 'Test Creator',
        handle: '@testcreator',
        niche: 'Tech',
        primaryLanguage: 'English',
        speakingStyle: 'Clear',
        vocabularyNotes: 'Crisp',
        humourStyle: 'Subtle',
        formalityLevel: 'Conversational Editorial',
        accentAndPronunciation: 'Neutral',
        catchphrases: [],
        preferredVoiceProvider: 'free_hindi_neural',
        preferredVoiceId: 'en-US-AndrewMultilingualNeural',
        voiceProsodyPreset: 'friendly_explainer',
        voicePitchWarmth: 'warm',
        voicePace: 1,
        naturalPausesEnabled: true,
      },
      consent: {
        ownerFullName: 'Test Creator',
        attested: true,
        attestedAt: now,
        likenessUsageScope: 'Self-authorized content',
        requireAiDisclosure: true,
      },
      readiness: {
        overallScore: 100,
        faceScore: 100,
        voiceScore: 100,
        personalityScore: 100,
        consentVerified: true,
        missingItems: [],
        externalModelStatus: 'local_ready',
      },
    },
    trends: [],
    scripts: [],
    auditions: [],
    videos: [],
    benchmarks: [],
    automationJobs: [],
    publishingDrafts: [],
    youtubeConnections: [
      {
        id: 'ytc_1',
        channelId: 'UC_REALM_TEST_01',
        channelTitle: 'REALM Studio Test Channel',
        channelHandle: '@realmtest',
        authMode: 'hybrid_popup',
        status: 'connected',
        scopes: ['https://www.googleapis.com/auth/youtube.readonly'],
        uploadScopeGranted: false,
        lastCheckedAt: now,
        connectedAt: now,
      },
    ],
    youtubePublishSessions: [],
    youtubeQuotaDailyUsed: {
      dateUtc: new Date().toISOString().slice(0, 10),
      units: 0,
    },
    analytics: [],
    integrations: [],
    auditLogs: [],
    settings: {
      monthlyBudgetCapUsd: 25,
      currentMonthSpendUsd: 0,
      requireExplicitPaidApproval: true,
      defaultQualityTier: 'local_free',
      aiDisclosureDefault: true,
      watermarkText: 'REALM',
      sessionLockEnabled: false,
      creatorEmail: '',
      rssFeeds: [],
    },
    capabilities: {
      geminiConfigured: false,
      ffmpegAvailable: true,
    },
    ...overrides,
  };
}

test('verifyYouTubeChannelFromAccessToken parses channel details and classifies OAuth errors', async () => {
  const okFetch: FetchLike = async () =>
    new Response(
      JSON.stringify({
        items: [
          {
            id: 'UC_CHANNEL_ABC',
            snippet: {
              title: 'Mohit Studio',
              customUrl: '@mohitstudio',
              thumbnails: { medium: { url: 'https://yt3.ggpht.com/avatar.jpg' } },
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const channel = await verifyYouTubeChannelFromAccessToken('ya29.valid_mock_access_token', okFetch);
  assert.equal(channel.channelId, 'UC_CHANNEL_ABC');
  assert.equal(channel.channelTitle, 'Mohit Studio');
  assert.equal(channel.channelHandle, '@mohitstudio');
  assert.equal(channel.thumbnailUrl, 'https://yt3.ggpht.com/avatar.jpg');

  const expiredFetch: FetchLike = async () =>
    new Response(
      JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }),
      { status: 401 }
    );
  await assert.rejects(
    () => verifyYouTubeChannelFromAccessToken('ya29.expired_mock_token', expiredFetch),
    (err: any) => err instanceof YouTubeApiError && err.code === 'TOKEN_EXPIRED'
  );

  const quotaFetch: FetchLike = async () =>
    new Response(
      JSON.stringify({
        error: {
          code: 403,
          message: 'Quota exceeded',
          errors: [{ reason: 'quotaExceeded' }],
        },
      }),
      { status: 403 }
    );
  await assert.rejects(
    () => verifyYouTubeChannelFromAccessToken('ya29.valid_mock_access_token', quotaFetch),
    (err: any) => err instanceof YouTubeApiError && err.code === 'QUOTA_EXCEEDED'
  );
});

test('validateYouTubePublishInput enforces mandatory QC PASS, explicit confirmation, and Private default', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'realm-yt-qc-'));
  try {
    const mp4Path = path.join(tmpDir, 'vid_qc.mp4');
    await fs.writeFile(mp4Path, Buffer.alloc(1024, 7));

    const state = mockWorkspaceBase({
      videos: [
        {
          id: 'vid_no_qc',
          title: 'Unvalidated Video',
          trendTopic: 'Test',
          qualityTier: 'local_free',
          voiceProvider: 'free_hindi_neural',
          voiceIdentity: 'Madhur',
          visualProvider: 'ffmpeg_local',
          aspectRatio: '16:9',
          format: 'Talking-Head',
          language: 'English',
          emotion: 'Calm',
          framing: 'Close-Up Studio',
          backgroundStyle: 'Studio',
          wardrobeNote: 'Blazer',
          speakingSpeed: 1,
          voiceIntensity: 'Balanced',
          subtitlesEnabled: true,
          aiDisclosureWatermark: true,
          estimatedCostUsd: 0,
          actualCostUsd: 0,
          approvedPaidCharge: false,
          durationSec: 12,
          processingMs: 1000,
          status: 'completed',
          reviewStatus: 'pending',
          videoUrl: '/api/media/videos/vid_qc.mp4',
          thumbnailUrl: '',
          provenanceNote: 'Test',
          createdAt: new Date().toISOString(),
        },
        {
          id: 'vid_with_qc',
          title: 'Validated Video',
          trendTopic: 'Test',
          qualityTier: 'local_free',
          voiceProvider: 'free_hindi_neural',
          voiceIdentity: 'Madhur',
          visualProvider: 'ffmpeg_local',
          aspectRatio: '16:9',
          format: 'Talking-Head',
          language: 'English',
          emotion: 'Calm',
          framing: 'Close-Up Studio',
          backgroundStyle: 'Studio',
          wardrobeNote: 'Blazer',
          speakingSpeed: 1,
          voiceIntensity: 'Balanced',
          subtitlesEnabled: true,
          aiDisclosureWatermark: true,
          estimatedCostUsd: 0,
          actualCostUsd: 0,
          approvedPaidCharge: false,
          durationSec: 12,
          processingMs: 1000,
          status: 'completed',
          reviewStatus: 'approved',
          videoUrl: '/api/media/videos/vid_qc.mp4',
          thumbnailUrl: '',
          provenanceNote: 'Test',
          qualityValidation: {
            passed: true,
            hasVideoStream: true,
            hasAudioStream: true,
            width: 1920,
            height: 1080,
            durationSec: 12,
            fps: 30,
            nonBlackChecked: true,
            notes: 'Verified 1920x1080',
          },
          createdAt: new Date().toISOString(),
        },
      ],
    });

    await assert.rejects(
      () =>
        validateYouTubePublishInput({
          state,
          body: { videoId: 'vid_no_qc', explicitUserConfirmation: true },
          resolveVideoDiskPath: () => mp4Path,
          resolveCoverDiskPath: () => null,
        }),
      (err: any) => err instanceof YouTubeApiError && err.code === 'QC_REQUIRED'
    );

    await assert.rejects(
      () =>
        validateYouTubePublishInput({
          state,
          body: { videoId: 'vid_with_qc', explicitUserConfirmation: false },
          resolveVideoDiskPath: () => mp4Path,
          resolveCoverDiskPath: () => null,
        }),
      /Explicit confirmation/i
    );

    const okInput = await validateYouTubePublishInput({
      state,
      body: {
        videoId: 'vid_with_qc',
        explicitUserConfirmation: true,
        tags: ['realm', '#studio'],
      },
      resolveVideoDiskPath: () => mp4Path,
      resolveCoverDiskPath: () => null,
    });
    assert.equal(okInput.visibility, 'private');
    assert.equal(okInput.madeForKids, false);
    assert.deepEqual(okInput.tags, ['realm', 'studio']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('executeYouTubeResumableUpload streams multi-chunk MP4, emits real progress, sets thumbnail, and prevents duplicates', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'realm-yt-upload-'));
  try {
    const chunkSize = 256 * 1024; // 256 KiB
    const totalBytes = chunkSize * 2 + 4096; // 3 chunks
    const mp4Path = path.join(tmpDir, 'test_upload.mp4');
    const thumbPath = path.join(tmpDir, 'thumb.jpg');
    await fs.writeFile(mp4Path, Buffer.alloc(totalBytes, 0x2a));
    await fs.writeFile(thumbPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    let initCalls = 0;
    let putChunks = 0;
    let thumbCalls = 0;

    const mockFetch: FetchLike = async (url, init) => {
      if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable')) {
        initCalls++;
        const meta = JSON.parse(String(init?.body || '{}'));
        assert.equal(meta.status.privacyStatus, 'private');
        return new Response('', {
          status: 200,
          headers: {
            Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=MOCK_UPLOAD_1',
          },
        });
      }
      if (url.includes('upload_id=MOCK_UPLOAD_1')) {
        putChunks++;
        const headers = new Headers(init?.headers);
        const contentRange = headers.get('content-range') || '';
        const match = /bytes (\d+)-(\d+)\/(\d+)/.exec(contentRange);
        assert.ok(match, `Expected valid Content-Range, got ${contentRange}`);
        const end = Number(match[2]);
        const total = Number(match[3]);
        if (end + 1 < total) {
          return new Response('', {
            status: 308,
            headers: { Range: `bytes=0-${end}` },
          });
        }
        return new Response(JSON.stringify({ id: 'ytRealId_777' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/thumbnails/set')) {
        thumbCalls++;
        return new Response(JSON.stringify({ items: [{ default: { url: 'ok' } }] }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const progressHistory: number[] = [];
    let quotaCharged = 0;
    const session: YouTubePublishSession = {
      id: 'ytp_test_1',
      idempotencyKey: 'idem_test_1',
      videoId: 'vid_1',
      channelId: 'UC_1',
      channelTitle: 'Test Channel',
      title: 'Test Upload Video',
      description: 'Description',
      tags: ['realm'],
      categoryId: '28',
      visibility: 'private',
      madeForKids: false,
      qcPassedAtCreation: true,
      status: 'pending',
      progressPct: 0,
      bytesUploaded: 0,
      totalBytes,
      quotaUnitsEstimated: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const res = await executeYouTubeResumableUpload({
      session,
      videoDiskPath: mp4Path,
      thumbnailDiskPath: thumbPath,
      accessToken: 'ya29.mock_upload_token',
      chunkSizeBytes: chunkSize,
      fetchFn: mockFetch,
      onProgress: (s) => {
        progressHistory.push(s.progressPct);
      },
      onQuotaUnits: (u) => {
        quotaCharged += u;
      },
    });

    assert.equal(initCalls, 1);
    assert.equal(putChunks, 3);
    assert.equal(thumbCalls, 1);
    assert.equal(res.session.status, 'published');
    assert.equal(res.session.youtubeVideoId, 'ytRealId_777');
    assert.equal(res.session.youtubeWatchUrl, 'https://youtu.be/ytRealId_777');
    assert.equal(res.session.progressPct, 100);
    assert.equal(quotaCharged, YOUTUBE_COST_VIDEOS_INSERT + YOUTUBE_COST_THUMBNAILS_SET);
    assert.ok(progressHistory.includes(100));

    // Re-running retry on a completed session MUST NOT call YouTube API again
    let retryFetchCalled = false;
    await executeYouTubeResumableUpload({
      session: res.session,
      videoDiskPath: mp4Path,
      accessToken: 'ya29.mock_upload_token',
      fetchFn: async () => {
        retryFetchCalled = true;
        throw new Error('Should not hit network when youtubeVideoId already exists');
      },
    });
    assert.equal(retryFetchCalled, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('retry reconciliation resumes partial upload from 308 Range offset without duplicate insert', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'realm-yt-resume-'));
  try {
    const chunkSize = 256 * 1024;
    const totalBytes = chunkSize * 2;
    const mp4Path = path.join(tmpDir, 'resume.mp4');
    await fs.writeFile(mp4Path, Buffer.alloc(totalBytes, 0x3b));

    let initCalls = 0;
    const putRanges: string[] = [];

    const mockFetch: FetchLike = async (url, init) => {
      if (url.includes('videos?uploadType=resumable')) {
        initCalls++;
        throw new Error('Must not create a second resumable session when URI exists');
      }
      const headers = new Headers(init?.headers);
      const range = headers.get('content-range') || '';
      putRanges.push(range);

      if (range === `bytes */${totalBytes}`) {
        // First half already received before interruption
        return new Response('', {
          status: 308,
          headers: { Range: `bytes=0-${chunkSize - 1}` },
        });
      }
      if (range === `bytes ${chunkSize}-${totalBytes - 1}/${totalBytes}`) {
        return new Response(JSON.stringify({ id: 'ytResumed_999' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected range ${range}`);
    };

    const interrupted: YouTubePublishSession = {
      id: 'ytp_resume_1',
      idempotencyKey: 'idem_resume_1',
      videoId: 'vid_1',
      channelId: 'UC_1',
      channelTitle: 'Test Channel',
      title: 'Interrupted Upload',
      description: '',
      tags: [],
      categoryId: '22',
      visibility: 'private',
      madeForKids: false,
      qcPassedAtCreation: true,
      status: 'failed',
      progressPct: 40,
      bytesUploaded: 0,
      totalBytes,
      resumableUploadUri: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=RESUME_URI_1',
      quotaUnitsEstimated: YOUTUBE_COST_VIDEOS_INSERT,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const res = await executeYouTubeResumableUpload({
      session: interrupted,
      videoDiskPath: mp4Path,
      accessToken: 'ya29.mock_upload_token',
      chunkSizeBytes: chunkSize,
      fetchFn: mockFetch,
    });

    assert.equal(initCalls, 0);
    assert.deepEqual(putRanges, [`bytes */${totalBytes}`, `bytes ${chunkSize}-${totalBytes - 1}/${totalBytes}`]);
    assert.equal(res.session.status, 'published');
    assert.equal(res.session.youtubeVideoId, 'ytResumed_999');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('daily free YouTube quota guard enforces 10,000 free units/day limit and resets on UTC date rollover', () => {
  const state = mockWorkspaceBase();
  recordYouTubeQuotaUsage(state, YOUTUBE_DAILY_FREE_QUOTA_LIMIT - 500);
  const blocked = ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_VIDEOS_INSERT);
  assert.equal(blocked.ok, false);

  // Simulate previous UTC date rollover
  state.youtubeQuotaDailyUsed = { dateUtc: '2020-01-01', units: YOUTUBE_DAILY_FREE_QUOTA_LIMIT };
  const norm = normalizeYouTubeQuota(state);
  assert.equal(norm.units, 0);
  assert.equal(ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_VIDEOS_INSERT).ok, true);
});
