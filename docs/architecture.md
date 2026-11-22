# Architecture

This document describes the **implemented** architecture of `reddit-mcp-server` v1.0.0 and records the design decisions and deviations made during implementation. The authoritative requirements source is [research-and-plan.md](research-and-plan.md); this file reflects what was actually built.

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
- **Coverage**: `src/index.ts` is excluded from in-process coverage — it is the process entrypoint exercised behaviourally by the spawned e2e suite, which in-process coverage cannot observe. `src/cli.ts` is covered in-process (`tests/unit/cli.test.ts`); `src/http.ts` no longer exists (Stage 6 deferred).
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
7. **Stage 6 (Streamable HTTP)** is intentionally not implemented in v1.0.0 — the plan deferred it as optional (+4–5 days); `MCP_TRANSPORT=http` fails fast with guidance rather than silently misbehaving.

## Stage 6 (planned, not in v1.0.0)

Remote Streamable HTTP per the 2026-07-28 transport: SDK's `createMcpHandler` + a Node HTTP server with `PerRequestHTTPServerTransport` (stateless, `Mcp-Method`/`Mcp-Name` headers), OAuth 2.1 authorisation with RFC 9207 `iss` validation and Client ID Metadata Documents, per-user encrypted token store (AES-256-GCM), per-user rate budgets summing below the 100 QPM client-ID ceiling, TLS termination. The tool/service layers are shared as-is; only the entrypoint and token store change. See plan §14 Stage 6.
