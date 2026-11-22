# Runbook — Stage 6 Reddit outage / rate-limit incident

**Scope:** Reddit is an **upstream resource**, not a dependency of the MCP
server's control plane. This runbook describes how the HTTP transport behaves
when Reddit is slow, rate-limiting, or down, and what operators may and may not
change during an incident.

## Key facts

- **Readiness does not depend on Reddit.** `GET /readyz` checks only: HTTP config
  validity, token key availability, token-store directory writability, and JWKS
  reachability (the authorization server). No Reddit call is made. Do **not**
  add one — a Reddit outage must never take the MCP listener out of rotation.
- `GET /healthz` is a liveness-only `{"status":"ok"}` response with no upstream
  calls. Keep both endpoints unauthenticated and fast.
- One shared global rate bucket enforces the Reddit client-ID ceiling
  (`REDDIT_RATE_LIMIT_QPM`, max 100). Per-principal buckets are **additional**
  fairness layers and cannot replace the global cap.
- The REST client retries 429/5xx/network failures with jittered backoff (at
  most 3 attempts) and honours `Retry-After`/`X-Ratelimit-*` feedback. A burst of
  consecutive failures opens a process-wide circuit breaker; subsequent calls
  fail fast until the cooldown elapses, then half-open for one probe.
- Several layers are deliberately **fail-open**: safeguard persistence, audit
  writes and availability-log writes never throw into the request path. That is
  a safety choice (never lose a legitimate read because a secondary store is
  down), not a reason to disable authentication or validation.

## Symptoms and first response

| Symptom | Likely cause | First action |
|---|---|---|
| `503` from `GET /readyz` with `jwks: unreachable` | AS/JWKS problem, **not** Reddit | Check AS reachability and `MCP_OAUTH_JWKS_URL`; discovery is one-time at startup, so restart after fixing |
| `429`/`AUTH_REQUIRED` from tools, but `/readyz` ok | Reddit rate limit or revoked grant | Do not restart; check rate-limit telemetry and wait for refill |
| Tools fail fast with a circuit-breaker message | Consecutive Reddit 5xx/network failures | Leave the breaker alone; it recovers on its own cooldown |
| Slow calls, no errors | Upstream latency / backoff | Reduce QPM, lower concurrency, check `Retry-After` |
| Auth `invalid_token` / 401 | Token/JWKS issue | Fix AS configuration; never treat as a Reddit outage |

## Procedure

### 1. Confirm the control plane is healthy

```bash
curl -fsS http://127.0.0.1:<port>/healthz
# {"status":"ok"}

curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<port>/readyz
# 200 = ready; 503 = readiness check failed (body names the failed check)
```

If `/healthz` is unhealthy, this is a **server** incident, not a Reddit outage.
If `/readyz` reports `jwks: unreachable`, fix the AS/JWKS path (see
`stage6-key-rotation.md`, Procedure 3) — Reddit is not involved.

### 2. Verify Reddit is actually the problem

From an operator host (not through the MCP server):

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://oauth.reddit.com/api/v1/me
# 401 without a token is expected; 5xx / timeouts indicate an outage
```

Review the logs for structured warnings about 429s, `Retry-After`, circuit
opening and token revocation failures. Logs are stderr-only and redacted; never
expect to see token values in them.

### 3. Rate limiting (429)

- The limiter honours `Retry-After` and `X-Ratelimit-Remaining`/`Reset`. When a
  429 is reported, the affected bucket is drained and refills on the modelled
  clock — do **not** "reset" it manually.
- Lower `REDDIT_RATE_LIMIT_QPM` (and per-principal `MCP_PER_USER_QPM`) via the
  MCP host config if multiple principals are competing for one client ID. The
  global ceiling must stay <= 100.
- Never run more than one process that shares a Reddit client ID without
  accounting for the aggregate: each process has its own in-memory bucket, so
  N processes can collectively exceed the Reddit cap even if each obeys it.

### 4. Circuit breaker

- The global breaker opens after N consecutive upstream 5xx/network failures
  and rejects calls until its cooldown elapses, then admits one probe. Per-user
  buckets do not have their own breaker (one unhealthy upstream is not one
  user's fault).
- Do not restart the server to "clear" the breaker — a restart only resets an
  in-memory counter while the upstream is still broken, and every restarted
  instance will immediately re-open it. Let the cooldown do its job.
- If the breaker re-opens immediately after every probe, the upstream is still
  unhealthy; escalate to Reddit status rather than retrying faster.

### 5. Fail-open boundaries (do not cross)

The following may fail without taking the request path down:

- Safeguard advisory-lock / history persistence (warn, continue fail-open).
- Audit log append (one structured ERROR log per failed write; the mutation
  still stands — review missing rows afterwards).
- Availability / revocation warnings (a failed Reddit revocation still removes
  the local record).

The following are **fail-closed** and must never be relaxed during an incident:

- Bearer token verification (`invalid_token` on any failure; uniform, secret-free).
- Authorization header length cap and token length cap.
- Host / Origin / forwarded-host validation and query-string credential rejection.
- Principal binding for onboarding state and per-principal cache/token/tool isolation.
- Encrypted token-record integrity (`AUTH_REQUIRED`, never a partial decrypt).

### 6. Avoid restart storms

- Do not put Reddit health in a container liveness/readiness probe. Use
  `/healthz` and `/readyz` as defined above.
- Do not configure a process supervisor to restart on tool-level 429/5xx errors.
  Those are upstream conditions, not process crashes.
- The server already drains in-flight requests on `SIGTERM` (bounded by the
  shutdown drain timeout) and closes idle keep-alives only. Use graceful
  shutdown; never `kill -9` as a routine response to slow calls.
- Roll configuration changes one instance at a time so the shared client-ID
  budget is not briefly doubled by simultaneous restarts.

### 7. Recovery checklist

- [ ] Reddit upstream returns normal statuses again (verified outside the MCP server).
- [ ] Circuit breaker closed; a probe call succeeded without opening it again.
- [ ] `/healthz` and `/readyz` both 200 throughout the incident.
- [ ] Rate-limit settings restored to the approved QPM (global <= 100).
- [ ] Audit/safeguard gaps during fail-open window identified and reviewed.
- [ ] No restart loop occurred; no raw token/secret appeared in logs or tickets.
