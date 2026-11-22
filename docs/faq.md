# FAQ — why it works this way

Short, source-grounded answers to the questions that come up most often. All
claims here trace back to the [README](../README.md),
[CHANGELOG](../CHANGELOG.md), [architecture](architecture.md) or
[Stage 6 spike](stage6-spike.md). For something that is actually broken, see
[Troubleshooting](troubleshooting.md).

### Why are the mutating gates off by default?

Safety and policy. Every mutating domain — write, interactions, messages,
moderation — has an independent gate (`REDDIT_ENABLE_WRITE`, `…_INTERACTIONS`,
`…_MESSAGES`, `…_MOD`), all off by default; gated tools are hidden from
`tools/list` until enabled. Vote and DM tools in particular sit at the edge of
Reddit's Responsible Builder Policy: automated voting/messaging can be
classified as manipulation. They are implemented because of a project
requirement, but gated, confirmation-guarded (`confirm: true`), capped and
audited. See the [README security model](../README.md#security-model) and
[architecture — tool surface governance](architecture.md#tool-surface-governance-plan-107).

### Why is there no PKCE in the HTTP onboarding flow?

Reddit does not document PKCE. The [Stage 6 spike](stage6-spike.md#31-pkce--not-implemented-and-not-documented-by-reddit)
verified the canonical (archived) OAuth wiki and the existing login code sends
no `code_challenge`. Instead, the CSRF `state` is a signed, single-use HMAC
token binding the principal id, the exact `redirect_uri`, a 5-minute expiry and
a random nonce; the callback verifies and atomically consumes it before
redeeming the code. The redirect URI is derived byte-for-byte from
`MCP_PUBLIC_URL`. See [architecture — state-bound onboarding](architecture.md#state-bound-onboarding-no-pkce).

### Why is stdio the default transport?

Local-first, zero-config operation. With stdio an MCP host spawns the binary
directly; credentials stay in a `0600` auth file and no listener, TLS or
identity provider is needed. Streamable HTTP is an **additional** Stage 6 mode
selected with `MCP_TRANSPORT=http`, for team/multi-user deployment behind a
reverse proxy. It serves the same tool registry and does not change the stdio
transport or protocol surface (shared auth, logger and safeguards modules did
change in v1.1.0). See the [README remote deployment section](../README.md#remote--http-deployment-stage-6)
and the [1.1.0 changelog](../CHANGELOG.md#110---2026-11-23).

### Why 39 tools?

They are the complete surface the project set out to cover: **14 read, 7 write,
5 interactions, 13 moderation**. The number is not an exposure decision — most
of them are hidden by default. `REDDIT_TOOL_PROFILE` narrows the catalogue
further (`minimal` = 8 core reads, `standard` = 20, `full` = 39, the default),
and the gates, user-auth requirement and (when recorded at login) OAuth scopes
filter `tools/list` again. See the [README tool catalogue](../README.md#tool-catalogue-39)
and the [generated tool reference](tools.md).

### Why is there no anonymous mode?

Every Reddit call uses a registered Reddit app's `REDDIT_CLIENT_ID` /
`REDDIT_CLIENT_SECRET`. Public reads use an **app-only** token, but that still
requires registered credentials; user-scoped reads and all mutations require
the authorisation-code `login` flow. In HTTP mode there is a second layer:
`/mcp` requires a JWT from **your** OIDC authorization server — Reddit's opaque
tokens are never MCP bearer tokens, and Protected Resource / AS metadata never
points at Reddit. See [What this is](../README.md#what-this-is--and-what-it-is-not)
and [architecture — two-layer authentication](architecture.md#two-layer-authentication).

### What happens when the Reddit Data API sunset arrives?

Reddit is retiring the public Data API (new access requests closed
2026-10-31; unregistered apps lose access from **2027-01-12**; all public
access ends **March 2027**). The server depends on a narrow `RedditDataPort`
interface, with a single Reddit-aware `RedditApiAdapter` and hard-coded auth
endpoints. When the current source ends, a replacement source (for example a
Devvit-based bridge, approved commercial access, or an export-based reader)
can implement the same port without touching tools, safeguards or output
contracts. The project makes no claim that a replacement is available today.
See the [README platform warning](../README.md), [architecture — port/adapter seam](architecture.md#the-portadapter-seam-plan-102)
and the [plan's Devvit analysis](research-and-plan.md#64-devvit--the-migration-path-and-why-it-cannot-be-this-project).

### How does multi-user isolation work in HTTP mode?

The verified L1 JWT's `iss|sub` becomes a `Principal` carried through request
context. Each principal gets its own Reddit refresh-token record in the
encrypted `FileTokenStore` (AES-256-GCM, fresh nonce per write, AAD binding
principal id and record version, `0600` files in `0700` dirs, `kid`-based
rotation). Cache keys, safeguard history and `lastMutationAt`, tool
availability and token managers are all principal-scoped; audit records carry
an HMAC `principalHash`, never the raw id. Missing or `needsRelink` records fail
closed with a single `AUTH_REQUIRED`; there is no shared-token fallback and no
cross-principal bleed. Token managers are process-local, so multi-replica
deployments must invalidate/restart every instance after rotation or unlink.
See [architecture — principal scoping](architecture.md#principal-scoping-of-shared-layers)
and the [residual risks](architecture.md#residual-risks-stage-6-security-review).

### Why was MRTR / `input_required` confirmation deferred?

The SDK does implement it, but client-UI support is the blocker: there was no
evidence the MCP Inspector renders an embedded typed confirmation prompt and
drives a round-trip. On legacy connections the SDK shim re-enters the *same*
handler server-side after a client response, which is unsafe for non-idempotent
mutations protected by one-shot caps, spacing and audit state. `confirm:
z.literal(true)` works identically in both protocol eras and is already
tested, so the project kept it and deferred MRTR. Revisit when clients support
it and mutation handlers are re-entrancy-safe. See
[architecture — MRTR decision](architecture.md#mrtr--input_required-decision-p2-11-defer).

### Why can't Reddit be the authorization server for the MCP server?

Reddit access and refresh tokens are opaque strings: no `iss`, no JWKS, no
discovery — it is not an OIDC/JWT issuer. The correct three-party model is:
**your** OIDC AS issues short-lived RS256/ES256 JWTs; this server is the OAuth
2.1 **Resource Server** (SDK bearer gate plus an in-house `jose` verifier,
RFC 9728 metadata, RFC 8707 resource checks); Reddit remains the opaque-token
**upstream** (L2). Pointing PRM or AS metadata at Reddit would be incorrect.
See [architecture — Stage 6](architecture.md#stage-6--remote-http-transport-implemented)
and the [spike's C2 verdict](stage6-spike.md#42-jwt-verification).

### Why is the tool→scope matrix only "source-derived"?

No live Reddit credentials were available during implementation, so every cell
in [docs/scope-matrix.md](scope-matrix.md) is tagged `source-only` — derived
from each tool's declared `requiredScopes`, never confirmed against the live
API. The `modconfig` scope question (used by
`reddit_mod_set_post_moderation` for NSFW/spoiler state) is likewise inferred,
not verified. With real credentials, run `npm run build` and then the CLI
subcommand `node dist/cli.js scopes`, compare the output with the matrix, then
upgrade cell tags to `verified` with the probe date. See the
[changelog's live verification gaps](../CHANGELOG.md#live-verification-gaps).

### Is the npm package published?

No. The intended scoped name is `@shinzero/reddit-mcp-server` (owned by the
`shinzero` npm account); the **unscoped** name `reddit-mcp-server` belongs to a
different project. As of v1.1.0 the scoped package is **not on the npm registry**
and npm publishing setup is still pending — no release is claimed anywhere in
these docs. Install from source until a release is verified. Releases are
intended to use **GitHub Actions OIDC trusted publishing**, so no npm automation
token or `NPM_TOKEN` environment secret is stored. The publication procedure and
its verification gate are in [docs/publishing.md](publishing.md). See also the
[README npx note](../README.md#quick-start).

### Does it work with older MCP clients?

Yes. The same tool registry is served in both protocol eras. Modern
(2026-07-28) clients get `server/discover`, `resultType`, real
`ttlMs`/`cacheScope` fields on cacheable list/discover results, and the
`reddit://status` cache hint. Legacy (2025-era `initialize`) clients get the
same tools, structured content, text digests, error codes and `_meta` markers,
but without the modern wire-only cache/`resultType` vocabulary. No feature is
modern-only at the *tool contract* level. MRTR is unused in both eras. See
[architecture — compatibility matrix](architecture.md#compatibility-matrix-p3-15).
