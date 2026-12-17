import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { registerDocumentaryRoutes } from '../server/documentaryRunner.ts';
import { AUDIO_DIR, COVERS_DIR, SESSIONS_DIR, VIDEOS_DIR } from '../server/store.ts';

async function startTestApp() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  await registerDocumentaryRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('documentary routes protect footage secrets, enforce faceless consent behavior, and complete async render polling', async () => {
  const srv = await startTestApp();
  const testSessionId = `docrun_${Date.now()}_abcdef`;
  const fakeSecret = 'PEXELS_TEST_SECRET_99887766';
  const sessionFile = path.join(SESSIONS_DIR, `live_${testSessionId}.json`);
  const createdArtifacts: string[] = [sessionFile];

  try {
    // 1. Save session Pexels key & verify raw key is NEVER returned in responses
    const putResp = await fetch(`${srv.baseUrl}/api/footage/credentials`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-workspace-session': testSessionId,
      },
      body: JSON.stringify({ provider: 'pexels', apiKey: fakeSecret }),
    });
    assert.equal(putResp.status, 200);
    const putText = await putResp.text();
    assert.equal(putText.includes(fakeSecret), false, 'PUT response must never leak raw secret');
    const putJson = JSON.parse(putText);
    assert.equal(putJson.pexels.configured, true);
    assert.equal(putJson.pexels.source, 'session');
    assert.equal(putJson.pexels.maskedKey, '••••7766');

    const getResp = await fetch(`${srv.baseUrl}/api/footage/credentials`, {
      headers: { 'x-workspace-session': testSessionId },
    });
    assert.equal(getResp.status, 200);
    const getText = await getResp.text();
    assert.equal(getText.includes(fakeSecret), false, 'GET response must never leak raw secret');

    // Clear session key right away so no live/network call uses a fake key
    const clearResp = await fetch(`${srv.baseUrl}/api/footage/credentials`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-workspace-session': testSessionId,
      },
      body: JSON.stringify({ provider: 'pexels', apiKey: '' }),
    });
    assert.equal(clearResp.status, 200);

    // 2. Plan documentary scenes dynamically
    const planResp = await fetch(`${srv.baseUrl}/api/studio/plan-documentary`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-workspace-session': testSessionId,
      },
      body: JSON.stringify({
        title: 'India Clean Energy Grid',
        scriptText:
          'Solar parks across Rajasthan power millions of homes daily. Smart substations balance wind and solar waves. Rural microgrids keep clinics open after sunset. Clean storage cuts coal peaks across northern cities.',
        language: 'English',
        targetDurationSec: 30,
        aspectRatio: '9:16',
        avatarPlacement: 'no_avatar',
      }),
    });
    assert.equal(planResp.status, 200);
    const planJson: any = await planResp.json();
    assert.ok(planJson.sceneCount >= 8, `Expected >=8 scenes, got ${planJson.sceneCount}`);

    // 3. Avatar placement requires consent in fresh session -> 403
    const blockedResp = await fetch(`${srv.baseUrl}/api/studio/render-documentary`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-workspace-session': testSessionId,
      },
      body: JSON.stringify({
        title: 'Consent Guard Check',
        scriptText: 'Testing avatar consent requirement.',
        avatarPlacement: 'intro',
      }),
    });
    assert.equal(blockedResp.status, 403);

    // 4. Faceless documentary render starts (202) and completes via polling
    const shortScenes = planJson.scenes.slice(0, 2).map((sc: any, idx: number) => ({
      ...sc,
      startSec: Number((idx * 2.25).toFixed(2)),
      endSec: Number(((idx + 1) * 2.25).toFixed(2)),
      estimatedDurationSec: 2.25,
      selectedClip: null,
      usedFallback: true,
    }));

    const startResp = await fetch(`${srv.baseUrl}/api/studio/render-documentary`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-workspace-session': testSessionId,
      },
      body: JSON.stringify({
        title: 'Clean Energy Smoke Render',
        scriptText: 'Solar parks power homes. Smart grids balance energy.',
        voiceProvider: 'ambient_free',
        aspectRatio: '9:16',
        subtitlesEnabled: true,
        captionStyle: 'ass_word_highlight',
        musicMood: 'warm_investigative',
        avatarPlacement: 'no_avatar',
        targetDurationSec: 20,
        plannedScenes: shortScenes,
      }),
    });
    assert.equal(startResp.status, 202);
    const startJson: any = await startResp.json();
    assert.ok(startJson.jobId);

    const crossSessionPoll = await fetch(`${srv.baseUrl}/api/studio/render-jobs/${startJson.jobId}`, {
      headers: { 'x-workspace-session': 'other_session_12345' },
    });
    assert.equal(crossSessionPoll.status, 403);

    let finalProgress: any = null;
    for (let attempt = 0; attempt < 150; attempt++) {
      await new Promise((r) => setTimeout(r, 600));
      const pollResp = await fetch(`${srv.baseUrl}/api/studio/render-jobs/${startJson.jobId}`, {
        headers: { 'x-workspace-session': testSessionId },
      });
      assert.equal(pollResp.status, 200);
      const pollJson: any = await pollResp.json();
      if (pollJson.stage === 'completed' || pollJson.stage === 'failed') {
        finalProgress = pollJson;
        break;
      }
    }

    assert.ok(finalProgress, 'Render job did not finish within timeout');
    assert.equal(finalProgress.stage, 'completed', finalProgress.error || finalProgress.detail);
    assert.ok(finalProgress.video?.videoUrl);
    assert.equal(finalProgress.video.qualityValidation?.passed, true);
    assert.equal(finalProgress.video.documentarySummary?.sceneCount, 2);

    if (finalProgress.video?.videoUrl) {
      createdArtifacts.push(path.join(VIDEOS_DIR, path.basename(finalProgress.video.videoUrl)));
    }
    if (finalProgress.video?.thumbnailUrl) {
      createdArtifacts.push(path.join(COVERS_DIR, path.basename(finalProgress.video.thumbnailUrl)));
    }
    if (finalProgress.video?.audioUrl) {
      createdArtifacts.push(path.join(AUDIO_DIR, path.basename(finalProgress.video.audioUrl)));
    }
  } finally {
    await srv.close();
    await Promise.all(
      createdArtifacts.map((p) => fs.rm(p, { force: true }).catch(() => undefined))
    );
  }
});
