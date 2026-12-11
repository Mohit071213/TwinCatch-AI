import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeDocumentaryTargetSceneCount,
  inferDocumentarySceneHeuristic,
  planDocumentaryProduction,
  resolveAvatarInclusionForScene,
  segmentNarrationIntoDocumentaryScenes,
  swapDocumentarySceneClip,
} from '../server/documentaryDirector.ts';

test('computeDocumentaryTargetSceneCount scales dynamically instead of hardcoding 6 scenes', () => {
  const c30 = computeDocumentaryTargetSceneCount(30);
  const c45 = computeDocumentaryTargetSceneCount(45);
  const c60 = computeDocumentaryTargetSceneCount(60);

  assert.ok(c30 >= 8 && c30 <= 12, `Expected 8..12 scenes for 30s, got ${c30}`);
  assert.ok(c45 >= 12 && c45 <= 16, `Expected 12..16 scenes for 45s, got ${c45}`);
  assert.ok(c60 >= 15 && c60 <= 22, `Expected 15..22 scenes for 60s, got ${c60}`);
});

test('segmentNarrationIntoDocumentaryScenes preserves timeline total duration and splits multi-sentence script', () => {
  const script =
    "India's digital lending industry has grown rapidly over the last few years. Millions of small shopkeepers now scan QR codes every morning. Behind every instant payment sits an interconnected banking rail. Yet hidden risks remain when credit apps charge unfair fees. Smart borrowers check regulated RBI partners before tapping accept.";
  const segments = segmentNarrationIntoDocumentaryScenes('Digital Lending in India', script, 32);

  assert.ok(segments.length >= 8 && segments.length <= 12);
  const lastEnd = segments[segments.length - 1].endSec;
  assert.ok(Math.abs(lastEnd - 32) < 0.25);
  assert.equal(segments[0].startSec, 0);
});

test('inferDocumentarySceneHeuristic maps Hindi/English fintech topic to real-world visual queries', () => {
  const h = inferDocumentarySceneHeuristic(
    "India's digital lending industry has grown rapidly over the last few years.",
    'Indian Fintech Boom',
    0
  );
  assert.match(h.mainSubject.toLowerCase(), /finance|commerce/);
  assert.ok(h.searchKeywords.length >= 2);
});

test('resolveAvatarInclusionForScene enforces faceless default and optional placements', () => {
  assert.equal(resolveAvatarInclusionForScene(0, 10, 'no_avatar').includeAvatar, false);
  assert.equal(resolveAvatarInclusionForScene(0, 10, 'intro').includeAvatar, true);
  assert.equal(resolveAvatarInclusionForScene(5, 10, 'intro').includeAvatar, false);
  assert.equal(resolveAvatarInclusionForScene(9, 10, 'outro').includeAvatar, true);
  assert.equal(resolveAvatarInclusionForScene(5, 10, 'selected_scenes').includeAvatar, true);
});

test('planDocumentaryProduction plans dynamic scenes with deduplicated Pexels + Pixabay footage and supports swap', async () => {
  const tmpCache = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-doc-plan-'));
  let clipSeq = 1000;
  const mockFetch = async (url: string) => {
    clipSeq++;
    if (url.startsWith('https://api.pexels.com/')) {
      return new Response(
        JSON.stringify({
          videos: [0, 1, 2].map((offset) => {
            const vid = clipSeq * 10 + offset;
            return {
              id: vid,
              width: 1080,
              height: 1920,
              url: `https://www.pexels.com/video/smartphone-payment-city-${vid}/`,
              image: `https://images.pexels.com/videos/${vid}/thumb.jpg`,
              duration: 9,
              user: { name: `Creator ${vid}` },
              video_files: [
                {
                  id: vid,
                  quality: 'hd',
                  file_type: 'video/mp4',
                  width: 1080,
                  height: 1920,
                  link: `https://videos.pexels.com/video-files/${vid}/hd.mp4`,
                },
              ],
            };
          }),
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ hits: [] }), { status: 200 });
  };

  try {
    const plan = await planDocumentaryProduction({
      title: 'Digital Lending in India',
      scriptText:
        "India's digital lending industry has grown rapidly over the last few years. Shopkeepers scan QR codes every morning. Instant credit reaches small towns within seconds. Always verify RBI registration first.",
      language: 'English',
      totalDurationSec: 32,
      aspectRatio: '9:16',
      avatarPlacement: 'no_avatar',
      pexelsApiKey: 'test_pexels_key',
      pixabayApiKey: null,
      cacheRoot: tmpCache,
      fetchFn: mockFetch,
      skipDnsCheck: true,
    });

    assert.ok(plan.sceneCount >= 8, `Expected >=8 scenes, got ${plan.sceneCount}`);
    assert.equal(plan.missingFootageCount, 0);
    assert.equal(plan.scenes.every((s) => !s.includeAvatar), true);

    const selectedIds = plan.scenes.map((s) => s.selectedClip?.id);
    assert.equal(new Set(selectedIds).size, selectedIds.length, 'Every scene should receive a unique clip');

    const swapped = await swapDocumentarySceneClip({
      query: 'indian street market shopkeeper',
      aspectRatio: '9:16',
      targetDurationSec: 3.5,
      excludeClipIds: selectedIds.filter((x): x is string => Boolean(x)),
      pexelsApiKey: 'test_pexels_key',
      cacheRoot: tmpCache,
      fetchFn: mockFetch,
      skipDnsCheck: true,
    });
    assert.ok(swapped.selected);
    assert.equal(selectedIds.includes(swapped.selected!.id), false);
  } finally {
    await fs.rm(tmpCache, { recursive: true, force: true });
  }
});
