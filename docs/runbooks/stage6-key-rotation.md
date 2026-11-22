# Runbook — Stage 6 key rotation (KEK, Reddit client secret, AS signing keys)

**Scope:** the HTTP / OAuth Resource Server / multi-user deployment added in
Stage 6. This runbook covers the three independent key families and a rollback
path. It never prints a key, secret, token, or raw principal id.

> Invariants to preserve throughout: encrypted records carry a public `kid`;
> the active key and any retired keys are held in a `Keyring` so old records stay
> readable; records are lazily re-encrypted on read; the raw key material is
> never logged, echoed in an error, or committed.

## Asset map

| Asset | Config / storage | Notes |
|---|---|---|
| Token-store KEK (active) | `MCP_TOKEN_KEY` (base64 or 32-byte literal) **or** `MCP_TOKEN_KEY_FILE` (0600 regular file) | Required for `MCP_TRANSPORT=http`. Public identifier: `MCP_TOKEN_KEY_ID` (kid). |
| Encrypted per-user records | `MCP_TOKEN_STORE_DIR/users/<sha256(principalId)>.json` (0600) | Only the refresh token is encrypted; `kid`, `aad`, `nonce`, `ciphertext` are envelope fields. |
| Reddit app credentials | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` | Used for upstream refresh and best-effort RFC 7009 revocation. |
| AS signing keys / JWKS | `MCP_OAUTH_ISSUER`, optional pinned `MCP_OAUTH_JWKS_URL`, `MCP_OAUTH_AUDIENCE` | Discovery is performed **once at startup**; a change of issuer or discovery result needs a restart. |
| Audit digest salt | `MCP_PRINCIPAL_SALT` (internal, undocumented) | Changing it breaks correlation of historical `principal` hashes — treat like a key. |

Preflight (presence only, never values):

```bash
echo "transport: ${MCP_TRANSPORT:-stdio}"
echo "token key: ${MCP_TOKEN_KEY:+env-set}${MCP_TOKEN_KEY_FILE:+file-set}"
echo "token kid: ${MCP_TOKEN_KEY_ID:-<auto-fingerprint>}"
echo "jwks: ${MCP_OAUTH_JWKS_URL:-<discovery>}"
```

Record the current `kid` from `npm run doctor` / the record metadata (a short
fingerprint is safe; the key value is not). Stop accepting new traffic or put
the server behind a maintenance window before a KEK change if you need a clean
cutover — the code itself supports rolling restarts (see below).

---

## Procedure 1 — rotate the token-store KEK (new kid, dual-read, lazy re-encrypt)

The store uses AES-256-GCM with a fresh 96-bit nonce per write. `Keyring.rotate()`
returns a **new** keyring whose retired keys are the previous keys; `get()`
decrypts old `kid`s and immediately rewrites them under the active key without
bumping `updatedAt`.

1. **Generate the new key** in your secret manager (32 random bytes, base64).
   Do not paste it into a shell, chat, or tracked file. Write it to a `0600`
   file or inject it as `MCP_TOKEN_KEY` through the MCP host's `env` block.
2. **Choose a new kid** that is different from the current one, e.g.
   `MCP_TOKEN_KEY_ID=kid-2026-11-22-b`. A stable explicit kid is required for a
   clean dual-read; if you rely on the auto-fingerprint, the new key yields a
   new kid automatically.
3. **Deploy with dual-read:** set the new key as active and keep the previous
   key available as a retired key in the running `Keyring` (the in-process
   `rotateKey()` helper does this). A rolling restart where one instance still
   has the old key is safe: that instance can still read records written by the
   new key only if it also has the new key, so **overlap the two keys in every
   instance before switching any writer**.
4. **Verify reads** via `npm run doctor` and by exercising a representative
   `reddit_get_me` call for at least one linked principal. A tampered/foreign or
   undecryptable record surfaces as one generic `AUTH_REQUIRED` message — never
   as ciphertext, nonce, or key material.
5. **Confirm lazy re-encryption:** `FileTokenStore.get()` rewrites any record
   whose `kid` differs from the active kid. Poll record metadata (the public
   `kid` field only) until no active record carries the old kid. Do not print
   `aad`, `nonce`, or `ciphertext`.
6. **Retire the old key** only after step 5. Remove it from the keyring and from
   the secret manager if it is no longer needed for backups. Records still
   under the old kid will then fail closed with `AUTH_REQUIRED` and require a
   re-link.

### Rollback (KEK)

- If the new key has not written any record: restore the previous
  `MCP_TOKEN_KEY`/`MCP_TOKEN_KEY_FILE` and `MCP_TOKEN_KEY_ID`, restart, and
  verify reads.
- If the new key has written records: keep **both** keys in the keyring
  (new active, old retired) and roll back only the active pointer. Records under
  either kid remain readable while both keys are present. Never delete the old
  key first.
- A full revert of already-re-encrypted records requires restoring their
  pre-rotation backup; do not attempt to "decrypt with the old key" a record
  whose `kid` names the new key.

---

## Procedure 2 — rotate the Reddit client secret

`REDDIT_CLIENT_SECRET` authenticates upstream token refresh and the optional
revocation call. Rotating it at Reddit invalidates grants issued to the client
ID, so every linked principal must re-link.

1. Rotate the secret in Reddit app settings (`https://www.reddit.com/prefs/apps`).
2. Store the new value directly in your secret manager / MCP host `env` block as
   `REDDIT_CLIENT_SECRET`. Never echo it (the CLI and logger redact it, but shell
   history does not).
3. Restart the server so all processes use the same secret. Mixed old/new
   secrets cause intermittent `AUTH_REQUIRED` and failed revocation.
4. Expect linked principals to report `needsRelink: true` on their next call.
   Each affected user completes the authenticated onboarding flow again
   (`/oauth/start` → `/oauth/callback`); see `stage6-user-unlink.md`.
5. Verify with `npm run doctor` (presence check only) and one upstream read.

### Rollback (client secret)

Re-issue the previous secret at Reddit if possible, restore it to the secret
manager, and restart. Principals whose grants were already revoked by the
rotation must re-link regardless — restoring the secret cannot restore a
revoked Reddit grant.

---

## Procedure 3 — rotate authorization-server signing keys / JWKS

The MCP server verifies RS256/ES256 JWTs against the pinned JWKS or a one-time
discovery result. Algorithm confusion (`none`, HS256), unknown `kid`, issuer,
audience, `exp`/`nbf` and `sub` are enforced; every rejection is one uniform,
secret-free `invalid_token`.

1. **Publish the new signing key at the AS** with a **new `kid`**, keeping the
   old public key in the JWKS during the overlap window. Do not remove the old
   key from the JWKS until all previously issued tokens have expired.
2. **If `MCP_OAUTH_JWKS_URL` is pinned:** no change is needed if the URL serves
   both keys. If you pin a specific key URL, update it to the new URL; the
   verifier fetches it on demand with the same SSRF guards.
3. **If discovery is used:** the well-known document is fetched **once at
   construction**. After changing issuer discovery output or `MCP_OAUTH_ISSUER`,
   restart the server. Discovery is HTTPS-only, DNS-checked, limited to two
   redirects and 64 KiB with a 3s deadline; a failure is a fail-closed
   configuration error, never a token error.
4. **Verify:** issue a fresh token signed with the new key and confirm
   `reddit_get_me` succeeds; confirm the old key still verifies already-issued
   tokens during overlap; confirm a token signed with an unknown `kid` is
   rejected with `invalid_token`.
5. **Complete:** after all old tokens expire, remove the retired public key from
   the AS JWKS. No local key material exists to clean up — the server only ever
   held public keys.

### Rollback (AS keys)

Keep the old JWKS published during the whole rollout. Rolling back means
restoring the previous `MCP_OAUTH_JWKS_URL`/issuer/discovery values and
restarting; tokens signed by either key continue to verify while both public
keys are present. If the old key was removed from the JWKS, re-publish it before
rolling back.

---

## Post-rotation checklist

- [ ] New key/secret was generated in a secret manager and never printed or committed.
- [ ] New `kid` differs from the old one; dual-read overlap was verified.
- [ ] Representative authenticated call succeeded after each rotation.
- [ ] Records under the retired kid were re-encrypted before the old key was removed.
- [ ] `needsRelink` users were informed and completed onboarding after the client-secret rotation.
- [ ] AS JWKS retained the retired public key until all old tokens expired.
- [ ] Logs/audit were checked for secret strings (they must be absent).
