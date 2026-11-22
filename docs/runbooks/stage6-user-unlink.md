# Runbook — Stage 6 user unlink (principal disconnect)

**Scope:** disconnect a single authenticated principal in the HTTP / OAuth /
multi-user deployment. The CLI reports a short **hash** of the principal id;
it never prints the raw id (which may be an email/PII).

## What "unlink" does

1. Removes the local encrypted record at
   `MCP_TOKEN_STORE_DIR/users/<sha256(principalId)>.json` (0600).
2. Attempts a best-effort RFC 7009 revocation at Reddit
   (`https://www.reddit.com/api/v1/revoke_token`) using the stored refresh token
   and HTTP Basic client credentials. A `204` is success; any other status or a
   network failure is reported as a warning and **does not block deletion**.
3. Returns `removed` (local record existed and was deleted) and `revoked`
   (Reddit confirmed) independently. A corrupt record is still deleted.

Local deletion is authoritative for this server; remote revocation is the
"best-effort" half. If it fails, the Reddit grant remains valid until it is
revoked from Reddit preferences or expires — tell the user.

## Preflight

```bash
echo "transport: ${MCP_TRANSPORT:-stdio}"          # must be http for remote unlink
echo "store dir: ${MCP_TOKEN_STORE_DIR:-$HOME/.config/reddit-mcp-server/tokens}"
echo "audit log: ${REDDIT_AUDIT_LOG:-$HOME/.config/reddit-mcp-server/audit.jsonl}"
echo "client id: ${REDDIT_CLIENT_ID:+set}"          # presence only
echo "client secret: ${REDDIT_CLIENT_SECRET:+set}"  # presence only
```

You need the exact principal id from the verified token claims
(`<issuer>|<subject>`). Obtain it from your IdP / MCP host — never from a tool
argument or a guess. Do not paste it into chat or tickets.

## Procedure

### 1. Confirm the principal's current state (secret-free)

```bash
npm run build && node dist/cli.js doctor
# Expected: "Token store:" section reports directories 0700, records 0600,
# and the count of records. No principal ids or token values are printed.
```

If you have operator access to the store, `FileTokenStore.list()` returns
metadata only (`principalHash`, `redditUsername`, `grantedScopes`, timestamps,
`needsRelink`, `kid`). It never returns a refresh token, `nonce`, `ciphertext`,
or raw `aad`.

### 2. Unlink

```bash
node dist/cli.js logout --principal '<issuer>|<subject>'
```

Expected output (a digest, never the raw id):

```
Unlinked remote token record (principal digest sha256:<16 hex chars>).
```

Variants:

- `No remote token record for principal digest sha256:…` — nothing to remove
  locally (idempotent). Check whether a different issuer prefix was used.
- `HINT: Reddit revocation was unavailable or not configured; the local record was removed.` —
  local deletion succeeded, Reddit-side revocation did not. Escalate per step 4.
- `Remote unlink failed; the local token file will still be removed.` — the
  store or key could not be loaded (e.g. missing 0600 key file). The legacy
  single-user token file is still deleted; investigate the key/store config.
- `HINT: remote unlink requires MCP_TRANSPORT=http` — set HTTP transport in the
  MCP host environment and re-run.

`logout` also removes the legacy single-user auth file; that is expected and
does not affect other principals.

### 3. Verify local record deletion

```bash
# The hash below is the SHA-256 of the principal id (same as the store filename).
HASH=$(node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(process.argv[1],"utf8").digest("hex"))' '<issuer>|<subject>')
STORE="${MCP_TOKEN_STORE_DIR:-$HOME/.config/reddit-mcp-server/tokens}"
test -e "$STORE/users/$HASH.json" \
  && echo "FAIL: record still present" \
  || echo "OK: local record removed"
```

Then re-run `node dist/cli.js doctor` and confirm the record count decreased by
one. Do not read or print the record contents.

### 4. Verify remote revocation

There is no local read-back that proves Reddit revoked the grant; rely on the
command's `revoked` result. If the hint in step 2 appeared, do both:

1. Ask the user to open `https://www.reddit.com/prefs/apps` and remove the
   authorised application for this Reddit client ID. This invalidates all
   grants to the app (other principals too — coordinate before doing this).
2. Record the failed revocation in the incident/ticket with the principal
   **digest** only, plus the timestamp and HTTP status if one was reported.

### 5. `needsRelink` handling

A token record can be marked `needsRelink: true` when Reddit rejects a refresh
as invalid/expired/revoked during onboarding. After a legitimate unlink:

- The removed principal has no record, so subsequent authenticated calls that
  require a linked account fail closed with `AUTH_REQUIRED` and a
  "re-link your Reddit account" message. That is correct.
- If the user wants to reconnect, they start a **fresh** authenticated onboarding
  (`/oauth/start` → `/oauth/callback`). Onboarding state is bound to the verified
  principal id, the exact redirect URI, an expiry and a single-use nonce; a
  state minted for another principal or a replayed state is rejected.
- Do **not** try to "repair" a `needsRelink` record by copying one user's token
  into another. Envelope AAD binds the record to the principal id, and the file
  name is a one-way hash of that id — cross-principal records fail decryption.

### 6. Audit attribution

Every mutating tool call writes one JSONL row to `REDDIT_AUDIT_LOG`. The
`principal` field is `principalHash(id)` (salted digest), **never** the raw id
or subject. `clientId`, `issuer`, `requestId`, `tool`, `outcome` and `timestamp`
may also be present. When investigating the unlinked principal, filter by the
same digest produced by `principalHash` (stable within a process; set
`MCP_PRINCIPAL_SALT` if you need cross-restart stability):

```bash
AUDIT="${REDDIT_AUDIT_LOG:-$HOME/.config/reddit-mcp-server/audit.jsonl}"
[ -f "$AUDIT" ] && tail -n 100 "$AUDIT" || echo "no audit log entries"
```

Treat the audit log as sensitive (it can contain argument text). Preserve a
copy with restricted permissions if it is evidence:
`install -m 600 "$AUDIT" /secure/path/audit-unlink-<date>.jsonl`.

## Verification checklist

- [ ] Exact principal id was obtained from verified claims, not a tool argument.
- [ ] `logout --principal` reported a digest, never a raw id.
- [ ] Local record file confirmed absent; doctor record count decreased.
- [ ] Remote revocation confirmed, or the Reddit-side escalation was completed.
- [ ] `needsRelink` expectation communicated; re-link flow is the only repair.
- [ ] Audit log reviewed using hashed attribution only; no raw principal id in tickets.
