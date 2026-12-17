# Security Summary

This review covered the backend API server, media and footage adapters, authentication and vault storage, outbound integrations, frontend UI components, and package dependencies.

## Reviewed Files

- `server.ts`
- `server/auth.ts`
- `server/billing.ts`
- `server/documentaryRunner.ts`
- `server/footageProviders.ts`
- `server/networkGuard.ts` (added)
- `server/providerSecrets.ts`
- `server/store.ts`
- `server/visualDirector.ts`
- `src/types.ts`
- `src/lib/api.ts`
- `src/components/IntegrationsAndSettingsViews.tsx`
- `src/components/PublishingView.tsx`
- `src/components/TrendRadarView.tsx`
- `src/components/ContentIntelligenceView.tsx`
- `package.json`

## Issues Resolved

| Severity | Area | Finding | Fix Applied |
| :--- | :--- | :--- | :--- |
| High | Outbound Network Requests (`server.ts`, `server/visualDirector.ts`) | User-editable RSS feed URLs, webhook targets, HTTP node endpoints, third-party video/voice worker URLs, and third-party scene image URLs could reach internal, loopback, or cloud-metadata hosts or follow redirects to internal networks. | Added `server/networkGuard.ts` (`validateSafeOutboundUrl` and `safeOutboundFetch`) blocking non-HTTP(S) schemes, embedded credentials, local hostnames, private/reserved IPv4 & IPv6 ranges, DNS resolution to internal IPs, and unsafe redirects while stripping auth headers on cross-origin hops. Applied across all outbound server `fetch` calls and connector/feed saves. |
| High | Integration Credentials (`server.ts`, `server/providerSecrets.ts`, `server/documentaryRunner.ts`, UI) | Connector API tokens (`integrations[].apiToken`) were returned unmasked in workspace state responses, job polling payloads, and exported JSON files, and the settings export link passed the session identifier in the query string. | Added `sanitizeWorkspaceForClient` to clear raw `apiToken` strings and expose `hasApiToken` and `maskedApiToken` indicators across all HTTP responses and exports, updated `PUT /api/integrations/:id` to preserve stored secrets unless `clearApiToken: true` or a new token is submitted, and replaced the export link with an authenticated download helper (`downloadWorkspaceExport`). |
| Medium | Authentication (`server.ts`, `server/auth.ts`) | Email sign-in and registration routes lacked throttling against repeated brute-force attempts. | Added per-IP and per-email sliding-window throttling (`checkAuthRateLimit`, `recordAuthAttemptFailure`, `clearAuthAttemptBucket`) returning HTTP `429` when attempt thresholds are exceeded. |
| Medium | State Updates & Uploads (`server.ts`, `server/documentaryRunner.ts`) | Several state update routes (`PUT /api/settings`, `/api/twin/personality`, `/api/intelligence/:id`, `/api/publishing/:id`, `/api/library/:id/review`, `/api/benchmarks/:id/rate`) merged unvalidated request bodies, `multer` accepted static-served SVG/HTML uploads, render-job polling lacked owner checks, and automation dispatch used a static fallback HMAC secret. | Replaced raw body spreads with strict field allowlists and enum/range checks (preventing spend tampering), added media MIME/extension filtering blocking SVG/HTML/script uploads, enforced caller ownership on `/api/studio/render-jobs/:jobId`, and replaced the static webhook fallback string with a per-process random 256-bit key. |
| Medium | Client External Links (`src/lib/api.ts`, `TrendRadarView.tsx`, `ContentIntelligenceView.tsx`) | External source links could render `javascript:` or `data:` URLs if supplied manually or by an untrusted feed. | Added `safeExternalHref` permitting only `http:` and `https:` URLs in `TrendRadarView` and `ContentIntelligenceView` plus server-side validation on manual trend import. |
| Low | Dependencies (`package.json`, `bun.lock`) | `fast-xml-parser@5.12.0` carried a moderate regular-expression advisory. | Upgraded `fast-xml-parser` to `^5.12.1`; `bun audit` now reports zero vulnerabilities. |

## Safeguards Verified

- **Stock Footage Guard (`server/footageProviders.ts`)**: Confirmed strict HTTPS-only host allowlist, private-IP blocking, manual redirect checks, local cache path sanitization, and FFprobe validation.
- **Password & Session Security (`server/auth.ts`)**: Confirmed per-user salted `scrypt` password hashing, `timingSafeEqual` verification, SHA-256 hashed session tokens in `HttpOnly` cookies, and origin/header CSRF verification on cookie mutations.
- **Subprocess Safety (`server/media.ts`, `server/documentaryRenderer.ts`)**: Confirmed FFmpeg and FFprobe execute via `execFile` / `spawn` with `shell: false` and explicit argument arrays.

---

## PoC Verification

1. **Blocked Internal & Metadata URLs**
   - **Action**: Submitted `POST /api/automation/dispatch` with `targetWebhookUrl: "http://169.254.169.254/latest/meta-data/"` and attempted `PUT /api/integrations/n8n_http_node` with `endpointUrl: "http://127.0.0.1:3000/api/health"`.
   - **Verified Result**: `PUT /api/integrations/n8n_http_node` returned HTTP `400` rejecting loopback endpoints, and `POST /api/automation/dispatch` halted with `status: "failed"` and logged `[Blocked or network error: Blocked private, loopback, or cloud-metadata IP address: 169.254.169.254]`, making zero network requests. Automated unit tests in `tests/securityAudit.test.ts` additionally verified blocking of DNS rebinding and 302 redirects into `169.254.169.254`.

2. **Connector Token Masking Across Workspace & Export**
   - **Action**: Saved a test token on an external connector via `PUT /api/integrations/elevenlabs_webhook`, then inspected `GET /api/workspace` and `GET /api/settings/export`.
   - **Verified Result**: Both endpoints returned `apiToken: ""`, `hasApiToken: true`, and `maskedApiToken: "••••..."` instead of the raw credential, while server-side reads (`readWorkspace`) preserved the secret for authorized server-only dispatch.

3. **Sign-In Rate Limiting**
   - **Action**: Sent repeated failed login requests via `POST /api/auth/login` for the same test account bucket and verified `checkAuthRateLimit` behavior in `tests/securityAudit.test.ts`.
   - **Verified Result**: After reaching the configured failure limit, subsequent requests returned HTTP `429` (`Too many sign-in attempts`), and `clearAuthAttemptBucket` restored access once valid credentials succeeded.

4. **Settings Tamper Prevention & Upload Filtering**
   - **Action**: Sent `PUT /api/settings` containing `currentMonthSpendUsd: 0` alongside `monthlyBudgetCapUsd: 25`, and checked SVG/HTML upload rejection in `multer` `fileFilter`.
   - **Verified Result**: `PUT /api/settings` ignored `currentMonthSpendUsd` while updating only allowlisted fields, and blocked non-media or active web file extensions before disk storage.

5. **Safe External Links & Clean Dependency Audit**
   - **Action**: Evaluated `safeExternalHref('javascript:alert(document.cookie)')` in `tests/securityAudit.test.ts` and ran `bun audit`.
   - **Verified Result**: Non-HTTP(S) links resolved to `undefined` (omitted from anchor rendering), all automated unit tests passed, and `bun audit` exited cleanly with `No vulnerabilities found`.
