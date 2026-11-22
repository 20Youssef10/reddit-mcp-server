# Runbook — Token revocation & credential rotation

This runbook covers two procedures for invalidating Reddit credentials used by
`reddit-mcp-server`:

- **[Procedure A — routine rotation](#procedure-a--routine-rotation)** (scheduled key rotation, migrating machines, or a user asked to be signed out).
- **[Procedure B — suspected compromise](#procedure-b--suspected-compromise)** (token/secret leak, unexpected mutations, or unauthorised access).

No command in this runbook prints a secret value. Tokens and client secrets are
handled via files with mode `0600`, environment variables, or your secret
manager — never echoed to stdout or committed.

## Assets involved

| Asset | Location | Controlled by |
|---|---|---|
| Refresh token (file) | `~/.config/reddit-mcp-server/auth.json` (mode `0600`) | `REDDIT_AUTH_FILE` override; written by `npm run login` |
| Refresh token (env override) | `REDDIT_REFRESH_TOKEN` in the MCP host / shell / `.env` | Takes precedence over the file (see `src/config/index.ts`) |
| Reddit app credentials | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` | Reddit app settings at https://www.reddit.com/prefs/apps |
| Audit log | `~/.config/reddit-mcp-server/audit.jsonl` | `REDDIT_AUDIT_LOG` override; one JSON object per mutating call |

**Key fact:** `npm run logout` only deletes the local token file. It does **not**
revoke the token on Reddit's side, and it does **not** clear a
`REDDIT_REFRESH_TOKEN` environment override. To fully invalidate access you
must also remove the env override and revoke the app's access in Reddit
preferences. Rotating the client secret invalidates every token issued to that
client ID.

## Preflight — identify your configuration

Run these from the repository root. They report presence only, never values:

```bash
echo "auth file: ${REDDIT_AUTH_FILE:-$HOME/.config/reddit-mcp-server/auth.json}"
echo "audit log: ${REDDIT_AUDIT_LOG:-$HOME/.config/reddit-mcp-server/audit.jsonl}"
if [ -n "${REDDIT_REFRESH_TOKEN:-}" ]; then
  echo "REDDIT_REFRESH_TOKEN: SET (env override is active)"
else
  echo "REDDIT_REFRESH_TOKEN: unset"
fi
```

Find where the env override is set (MCP host config, shell profile, `.env`, or
your secret manager) before proceeding — a stale override will keep the old
token alive even after the file is deleted.

Stop the MCP server (and any MCP host using it) before changing credentials so
no process re-reads or refreshes the old token mid-procedure.

---

## Procedure A — routine rotation

Use for scheduled rotation, decommissioning a machine, or signing a user out.

### A1. Remove the environment override

Delete the `REDDIT_REFRESH_TOKEN` line from every place it is set (MCP host
`env` block, `~/.bashrc`/`~/.zshrc`, `.env`, secret manager entry). Verify:

```bash
echo "${REDDIT_REFRESH_TOKEN:+still set in this shell — unset it}"
# Expected (after unsetting): no output
```

For the current shell only, you can also run `unset REDDIT_REFRESH_TOKEN`, but
remember to remove it from its persistent source too.

### A2. Delete the local token file

```bash
npm run logout
# Expected:
# > reddit-mcp-server@1.0.0 logout
# Removed token file (/home/<user>/.config/reddit-mcp-server/auth.json).
```

Confirm the file is gone (the command is idempotent):

```bash
test -e "${REDDIT_AUTH_FILE:-$HOME/.config/reddit-mcp-server/auth.json}" \
  && echo "WARNING: auth file still present" || echo "auth file removed"
# Expected: auth file removed
```

### A3. (Optional but recommended) Revoke the old grant at Reddit

If the token was ever copied off this machine, revoke the app's access in Reddit
preferences before re-authorising: https://www.reddit.com/prefs/apps → remove
the authorised application for your client ID. This invalidates the old refresh
token server-side.

### A4. Re-authorise and verify

```bash
npm run login       # one-time browser flow; writes a fresh 0600 token file
npm run doctor      # verify config, connectivity, granted scopes
# Expected (exit 0):
#   [ok]   REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET present
#   [ok]   user token refreshed
#   [ok]   all scopes required by the enabled gates are granted
```

`doctor` reports token status as ok/fail but does **not** print token values or
any fragment of a token. If it exits non-zero, follow the `[FAIL]` lines and the
printed `HINT`s; do not paste credentials or token output into chat or tickets.

### A5. Review the audit log

Check for any mutations you do not recognise during the window the old token was
active:

```bash
AUDIT="${REDDIT_AUDIT_LOG:-$HOME/.config/reddit-mcp-server/audit.jsonl}"
[ -f "$AUDIT" ] && tail -n 50 "$AUDIT" || echo "no audit log entries"
```

Each line is one JSON object (`timestamp`, `tool`, `user`, `outcome`, ...). The
log can contain argument text, so treat it as sensitive and preserve it with
restricted permissions.

---

## Procedure B — suspected compromise

Use when a token or client secret may have leaked, or when you see mutations you
did not initiate. Contain first, then investigate, then restore.

### B1. Contain — stop access

1. Stop the MCP server and disconnect it from all MCP hosts.
2. **Revoke the app's access at Reddit:** sign in to the affected Reddit account,
   open https://www.reddit.com/prefs/apps, and remove/revoke access for the app
   tied to your `REDDIT_CLIENT_ID`. This invalidates all user tokens (including
   refresh tokens) issued to that app.
3. **Rotate the client secret:** in the same Reddit app settings page, reset /
   rotate the client secret. Copy the new value directly into your secret
   manager or the MCP host `env` block — never into shell history, chat, or a
   tracked file. Updating `REDDIT_CLIENT_SECRET` invalidates tokens for the old
   secret everywhere.

### B2. Remove all local copies of the token

```bash
# Clear the env override (and its persistent source — MCP host env, .env, shell profile)
unset REDDIT_REFRESH_TOKEN
echo "${REDDIT_REFRESH_TOKEN:+still set}"
# Expected: no output

npm run logout
# Expected: Removed token file (...).
```

If `logout` reports the file was already absent, that is fine — the Reddit-side
revocation in B1 is what guarantees the token cannot be refreshed.

### B3. Investigate with the audit log

```bash
AUDIT="${REDDIT_AUDIT_LOG:-$HOME/.config/reddit-mcp-server/audit.jsonl}"
[ -f "$AUDIT" ] && cat "$AUDIT" || echo "no audit log entries"
```

- Look for mutating `tool` entries (`reddit_submit_*`, `reddit_vote`,
  `reddit_send_message`, `reddit_mod_*`) with timestamps or `user` values you do
  not recognise.
- Note any `outcome: "error"` entries with auth-related `errorCode`s; a burst can
  indicate brute-force or a revoked/expired token.
- Preserve a copy as evidence with restricted permissions:
  `install -m 600 "$AUDIT" /secure/path/audit-incident-<date>.jsonl`.
  The log may contain argument text — handle it as sensitive.

### B4. Restore with least privilege

1. Put the rotated `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` into the secret
   store / MCP host `env` (no other changes).
2. Re-authorise with `npm run login`. Grant only the scopes you need — leave
   `REDDIT_ENABLE_WRITE`, `_INTERACTIONS`, `_MESSAGES`, `_MOD` **off** until the
   investigation is closed (gates control both exposure and requested scopes).
3. Verify:

```bash
npm run doctor
# Expected (exit 0): client credentials present, app + user tokens minted,
# granted scopes satisfy every enabled gate.
```

4. Optionally enumerate the live scope catalogue to confirm what Reddit reports:

```bash
npm run build && node dist/cli.js scopes
# Expected: sorted, name/description-only listing from GET /api/v1/scopes.
# No token or secret value is printed.
```

5. Re-enable gates one at a time, verifying with `npm run doctor` after each.

### B5. Follow-up

- Decide whether to keep the compromised Reddit app deleted permanently or
  recreate it with a new client ID.
- Record the incident timeline (revocation time, secret rotation time, audit
  findings) using your normal incident process.
- If the leak included the client secret, audit **all** deployments using that
  client ID — they all need the new secret.

---

## Verification checklist

- [ ] MCP server stopped during the change.
- [ ] `REDDIT_REFRESH_TOKEN` removed from every persistent source (not just the current shell).
- [ ] `npm run logout` run; token file confirmed absent.
- [ ] Reddit-side access revoked and (Procedure B) client secret rotated.
- [ ] New credentials stored via secret manager / MCP host `env`, never in tracked files.
- [ ] `npm run login` re-authorised with least-privilege gates.
- [ ] `npm run doctor` exits 0 with no `[FAIL]` lines.
- [ ] Audit log reviewed (and preserved for Procedure B).
