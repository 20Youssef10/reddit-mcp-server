# Troubleshooting

Practical diagnosis for `reddit-mcp-server` v1.1.0. Every command named here is
a real script in `package.json` (`npm run doctor`, `npm run login`,
`npm run logout`, `npm run build`, `npm test`, `npm run inspect`); a few
`curl` / `node dist/cli.js …` invocations are generic shell or CLI-subcommand
calls, called out where they appear.

Before drilling in, run the built-in diagnostic:

```bash
npm run doctor
```

It prints a redacted configuration summary, token-store permissions, credential
and rate-budget checks, app-only token minting, user-authorisation status,
granted scopes versus enabled gates, and actionable hints. It exits `0` when all
checks pass and `1` otherwise. It never prints a token, secret, principal id or
salt. For the design behind any error code below, see the
[FAQ](faq.md), the [README security model](../README.md#security-model) and
[docs/architecture.md](architecture.md).

## 1. Startup errors

### 1.1 "Invalid configuration:" (any transport)

`loadConfig()` aggregates all problems into one `ConfigError` printed at
startup. Fix every listed line, then restart. Common causes:

| Message fragment | Cause / fix |
|---|---|
| `REDDIT_CLIENT_ID is set but empty` / `REDDIT_CLIENT_SECRET is set but empty` | Remove the empty variable or set a real value from https://www.reddit.com/prefs/apps. |
| `REDDIT_RATE_LIMIT_QPM must be between 1 and 100` | Reddit's free-tier ceiling is 100 QPM per client ID; lower the value. |
| `MCP_TRANSPORT must be "stdio" or "http"` | Use one of those two values. |
| `REDDIT_TOOL_PROFILE must be minimal\|standard\|full` | Fix the profile value. |
| `REDDIT_NSFW_POLICY must be ask\|never\|always` | Fix the policy value. |
| `REDDIT_TOKEN_STORE must be file\|keychain` | Only `file` is implemented; leave the default. |

Compare against the annotated [.env.example](../.env.example). In **stdio**
mode, HTTP-only knobs are parsed leniently and ignored — they cannot break a
stdio boot.

> Missing credentials are deliberately **not** a startup error: the server
> starts, lists its read tools, and each credential-dependent call returns a
> `CONFIG_MISSING` error result instead of crashing. This is the documented
> behaviour (AC-2). Run `npm run login` to fix it.

### 1.2 "Invalid HTTP transport configuration (MCP_TRANSPORT=http)"

In HTTP mode the boot path calls `loadConfig(..., { requireHttpConfig: true })`,
which aggregates **all** HTTP problems into one message ending "Fix all of the
following, then restart:". Work through every bullet:

| Message fragment | Fix |
|---|---|
| `MCP_PUBLIC_URL is required …` | Set an absolute `https://` URL (the advertised resource). `http://` is allowed only for loopback hosts with `MCP_DEV_INSECURE_HTTP=true`. |
| `MCP_OAUTH_ISSUER is required …` / must be an absolute https URL | Point at **your** OIDC authorization server, not Reddit. |
| `MCP_OAUTH_AUDIENCE is required …` | Set the expected JWT `aud` (RFC 8707 resource, normally your `MCP_PUBLIC_URL`). |
| `MCP_OAUTH_JWKS_URL, when set, must be an absolute https:// URL` | Fix the pin, or unset it to discover the JWKS once from the issuer. Pinning is recommended in production. |
| `A token key is required: set MCP_TOKEN_KEY or MCP_TOKEN_KEY_FILE` | Provide a 256-bit key, preferably in a `0600` file. |
| `MCP_GLOBAL_QPM must be between 1 and 100` | The shared client-ID ceiling is capped at 100. |
| `MCP_PER_USER_QPM must be between 1 and 100` | Same ceiling for the fairness bucket. |
| `MCP_PER_USER_QPM (…) must not exceed MCP_GLOBAL_QPM (…)` | Only raised when **both** values were explicitly set; lower the per-user value or raise the global one. |
| `MCP_HTTP_PORT must be between 1 and 65535` | Fix the port. |

`npm run doctor` validates credentials, token-store permissions and scope
health, but it does **not** run the HTTP-only validator — that runs at boot.
Use `curl http://127.0.0.1:3000/readyz` on a running instance to see the HTTP
readiness checks (`config`, `key`, `tokenStore`, `jwks`).

### 1.3 Token key and token-store permission errors

At startup in HTTP mode, and on `doctor`, the key and store are checked:

- `MCP_TOKEN_KEY_FILE must be a regular file with permissions 0600` — the key
  file must exist, be a regular file, and be mode `0600`. A symlink to another
  user's key file is rejected.
- `MCP_TOKEN_KEY must be base64 for a 256-bit key (32 bytes)` /
  `The token key must be exactly 32 bytes (AES-256)` — encode 32 random bytes
  as base64, or point `MCP_TOKEN_KEY_FILE` at the same value.
- `token store directories must be 0700 …` / `token store record files must be
  0600` — reported by `npm run doctor`. The store creates
  `<MCP_TOKEN_STORE_DIR>/` and `/users/` at `0700` and record files at `0600`;
  fix ownership/mode if an operator or container layer loosened them.

Fix permissions and re-run `npm run doctor`. In `0700`/`0600` directories a
different Unix user cannot read the records — run the server as the owner.

## 2. Authentication failures

Tool errors carry a stable, secret-free code in `_meta["reddit.error"]` and a
curated message. The useful codes are:

| Code | Meaning | First action |
|---|---|---|
| `CONFIG_MISSING` | Client credentials or signer key not configured. | Set credentials / key, or run `npm run login`. |
| `AUTH_REQUIRED` | No user auth, missing `needsRelink` record, or a store/integrity failure. | See 2.1 / 2.2. |
| `AUTH_FAILED` | Reddit returned HTTP 401 at token time. | Check client id/secret and the stored refresh token; re-login. |
| `SCOPE_MISSING` | Reddit returned HTTP 403 with a scope implicated. | See 2.3. |
| `GATE_DISABLED` | The tool's mutating domain is gated off. | See 2.4. |
| `ACCESS_DENIED` | HTTP 403 without a scope: private/quarantined content or app not registered. | Verify Responsible Builder Policy registration. |

### 2.1 AUTH_REQUIRED in stdio mode

`npm run doctor` reports `no refresh token — run 'reddit-mcp-cli login'`. Run
`npm run login` (authorisation code, local callback on
`REDDIT_REDIRECT_URI`, default `http://localhost:8888/callback`), then restart
the server. `REDDIT_REFRESH_TOKEN` set directly is an alternative; scope
filtering then falls back to gates + auth only.

### 2.2 AUTH_REQUIRED / `needsRelink` in HTTP mode

In HTTP mode the principal comes from the verified L1 JWT (`iss|sub`), never
from a tool argument. A tool call resolves that principal's Reddit refresh
token from the encrypted per-principal store. Missing records, `needsRelink`
records and store failures all collapse to **one** secret-free `AUTH_REQUIRED`
with a re-link hint; there is no fallback to a shared or environment token.

- Complete the hosted link flow (`/oauth/start` → `/oauth/callback`) for that
  principal, or unlink and re-link it — see
  [Stage 6 user unlink](runbooks/stage6-user-unlink.md) and
  [Stage 6 key rotation](runbooks/stage6-key-rotation.md).
- A `needsRelink` flag set **after** a token manager was cached is not evicted
  from the process-local LRU until unlink/scope-change invalidation or a
  restart. It still fails closed (Reddit rejects the invalid refresh token),
  but the clean fix is to invalidate that principal on every replica or restart
  all instances.
- If migrating a legacy 0600 auth file, use the CLI subcommand
  `node dist/cli.js migrate-auth --principal <id>` (add `--remove-source` to
  rename the old file). A v1 token is **never** auto-bound to a principal.

### 2.3 SCOPE_MISSING

Reddit's `403` is ambiguous, so the server maps it to `SCOPE_MISSING` only when
a scope is implicated. The message names the required scope and the gate to
enable. Do both:

1. Enable the relevant `REDDIT_ENABLE_WRITE` / `_INTERACTIONS` / `_MESSAGES` /
   `_MOD` gate and restart — `login` computes requested scopes from gates.
2. Re-run `npm run login` so the stored token carries the expanded scope set,
   then restart again.

`npm run doctor` reports `enabled gates need scopes not granted: … — re-run
login` when it can compare the granted scopes with the enabled gates. The
tool→scope mapping in [docs/scope-matrix.md](scope-matrix.md) is
**source-derived**, not live-verified; for a live catalogue use the `scopes`
CLI subcommand (`node dist/cli.js scopes`) once authenticated.

### 2.4 GATE_DISABLED / a tool is missing from `tools/list`

Gated tools are hidden from `tools/list` entirely until their gate is on. A
tool also needs user auth and (when scope info was recorded at login) the
granted scopes. Check `npm run doctor` for the effective gate list, enable the
gate, re-login if scopes changed, and restart. `REDDIT_TOOL_PROFILE`
(`minimal` / `standard` / `full`, default `full`) filters further.

## 3. Rate limits and write safeguards

### 3.1 429 and RATE_LIMITED

The REST client retries `429` with jittered exponential backoff (bounded),
honours `Retry-After` and `X-Ratelimit-*` feedback, and surfaces a `RATE_LIMITED`
error with `retryAfterMs` if the budget is still exhausted. Wait the suggested
time and reduce call volume. See
[Stage 6 Reddit outage runbook](runbooks/stage6-reddit-outage.md) for an
incident procedure.

### 3.2 Circuit breaker

Five consecutive `5xx`/network failures open a **global** circuit for 30 s;
further calls fail fast with `UNAVAILABLE` and a `retryAfterMs` hint rather than
hammering Reddit. This is global in both transports (Reddit health is not
per-user). Let the cooldown elapse; do not restart in a loop.

### 3.3 QPM budgets

- **stdio:** `REDDIT_RATE_LIMIT_QPM` — token bucket default **60 QPM**, hard
  ceiling **100** (Reddit free tier is 100 QPM per OAuth client ID).
- **HTTP:** the shared global bucket `MCP_GLOBAL_QPM` (default 80) is the hard
  client-ID ceiling; `MCP_PER_USER_QPM` (default 25) adds per-principal
  fairness. Both are capped at 100 and the per-user value cannot exceed the
  global value when both are explicitly set. A noisy principal cannot consume
  the whole global allowance.

### 3.4 Write safeguard caps and spacing

Content-creating mutations are additionally capped server-side: **5 posts/h,
30 comments/h, 10 messages/h**, with at least **15 s** between any two
content-creating actions. Violations return `RATE_LIMITED` with a wait hint
(for example `Write safeguard: hourly cap reached …` or
`Write safeguard: minimum interval …`). The history is persisted in a `0600`
JSON file (`REDDIT_SAFEGUARD_FILE`, default
`~/.config/reddit-mcp-server/safeguards.json`) and is keyed per principal in
HTTP mode. A corrupt/unreadable snapshot **fails open** (caps reset for that
process) with a loud server-side callback; a blocked mutation is never
recorded. Deletes, reports, mark-read, interactions and moderation actions are
not capped — they are covered by the limiter, gates, confirmations and audit
(see [architecture](architecture.md#safeguard-scope-documented-interpretation)).

## 4. Cache staleness

Read results are cached per class; mutations are **no-store**. Effective TTLs:

| Class | TTL |
|---|---|
| Listings | 30 s |
| Post detail | 10 s |
| Subreddit info | 300 s |
| Rules | 3 600 s |
| User lookups | 60 s |

Successful `tools/call` reads carry `_meta["reddit.cache"]` hints (always
`cacheScope: "private"`); mutations omit the hint entirely — absence means
no-store. In HTTP mode user-scoped keys are namespaced by principal and
invalidated on relink/scope change; `cacheScope` is never shared. If a result
looks stale: wait out the TTL, re-link the principal for user-scoped data, or
restart to clear the in-process cache. See
[SEP-2549 cache hints](architecture.md#sep-2549-cache-hints-p1-8--sdk-limitation-_meta-equivalent).

## 5. HTTP deployment problems

### 5.1 TLS / reverse proxy

Node binds loopback by default (`MCP_HTTP_HOST=127.0.0.1`, port 3000). A
non-loopback bind is **refused** unless you explicitly set `MCP_HTTP_HOST` —
terminate TLS at a reverse proxy instead of binding a public interface.
`MCP_PUBLIC_URL` must be an absolute `https://` URL; `http://` is accepted only
for loopback hosts with `MCP_DEV_INSECURE_HTTP=true` for local development.
`GET /healthz` is a liveness probe; `GET /readyz` returns `503` with a body
naming any failed check.

### 5.2 Host header rejected (403 "Host is not allowed.")

Host / `X-Forwarded-Host` is validated against `MCP_ALLOWED_HOSTS` before any
protocol work. Add your proxy's public host to the allow-list (defaults are
`localhost`, `127.0.0.1`, `::1`). Set `MCP_TRUST_PROXY=true` **only** when the
proxy sets `X-Forwarded-Host` and strips client-supplied values; otherwise the
header can be spoofed. A similar 403 "Origin is not allowed." comes from
`MCP_ALLOWED_ORIGINS` for browser clients — add the browser origin. Clients
that send no `Origin` are allowed.

### 5.3 JWKS unreachable / `readyz` reports `jwks: unreachable`

Readiness probes the pinned `MCP_OAUTH_JWKS_URL`, or the issuer's
`.well-known/openid-configuration` when unpinned, and requires it reachable.
Check that your AS discovery document and JWKS endpoint are reachable from the
server and that the issuer matches `MCP_OAUTH_ISSUER` byte-for-byte. **Pin
`MCP_OAUTH_JWKS_URL` in production**: discovery results are HTTPS-only,
DNS-checked and redirect-limited, but the validated IP is not pinned into the
actual fetch (a DNS-rebinding residual risk). A pinned URL is trusted
configuration and skips discovery. See
[Stage 6 residual risks](architecture.md#residual-risks-stage-6-security-review).

### 5.4 OAuth callback routing

Credentials are accepted in the `Authorization` header **only**. The sole
exception is the short-lived `code`/`state` pair on the exact onboarding
callback path; anywhere else they are rejected with
`400 invalid_request: Credentials must not be passed in the query string.`
If a browser redirect fails:

- confirm the proxy forwards the callback path and its query string unchanged;
- confirm the registered redirect URI matches the one derived byte-for-byte
  from `MCP_PUBLIC_URL`;
- remember `state` is an HMAC single-use token bound to the principal, exact
  redirect URI and a **5-minute** expiry — retrying a stale link fails closed;
- note Reddit does **not** document PKCE, so no `code_challenge` is sent; the
  signed `state` is the CSRF defence. See
  [State-bound onboarding](architecture.md#state-bound-onboarding-no-pkce).

### 5.5 Bearer 401 / `WWW-Authenticate` challenges

`/mcp` requires `Authorization: Bearer <JWT from your AS>`. A rejected token
gets a uniform, secret-free `invalid_token` challenge carrying
`resource_metadata` so clients can discover RFC 9728 Protected Resource
Metadata. The JWT must be `RS256`/`ES256` with matching `iss`, `aud`, `exp`,
`nbf` and `sub` (≤60 s clock skew). Reddit tokens are opaque and are **never**
valid MCP bearer tokens. Discovery routes (`/.well-known/*`), `/oauth/start`,
`/oauth/callback`, `/healthz` and `/readyz` are unauthenticated by design.

## 6. Diagnosing with `npm run doctor`

`npm run doctor` is the `node dist/cli.js doctor` script. It runs, in order:

1. `describeConfig()` summary — profile, NSFW policy, rate budget, gates, and
   (when relevant) the HTTP surface with **public values only**;
2. token-store check — directory `0700` / record `0600`, printing only a count
   of offenders, never record names or principal ids;
3. configuration — client credentials present, rate budget ≤ 100, active
   budgets;
4. connectivity — mints an app-only token (never echoing it); a `401/403` here
   prints a hint about wrong credentials or Reddit's 2027-01-12 registration
   deadline;
5. user authorisation — refreshes the user token, calls `/api/v1/me`, lists the
   granted scope names, and compares them with scopes required by the enabled
   gates (never printing a token);
6. reminders and an exit code: `0` if every check passed, `1` otherwise.

Typical workflow:

```bash
npm run build      # make sure dist/ matches src/ before diagnosing
npm run doctor     # inspect configuration, store permissions, connectivity, scopes
npm run login      # if user authorisation is missing or stale
npm run doctor     # confirm all checks pass
npm test           # confirm the local suite still passes after config changes
```

If `npm run doctor` passes but a tool call still fails, the error is most likely
an upstream Reddit condition (429, 5xx) or a per-principal token-store record —
see sections 3 and 2.2. For protocol-level inspection of the tool list, use
`npm run inspect` (the official MCP Inspector over the modern era).
