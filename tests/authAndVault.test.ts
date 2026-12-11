import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type express from 'express';
import {
  authenticateEmailAccount,
  issueAuthSessionToken,
  registerEmailAccount,
  resolveAuthenticatedAccount,
  revokeAuthSessionToken,
  verifyCookieMutationCsrf,
} from '../server/auth.ts';
import {
  consumeFreeGeminiQuota,
  evaluatePaidVeoAccess,
} from '../server/billing.ts';
import {
  getPersonalGeminiCredentialStatus,
  resolvePersonalGeminiApiKey,
  setPersonalGeminiApiKey,
} from '../server/providerSecrets.ts';

test('email registration, password validation, duplicate rejection, and authentication', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-auth-'));
  const usersFilePath = path.join(tmpDir, 'users.json');

  try {
    await assert.rejects(
      () =>
        registerEmailAccount({
          email: 'bad-email',
          password: 'Password123',
          usersFilePath,
        }),
      /valid email/i
    );

    await assert.rejects(
      () =>
        registerEmailAccount({
          email: 'creator@example.com',
          password: 'short',
          usersFilePath,
        }),
      /between 8 and 128/i
    );

    const created = await registerEmailAccount({
      email: 'Creator@Example.com ',
      password: 'StrongPassword!99',
      displayName: 'Ananya Studio',
      usersFilePath,
    });

    assert.equal(created.email, 'creator@example.com');
    assert.equal(created.displayName, 'Ananya Studio');
    assert.match(created.id, /^usr_[a-f0-9]{16}$/);
    assert.equal('passwordHash' in (created as any), false);

    await assert.rejects(
      () =>
        registerEmailAccount({
          email: 'creator@example.com',
          password: 'AnotherStrongPassword!99',
          usersFilePath,
        }),
      (err: any) => err?.status === 409
    );

    await assert.rejects(
      () =>
        authenticateEmailAccount({
          email: 'creator@example.com',
          password: 'WrongPassword!11',
          usersFilePath,
        }),
      (err: any) => err?.status === 401
    );

    const authed = await authenticateEmailAccount({
      email: 'CREATOR@example.com',
      password: 'StrongPassword!99',
      usersFilePath,
    });
    assert.equal(authed.id, created.id);
    assert.equal(authed.email, 'creator@example.com');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('auth session tokens authenticate via Bearer and HttpOnly cookie, and revoke cleanly', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-sess-'));
  const usersFilePath = path.join(tmpDir, 'users.json');
  const sessionsFilePath = path.join(tmpDir, 'sessions.json');

  try {
    const user = await registerEmailAccount({
      email: 'session@example.com',
      password: 'SessionPassword!88',
      usersFilePath,
    });
    const { token } = await issueAuthSessionToken(user.id, sessionsFilePath);
    assert.ok(token.length >= 32);

    const bearerReq = {
      headers: { authorization: `Bearer ${token}` },
    } as unknown as express.Request;
    const fromBearer = await resolveAuthenticatedAccount(bearerReq, {
      usersFilePath,
      sessionsFilePath,
    });
    assert.equal(fromBearer?.id, user.id);

    const cookieReq = {
      headers: { cookie: `foo=bar; tf_auth_session=${encodeURIComponent(token)}` },
    } as unknown as express.Request;
    const fromCookie = await resolveAuthenticatedAccount(cookieReq, {
      usersFilePath,
      sessionsFilePath,
    });
    assert.equal(fromCookie?.id, user.id);

    await revokeAuthSessionToken(token, sessionsFilePath);

    const afterRevoke = await resolveAuthenticatedAccount(bearerReq, {
      usersFilePath,
      sessionsFilePath,
    });
    assert.equal(afterRevoke, null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('verifyCookieMutationCsrf blocks cross-site cookie mutations without SPA headers', () => {
  const blockedCrossSite = {
    method: 'POST',
    headers: {
      cookie: 'tf_auth_session=abc123',
      origin: 'https://evil.example',
      host: 'studio.example',
    },
  } as unknown as express.Request;
  assert.equal(verifyCookieMutationCsrf(blockedCrossSite), false);

  const allowedCustomHeader = {
    method: 'POST',
    headers: {
      cookie: 'tf_auth_session=abc123',
      'x-workspace-mode': 'live',
      origin: 'https://evil.example',
      host: 'studio.example',
    },
  } as unknown as express.Request;
  assert.equal(verifyCookieMutationCsrf(allowedCustomHeader), true);

  const allowedSameOrigin = {
    method: 'DELETE',
    headers: {
      cookie: 'tf_auth_session=abc123',
      origin: 'https://studio.example',
      host: 'studio.example',
    },
  } as unknown as express.Request;
  assert.equal(verifyCookieMutationCsrf(allowedSameOrigin), true);

  const allowedGetWithCookie = {
    method: 'GET',
    headers: {
      cookie: 'tf_auth_session=abc123',
      origin: 'https://evil.example',
      host: 'studio.example',
    },
  } as unknown as express.Request;
  assert.equal(verifyCookieMutationCsrf(allowedGetWithCookie), true);
});

test('personal Gemini Vault keys are strictly isolated per account and never echoed raw', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-vault-'));
  const vaultPath = path.join(tmpDir, 'provider-secrets.json');

  try {
    const statusA = await setPersonalGeminiApiKey({
      ownerKey: 'usr_account_alpha_11',
      apiKey: 'AIzaSyTestPersonalKeyAlpha_9876',
      customFilePath: vaultPath,
    });
    assert.equal(statusA.configured, true);
    assert.equal(statusA.maskedKey, '••••9876');
    assert.equal(JSON.stringify(statusA).includes('AIzaSyTestPersonalKeyAlpha_9876'), false);

    const resolvedA = await resolvePersonalGeminiApiKey('usr_account_alpha_11', vaultPath);
    assert.equal(resolvedA.isPersonalByo, true);
    assert.equal(resolvedA.apiKey, 'AIzaSyTestPersonalKeyAlpha_9876');

    const resolvedB = await resolvePersonalGeminiApiKey('usr_account_beta_22', vaultPath);
    assert.equal(resolvedB.isPersonalByo, false);
    assert.equal(resolvedB.apiKey, null);

    const statusB = await getPersonalGeminiCredentialStatus('usr_account_beta_22', vaultPath);
    assert.equal(statusB.configured, false);
    assert.equal(statusB.maskedKey, '');

    const resolvedGuest = await resolvePersonalGeminiApiKey(null, vaultPath);
    assert.equal(resolvedGuest.isPersonalByo, false);
    assert.equal(resolvedGuest.apiKey, null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('zero-bill gate allows user BYO Gemini Veo while blocking developer-paid Veo', async () => {
  const prevFlag = process.env.ALLOW_PAID_GEMINI_VEO;
  const prevOwner = process.env.OWNER_UNLOCK_TOKEN;
  delete process.env.ALLOW_PAID_GEMINI_VEO;
  delete process.env.OWNER_UNLOCK_TOKEN;

  try {
    const mockReq = {
      ip: '127.0.0.1',
      headers: {},
    } as unknown as express.Request;

    const blocked = await evaluatePaidVeoAccess({
      req: mockReq,
      hasPersonalGeminiKey: false,
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.billedTo, 'blocked');

    const byoAllowed = await evaluatePaidVeoAccess({
      req: mockReq,
      hasPersonalGeminiKey: true,
    });
    assert.equal(byoAllowed.allowed, true);
    assert.equal(byoAllowed.billedTo, 'user_byo_gemini');

    const quotaBypass = await consumeFreeGeminiQuota(mockReq, 'usr_account_alpha_11', 999, true);
    assert.equal(quotaBypass.ok, true);
  } finally {
    if (prevFlag !== undefined) process.env.ALLOW_PAID_GEMINI_VEO = prevFlag;
    if (prevOwner !== undefined) process.env.OWNER_UNLOCK_TOKEN = prevOwner;
  }
});
