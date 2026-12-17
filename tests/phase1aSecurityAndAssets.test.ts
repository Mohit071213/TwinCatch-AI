import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  decryptSecretValue,
  encryptSecretValue,
  isEncryptedSecret,
  sha256BufferHex,
} from '../server/cryptoVault.ts';
import { renderDocumentaryVideoFFmpeg } from '../server/documentaryRenderer.ts';
import {
  getPersonalGeminiCredentialStatus,
  resolvePersonalGeminiApiKey,
  sanitizeWorkspaceForClient,
  setPersonalGeminiApiKey,
} from '../server/providerSecrets.ts';
import type { DocumentaryScenePlan, WorkspaceState } from '../src/types.ts';

const execFileAsync = promisify(execFile);

test('AES-256-GCM vault roundtrips secrets, encrypts provider-secrets ledger on disk, and keeps legacy compatibility', async () => {
  const testKey = 'unit_test_master_key_32_bytes_ok';
  const secret = 'AIzaSy_Test_Private_Key_4321';
  const encrypted = await encryptSecretValue(secret, testKey);
  assert.equal(isEncryptedSecret(encrypted), true);
  assert.equal(encrypted.includes(secret), false);

  const decrypted = await decryptSecretValue(encrypted, testKey);
  assert.equal(decrypted, secret);

  // Legacy plaintext compatibility
  const legacyPlain = await decryptSecretValue('legacy_plaintext_key', testKey);
  assert.equal(legacyPlain, 'legacy_plaintext_key');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'realm-enc-'));
  const vaultPath = path.join(tmpDir, 'provider-secrets.json');
  try {
    await setPersonalGeminiApiKey({
      ownerKey: 'usr_enc_owner_01',
      apiKey: secret,
      customFilePath: vaultPath,
    });
    const rawDisk = await fs.readFile(vaultPath, 'utf8');
    assert.equal(rawDisk.includes(secret), false);
    assert.equal(rawDisk.includes('enc:v1:'), true);

    const status = await getPersonalGeminiCredentialStatus('usr_enc_owner_01', vaultPath);
    assert.equal(status.configured, true);
    assert.equal(status.maskedKey, '••••4321');

    const resolved = await resolvePersonalGeminiApiKey('usr_enc_owner_01', vaultPath);
    assert.equal(resolved.apiKey, secret);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('sanitizeWorkspaceForClient strips YouTube refresh tokens and connector apiTokens', () => {
  const ws = {
    mode: 'live',
    integrations: [
      {
        id: 'instagram_direct',
        apiToken: 'EAAB_secret_token_8899',
      },
    ],
    youtubeConnections: [
      {
        id: 'yt_1',
        channelId: 'UC123',
        channelTitle: 'REALM Channel',
        authMode: 'hybrid_popup',
        status: 'connected',
        scopes: ['https://www.googleapis.com/auth/youtube.readonly'],
        uploadScopeGranted: false,
        lastCheckedAt: null,
        connectedAt: new Date().toISOString(),
        encryptedRefreshToken: 'enc:v1:abcdef',
      },
    ],
  } as unknown as WorkspaceState;

  const clientSafe = sanitizeWorkspaceForClient(ws);
  assert.equal(clientSafe.integrations[0].apiToken, '');
  assert.equal(clientSafe.integrations[0].hasApiToken, true);
  assert.equal(clientSafe.integrations[0].maskedApiToken, '••••8899');
  assert.equal(clientSafe.youtubeConnections?.[0].encryptedRefreshToken, undefined);
});

test('sha256BufferHex deduplication hash is deterministic', () => {
  const h1 = sha256BufferHex(Buffer.from('realm-asset-payload'));
  const h2 = sha256BufferHex(Buffer.from('realm-asset-payload'));
  const h3 = sha256BufferHex(Buffer.from('different-payload'));
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(h1.length, 64);
});

test('renderDocumentaryVideoFFmpeg composites real looping MP4 presenter clip in PiP (C05)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'realm-pip-'));
  const bgClip = path.join(tmpDir, 'bg.mp4');
  const presenterClip = path.join(tmpDir, 'presenter.mp4');
  const outMp4 = path.join(tmpDir, 'out.mp4');
  const outThumb = path.join(tmpDir, 'thumb.jpg');

  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=#1e2b38:s=720x1280:r=30:d=2.2', '-pix_fmt', 'yuv420p', bgClip],
      { timeout: 15000 }
    );
    await execFileAsync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=1.5:size=320x320:rate=30', '-pix_fmt', 'yuv420p', presenterClip],
      { timeout: 15000 }
    );

    const scenes: DocumentaryScenePlan[] = [
      {
        sceneId: 's1',
        sceneIndex: 0,
        narrationText: 'Testing real presenter video clip overlay in REALM studio.',
        startSec: 0,
        endSec: 4.0,
        estimatedDurationSec: 4.0,
        mainSubject: 'Studio Presenter',
        searchKeywords: ['studio'],
        alternativeKeywords: [],
        preferredCategory: 'Tech',
        visualRequirement: 'Presenter callout',
        recommendedClipDurationSec: 4,
        transitionType: 'cut',
        includeAvatar: true,
        avatarRole: 'intro',
        selectedClip: null,
        alternativeCandidates: [],
        usedFallback: false,
      },
    ];

    const res = await renderDocumentaryVideoFFmpeg({
      scenes,
      clipDiskPaths: [bgClip],
      portraitDiskPath: presenterClip,
      presenterIsVideo: true,
      aspectRatio: '9:16',
      subtitlesEnabled: true,
      musicMood: 'minimal_acoustic',
      aiDisclosureWatermark: false,
      outputVideoPath: outMp4,
      outputThumbPath: outThumb,
    });

    assert.equal(res.quality.passed, true);
    assert.equal(res.quality.hasVideoStream, true);
    assert.equal(res.quality.hasAudioStream, true);
    assert.ok(res.durationSec >= 3.5);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
