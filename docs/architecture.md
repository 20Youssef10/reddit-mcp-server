# Architecture

This document describes the **implemented** architecture of `reddit-mcp-server` v1.1.0 and records the design decisions and deviations made during implementation. The authoritative requirements source is [research-and-plan.md](research-and-plan.md); this file reflects what was actually built. Both transports are implemented: local stdio (the default) and the Stage 6 stateless Streamable HTTP / OAuth 2.1 resource server, documented in [Stage 6](#stage-6--remote-http-transport-implemented) below and verified against the installed SDK in [stage6-spike.md](stage6-spike.md).

## Layered view

```
MCP host (Claude Desktop / Claude Code / any MCP client)
  │  JSON-RPC 2.0 over stdio — 2026-07-28 era (stateless, server/discover)
  ▼
serveStdio(factory, { legacy: "serve" })          ← @modelcontextprotocol/server/stdio
  │  era classification per connection opening (modern envelope vs initialize)
  ▼
McpServer (per connection, from a shared factory)
  │  supportedProtocolVersions: ["2026-07-28", ...2025-era versions]
  │  cacheHints: tools/list + server/discover → ttlMs 30000, cacheScope private
  ├── reddit://status resource (secret-free availability snapshot, 5s private) ← src/resources/*
  ▼
Tool registry (39 ToolSpecs)                     ← src/tools/*
  │  profile + gate + auth + scope filtering; deterministic ordering
  │  runtime wrapper: gate re-check → safeguard → handler → outputSchema.parse
  │                   → ONE envelope seam → audit; errors → taxonomy _meta
  ▼
Services                                         ← src/services/*
  │  budgets (§8.3), NSFW policy, write safeguards, response cache, audit
  ▼
RedditDataPort (interface)                       ← src/reddit/port.ts
  ▼
RedditApiAdapter                                 ← src/reddit/adapter.ts
  │  endpoint mapping + wire→domain mappers (the only Reddit-aware layer)
  ▼
RestClient                                       ← src/reddit/rest-client.ts
  │  Bearer auth, 401-refresh-retry, 429/5xx backoff (max 3), 10s timeout,
  │  HTML-outage guard, X-Ratelimit feedback
  ├── TokenManager (app-only / user tokens, single-flight, T-5min refresh) ← src/reddit/auth.ts
  ├── RateLimiter (token bucket + circuit breaker)  ← src/reddit/rate-limit.ts
  └── ResponseCache (per-class TTL, auth-scoped keys) ← src/services/cache.ts
  ▼
oauth.reddit.com / www.reddit.com/api/v1 (hard-coded, §11.1 anti-spoofing)
```

## The port/adapter seam (plan §10.2)

Every tool and service depends on `RedditDataPort`, a narrow domain-typed interface (listings, thread fetch, search, user data, mutations, moderation actions) — never on REST details. `RedditApiAdapter` is the sole implementer. When the public Data API ends (March 2027), a replacement source (Devvit-based companion bridge, approved commercial access, or an export-based reader) implements the same interface without touching tools, safeguards, or output contracts. All endpoint knowledge lives in exactly one file (`adapter.ts`), and the auth endpoints are constants (not configurable through the environment) per the plan's anti-spoofing control (§11.1).

## Key design decisions

### Protocol era serving
The server advertises `["2026-07-28", ...SUPPORTED_PROTOCOL_VERSIONS]` and is served through the SDK's `serveStdio`. The connection opening classifies the era: a modern client (per-request `_meta` envelope claiming 2026-07-28) is served by the 2026-era codec — `server/discover` capability advertisement, `ttlMs`/`cacheScope` on cacheable results, `resultType` discrimination — while a 2025-era client gets the classic `initialize` handshake against the same tool registry. **Both eras were verified over real stdio** (the built binary and the official MCP Inspector v2.16.0 with `--protocol-era modern`).

### Tool surface governance (plan §10.7)
`tools/list` order is deterministic: read → write → interactions → moderation, alphabetical within a domain. A tool is exposed only when (1) its profile tier is enabled, (2) its gate is on, (3) user auth exists if it needs it, and (4) its OAuth scopes were granted at login (scope information is recorded in the auth file; when a token comes from the environment, scope filtering falls back to gates+auth only). The registry re-checks gate/auth at call time (defence in depth against stale client listings).

### Safety wrapper
The registration wrapper wraps every handler:
1. gate + auth re-check (clear error results, never exceptions)
2. safeguard caps/spacing check (content-creating tools only)
3. input Zod parse (the SDK also validates; double validation is cheap and keeps handlers honest)
4. handler execution
5. **output-schema fidelity (P1-7)**: the handler's `data` is parsed against the *same* (budget-extended) schema advertised in `tools/list` **before** `structuredContent` is emitted. Contract drift becomes a clean `isError: true` result with `reddit.error.code = "VALIDATION"` ("contract drift") and **no** `structuredContent` — never invalid wire content and never a handler value in the client-visible message (details go to server logs only).
6. success → `structuredContent` + text digest + `resultType: "complete"`; mutation → audit JSONL append
7. typed errors → `isError` results via the §10.6 taxonomy; unknown errors → generic message (details only in server logs — never to the client)

**Single envelope seam (P1-7).** `makeToolEnvelope()` in `src/tools/define.ts` is the only place in the tool layer that constructs `{ content, structuredContent, resultType, _meta }` — success, error and contract-drift results all go through it. This is the one seam to change when the SDK redesigns `content`/`structuredContent`; a unit test grep-verifies that the envelope literal occurs exactly once.

### SEP-2549 cache hints (P1-8) — SDK limitation, `_meta` equivalent
SDK 2.4.0 emits `ttlMs`/`cacheScope` on the wire only for the **closed set of cacheable verbs**: `tools/list`, `prompts/list`, `resources/list`, `resources/templates/list`, `resources/read`, `server/discover` (`CACHEABLE_RESULT_METHODS` in `@modelcontextprotocol/server/dist/mcp-*.d.mts`). **`tools/call` is NOT cacheable**, so no per-result wire cache fields can be attached without hand-rolling the transport — which we explicitly do not do. Verified empirically against the SDK: modern `server/discover`/`tools/list` results carry `ttlMs: 30000, cacheScope: "private"`; `tools/call` results carry neither, even if the handler supplies them.

Therefore:
- Server-level hints for `tools/list` and `server/discover` remain real wire fields; the `reddit://status` resource uses a real `cacheHint` on `resources/read` (5 s, private).
- Per-result `cacheable` classes on `ToolSpec` (public subreddit/post/user reads 30 s, user lookups 60 s, inbox/modmail/subscriptions and other user-scoped reads 5 s, **mutations no-store**) are carried in `_meta["reddit.cache"]` on successful `tools/call` results. `_meta` survives both eras unchanged (verified: the error taxonomy already uses the same channel). `cacheScope` is always `"private"` — never a shared cache for per-user data. Mutations **omit** the hint entirely: absence means no-store. A conformance test asserts a read carries the hint and a mutation does not.

### Standardized budget metadata (P1-10)
`views.ts` owns one optional output fragment — `OutputBudgetSchema` = `{ truncated?, omittedCount?, reason?: "byte"|"count"|"nsfw"|"depth", applied? }` — and its spreadable `outputBudgetFields`. The registry adds any missing fields to every advertised output schema; budgeted handlers build the value with `outputBudget()` and render the **single canonical text line** with `renderBudgetLine()` from that same value. `nextCursor` and `truncated` are emitted together when a page is cut. No per-tool prose variants remain.

### Untrusted-content markers (P2-13)
`_meta["reddit.untrusted"] = { contentFields: [...] }` is attached to every successful tool result with an output schema. The paths are derived from the output schema itself (`untrustedFieldsFromSchema`: title/selftext/body/subject/text/description/note/details/targetTitle/excerpt/...), so a client reading only `structuredContent` can still mark human-authored values as data. The existing text-digest framing (`frameUntrusted()`) is unchanged; the red-team fixture (a malicious title) is still quoted as data.

### Status resource (P2-12)
`reddit://status` returns a JSON snapshot built from `availabilitySnapshot()` — the same structured source that generates the server `instructions` string — plus effective budgets and `APP_VERSION`. It makes **no** Reddit call and contains no secrets: granted scopes are reported only as a count (`null` when scope info is unknown), never as values. Registered in `src/server.ts` next to the tools.

### MRTR / input_required decision (P2-11): DEFER
**Decision:** keep `confirm: z.literal(true)` on the four high-impact tools (`reddit_vote`, `reddit_send_message`, `reddit_delete_content`, `reddit_mod_ban_user`); do not pilot `resultType: "input_required"` confirmations.

**Evidence.** SDK 2.4.0 *does* implement MRTR: `ToolCallback` may return `InputRequiredResult` built with `inputRequired()`, `McpServerOptions.inputRequired` provides a legacy shim (`legacyShim` default true, `maxRounds` 8, human-paced `roundTimeoutMs` 600 s), and the 2.4.0 `Client` has an `inputRequired.autoFulfill` driver for 2026-era connections. However:
1. No clear evidence exists in this environment that the MCP Inspector renders an embedded typed `inputRequests` prompt and drives a confirmation round-trip — `npm run inspect` only exercises `tools/list`. Client-UI support, not the wire protocol, is the blocker.
2. On 2025-era connections the SDK shim fulfils an `input_required` by **re-entering the same handler** server-side after a client response. Our mutations are non-idempotent and protected by one-shot cap/spacing, audit and cache-invalidation state; handler re-entry is not safe for them without a redirection-safe redesign.
3. `z.literal(true)` confirm fields work identically in both eras and are already covered by tests, so a pilot would add risk without a demonstrated client benefit.

Revisit when Inspector/client confirmation support is demonstrated and the mutation handlers are made re-entrancy-safe (plus a signed `requestState.verify` hook, which the SDK explicitly does not apply by default).

### Safeguard scope (documented interpretation)
Caps and 15 s spacing apply to content-creating mutations (posts, comments, edits, messages — FR-14's named categories). Deletes, reports and mark-read are audit-logged and rate-limited but not capped (they reduce content or are non-spammable); interactions and moderation actions are covered by the rate limiter, gates, confirmations and audit (bulk mod triage with 15 s spacing would be counterproductive; this is a conscious, documented deviation recorded in the implementation report).

### Testing strategy (plan §15)
- **Fixture replay**: Reddit's wire shapes are reproduced by fixture builders (`tests/fixtures/reddit.ts`) and served through an injected `fetch` implementation (`tests/fixtures/mock-http.ts`). *Deviation from the plan's "MSW or nock":* nock cannot intercept Node's native (undici) `fetch`, and MSW would add a dependency for what a route table provides; the adapter takes `fetchImpl` by design, giving full determinism (headers, Retry-After, HTML outage bodies) with zero extra packages. Recorded in the implementation report.
- **Protocol tests**: the real `serveStdio` path over in-memory transports, in both eras, asserting wire-visible behaviours (resultType, gating, error taxonomy, AC-2/AC-3/AC-6).
- **E2E**: spawns the built `dist/index.js` via the SDK's `StdioClientTransport` — the exact way MCP hosts run it.
- **Live suite** (`tests/live/`): opt-in (`REDDIT_LIVE_TESTS=1`), never fakes a pass; skips with an explicit reason when credentials are absent.
- **Coverage**: `src/index.ts` is excluded from in-process coverage — it is the process entrypoint exercised behaviourally by the spawned e2e suite, which in-process coverage cannot observe. `src/cli.ts` (`tests/unit/cli.test.ts`, `tests/unit/cli-store.test.ts`) and the Stage 6 surface — `src/http.ts`, `src/auth/**`, `src/store/**` — are covered in-process (`tests/protocol/http-transport.test.ts`, `tests/protocol/oauth-protocol.test.ts`, `tests/protocol/multi-principal.test.ts`, `tests/unit/auth-*.test.ts`, `tests/unit/token-store.test.ts`, `tests/unit/principal.test.ts`, `tests/unit/rate-limit.test.ts`).
- **Conformance** (`tests/protocol/conformance.test.ts`): asserts cache fields on `server/discover` and `tools/list` in the modern era, their *absence* in the legacy era, metadata-only per-result hints on `tools/call`, the canonical budget line, untrusted markers, and the status resource.

## Compatibility matrix (P3-15)

Dual-era support is a feature, not debt: the same registry is served to both protocol eras. Verified behaviour:

| Feature | Modern (2026-07-28) | Legacy (2025-era `initialize`) |
|---|---|---|
| `resultType: "complete"` discriminator | emitted on results | stripped by the SDK codec; no effect on clients |
| SEP-2549 `ttlMs`/`cacheScope` on `tools/list` + `server/discover` | yes — 30 000 ms, `private` (real wire fields) | absent by SDK design; `server/discover` unavailable |
| `resources/read` (`reddit://status`) cache hint | yes — 5 000 ms, `private` (real wire field) | absent by SDK design; resource still readable |
| Per-result read freshness hint | `_meta["reddit.cache"]` only (SDK has no cache fields on `tools/call`) | same `_meta` value; no wire cache fields |
| Error taxonomy `_meta["reddit.error"]` | preserved | preserved |
| Untrusted-field marker `_meta["reddit.untrusted"]` | preserved | preserved |
| MRTR `input_required` confirmations | supported by SDK, **not used** (deferred, P2-11) | SDK legacy shim would re-enter handlers; **not used** |
| `confirm: z.literal(true)` fields | enforced by input validation | enforced by input validation |
| Budget fields in output schemas / text line | present | present |

Legacy clients therefore degrade gracefully: they see the same tools, structured content, text digests, error codes and markers, but none of the modern wire-only cache/`resultType` vocabulary. No feature is modern-only at the *tool contract* level.

## Verified deviations from the plan

These are places where the plan's text and SDK v2.4.0 / platform reality disagreed; each was resolved in favour of "latest official guidance" (the project's governing instruction) and recorded:

1. **Invalid tool input** → the plan's §10.6 expected JSON-RPC `-32602`. SDK v2.4.0 converts input-validation failures into `isError: true` tool results ("Input validation error: ..."). Documented in tests; behaviour is arguably friendlier to LLM clients.
2. **Fixtures are hand-authored**, not recorded — no live credentials existed during development. They mirror the canonical API shapes exactly and double as shape-regression tests; the live suite exists for real-recording validation.
3. **`reddit_get_comments` offers no `nextCursor`** — Reddit comment trees do not support `after`-anchor pagination; the plan listed a cursor optimistically. Depth/limit budgets with explicit omission counts cover the use case; hidden "more" replies are counted and, with `load_more`, loaded through capped `/api/morechildren` batches with an opaque `moreChildren` continuation (C2).
4. **Safeguard scope** as described above.
5. **`reddit_mod_modmail_list` cursor** — new modmail's pagination uses different semantics; v1 returns a single recent page (documented in the tool description).
6. **`modconfig` scope** is requested with the mod gate (Appendix A marked it "verify" for nsfw/spoiler states). The mapping is **source-derived** from `reddit_mod_set_post_moderation`'s declared `requiredScopes`, not confirmed against Reddit: a live scope probe is still required. With real credentials, run `npm run build && node dist/cli.js scopes` and compare the output with [docs/scope-matrix.md](scope-matrix.md), then upgrade the relevant cell tags from `source-only` to `verified`. No live verification has been performed.
7. **Stage 6 (Streamable HTTP)** was deferred in the original v1.0.0 plan (+4–5 days) and shipped as a throw-only `MCP_TRANSPORT=http` stub. That deferral is now historical: Stage 6 is **implemented** as described below. The plan text is preserved in [research-and-plan.md](research-and-plan.md) as the design basis, with implementation-status notes added.

## Stage 6 — remote HTTP transport (IMPLEMENTED)

Stage 6 adds the second deployment mode without changing the tool/service layer contracts. The stdio transport/protocol surface is unchanged and fully re-verified (shared modules — F-02 auth, logger and safeguards — did change); `MCP_TRANSPORT=http` selects the new entrypoint after full config validation (`loadConfig(..., { requireHttpConfig: true })` in `src/index.ts`). `src/http.ts` hosts a **stateless** Streamable HTTP listener; the per-request factory builds a fresh `McpServer` inside the request context so every tool, cache, limiter, safeguard and audit layer sees the authenticated principal.

**Two runtime dependencies were added** for this stage (previously the runtime tree was SDK + Zod + pino only):

| Dependency | Version | Why |
|---|---|---|
| `@modelcontextprotocol/node` | `^2.1.2` | `toNodeHandler` — adapts the SDK's web-standard `handler.fetch` to `node:http` (the spike confirmed this adapter was not installed and is required for Node mounting). |
| `jose` | `^6.2.18` | JWT signature/JWKS verification in the resource server (previously present only transitively through the dev dep `@modelcontextprotocol/client`; promoted to a direct runtime dep so production installs keep it). |

### Two-layer authentication

The two credential layers are deliberately kept separate:

1. **L1 — MCP bearer token (JWT).** An authorization server **we control / trust** (a real OIDC AS, not Reddit) issues a short-lived JWT. The MCP server is an OAuth 2.1 **Resource Server**: the SDK's `requireBearerAuth` gate runs on `/mcp`, and `src/auth/verify.ts` implements the `OAuthTokenVerifier` the SDK deliberately omits. `jose` verifies `RS256`/`ES256` signatures against a pinned JWKS, enforces `iss`, `aud` (RFC 8707 resource restriction), `exp`, `nbf` and `sub`, with clock skew capped at 60 s. Issuer discovery happens at most once with SSRF guards and must match `MCP_OAUTH_ISSUER` byte-for-byte; `MCP_OAUTH_JWKS_URL` pins the key set and skips discovery. Every rejection is one uniform, secret-free `invalid_token` error so the SDK can emit a `WWW-Authenticate: Bearer … resource_metadata=…` challenge. `AuthInfo.expiresAt` is always populated (the SDK rejects tokens without it), and `AuthInfo.extra.principal` is built only by `principalFromClaims()` from verified claims — never from a tool argument.
2. **L2 — Reddit refresh token (opaque).** Reddit access/refresh tokens are opaque strings and Reddit is **not** an OIDC/JWT issuer (no `iss`, no JWKS, no discovery). They are never accepted as MCP bearer tokens. Onboarding writes a linked account's refresh token to the encrypted per-principal store (below). On HTTP tool calls the verified principal's token is selected from that store through `PerPrincipalTokenManagerProvider` (`src/store/per-principal-token-manager.ts`), which writes rotation back to the encrypted store and fails closed on missing/`needsRelink` records; upstream calls still use the app's `REDDIT_CLIENT_ID`/`REDDIT_CLIENT_SECRET`. The stdio path keeps its single shared `TokenManager` bound to the 0600 auth file, unchanged.

Do not point Protected Resource Metadata or AS metadata at Reddit — it would be incorrect.

### Transport wiring

`createMcpHandler(factory, { legacy: "stateless", responseMode: "auto", … })` from `@modelcontextprotocol/server` is the entry point; `toNodeHandler(handler)` from `@modelcontextprotocol/node` mounts it on `node:http`. There is no `sessionIdGenerator`, so `Mcp-Session-Id` never appears on the wire. The factory receives `ctx.authInfo`, and the whole exchange runs inside `runWithContext({ scope, principal }, …)`. Shutdown (`close()`) drains in-flight requests and calls `handler.close()`, mirroring `serveStdio`'s handle.

Discovery/onboarding routes are dispatched before the MCP gate: `GET /.well-known/oauth-protected-resource` returns RFC 9728 Protected Resource Metadata, `GET /.well-known/oauth-authorization-server` returns minimal RFC 8414 metadata for **our** AS, `/oauth/start` and `/oauth/callback` run the hosted link flow, and `GET /healthz` / `GET /readyz` are unauthenticated probes (readiness checks config, master key, token-store writability and JWKS reachability). Only `/mcp` (POST/GET/DELETE) is behind `requireBearerAuth`. OAuth discovery is HTTP-layer only — `server/discover` has no auth fields in SDK 2.4.0 and is not used to advertise any of this.

**Corrected wire headers (modern 2026-07-28 path):** `Content-Type: application/json`, `MCP-Protocol-Version` and `Mcp-Method` are required on modern request POSTs (`Mcp-Name` only when it mirrors `params.name`/`uri`/`taskId`); `Authorization: Bearer …` is read by the gate **before** `handler.fetch`; `WWW-Authenticate` is emitted with `resource_metadata` on 401/403. `Mcp-Session-Id` and `Last-Event-ID` are *not* used on this stateless path (the legacy stateful transport still knows `Mcp-Session-Id`). Tokens in the query string are rejected with 400.

### State-bound onboarding (no PKCE)

`src/auth/onboarding.ts` links a Reddit account to an already-authenticated principal. Reddit does **not** document PKCE (the spike verified the canonical OAuth wiki and the current login code sends no `code_challenge`); therefore **no PKCE parameters are generated or sent**. Instead the CSRF `state` is a signed, single-use token: an HMAC (domain-separated from the token-store key) binds the principal id, exact `redirect_uri`, a 5-minute expiry and a random nonce; the callback verifies the signature and those bindings in constant time, consumes the nonce atomically, redeems the code, resolves the Reddit username from `GET /api/v1/me`, and stores the token under the verified principal id. No identity is ever inferred from the callback arguments or the Reddit username. The redirect URI is derived byte-for-byte from `MCP_PUBLIC_URL`.

### Per-principal token store

`src/store/token-store.ts` + `src/store/keyring.ts` implement `FileTokenStore`: records under `MCP_TOKEN_STORE_DIR/users/<sha256(principalId)>.json` (dirs `0700`, files `0600`). Only the refresh token is encrypted — **AES-256-GCM with a fresh 96-bit nonce per write**, and GCM **AAD binds the principal id and the record version**, so a ciphertext cannot be moved to another principal or downgraded to another schema without detection. Metadata (username, granted scopes, timestamps, public `kid`) stays plaintext so `list()` never decrypts or returns a secret. Writes are atomic (temp → fsync → rename → fsync dir) with per-principal single-flight and `updatedAt` optimistic concurrency. The `Keyring` supports `kid`-based **dual-read rotation** with lazy re-encryption of records written under a retired key. Every integrity/identity failure collapses to one generic `AUTH_REQUIRED` error. `unlink()` removes the local record and makes a best-effort RFC 7009 revocation call to Reddit (never blocking local deletion). `migrateV1Record()` converts the legacy single-user `auth.json` to a v2 record and requires an **explicit** `--principal` id — a v1 token is never auto-bound.

### Two-tier rate limiting

`TwoTierRateLimiter` in `src/reddit/rate-limit.ts` keeps the **single shared global bucket** as the hard Reddit client-ID ceiling (`MCP_GLOBAL_QPM`, ≤ 100) and adds **per-principal fairness buckets** (`MCP_PER_USER_QPM`, ≤ 100) on top. This is the correct resolution of the plan's C3 concern (see below): independent per-user buckets alone cannot enforce a client-ID-wide cap. Feedback (`X-Ratelimit-*`), 429 handling and backoff update both tiers; stdio keeps the legacy single `RateLimiter` and is unchanged.

### Principal scoping of shared layers

The verified `Principal` flows through `AsyncLocalStorage` (`src/util/request-context.ts`) into every shared service:

- **Cache** — `userCacheKey()` namespaces user-scoped entries as `<principalId>:user:…`; `invalidateUserScoped(id)` evicts only that principal.
- **Safeguards** — caps/history and `lastMutationAt` are keyed by principal id (anonymous/stdio state keeps the legacy top-level shape).
- **Audit** — records `principalHash` (an HMAC digest), never the raw id or subject (PII); `MCP_PRINCIPAL_SALT` makes that digest stable across restarts.
- **Tool availability** — `createMcpServerInstance(deps, principal)` computes availability, `tools/list`, `instructions` and the status resource from that principal's stored scopes; `getOrCreatePerPrincipalServer()` caches instances by principal id + a scope fingerprint and supports invalidation on relink/scope change.

### TLS offload guidance

Terminate TLS at a reverse proxy and let Node bind loopback (`MCP_HTTP_HOST` defaults to `127.0.0.1`). A non-loopback bind is refused unless the operator explicitly sets `MCP_HTTP_HOST` (an intentional opt-in, not a recommendation). Host/Forwarded-Host and Origin are validated before any protocol work (`MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`); set `MCP_TRUST_PROXY=true` only when the proxy sets `X-Forwarded-Host` and strips client-supplied values. `MCP_PUBLIC_URL` must be an absolute `https://` URL in production; `http://` is accepted only for loopback hosts with `MCP_DEV_INSECURE_HTTP=true` (local development). `MCP_PRINCIPAL_SALT`, the token key and client secrets must never be logged; `describeConfig()` deliberately omits them.

### Corrected findings from the Stage 6 spike

The [verification spike](stage6-spike.md) checked three suspected errors in the plan/architecture text against the actually installed SDK 2.4.0. The implemented design reflects the corrected verdicts:

- **C1 — PARTLY FALSE / mis-composed.** `createMcpHandler` and `PerRequestHTTPServerTransport` both exist but are *alternative composition levels*, not one API; Node mounting needs the then-uninstalled `@modelcontextprotocol/node`; and `Mcp-Session-Id` still exists for legacy stateful transports (just not on the stateless modern path). The old paragraph that named `createMcpHandler` + `PerRequestHTTPServerTransport` together was rewritten to `createMcpHandler(..., { legacy: "stateless" })` + `toNodeHandler` + `requireBearerAuth` + `oauthMetadataResponse`, with the corrected header list above.
- **C2 — DIRECTIONALLY RIGHT, but overstated.** Reddit is not an OIDC/JWT/iss Authorization Server, but SDK 2.4.0 ships a full **Resource Server** toolkit (Bearer gate, PRM builder/response, `WWW-Authenticate`, scope challenges, RFC 8707 resource checks); it does **not** ship a token verifier. The implementation uses the three-party model: our AS issues verifiable JWTs, this server is the RS, Reddit is an opaque-token upstream. No PRM/AS metadata points at Reddit.
- **C3 — CORRECT.** Per-user buckets cannot enforce a client-ID-wide 100 QPM ceiling; the shared global bucket is kept as the hard gate and per-user buckets are strictly additive fairness. `REDDIT_RATE_LIMIT_QPM`/`MCP_GLOBAL_QPM` are validated ≤ 100.

### Still deferred (not part of Stage 6)

- The `reddit://status` resource remains as implemented (secret-free availability snapshot); it is unchanged by Stage 6.
- **MRTR / `input_required` confirmations remain deferred** (P2-11, see [above](#mrtr--input_required-decision-p2-11-defer)): `confirm: z.literal(true)` is still used on the four high-impact tools. Stage 6 adds no re-entrancy-safe handler redesign.
- **OS keychain token storage** is deferred: `REDDIT_TOKEN_STORE=keychain` is declared but only `file` is implemented.
- **Content Resources and Prompts** are deferred: only the `reddit://status` resource is registered; no prompt surface is exposed.
- **Client ID Metadata Documents (CIMD)** are deferred: the AS is configured via issuer/JWKS, not advertised as a CIMD-backed client registration flow.
- DPoP remains a roadmap item (S2); adopt when the SDK ships it.

### Residual risks (Stage 6 security review)

- **DNS answers are validated but not pinned into the actual fetch (DNS-rebinding window).** OAuth discovery and JWKS fetches check the resolved addresses (HTTPS-only, no credentials, loopback/private/link-local/metadata/CGNAT/IPv6-special ranges rejected, ≤2 redirects, ≤64 KiB, 3 s deadline), then hand the URL to `fetch`, which resolves it a second time. A hostile or compromised resolver can return a permitted address to the check and a private address to the connection. The SDK/undici path does not expose a way to consume the checked IP directly, so the residual window is mitigated operationally: **pin `MCP_OAUTH_JWKS_URL` in production** to a trusted, operator-controlled URL. A pinned URL is trusted configuration and bypasses discovery and its DNS checks entirely (see `tests/unit/ssrf-policy.test.ts`).
- **A `needsRelink` record does not evict an already-cached manager.** The flag is evaluated when a principal's `TokenManager` is first resolved from the encrypted store: a record marked `needsRelink` at that point fails closed with one secret-free `AUTH_REQUIRED` error. If the record is marked afterwards (for example, revoked out of band in another process), the cached manager remains in the bounded LRU until it is invalidated on unlink/scope change or the process restarts. It is not silently reused with a valid upstream session — Reddit rejects the now-invalid refresh token at its token endpoint and the call fails closed, with no fallback to the shared/env token. Mitigate by unlinking/invalidating the affected principal (or restarting the server) after any out-of-band revocation.
- **Token managers are process-local; multi-process deployments have no shared invalidation.** `PerPrincipalTokenManagerProvider` (`src/store/per-principal-token-manager.ts`) caches one `TokenManager` per verified principal in a bounded in-process LRU (default 100 entries, `DEFAULT_TOKEN_MANAGER_CACHE_SIZE`); a cache hit never re-reads the encrypted store. Each HTTP replica therefore holds its own view: a refresh-token rotation written back by one process, or an unlink/scope-change invalidation applied in one process, is not observed by other processes until their entry is LRU-evicted or the process restarts. There is no cross-process coordination, but there is no shared token either — managers are bound to a single verified principal and records stay encrypted on disk, so this is an operational consistency limit with **no cross-principal bleed**, not an authorisation gap. Mitigate by invalidating the affected principal on every instance, or restarting all instances, after rotation/unlink or token-store key changes (see the Stage 6 runbooks).
- **Plain-console fatal messages are routed through `redactSecrets()` (RESOLVED).** Pino log paths are fully covered — `REDACTION_PATHS` censors secret fields at root/depth 1/depth 2 and the custom sink applies `redactSecrets()` to the serialized line — and the process-entrypoint fatal path is now too: `src/index.ts`'s `main().catch()` passes its final startup-failure message through `redactSecrets(message, literalSecrets)`, including literal env values (`REDDIT_CLIENT_SECRET`, `REDDIT_REFRESH_TOKEN`, `REDDIT_PASSWORD`, `MCP_TOKEN_KEY`), before the single `console.error`. Nothing is written to stdout and the exit code stays 1. This closes the previously tracked startup-stderr redaction gap.
