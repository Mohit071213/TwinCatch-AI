import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkAuthRateLimit,
  clearAuthAttemptBucket,
  recordAuthAttemptFailure,
} from '../server/auth.ts';
import { safeOutboundFetch, validateSafeOutboundUrl } from '../server/networkGuard.ts';
import { sanitizeWorkspaceForClient } from '../server/providerSecrets.ts';
import { safeExternalHref } from '../src/lib/api.ts';
import type { WorkspaceState } from '../src/types.ts';

test('outbound URL guard blocks localhost, private IPs, metadata IPs, non-http schemes, and DNS rebinding', async () => {
  const blockedUrls = [
    'http://127.0.0.1:3000/api/health',
    'http://localhost/admin',
    'http://sub.localhost:8080/hook',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/internal',
    'http://172.16.4.12/service',
    'http://192.168.1.10/api',
    'http://[::1]:3000/',
    'http://[fe80::1]/meta',
    'http://metadata.google.internal/computeMetadata/v1/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:secret@example.com/webhook',
  ];

  for (const url of blockedUrls) {
    await assert.rejects(
      () =>
        validateSafeOutboundUrl(url, {
          skipDnsCheck: false,
          dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        }),
      /blocked|unsupported|invalid|credentials/i,
      `Expected ${url} to be blocked`
    );
  }

  // DNS resolution returning a private IP must be blocked even if hostname looks public
  await assert.rejects(
    () =>
      validateSafeOutboundUrl('https://rebind.example.com/hook', {
        dnsLookupFn: async () => [{ address: '127.0.0.1' }],
      }),
    /blocked private/i
  );

  // Legitimate public HTTPS endpoint passes
  const safeUrl = await validateSafeOutboundUrl('https://hooks.example.com/v1/trigger', {
    dnsLookupFn: async () => [{ address: '93.184.216.34' }],
  });
  assert.equal(safeUrl.hostname, 'hooks.example.com');
});

test('safeOutboundFetch blocks redirects to private IPs and strips auth headers on cross-origin hops', async () => {
  // Redirect to cloud metadata must be rejected
  await assert.rejects(
    () =>
      safeOutboundFetch(
        'https://public.example.com/redirect-internal',
        { method: 'GET' },
        {
          dnsLookupFn: async () => [{ address: '93.184.216.34' }],
          fetchFn: async () =>
            new Response(null, {
              status: 302,
              headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
            }),
        }
      ),
    /blocked/i
  );

  // Cross-origin redirect to a safe public host strips sensitive auth headers
  const capturedHeaders: Headers[] = [];
  const resp = await safeOutboundFetch(
    'https://origin-a.example.com/start',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer super-secret-token',
        'xi-api-key': 'secret-xi-key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hello: 'world' }),
    },
    {
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      fetchFn: async (input, init) => {
        capturedHeaders.push(new Headers(init?.headers));
        if (input.includes('origin-a.example.com')) {
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://cdn-b.example.com/final' },
          });
        }
        return new Response('ok', { status: 200 });
      },
    }
  );

  assert.equal(resp.status, 200);
  assert.equal(capturedHeaders.length, 2);
  assert.equal(capturedHeaders[0].get('authorization'), 'Bearer super-secret-token');
  assert.equal(capturedHeaders[1].get('authorization'), null);
  assert.equal(capturedHeaders[1].get('xi-api-key'), null);
});

test('workspace sanitizer masks integration API tokens without mutating server memory', () => {
  const serverState = {
    mode: 'live',
    integrations: [
      {
        id: 'elevenlabs_webhook',
        name: 'ElevenLabs',
        category: 'Voice Engine',
        tier: 'premium',
        description: 'Voice',
        configured: true,
        endpointUrl: 'https://api.elevenlabs.io/v1/text-to-speech/voice',
        status: 'connected',
        capabilities: [],
        supportsVoiceCloning: true,
        lastCheckedAt: null,
        notes: '',
        apiToken: 'sk_live_very_secret_9876',
      },
    ],
  } as unknown as WorkspaceState;

  const clientSafe = sanitizeWorkspaceForClient(serverState);
  assert.equal(clientSafe.integrations[0].apiToken, '');
  assert.equal(clientSafe.integrations[0].hasApiToken, true);
  assert.equal(clientSafe.integrations[0].maskedApiToken, '••••9876');
  // Original server copy retains token for outbound worker dispatch
  assert.equal(serverState.integrations[0].apiToken, 'sk_live_very_secret_9876');
});

test('auth brute-force rate limiter throttles after max failures and resets on clear', () => {
  const key = `127.0.0.1::rate-limit-test-${Date.now()}@example.com`;
  clearAuthAttemptBucket(key);

  for (let i = 0; i < 5; i++) {
    const check = checkAuthRateLimit(key, { maxAttempts: 5, nowMs: 1_000_000 });
    assert.equal(check.allowed, true);
    recordAuthAttemptFailure(key, { nowMs: 1_000_000 });
  }

  const blocked = checkAuthRateLimit(key, { maxAttempts: 5, nowMs: 1_000_100 });
  assert.equal(blocked.allowed, false);
  assert.ok((blocked.retryAfterSec || 0) > 0);

  clearAuthAttemptBucket(key);
  const afterClear = checkAuthRateLimit(key, { maxAttempts: 5, nowMs: 1_000_200 });
  assert.equal(afterClear.allowed, true);
});

test('safeExternalHref allows only http and https URLs', () => {
  assert.equal(safeExternalHref('https://example.com/news?a=1'), 'https://example.com/news?a=1');
  assert.equal(safeExternalHref('http://example.org/post'), 'http://example.org/post');
  assert.equal(safeExternalHref('javascript:alert(document.cookie)'), undefined);
  assert.equal(safeExternalHref('data:text/html,<script>alert(1)</script>'), undefined);
  assert.equal(safeExternalHref('vbscript:msgbox(1)'), undefined);
  assert.equal(safeExternalHref('not-a-url'), undefined);
});
