# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
- Test suite: 330 tests across 22 files (unit, protocol both eras,
  spawned-binary e2e, opt-in live suite) with measured 94.82% statement /
  96.47% line / 85.92% branch coverage (branch gate ≥85%, margin 0.92 pp);
  official MCP Inspector conformance verified (tools/list modern era +
  representative tools/call).

### Internal cleanup (Wave 3a)
- Removed `src/http.ts` / `startHttpServer()` — dead Stage 6 throw-only stub
  (G0 defers Stage 6; `MCP_TRANSPORT=http` already fails fast in `src/index.ts`).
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
- Stage 6 (remote Streamable HTTP + OAuth 2.1) is not part of v1.0.0;
  `MCP_TRANSPORT=http` fails fast with guidance.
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
