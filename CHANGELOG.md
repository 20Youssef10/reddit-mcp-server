# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.3] - 2026-12-31

### Security
- Refreshed transitive dependencies in `package-lock.json` to clear the
  scheduled CI failure at `npm audit --audit-level=high`:
  - `ws` 8.23.0 → 8.23.4 (high) — memory-exhaustion and frame-parsing DoS
    advisories (`GHSA-rx28-c24h-x234`, `GHSA-w7p6-25gg-jppr`,
    `GHSA-8862-65x6-997w`, `GHSA-25qv-j4h4-x525`).
  - `minimatch` 11.0.9 → 11.0.31 and `@isaacs/nonrecursive-glob-match`
    1.1.0 → 1.1.14 (moderate) — cache-poisoning, CPU-DoS and memory-retention
    advisories; `brace-expansion` 5.0.13 → 5.1.6.
  - `hono` 4.13.20 → 4.13.28 (low) — AWS Lambda adapter `Host` header path
    confusion (`GHSA-fchq-xxfc-3c5m`).
- `npm audit --audit-level=high` now reports 0 vulnerabilities.

### Fixed
- The scheduled `CI` workflow failed on 2026-12-31 in
  `Verify (…) → Audit dependencies` due to a newly published `ws` advisory;
  the lockfile refresh restores green CI. No source code changed.

## [1.1.2] - 2026-12-02

### Security
- Bumped `cross-spawn` to `^7.1.2` as an explicit runtime dependency, fixing
  [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)
  (command injection on Windows). Verified locally: `npm audit --audit-level=high`
  reports 0 vulnerabilities and cross-spawn 7.1.2 is installed.

### Changed
- Relaxed `engines.node` from `>=22 <23` to `>=22`. CI still pins Node 22 for
  build parity; local verification also ran successfully on Node 24.
- From this release, the package is published via GitHub Actions OIDC trusted
  publishing (`.github/workflows/publish.yml`) with automatic provenance and no
  npm automation token. The trust configuration
  (`2ec438c8-db8c-42c9-afbe-a0d6c606664c`) and the GitHub Environment
  `npm-publish` with required reviewer `20Youssef10` are in place. The earlier
  1.1.0 bootstrap publish was made from the local CLI and has no provenance.
- The `v1.1.1` tag was superseded: CI failed on the critical `cross-spawn 7.0.6`
  advisory, so v1.1.1 was never published. No functionality changed between
  1.1.0 and 1.1.2 — Stage 6 HTTP/OAuth/multi-user and all 598 tests are unchanged;
  see [1.1.0](#110---2026-11-23) for that release's detail.

## [1.1.0] - 2026-11-23

Stage 6 was deferred in the v1.0.0 plan but is **now implemented**. Both transports
ship; stdio remains the default and its transport/protocol surface is unchanged and
fully re-verified (shared modules — F-02 auth, logger and safeguards — did change).
The design was checked against the actually installed SDK in
[docs/stage6-spike.md](docs/stage6-spike.md) (corrected C1/C2/C3 verdicts), and is
described in [docs/architecture.md](docs/architecture.md#stage-6--remote-http-transport-implemented).

Source for this release: [20Youssef10/reddit-mcp-server](https://github.com/20Youssef10/reddit-mcp-server), tag `v1.1.0` (commit `07a82d2`).

### Added
- **Stateless Streamable HTTP transport** (`MCP_TRANSPORT=http`): the SDK's
  `createMcpHandler(factory, { legacy: "stateless", responseMode: "auto" })` plus
  `toNodeHandler` on `node:http`. One `McpServer` is built per request inside a
  request context carrying the verified principal. TLS is terminated at a
  reverse proxy (loopback bind by default), with Host/Forwarded-Host and Origin
  validation, `/healthz` + `/readyz` probes, and graceful drain plus
  `handler.close()` on shutdown.
- **OAuth 2.1 resource server**: SDK `requireBearerAuth` gate backed by an
  in-house `OAuthTokenVerifier` using `jose`. L1 JWTs from **your** OIDC AS (not
  Reddit) are verified for signature (RS256/ES256), `iss`, `aud` (RFC 8707),
  `exp`, `nbf` and `sub`, with ≤60 s clock skew and one-time SSRF-guarded JWKS
  discovery. RFC 9728 Protected Resource Metadata is served at
  `/.well-known/oauth-protected-resource` and `WWW-Authenticate` carries
  `resource_metadata`. Reddit remains the opaque-token upstream (L2); the
  hosted link flow uses state HMAC-bound to the principal id, the exact redirect
  URI, a 5-minute expiry and a single-use nonce — **no PKCE**, which Reddit does
  not document.
- **Multi-user support**: `Principal` is derived only from verified JWT claims
  (`iss|sub`). Per-principal encrypted token store (`FileTokenStore`):
  AES-256-GCM with a fresh 96-bit nonce per write, AAD binding principal id and
  record version, `kid`-based dual-read rotation, atomic `0600` writes in
  `0700` dirs, and best-effort RFC 7009 revocation on unlink. New
  `reddit-mcp-cli migrate-auth --principal <id>` (v1→v2; never auto-binds, add
  `--remove-source` to rename) and `reddit-mcp-cli logout --principal <id>`
  commands, printing only a short `sha256:` digest.
- **Two-tier rate limiting**: shared global bucket (`MCP_GLOBAL_QPM`, ≤ 100) as
  the hard client-ID-wide ceiling plus per-principal fairness buckets
  (`MCP_PER_USER_QPM`). Cache keys, safeguard history, audit records
  (`principalHash` HMAC — never raw PII) and tool availability are now
  principal-scoped; per-principal server instances are cached by a scope
  fingerprint and invalidated on relink.
- HTTP-mode configuration reference added to [.env.example](.env.example);
  deployment steps added to [README.md](README.md#remote--http-deployment-stage-6).

### Fixed
- **F-02 — refresh-token rotation:** `TokenManager.requestToken` now reads a
  rotated `refresh_token` returned on a refresh grant, updates the in-process
  token, and awaits an `onTokenRotated` callback that persists the new value
  (currently to the 0600 auth file via `buildDependencies`) before the fresh
  access token is returned. Previously the rotated token was silently discarded
  and the stored token went stale. The `FileTokenStore.rotate()` API is now wired
  into the HTTP tool-call path via the per-principal provider (entry below).
- Per-principal Reddit refresh-token selection for HTTP principals: tokens are now resolved from the encrypted store via a per-principal TokenManager provider with rotation write-back and fail-closed AUTH_REQUIRED on missing/needsRelink records (stdio path unchanged).
- Fixed a functional bug where the HTTP transport rejected `code`/`state` query parameters on all paths, blocking real browser redirects to `/oauth/callback`; these are now allowed only on the exact callback path and still rejected everywhere else, with all onboarding state validation intact.

### Changed
- **New runtime dependencies:** `@modelcontextprotocol/node` `^2.1.2` (node:http
  adapter) and `jose` `^6.2.18` (JWT verification, promoted from a transitive dev
  dependency). Runtime tree is now five packages (SDK, Zod, pino + these two).
- Test suite is now **598 tests across 46 files** (default suite; live suite
  excluded; was 330 across 22 at v1.0.0). Final coverage including Stage 6:
  **93.43% statements / 94.88% lines / 88.09% branches / 92.84% functions**.
  Both gates pass (≥90% lines, ≥85% branches), and
  `npm run test:coverage -- --coverage.thresholds.lines=90 --coverage.thresholds.branches=85`
  was verified twice with exit 0.

### Documentation
- Added a [documentation index](docs/index.md) reading guide, a
  [FAQ](docs/faq.md) derived from the design documents, and a source-grounded
  [Troubleshooting](docs/troubleshooting.md) guide.
- The README gained a compact table of contents, a "What this is — and what it
  is not" section, an architecture-at-a-glance overview and a Community section
  linking the Contributing, Code of Conduct, Security, Support and Governance
  documents.
- README npx guidance names the scoped package
  `@shinzero/reddit-mcp-server` (npm account `shinzero`) and links the
  [publishing runbook](docs/publishing.md). At the time of 1.1.0 the npx note
  carried an explicit **"once published"** caveat because npm setup was pending;
  the package has since been published (1.1.0 as a local-CLI bootstrap, no
  provenance), and the caveat was removed for 1.1.2. Releases from 1.1.2 use
  GitHub Actions OIDC trusted publishing — no npm automation token or
  `NPM_TOKEN` secret is stored.

### Security & operations close-out (Stage 6)
- **Secret redaction across log surfaces**: pino `REDACTION_PATHS` censor secret fields at the root and at depths 1 and 2, and `redactSecrets()` scrubs the serialized line (including free-form `msg` / `err.message` text). `tests/unit/logger-redaction.test.ts` greps captured stderr for zero occurrences of known secret values rather than only checking a single field. The process-entrypoint fatal path (`main().catch()` in `src/index.ts`) now also passes its final stderr message through `redactSecrets()` with literal env secrets, so redaction is complete on pino paths and that path; the previously tracked residual risk in `docs/architecture.md` is resolved.
- **JWKS / OAuth discovery SSRF guard**: endpoints discovered from the AS are HTTPS-only, carry no credentials, are DNS-checked on every hop (loopback, private, link-local, cloud-metadata, CGNAT and IPv6 special ranges rejected), allow at most two redirects, a ≤64 KiB body and a 3 s deadline, and collapse every rejection into one secret-free `invalid_token` error. A pinned `MCP_OAUTH_JWKS_URL` is trusted configuration and skips discovery. Covered by `tests/unit/ssrf-policy.test.ts`.
- **Three Stage 6 operations runbooks** added and linked from the README: [key rotation](docs/runbooks/stage6-key-rotation.md) (token-store KEK, Reddit client secret, AS signing keys, rollback), [user unlink / principal disconnect](docs/runbooks/stage6-user-unlink.md), and [Reddit outage & rate-limit incident](docs/runbooks/stage6-reddit-outage.md).
- **Stage 6 security regression suite** (`tests/unit/stage6-security.test.ts`): asserts credentials are never accepted from query strings, no token/secret appears in `_meta`, error bodies or captured stderr, two principals cannot cross-read cache/onboarding state/token records, and bearer rejection, host-header injection, oversized bodies, algorithm confusion and replayed state all fail closed.

### Still deferred (not part of Stage 6)
- OS keychain token storage — `REDDIT_TOKEN_STORE=keychain` is declared but not implemented.
- Content Resources and Prompts — only the `reddit://status` resource is registered.
- Client ID Metadata Documents (CIMD); DPoP (SDK roadmap item).
- MRTR `input_required` confirmations (P2-11) — `confirm: z.literal(true)` unchanged.
- Live Reddit credential verification — scope probe and `modconfig` question still pending.

### Still deferred — summary

At 1.1.0 the following remain out of scope: the OS keychain token-storage backend
(`REDDIT_TOKEN_STORE=keychain` is declared but not implemented); content Resources
and Prompts (only `reddit://status` is registered); Client ID Metadata Documents
(CIMD); and DPoP (SDK roadmap item). Two further items are accepted residuals
rather than missing features: DNS-rebinding protection relies on an **operational
mitigation** (pin `MCP_OAUTH_JWKS_URL`; the validated IP is not pinned into the
actual fetch), and `needsRelink` LRU staleness **fails closed** (a cached manager is
not reused with a valid upstream session; Reddit rejects the now-invalid token,
with no fallback to the shared/env token). See the residual-risks section of
[docs/architecture.md](docs/architecture.md#residual-risks-stage-6-security-review)
for details.

## [1.0.0] — 2026-11-22

Initial release: the complete local (stdio) MCP server implementing the
research & planning report (`docs/research-and-plan.md`), Stages 0–5.

### Added
- MCP server on `@modelcontextprotocol/server` 2.4.0 serving both the
  2026-07-28 protocol era (stateless requests, `server/discover`,
  `ttlMs`/`cacheScope` on cacheable results, `resultType`) and 2025-era
  clients, over stdio.
- 39 tools across four gated domains: 14 read, 7 write, 5 interactions,
  13 moderation — all with Zod input schemas, `outputSchema`-validated
  `structuredContent`, text digests, and annotations.
- Feature gates (`REDDIT_ENABLE_WRITE/_INTERACTIONS/_MESSAGES/_MOD`, all
  default off) with gate + auth + OAuth-scope filtering of `tools/list`,
  tool profiles (minimal/standard/full), deterministic ordering.
- OAuth2 token lifecycle: app-only tokens for public reads, authorisation-code
  `login` CLI storing a `0600` refresh token, single-flight proactive refresh
  (T-5 min), transparent 401 retry, legacy script-app password grant
  (discouraged).
- Rate limiting: 60 QPM token bucket (validated ≤ 100), adaptive to
  `X-Ratelimit-*`, `Retry-After` honoured, jittered backoff (max 3 attempts),
  circuit breaker.
- Safety: per-hour write caps (5/30/10) and 15 s spacing; `confirm: true`
  required on vote/send-message/delete/ban; destructive annotations; NSFW
  ask/never/always policy; JSONL audit log for every mutation; pino logging
  to stderr with redaction; untrusted-content framing on all content tools.
- LLM-optimised outputs: listing/comment budgets, `[truncated]` markers,
  omission notes, opaque pagination cursors, 32 KB structured-output budget.
- `doctor`, `logout`, and `scopes` CLI commands; `login` scope computation
  from gates. `scopes` probes `GET /api/v1/scopes` with the user token and
  prints a stable, secret-free enumeration (the pending live scope probe).
- Test suite: 330 tests across 22 files at release (now **598 across 46** with
  Stage 6 — see [1.1.0](#110---2026-11-23)),
  with release-baseline coverage of 94.82% statement / 96.47% line / 85.92%
  branch (current figures, including Stage 6, are in 1.1.0); official MCP
  Inspector conformance verified (tools/list modern era + representative
  tools/call).

### Internal cleanup (Wave 3a)
- Removed `src/http.ts` / `startHttpServer()` — dead Stage 6 throw-only stub
  (at that point G0 deferred Stage 6 and `MCP_TRANSPORT=http` failed fast in
  `src/index.ts`). Historical note: `src/http.ts` was later reintroduced with
  the real Stage 6 implementation (see
  [1.1.0](#110---2026-11-23)).
- Promoted `describeBudgets()` to live use: `doctor` now prints the active
  listing/comment/body/output budgets.
- Removed `formatUnixTime()` from `src/util/text.ts` — no remaining callers.
- Removed the unused `_tokenManager2` parameter from `doctor`.

### Live suite (Wave 3a)
- Expanded the opt-in live suite from a single smoke file to **13 tests** across
  read, write (submit/edit/delete), interactions, moderation and messages. New
  opt-ins: `REDDIT_LIVE_MOD`, `REDDIT_LIVE_MESSAGE_RECIPIENT` and
  `REDDIT_LIVE_READ_SUBREDDIT` (default `announcements`); each gated suite
  registers as skipped until explicitly configured (see `.env.example`).

### Known limitations
- The Reddit public Data API is being retired (unregistered apps from
  2027-01-12; all access ends March 2027). The `RedditDataPort` seam exists
  precisely so the data source can be replaced.
- Stage 6 (remote Streamable HTTP + OAuth 2.1) was out of scope for the original
  v1.0.0 release; it has since been implemented and is tracked in
  [1.1.0](#110---2026-11-23)
  above (`MCP_TRANSPORT=http` now boots the HTTP server after full config validation).
- Comment threads do not paginate (`/api/morechildren` is a follow-up);
  modmail lists return a single recent page.
- Fixtures are hand-authored from the canonical API shapes (no credentials
  were available for recording); the opt-in live suite validates against the
  real API.

### Documentation & operations
- Tool→scope mapping recorded in [docs/scope-matrix.md](docs/scope-matrix.md).
  Every cell is tagged `source-only` (derived from each tool's declared
  `requiredScopes`); no live verification has been performed.
- [Token revocation & credential rotation runbook](docs/runbooks/token-revocation.md)
  added, covering routine rotation and suspected compromise.

### Live verification gaps
No live Reddit credentials were available during implementation, so the
following remain open and are tracked here rather than claimed as verified:

- The tool→scope matrix in [docs/scope-matrix.md](docs/scope-matrix.md) is
  `source-only`; the `modconfig` question (needed by
  `reddit_mod_set_post_moderation` for NSFW/spoiler state) is derived from tool
  specs, not confirmed against Reddit.
- A live scope probe is pending. With real credentials, run:
  `npm run build && node dist/cli.js scopes` (see the runbook and scope matrix
  for interpretation). Compare the output against the matrix and upgrade cell
  tags from `source-only` to `verified` with the probe date.
