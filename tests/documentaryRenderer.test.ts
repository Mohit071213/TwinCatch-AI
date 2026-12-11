import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { DocumentaryScenePlan } from '../src/types.ts';
import {
  buildDocumentaryAssSubtitles,
  renderDocumentaryVideoFFmpeg,
} from '../server/documentaryRenderer.ts';

const execFileAsync = promisify(execFile);

test('buildDocumentaryAssSubtitles formats English and Devanagari Hindi word-highlighted ASS cues', () => {
  const assEn = buildDocumentaryAssSubtitles({
    aspectRatio: '9:16',
    captionStyle: 'ass_word_highlight',
    scenes: [
      {
        narrationText: 'Digital lending transformed small shops across India.',
        startSec: 0,
        endSec: 4,
      },
    ],
  });
  assert.match(assEn, /PlayResX: 1080/);
  assert.match(assEn, /PlayResY: 1920/);
  assert.match(assEn, /Style:\s*DocCap,Noto Sans/);
  assert.match(assEn, /\{\\kf\d+\}Digital/);

  const assHi = buildDocumentaryAssSubtitles({
    aspectRatio: '16:9',
    captionStyle: 'ass_word_highlight',
    scenes: [
      {
        narrationText: 'भारत में डिजिटल पेमेंट तेजी से बढ़ा है।',
        startSec: 0,
        endSec: 3.5,
      },
    ],
  });
  assert.match(assHi, /Noto Sans Devanagari/);
  assert.match(assHi, /PlayResX: 1920/);
});

test('renderDocumentaryVideoFFmpeg assembles multi-clip real MP4 video with ASS captions, optional avatar, ambient ducking, and passes quality validation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-render-'));
  const clipA = path.join(tmpDir, 'clipA.mp4');
  const clipB = path.join(tmpDir, 'clipB.mp4');
  const portraitPng = path.join(tmpDir, 'portrait.png');
  const voiceWav = path.join(tmpDir, 'voice.wav');
  const outMp4 = path.join(tmpDir, 'final_doc.mp4');
  const outThumb = path.join(tmpDir, 'final_doc.jpg');

  try {
    // Generate two distinct moving test clips (landscape source -> cropped cleanly to 9:16)
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'testsrc2=duration=4:size=1280x720:rate=30', '-pix_fmt', 'yuv420p', clipA],
      { timeout: 20000 }
    );
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'mandelbrot=size=720x1280:rate=30', '-t', '4', '-pix_fmt', 'yuv420p', clipB],
      { timeout: 20000 }
    );
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=0x8c6d46:s=400x400', '-frames:v', '1', portraitPng],
      { timeout: 10000 }
    );
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'sine=frequency=340:duration=7.5', '-c:a', 'pcm_s16le', voiceWav],
      { timeout: 10000 }
    );

    const scenes: DocumentaryScenePlan[] = [
      {
        sceneId: 'scene_1',
        sceneIndex: 0,
        narrationText: 'Street markets adapted to instant mobile payments.',
        startSec: 0,
        endSec: 2.6,
        estimatedDurationSec: 2.6,
        mainSubject: 'Mobile commerce',
        searchKeywords: ['smartphone payment'],
        alternativeKeywords: ['city retail'],
        preferredCategory: 'Finance',
        visualRequirement: 'Shopkeeper payment',
        recommendedClipDurationSec: 2.6,
        transitionType: 'cut',
        includeAvatar: true,
        avatarRole: 'intro',
        selectedClip: null,
        alternativeCandidates: [],
        usedFallback: false,
      },
      {
        sceneId: 'scene_2',
        sceneIndex: 1,
        narrationText: 'Every QR scan settles across banking rails.',
        startSec: 2.6,
        endSec: 5.1,
        estimatedDurationSec: 2.5,
        mainSubject: 'Banking rails',
        searchKeywords: ['digital banking'],
        alternativeKeywords: ['server network'],
        preferredCategory: 'Tech',
        visualRequirement: 'Banking motion',
        recommendedClipDurationSec: 2.5,
        transitionType: 'dissolve',
        includeAvatar: false,
        avatarRole: 'none',
        selectedClip: null,
        alternativeCandidates: [],
        usedFallback: false,
      },
      {
        sceneId: 'scene_3',
        sceneIndex: 2,
        narrationText: 'Transparency keeps borrowers protected.',
        startSec: 5.1,
        endSec: 7.5,
        estimatedDurationSec: 2.4,
        mainSubject: 'Consumer trust',
        searchKeywords: ['person checking phone'],
        alternativeKeywords: ['office focus'],
        preferredCategory: 'Society',
        visualRequirement: 'Calm portrait action',
        recommendedClipDurationSec: 2.4,
        transitionType: 'fade',
        includeAvatar: false,
        avatarRole: 'none',
        selectedClip: null,
        alternativeCandidates: [],
        usedFallback: false,
      },
    ];

    const stages: string[] = [];
    const result = await renderDocumentaryVideoFFmpeg({
      scenes,
      clipDiskPaths: [clipA, clipB, undefined], // 2 real clips + 1 controlled fallback
      portraitDiskPath: portraitPng,
      audioPath: voiceWav,
      aspectRatio: '9:16',
      colorGrade: 'teal_amber_cinema',
      subtitlesEnabled: true,
      captionStyle: 'ass_word_highlight',
      musicMood: 'warm_investigative',
      aiDisclosureWatermark: true,
      watermarkText: 'TwinCatch Documentary',
      outputVideoPath: outMp4,
      outputThumbPath: outThumb,
      onStage: (st) => stages.push(st),
    });

    assert.equal(result.realFootageSceneCount, 2);
    assert.equal(result.fallbackSceneCount, 1);
    assert.equal(result.quality.passed, true, result.quality.notes);
    assert.equal(result.quality.width, 1080);
    assert.equal(result.quality.height, 1920);
    assert.equal(result.quality.hasVideoStream, true);
    assert.equal(result.quality.hasAudioStream, true);
    assert.ok(result.durationSec >= 6.5);
    assert.ok(stages.includes('validating_output'));

    const thumbStat = await fs.stat(outThumb);
    assert.ok(thumbStat.size > 2000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
