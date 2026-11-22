# reddit-mcp-server

[![CI](https://github.com/20Youssef10/reddit-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/20Youssef10/reddit-mcp-server/actions/workflows/ci.yml)

A [Model Context Protocol](https://modelcontextprotocol.io) server for Reddit — read, write, interaction and moderation tools for AI assistants, built on the official TypeScript SDK (`@modelcontextprotocol/server` v2.4.0, MCP specification **2026-07-28**, with backwards-compatible serving for 2025-era clients).

**Repository:** [20Youssef10/reddit-mcp-server](https://github.com/20Youssef10/reddit-mcp-server)

- **39 tools across four gated domains**: 14 read, 7 write, 5 interactions (vote/save/subscribe), 13 moderation
- **Safe by default**: every mutating domain is behind a feature gate, OFF by default
- **Two transports**: local-first stdio for Claude Desktop / Claude Code / any MCP host, plus a stateless remote Streamable HTTP / OAuth 2.1 resource-server mode for team use
- **5 runtime dependencies**: the MCP SDK, Zod, pino, `@modelcontextprotocol/node`, and `jose`

> **Platform warning (read this first).** Reddit is retiring the public Data API: new access requests closed 2026-10-31, unregistered apps start losing access **2027-01-12**, and all remaining public Data API access ends **March 2027**. This server is built on that API. Confirm your Reddit app is registered under the Responsible Builder Policy process before relying on it. The architecture isolates Reddit behind a swappable port/adapter so the data source can be replaced when that happens (see `docs/architecture.md`).

## Prerequisites

- **Node.js 22 LTS** (`node >= 22`, per `engines` in `package.json`). Older Node releases are not supported.

## Quick start

Clone and build from source:

```bash
git clone https://github.com/20Youssef10/reddit-mcp-server.git
cd reddit-mcp-server
npm install
npm run build
npm test          # 598 tests across 46 files; add -- --coverage for the coverage report
```

The binary is named `reddit-mcp-server`, so the intended npm invocation is
`npx reddit-mcp-server` if this project is published. The npm name is currently
held by a different package, so use the source install above; no npm release is
claimed here. The stdio quick start below is unchanged.

Configure credentials (from https://www.reddit.com/prefs/apps):

```bash
export REDDIT_CLIENT_ID=...        # your app's client id
export REDDIT_CLIENT_SECRET=...    # your app's client secret
npm run login                      # one-time browser authorisation (stores a 0600 refresh token)
npm run doctor                     # verify config, connectivity, scopes
```

Run it from an MCP host, e.g. Claude Desktop `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "reddit": {
      "command": "node",
      "args": ["/absolute/path/to/reddit-mcp-server/dist/index.js"],
      "env": {
        "REDDIT_CLIENT_ID": "...",
        "REDDIT_CLIENT_SECRET": "...",
        "REDDIT_USER_AGENT": "node:reddit-mcp-server:1.0.0 (by /u/your-app-account)",
        "REDDIT_ENABLE_WRITE": "true"
      }
    }
  }
}
```

Without credentials the server still starts and lists its read tools; every call returns a clear configuration error (never a crash).

## Remote / HTTP deployment (Stage 6)

`MCP_TRANSPORT=http` serves the same tool registry over **stateless Streamable HTTP** (MCP 2026-07-28) with an OAuth 2.1 resource server. The stdio quick start above is unchanged; HTTP is an additional mode.

**Prerequisites**

- Node 22 LTS (same as stdio).
- An **HTTPS reverse proxy** in front of the server. Node binds loopback by default (`127.0.0.1:3000`) and TLS is terminated at the proxy. A non-loopback bind is refused unless you explicitly set `MCP_HTTP_HOST`.
- An **OIDC authorization server (AS) with a JWKS endpoint** that you control or trust (e.g. your IdP), which issues short-lived JWTs with an `iss`, an `aud`, `exp` and `sub`. **Reddit is not that AS** — its tokens are opaque and have no JWKS. Your Reddit app credentials are still needed for upstream API calls.

**Configuration** (all `MCP_*` values are HTTP-only; the full annotated reference is [.env.example](.env.example)):

```bash
export MCP_TRANSPORT=http
export MCP_PUBLIC_URL=https://mcp.example.com        # absolute https:// URL (the advertised resource)
export MCP_OAUTH_ISSUER=https://idp.example.com       # your AS's issuer
export MCP_OAUTH_AUDIENCE=https://mcp.example.com     # expected JWT aud (RFC 8707 resource)
# export MCP_OAUTH_JWKS_URL=https://idp.example.com/.well-known/jwks.json  # optional; else discovered once from the issuer
export MCP_TOKEN_KEY_FILE=/secure/path/token-key      # 256-bit key in a 0600 file, OR MCP_TOKEN_KEY=<base64>
# export MCP_TOKEN_KEY_ID=my-key-1                    # optional public kid; defaults to a key fingerprint
# export MCP_GLOBAL_QPM=80                            # hard client-ID ceiling (<=100)
# export MCP_PER_USER_QPM=25                          # per-principal fairness (<=100)
# export MCP_HTTP_HOST=127.0.0.1                      # loopback default
# export MCP_HTTP_PORT=3000
# export MCP_ALLOWED_HOSTS=mcp.example.com            # Host / X-Forwarded-Host allow-list
# export MCP_ALLOWED_ORIGINS=https://mcp.example.com  # Origin allow-list
# export MCP_TRUST_PROXY=true                         # only if the proxy sets X-Forwarded-Host and strips client values
# export MCP_PRINCIPAL_SALT=<stable-random-string>     # stable audit digests across restarts
# Never commit real key material, secrets or salt values.
```

`GET /healthz`, `GET /readyz`, `/.well-known/oauth-protected-resource` (RFC 9728) and `/.well-known/oauth-authorization-server` are unauthenticated; `/mcp` requires `Authorization: Bearer <JWT from your AS>`. `/readyz` reports config, key, token-store and JWKS health. See [docs/architecture.md](docs/architecture.md#stage-6--remote-http-transport-implemented) for the full design.

**Two layers of authentication**

1. **L1 — your AS's JWT** authenticates the caller to this MCP server. The SDK Bearer gate plus a `jose` verifier check signature (`RS256`/`ES256`), issuer, audience, expiry and subject against your pinned JWKS; no Reddit credential is ever a MCP bearer token.
2. **L2 — the Reddit refresh token** is opaque and stays server-side. Each authenticated principal links their own Reddit account via `/oauth/start` → `/oauth/callback` (state bound to the principal; **no PKCE**, which Reddit does not document); the refresh token is encrypted at rest under that principal in the per-user store.

**Migrating an existing single-user token / unlinking a principal**

```bash
# Move the legacy 0600 auth file into the encrypted per-principal store.
# The principal id comes from your AS (issuer|subject) and is never auto-inferred.
reddit-mcp-cli migrate-auth --principal <id>            # add --remove-source to rename the old file to .migrated
# Unlink a principal's stored record (best-effort Reddit-side revocation) in http mode:
reddit-mcp-cli logout --principal <id>                  # local token file removal still happens as usual
```

Both commands print only a short `sha256:` digest, never a raw principal id or token. Without `--principal`, `logout` behaves exactly as in stdio mode (local file removal only).

See the [Stage 6 verification spike](docs/stage6-spike.md) for the SDK/Reddit API evidence and the [token revocation & credential rotation runbook](docs/runbooks/token-revocation.md) for rotation and compromise procedures.

Stage 6 operations runbooks: [key rotation](docs/runbooks/stage6-key-rotation.md), [user unlink / principal disconnect](docs/runbooks/stage6-user-unlink.md), [Reddit outage & rate-limit incident](docs/runbooks/stage6-reddit-outage.md).

## Security model

| Layer | Control |
|---|---|
| Mutating tools | Four independent gates (`REDDIT_ENABLE_WRITE`, `..._INTERACTIONS`, `..._MESSAGES`, `..._MOD`), all **off** by default; gated tools are hidden from `tools/list` entirely |
| Account actions | Authorisation-code `login` flow, refresh token stored in a `0600` file, never printed or logged; access tokens live in memory only |
| Rate limits | Token bucket at 60 QPM (Reddit free tier ceiling: 100 QPM/client), adaptive to `X-Ratelimit-*` headers, `Retry-After` honoured, jittered backoff, circuit breaker |
| Write safeguards | Hard server-side caps: 5 posts/h, 30 comments/h, 10 messages/h, minimum 15 s between content-creating actions |
| High-risk tools | `reddit_vote`, `reddit_send_message`, `reddit_delete_content`, `reddit_mod_ban_user` require an explicit `confirm: true` argument; destructive tools carry `destructiveHint` annotations so clients ask humans before executing |
| Audit | Every mutating call appended to a JSONL audit log (who, what, when, outcome) |
| NSFW content | `ask` (default) / `never` / `always` policy; listings filter with omission notes, detail tools withhold bodies until `allow_nsfw: true` |
| Prompt injection | All Reddit content is returned as quoted, clearly-bounded **data**; tool descriptions carry a standing untrusted-content warning; output budgets cap context-window usage |
| Secrets | Redaction on every log path; fault-injection tests assert zero secret leakage |

Credentials can be rotated or fully revoked at any time — see the
[token revocation & credential rotation runbook](docs/runbooks/token-revocation.md)
for both routine rotation and suspected-compromise procedures (logout, env
override removal, Reddit-side revocation, client-secret rotation, `doctor`
verification, and audit-log review). No command in that runbook prints a secret.

Stage 6 runbooks: [key rotation](docs/runbooks/stage6-key-rotation.md), [user unlink / principal disconnect](docs/runbooks/stage6-user-unlink.md), [Reddit outage & rate-limit incident](docs/runbooks/stage6-reddit-outage.md).

The tool→scope mapping in [docs/scope-matrix.md](docs/scope-matrix.md) is currently
**source-derived** (from each tool's declared `requiredScopes`); a live scope
probe with real credentials is still pending. Run `npm run build && node dist/cli.js scopes`
to enumerate Reddit's advertised scopes once credentials are available.

**Residual risks, stated honestly**

- **Vote and DM tools sit at the edge of Reddit's Responsible Builder Policy.** They are implemented (per project requirement), gated, confirmation-guarded, capped and audited — but automated voting/messaging can be classified as manipulation. Keep the gates off unless you need them, and never use them in bulk.
- Prompt injection from Reddit content cannot be fully eliminated; a convincing injection plus an inattentive human approval can still cause an unwanted (human-approved) action. Read `docs/architecture.md` §security before enabling write gates.
- No AI training, no data resale, no commercial use without Reddit's written approval (Data API Terms).

## Tool catalogue (39)

All tools return `structuredContent` validated against an `outputSchema` plus a compact text digest. Listings paginate with opaque `nextCursor` tokens.

### Read (default on; app-only token unless noted)

| Tool | Purpose |
|---|---|
| `reddit_get_me` | Identity + karma of the authorised user (user token) |
| `reddit_get_subreddit` | Subreddit metadata |
| `reddit_get_subreddit_rules` | Community rules |
| `reddit_list_posts` | Feed listings (hot/new/top/rising/controversial/best) |
| `reddit_get_post` | Post detail by id **or** reddit.com permalink |
| `reddit_get_comments` | Comment tree with depth/limit budgets |
| `reddit_search_posts` | Post search, optionally subreddit-scoped |
| `reddit_search_subreddits` | Subreddit discovery (fuzzy or exact) |
| `reddit_get_user` | User profile |
| `reddit_get_user_content` | A user's posts/comments/overview |
| `reddit_get_my_subscriptions` | Your subreddits (user token) |
| `reddit_get_my_saved` | Your saved content (user token) |
| `reddit_get_inbox` | Messages / replies / unread (user token) |
| `reddit_get_flair_options` | Post flair choices (user token) |

### Write (gate `REDDIT_ENABLE_WRITE`; `reddit_send_message` additionally `REDDIT_ENABLE_MESSAGES`)

`reddit_submit_post`, `reddit_submit_comment`, `reddit_edit_content`, `reddit_delete_content` (confirm + destructive), `reddit_send_message` (confirm), `reddit_mark_inbox_read`, `reddit_report_content`

### Interactions (gate `REDDIT_ENABLE_INTERACTIONS`)

`reddit_vote` (confirm), `reddit_save`, `reddit_unsave`, `reddit_subscribe`, `reddit_unsubscribe`

### Moderation (gate `REDDIT_ENABLE_MOD`; you must moderate the target subreddit)

`reddit_mod_list_subreddits`, `reddit_mod_get_queue`, `reddit_mod_approve`, `reddit_mod_remove` (destructive), `reddit_mod_get_log`, `reddit_mod_get_banned`, `reddit_mod_ban_user` (confirm + destructive), `reddit_mod_unban_user`, `reddit_mod_mute_user` (destructive), `reddit_mod_modmail_list`, `reddit_mod_modmail_reply`, `reddit_mod_distinguish`, `reddit_mod_set_post_moderation` (lock/sticky/NSFW/spoiler)

### Tool profiles (`REDDIT_TOOL_PROFILE`)

- `minimal` (8): the core read essentials
- `standard` (20): all 14 reads + the common safe mutations (submit post/comment, save/unsave, subscribe/unsubscribe)
- `full` (39, default): everything the gates allow

Gates filter further: a tool appears only when its gate is on, a user token exists, **and** (when scope info is recorded at login) every OAuth scope it needs was granted.

## Configuration

See [.env.example](.env.example) for the complete annotated reference (Appendix C of the research plan). Highlights:

| Variable | Default | Notes |
|---|---|---|
| `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` | — | Required for any API call; invalid values fail fast at startup |
| `REDDIT_REFRESH_TOKEN` | token file | Set directly, or run `npm run login` (recommended) |
| `REDDIT_ENABLE_WRITE` / `_INTERACTIONS` / `_MESSAGES` / `_MOD` | `false` | Feature gates |
| `REDDIT_TOOL_PROFILE` | `full` | `minimal` / `standard` / `full` |
| `REDDIT_NSFW_POLICY` | `ask` | `never` / `always` |
| `REDDIT_RATE_LIMIT_QPM` | `60` | Must be ≤ 100 |
| `REDDIT_WRITE_POSTS_PER_HOUR` | `5` | (+ comments 30/h, messages 10/h, 15 s spacing) |
| `LOG_LEVEL` | `info` | pino level; logs go to **stderr only** (stdout is the protocol) |

## Login flow

`npm run login` opens a local callback server on your `REDDIT_REDIRECT_URI` (default `http://localhost:8888/callback` — must match the app registration), prints Reddit's authorisation URL, and waits for you to approve. The scopes requested are computed from your enabled gates (least privilege — Appendix B of the plan). The refresh token is written to `~/.config/reddit-mcp-server/auth.json` (mode `0600`) with the granted scopes, so the server can hide tools whose scopes you didn't grant. `npm run logout` removes it; `npm run doctor` verifies everything end-to-end and warns about the 2027-01-12 registration deadline.

Legacy note: `REDDIT_USERNAME`/`REDDIT_PASSWORD` (script-app password grant) still work but are discouraged and may stop functioning under the new policy; use `login`.

## Development

```bash
npm run check    # typecheck (strict, tests included)
npm run lint     # ESLint (typescript-eslint; no-console enforced on the server — stdout belongs to the protocol)
npm run build    # tsc -> dist/
npm test         # full suite (unit + protocol + stdio e2e)
npm run test:coverage
npm run inspect  # official MCP Inspector: tools/list over the modern protocol era
npm run test:live  # opt-in live suite: REDDIT_LIVE_TESTS=1 with real credentials
```

Test architecture (see `docs/architecture.md`): fixtures replay Reddit's wire format through an injected fetch implementation; protocol tests drive the real `serveStdio` path over in-memory transports in **both protocol eras** (plus HTTP/protocol/multi-principal tests for Stage 6); the e2e suite spawns the built binary over real stdio. Coverage gates: ≥90% lines, ≥85% branches. **Final measurement (598 tests across 46 files, default suite; live suite excluded): 93.43% statements, 88.09% branches, 92.84% functions, 94.88% lines.** Both gates pass (lines ≥90%, branches ≥85%); the thresholded coverage command was verified twice with exit 0.

## Documentation

- [docs/research-and-plan.md](docs/research-and-plan.md) — the full research & planning report this implementation follows
- [docs/architecture.md](docs/architecture.md) — architecture, design decisions, deviations, Stage 6 (HTTP) implementation
- [docs/stage6-spike.md](docs/stage6-spike.md) — SDK/Reddit verification spike behind the Stage 6 design (corrected C1/C2/C3 verdicts)
- [docs/scope-matrix.md](docs/scope-matrix.md) — tool→scope mapping (source-derived; live probe pending)
- [docs/runbooks/token-revocation.md](docs/runbooks/token-revocation.md) — routine rotation & suspected-compromise procedures
- [docs/runbooks/stage6-key-rotation.md](docs/runbooks/stage6-key-rotation.md) — token-store KEK, Reddit client-secret and authorization-server key rotation, with rollback
- [docs/runbooks/stage6-user-unlink.md](docs/runbooks/stage6-user-unlink.md) — unlink a principal, verify local deletion, interpret `needsRelink` and audit attribution
- [docs/runbooks/stage6-reddit-outage.md](docs/runbooks/stage6-reddit-outage.md) — readiness, circuit breaker, 429 handling and fail-open boundaries during an upstream incident
- [CHANGELOG.md](CHANGELOG.md)

## License

MIT
