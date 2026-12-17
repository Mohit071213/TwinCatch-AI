import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  downloadAndCacheFootageClip,
  isPrivateOrReservedIp,
  searchFootageWithProviderOrder,
  searchPexelsVideos,
  searchPixabayVideos,
  validateExternalFootageUrl,
  validateVideoFileWithFfprobe,
} from '../server/footageProviders.ts';
import {
  getFootageCredentialsSummary,
  maskSecretKey,
  resolveFootageApiKey,
  setSessionFootageApiKey,
} from '../server/providerSecrets.ts';

const execFileAsync = promisify(execFile);

test('providerSecrets masks keys, isolates sessions, and falls back to env', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-secrets-'));
  const ledgerPath = path.join(tmpDir, 'secrets.json');
  const prevPexels = process.env.PEXELS_API_KEY;
  const prevPixabay = process.env.PIXABAY_API_KEY;
  process.env.PEXELS_API_KEY = 'env_pexels_secret_9988';
  delete process.env.PIXABAY_API_KEY;

  try {
    assert.equal(maskSecretKey('secret_123456'), '••••3456');

    const envResolved = await resolveFootageApiKey('pexels', 'sess_alpha_01', ledgerPath);
    assert.equal(envResolved.apiKey, 'env_pexels_secret_9988');
    assert.equal(envResolved.source, 'env');

    const summary = await setSessionFootageApiKey({
      sessionId: 'sess_alpha_01',
      provider: 'pixabay',
      apiKey: 'user_pixabay_token_7766',
      customFilePath: ledgerPath,
    });

    assert.equal(summary.pexels.configured, true);
    assert.equal(summary.pexels.source, 'env');
    assert.equal(summary.pexels.maskedKey, '••••9988');
    assert.equal(summary.pixabay.configured, true);
    assert.equal(summary.pixabay.source, 'session');
    assert.equal(summary.pixabay.maskedKey, '••••7766');

    // Ensure raw keys never appear in summary JSON
    const serialized = JSON.stringify(summary);
    assert.equal(serialized.includes('env_pexels_secret_9988'), false);
    assert.equal(serialized.includes('user_pixabay_token_7766'), false);

    // Other session must not see sess_alpha_01's pixabay key
    const otherSummary = await getFootageCredentialsSummary('sess_beta_02', ledgerPath);
    assert.equal(otherSummary.pixabay.configured, false);
  } finally {
    if (prevPexels !== undefined) process.env.PEXELS_API_KEY = prevPexels;
    else delete process.env.PEXELS_API_KEY;
    if (prevPixabay !== undefined) process.env.PIXABAY_API_KEY = prevPixabay;
    else delete process.env.PIXABAY_API_KEY;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('SSRF guard blocks HTTP, private IPs, and unapproved domains', async () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('10.20.0.1'), true);
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);

  await assert.rejects(() => validateExternalFootageUrl('http://api.pexels.com/v1/videos/search', 'api', { skipDnsCheck: true }));
  await assert.rejects(() => validateExternalFootageUrl('https://127.0.0.1/video.mp4', 'media', { skipDnsCheck: true }));
  await assert.rejects(() => validateExternalFootageUrl('https://evil.example.com/clip.mp4', 'media', { skipDnsCheck: true }));

  const okApi = await validateExternalFootageUrl('https://api.pexels.com/v1/videos/search?query=city', 'api', { skipDnsCheck: true });
  assert.equal(okApi.hostname, 'api.pexels.com');
  const okMedia = await validateExternalFootageUrl('https://cdn.pixabay.com/video/2024/test.mp4', 'media', { skipDnsCheck: true });
  assert.equal(okMedia.hostname, 'cdn.pixabay.com');
});

test('Pexels primary, Pixabay fallback, scoring, and clip deduplication work deterministically', async () => {
  const tmpCache = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-cache-'));
  const mockFetch = async (url: string) => {
    if (url.startsWith('https://api.pexels.com/')) {
      return new Response(
        JSON.stringify({
          videos: [
            {
              id: 101,
              width: 1080,
              height: 1920,
              url: 'https://www.pexels.com/video/indian-smartphone-digital-payment-101/',
              image: 'https://images.pexels.com/videos/101/preview.jpg',
              duration: 12,
              user: { name: 'Arjun Visuals', url: 'https://www.pexels.com/@arjun' },
              video_files: [
                {
                  id: 1,
                  quality: 'hd',
                  file_type: 'video/mp4',
                  width: 1080,
                  height: 1920,
                  fps: 30,
                  link: 'https://videos.pexels.com/video-files/101/hd.mp4',
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'X-Ratelimit-Remaining': '199' } }
      );
    }
    if (url.startsWith('https://pixabay.com/api/videos/')) {
      return new Response(
        JSON.stringify({
          hits: [
            {
              id: 202,
              pageURL: 'https://pixabay.com/videos/id-202/',
              tags: 'fintech, banking, mobile payment, india',
              duration: 10,
              picture_id: 'abc202',
              user: 'MeeraFilms',
              user_id: 77,
              videos: {
                large: {
                  url: 'https://cdn.pixabay.com/video/2024/202_large.mp4',
                  width: 1920,
                  height: 1080,
                },
              },
            },
          ],
        }),
        { status: 200, headers: { 'X-RateLimit-Remaining': '4999' } }
      );
    }
    return new Response('Not found', { status: 404 });
  };

  try {
    const pexelsOnly = await searchPexelsVideos({
      query: 'smartphone digital payment',
      aspectRatio: '9:16',
      apiKey: 'fake_pexels',
      fetchFn: mockFetch,
      skipDnsCheck: true,
    });
    assert.equal(pexelsOnly.candidates.length, 1);
    assert.equal(pexelsOnly.candidates[0].orientation, 'portrait');
    assert.equal(pexelsOnly.rateLimitRemaining, 199);

    const pixabayOnly = await searchPixabayVideos({
      query: 'fintech mobile payment',
      aspectRatio: '16:9',
      apiKey: 'fake_pixabay',
      fetchFn: mockFetch,
      skipDnsCheck: true,
    });
    assert.equal(pixabayOnly.candidates.length, 1);
    assert.equal(pixabayOnly.candidates[0].orientation, 'landscape');

    // First scene picks Pexels #101; second scene with same query deduplicates and selects Pixabay #202
    const usedIds = new Set<string>();
    const usedCreators = new Set<string>();
    const firstScene = await searchFootageWithProviderOrder({
      queries: ['smartphone digital payment'],
      aspectRatio: '9:16',
      targetDurationSec: 4,
      pexelsApiKey: 'fake_pexels',
      pixabayApiKey: 'fake_pixabay',
      usedClipIds: usedIds,
      usedCreators,
      cacheRoot: tmpCache,
      fetchFn: mockFetch,
      skipDnsCheck: true,
    });
    assert.equal(firstScene.selected?.id, 'pexels_101');

    const secondScene = await searchFootageWithProviderOrder({
      queries: ['smartphone digital payment'],
      aspectRatio: '9:16',
      targetDurationSec: 4,
      pexelsApiKey: 'fake_pexels',
      pixabayApiKey: 'fake_pixabay',
      usedClipIds: usedIds,
      usedCreators,
      cacheRoot: tmpCache,
      fetchFn: mockFetch,
      skipDnsCheck: true,
    });
    assert.equal(secondScene.selected?.id, 'pixabay_202');
  } finally {
    await fs.rm(tmpCache, { recursive: true, force: true });
  }
});

test('downloadAndCacheFootageClip validates MP4 with ffprobe and serves cache hit on second call', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-dl-'));
  const sampleMp4 = path.join(tmpDir, 'sample.mp4');
  const cacheDir = path.join(tmpDir, 'cache');

  await execFileAsync(
    'ffmpeg',
    ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=720x1280:rate=30', '-pix_fmt', 'yuv420p', sampleMp4],
    { timeout: 15000 }
  );
  const mp4Bytes = await fs.readFile(sampleMp4);

  let downloadCalls = 0;
  const mockFetch = async () => {
    downloadCalls++;
    return new Response(mp4Bytes, {
      status: 200,
      headers: { 'content-length': String(mp4Bytes.length), 'content-type': 'video/mp4' },
    });
  };

  try {
    const candidate = {
      id: 'pexels_sample_900',
      provider: 'pexels' as const,
      providerClipId: '900',
      title: 'Test sample clip',
      tags: ['city'],
      creatorName: 'Unit Tester',
      creatorUrl: 'https://www.pexels.com',
      sourcePageUrl: 'https://www.pexels.com/video/900/',
      licenseLabel: 'Pexels Free Video License',
      downloadUrl: 'https://videos.pexels.com/video-files/900/hd.mp4',
      previewUrl: 'https://videos.pexels.com/video-files/900/hd.mp4',
      thumbnailUrl: '',
      width: 720,
      height: 1280,
      durationSec: 2,
      fps: 30,
      mimeType: 'video/mp4',
      relevanceScore: 0.9,
      technicalScore: 0.9,
      combinedScore: 0.9,
      orientation: 'portrait' as const,
    };

    const first = await downloadAndCacheFootageClip({
      candidate,
      cacheRoot: cacheDir,
      fetchFn: mockFetch,
      skipDnsCheck: true,
    });
    assert.equal(first.fromCache, false);
    assert.equal(first.width, 720);
    assert.equal(first.height, 1280);
    assert.equal(downloadCalls, 1);

    const probe = await validateVideoFileWithFfprobe(first.filePath);
    assert.equal(probe.valid, true);

    const second = await downloadAndCacheFootageClip({
      candidate,
      cacheRoot: cacheDir,
      fetchFn: mockFetch,
      skipDnsCheck: true,
    });
    assert.equal(second.fromCache, true);
    assert.equal(downloadCalls, 1); // Zero extra downloads
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('prefers fast 720p Pexels clip over 4K, aborts hung body stream cleanly, and handles concurrent cache writes safely', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-fast-dl-'));
  const cacheDir = path.join(tmpDir, 'cache');
  const sampleA = path.join(tmpDir, 'a.mp4');
  const sampleB = path.join(tmpDir, 'b.mp4');

  await execFileAsync(
    'ffmpeg',
    ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=1.5:size=720x1280:rate=30', '-pix_fmt', 'yuv420p', sampleA],
    { timeout: 15000 }
  );
  await execFileAsync(
    'ffmpeg',
    ['-y', '-f', 'lavfi', '-i', 'testsrc2=duration=1.5:size=720x1280:rate=30', '-pix_fmt', 'yuv420p', sampleB],
    { timeout: 15000 }
  );
  const bytesA = await fs.readFile(sampleA);
  const bytesB = await fs.readFile(sampleB);

  try {
    // 1. Safe CDN edge domain allowlisted while private/http remain blocked
    const edgeOk = await validateExternalFootageUrl(
      'https://d123abc.cloudfront.net/pexels/720p.mp4',
      'media',
      { skipDnsCheck: true }
    );
    assert.equal(edgeOk.hostname, 'd123abc.cloudfront.net');

    // 2. Pexels selection prefers lightweight 720p over heavy 4K/1080p
    const pexelsRes = await searchPexelsVideos({
      query: 'city skyline',
      aspectRatio: '9:16',
      apiKey: 'test_key',
      skipDnsCheck: true,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            videos: [
              {
                id: 5001,
                width: 2160,
                height: 3840,
                duration: 8,
                url: 'https://www.pexels.com/video/city-skyline-5001/',
                user: { name: 'Creator 5001' },
                video_files: [
                  {
                    id: 1,
                    quality: 'uhd',
                    file_type: 'video/mp4',
                    width: 2160,
                    height: 3840,
                    link: 'https://videos.pexels.com/video-files/5001/uhd.mp4',
                  },
                  {
                    id: 2,
                    quality: 'hd',
                    file_type: 'video/mp4',
                    width: 1080,
                    height: 1920,
                    link: 'https://videos.pexels.com/video-files/5001/1080p.mp4',
                  },
                  {
                    id: 3,
                    quality: 'hd',
                    file_type: 'video/mp4',
                    width: 720,
                    height: 1280,
                    link: 'https://videos.pexels.com/video-files/5001/720p.mp4',
                  },
                ],
              },
            ],
          }),
          { status: 200 }
        ),
    });
    assert.equal(pexelsRes.candidates[0]?.width, 720);
    assert.equal(pexelsRes.candidates[0]?.height, 1280);

    // 3. Stalled body stream aborts strictly within timeoutMs instead of hanging
    const hungCandidate = {
      ...pexelsRes.candidates[0],
      id: 'pexels_hung_5002',
      downloadUrl: 'https://videos.pexels.com/video-files/5002/hung.mp4',
    };
    const t0 = Date.now();
    await assert.rejects(() =>
      downloadAndCacheFootageClip({
        candidate: hungCandidate,
        cacheRoot: cacheDir,
        skipDnsCheck: true,
        timeoutMs: 4000,
        fetchFn: async (_url, init) => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([0, 0, 0, 24]));
              init?.signal?.addEventListener('abort', () => {
                try {
                  controller.error(new Error('Aborted'));
                } catch {
                  // ignore
                }
              });
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'video/mp4' },
          });
        },
      })
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 11000, `Expected hung stream to abort quickly (<11s), took ${elapsedMs}ms`);

    // 4. Concurrent downloads serialize cache index writes cleanly without ENOENT collisions
    const candA = { ...pexelsRes.candidates[0], id: 'pexels_concurrent_a', downloadUrl: 'https://videos.pexels.com/video-files/a.mp4' };
    const candB = { ...pexelsRes.candidates[0], id: 'pexels_concurrent_b', downloadUrl: 'https://videos.pexels.com/video-files/b.mp4' };
    const [dlA, dlB] = await Promise.all([
      downloadAndCacheFootageClip({
        candidate: candA,
        cacheRoot: cacheDir,
        skipDnsCheck: true,
        fetchFn: async () => new Response(bytesA, { status: 200 }),
      }),
      downloadAndCacheFootageClip({
        candidate: candB,
        cacheRoot: cacheDir,
        skipDnsCheck: true,
        fetchFn: async () => new Response(bytesB, { status: 200 }),
      }),
    ]);
    assert.equal(dlA.width, 720);
    assert.equal(dlB.width, 720);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
