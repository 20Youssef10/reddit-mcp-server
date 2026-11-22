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
- `doctor` and `logout` CLI commands; `login` scope computation from gates.
- Test suite: 232 tests (unit, protocol both eras, spawned-binary e2e,
  opt-in live smoke) with 96.4% line / 86.1% branch coverage; official
  MCP Inspector conformance verified (tools/list modern era + representative
  tools/call).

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
