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
  ▼
Tool registry (39 ToolSpecs)                     ← src/tools/*
  │  profile + gate + auth + scope filtering; deterministic ordering
  │  runtime wrapper: gate re-check → safeguard check → handler → audit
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
3. Zod parse (the SDK also validates; double validation is cheap and keeps handlers honest)
4. handler execution; success → `structuredContent` + text digest + `resultType: "complete"`; mutation → audit JSONL append
5. typed errors → `isError` results via the §10.6 taxonomy; unknown errors → generic message (details only in server logs — never to the client)

### Safeguard scope (documented interpretation)
Caps and 15 s spacing apply to content-creating mutations (posts, comments, edits, messages — FR-14's named categories). Deletes, reports and mark-read are audit-logged and rate-limited but not capped (they reduce content or are non-spammable); interactions and moderation actions are covered by the rate limiter, gates, confirmations and audit (bulk mod triage with 15 s spacing would be counterproductive; this is a conscious, documented deviation recorded in the implementation report).

### Testing strategy (plan §15)
- **Fixture replay**: Reddit's wire shapes are reproduced by fixture builders (`tests/fixtures/reddit.ts`) and served through an injected `fetch` implementation (`tests/fixtures/mock-http.ts`). *Deviation from the plan's "MSW or nock":* nock cannot intercept Node's native (undici) `fetch`, and MSW would add a dependency for what a route table provides; the adapter takes `fetchImpl` by design, giving full determinism (headers, Retry-After, HTML outage bodies) with zero extra packages. Recorded in the implementation report.
- **Protocol tests**: the real `serveStdio` path over in-memory transports, in both eras, asserting wire-visible behaviours (resultType, gating, error taxonomy, AC-2/AC-3/AC-6).
- **E2E**: spawns the built `dist/index.js` via the SDK's `StdioClientTransport` — the exact way MCP hosts run it.
- **Live suite** (`tests/live/`): opt-in (`REDDIT_LIVE_TESTS=1`), never fakes a pass; skips with an explicit reason when credentials are absent.
- **Coverage**: `src/index.ts`, `src/cli.ts`, `src/http.ts` are excluded from in-process coverage — they are process entrypoints covered behaviourally by the spawned e2e suite, which in-process coverage cannot observe.

## Verified deviations from the plan

These are places where the plan's text and SDK v2.4.0 / platform reality disagreed; each was resolved in favour of "latest official guidance" (the project's governing instruction) and recorded:

1. **Invalid tool input** → the plan's §10.6 expected JSON-RPC `-32602`. SDK v2.4.0 converts input-validation failures into `isError: true` tool results ("Input validation error: ..."). Documented in tests; behaviour is arguably friendlier to LLM clients.
2. **Fixtures are hand-authored**, not recorded — no live credentials existed during development. They mirror the canonical API shapes exactly and double as shape-regression tests; the live suite exists for real-recording validation.
3. **`reddit_get_comments` offers no cursor** — Reddit comment trees do not support `after`-anchor pagination; the plan listed a cursor optimistically. Depth/limit budgets with explicit omission counts cover the use case; `/api/morechildren` support is a documented follow-up.
4. **Safeguard scope** as described above.
5. **`reddit_mod_modmail_list` cursor** — new modmail's pagination uses different semantics; v1 returns a single recent page (documented in the tool description).
6. **`modconfig` scope** is requested with the mod gate (Appendix A marked it "verify" for nsfw/spoiler states) — pending the Stage 1 live scope probe.
7. **Stage 6 (Streamable HTTP)** is intentionally not implemented in v1.0.0 — the plan deferred it as optional (+4–5 days); `MCP_TRANSPORT=http` fails fast with guidance rather than silently misbehaving.

## Stage 6 (planned, not in v1.0.0)

Remote Streamable HTTP per the 2026-07-28 transport: SDK's `createMcpHandler` + a Node HTTP server with `PerRequestHTTPServerTransport` (stateless, `Mcp-Method`/`Mcp-Name` headers), OAuth 2.1 authorisation with RFC 9207 `iss` validation and Client ID Metadata Documents, per-user encrypted token store (AES-256-GCM), per-user rate budgets summing below the 100 QPM client-ID ceiling, TLS termination. The tool/service layers are shared as-is; only the entrypoint and token store change. See plan §14 Stage 6.
