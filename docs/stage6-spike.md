# Stage 6 verification spike — Streamable HTTP + OAuth 2.1 API note

**Status:** research complete. **Date:** 2026-11-22. **Scope:** read-only inspection of the actually installed `node_modules` + existing `src/**` + the repo's own design docs, plus one web fetch of Reddit's public canonical OAuth wiki. No `src/**`, `package.json`, or test file was modified by this spike.

**Decision this spike serves:** can Stage 6 be coded directly against the APIs that `@modelcontextprotocol/server@2.4.0` actually installs, and are the three suspected errors in `docs/architecture.md` / `docs/research-and-plan.md` real?

**Bottom line:** C1 is **mostly wrong** (the symbols and headers all exist, but the doc composes them incorrectly); C2 is **directionally right but overstated** (the SDK has substantial *Resource Server* OAuth plumbing, but no token verifier — Reddit is still not an AS); C3 is **correct** (per-user buckets cannot enforce a client-ID-wide ceiling).

---

## 0. Installed packages (verified from `package.json` files on disk)

| Package | Version | Notes |
|---|---|---|
| `@modelcontextprotocol/server` | 2.4.0 | runtime dep; main exports at `dist/index.d.mts` |
| `@modelcontextprotocol/core` | 2.4.0 | transitive dep of server; Zod schemas incl. OAuth/PRM |
| `@modelcontextprotocol/client` | 2.4.0 | **dev** dep; pulls in `jose` |
| `@modelcontextprotocol/inspector` | 2.16.0 | dev dep |
| `@modelcontextprotocol/ext-apps` | 2.0.4 | transitive |
| `@modelcontextprotocol/ext-tasks` | 0.2.3 | transitive |
| `@modelcontextprotocol/node` | **NOT INSTALLED** | needed for `toNodeHandler` / `toWebRequest` |
| `@modelcontextprotocol/express` / `fastify` / `hono` | **NOT INSTALLED** | optional adapters named in the SDK README:15-16 |
| `jose` | 6.2.18 | transitive **via dev dep `@modelcontextprotocol/client`** (`npm ls jose`); not a direct dep |
| `jsonwebtoken` | **NOT INSTALLED** | — |

Source: `package.json`, `node_modules/@modelcontextprotocol/*/package.json`, `npm ls jose`.

---

## 1. Streamable HTTP transport — exact installed API

All symbols below are exported from the **main** entry `@modelcontextprotocol/server` (export list: `node_modules/@modelcontextprotocol/server/dist/index.d.mts:810`).

### 1.1 The high-level entry: `createMcpHandler` (this is the right Stage 6 entry)

```ts
declare function createMcpHandler(
  factory: McpServerFactory,
  options?: CreateMcpHandlerOptions
): McpHttpHandler;
```
— `node_modules/@modelcontextprotocol/server/dist/createMcpHandler-DzlXH0KL.d.mts:495`

```ts
type McpServerFactory = (ctx: McpRequestContext) =>
  McpServer | Server | Promise<McpServer | Server>;

interface McpRequestContext {
  era: 'legacy' | 'modern';
  authInfo?: AuthInfo;
  requestInfo?: Request;
}
```
— same file, `:233` and `:206-224`. Zero-argument factories remain assignable (`:201-204`).

```ts
interface CreateMcpHandlerOptions {
  legacy?: 'stateless' | 'reject';   // default 'stateless'
  onerror?: (error: Error) => void;
  responseMode?: 'auto' | 'sse' | 'json';  // default 'auto'
  bus?: ServerEventBus;
  maxSubscriptions?: number;         // default 1024
  keepAliveMs?: number;              // default 15000, 0 disables
  maxRequestBodySize?: number;       // default 4194304 (4 MiB)
}
```
— same file, `:254-325`.

```ts
interface McpHttpHandler {
  fetch: (request: Request, options?: McpHandlerRequestOptions) => Promise<Response>;
  close: () => Promise<void>;
  notify: ServerNotifier;
  bus: ServerEventBus;
}
interface McpHandlerRequestOptions {
  authInfo?: AuthInfo;      // strictly pass-through; NO token verification
  parsedBody?: unknown;
}
```
— same file, `:336-360` and `:235-244`. The "no token verification" guarantee is explicit at `:491-493`.

**Per-request semantics:** the factory is invoked **once per HTTP request** by `createMcpHandler` (`:196-199`, `:227-230`). This is the direct analogue of `serveStdio` invoking it once per connection. There is no `sessionIdGenerator` on this entry — it is per-request by construction.

**Node mounting** (important gap): `handler.fetch` is a web-standard `Request → Response` function. The SDK says to wrap it once with `toNodeHandler(handler)` from `@modelcontextprotocol/node` for Express/Fastify/plain `node:http` (`:333-335`, `:457-460`). **That package is not installed** — adding it (or hand-converting `IncomingMessage` to a Web `Request`) is a Stage 6 dependency decision.

### 1.2 Low-level building blocks (also real, but alternatives — not options to `createMcpHandler`)

`WebStandardStreamableHTTPServerTransport` — `dist/index.d.mts:655-789`:

```ts
interface WebStandardStreamableHTTPServerTransportOptions {
  sessionIdGenerator?: (() => string) | undefined; // omit → STATELESS mode
  onsessioninitialized?: (sessionId: string) => void | Promise<void>;
  onsessionclosed?: (sessionId: string) => void | Promise<void>;
  enableJsonResponse?: boolean;       // default false (SSE preferred)
  eventStore?: EventStore;            // enables resumability (opt-in)
  allowedHosts?: string[];            // deprecated
  allowedOrigins?: string[];          // deprecated
  enableDnsRebindingProtection?: boolean; // deprecated
  retryInterval?: number;
  keepAliveMs?: number;               // default 15000
  maxRequestBodySize?: number;        // default 4194304
  supportedProtocolVersions?: string[];
}
declare class WebStandardStreamableHTTPServerTransport implements Transport {
  constructor(options?: WebStandardStreamableHTTPServerTransportOptions);
  handleRequest(req: Request, options?: HandleRequestOptions): Promise<Response>;
  setScopeChallengeResolver(resolver: ScopeChallengeHandler): void;
  setSupportedProtocolVersions(versions: string[]): void;
  closeSSEStream(requestId: RequestId): void;
  closeStandaloneSSEStream(): void;
  // plus Transport: start/send/close
}
```
— options at `:495-581`, class at `:655-789`. Stateful vs stateless documented at `:602-629`; the stateless idiom is literally `new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined })` (`:624-628`). `HandleRequestOptions = { parsedBody?: unknown; authInfo?: AuthInfo }` (`:585-595`).

`PerRequestHTTPServerTransport` — `dist/createMcpHandler-DzlXH0KL.d.mts:50-100`:

```ts
type PerRequestResponseMode = 'auto' | 'sse' | 'json';
interface PerRequestHTTPServerTransportOptions {
  classification: MessageClassification;   // from classifyInboundRequest()
  responseMode?: PerRequestResponseMode;    // default 'auto'
  keepAliveMs?: number;                     // default 15000
}
interface PerRequestMessageExtra {
  request?: globalThis.Request;
  authInfo?: AuthInfo;   // pass-through; transport never derives it from headers
}
declare class PerRequestHTTPServerTransport implements Transport {
  constructor(options: PerRequestHTTPServerTransportOptions);
  handleMessage(message: JSONRPCRequest | JSONRPCNotification,
                extra?: PerRequestMessageExtra): Promise<Response>; // STRICTLY SINGLE-USE
  writeCommentFrame(comment: string): void;
}
```
— `:18-27`, `:29-41`, `:50-100`. This is what `createMcpHandler` uses internally for the modern leg; it is exported for hand-wired compositions (`:483-489`). It is **not** an option you pass to `createMcpHandler`.

Supporting exports for hand-wired routing: `classifyInboundRequest` (`MessageClassification`), `isLegacyRequest(request, parsedBody?, options?)` (`createMcpHandler-DzlXH0KL.d.mts:450`), `isJsonContentType`, `legacyStatelessFallback(factory, onerror?, options?)` (`:370`), `readRequestBody` (`index.d.mts:800-805`).

### 1.3 HTTP headers the SDK actually reads and emits

**Reads on modern requests** — `node_modules/@modelcontextprotocol/server/dist/index.mjs:935-941`:

```js
function standardHeadersOf(request) {
  return {
    protocolVersionHeader: request.headers.get("mcp-protocol-version") ?? void 0,
    mcpMethodHeader:        request.headers.get("mcp-method")        ?? void 0,
    mcpNameHeader:          request.headers.get("mcp-name")          ?? void 0
  };
}
```

The declared shape is `InboundHttpRequest` at `dist/mcp-BCJHyo7l.d.mts:1212-1223` (`protocolVersionHeader`, `mcpMethodHeader`, `mcpNameHeader`).

**Are they required?** Yes, per the SDK's own source comments — `dist/src-DdvbAHrR.mjs:4947` states SEP-2243 requires `MCP-Protocol-Version` and `Mcp-Method` on every modern *request* POST, and `Mcp-Name` only for methods mirroring `params.name` / `params.uri` / `params.taskId` (source table at `:5031-5054`); notification POSTs are exempt. Enforcement sites: presence checks at `:5133-5148`, cross-checks at `:5196-5259`. So the doc's header names are **real**, not invented.

**`Mcp-Session-Id`:** emitted by the stateful WebStandard transport (`dist/index.mjs:351, 394, 597, 769`) and read at `:666`. Validation is skipped entirely when `sessionIdGenerator === undefined` (`:661`). Therefore: the header still exists in the SDK for 2025-era stateful sessions, but is **absent** on the stateless/modern path. "Removed in 2026-07-28" is true for the modern wire, not globally.

**Emitted auth challenge:** `WWW-Authenticate: Bearer …` built in `dist/mcp-oHn3ureC.mjs:314` and emitted on 401/403 at `:381` and `:388` (with `resource_metadata` when configured). `Authorization` is read at `:424`.

**Corrected header list (modern 2026-07-28 path):**

| Header | Direction | Rule |
|---|---|---|
| `Content-Type: application/json` | client → server | required for POST (415 otherwise); hand-wired compositions must check it (`createMcpHandler-DzlXH0KL.d.mts:404-406`) |
| `MCP-Protocol-Version` | client → server | required on modern request POSTs; 400 if unsupported (`:760-773`) |
| `Mcp-Method` | client → server | required on modern request POSTs; must equal JSON-RPC `method` |
| `Mcp-Name` | client → server | required only for methods whose `params.name`/`uri`/`taskId` it mirrors; supports `=?base64?…?=` sentinel |
| `Authorization: Bearer …` | client → server | read by the auth gate before `handler.fetch`, **not** by the handler itself |
| `WWW-Authenticate: Bearer …` | server → client | on 401/403, with `resource_metadata` (RFC 9728) |
| `Mcp-Session-Id` | — | **do not use** on the stateless modern path; legacy stateful only |
| `Last-Event-ID` | — | resumability only, opt-in via `eventStore`; not part of a stateless deployment |

We found **no** `x-mcp-header` handling in the installed server package; that claim in `docs/research-and-plan.md:214` is unverified against this SDK.

### 1.4 `serveStdio` → HTTP call shape

Current (`src/index.ts:30-35`):
```ts
serveStdio(() => createMcpServerInstance(deps), { legacy: 'serve', onerror });
```

Analogous HTTP shape:
```ts
import { createMcpHandler } from '@modelcontextprotocol/server';

const handler = createMcpHandler(
  (ctx) => createMcpServerInstance(deps, ctx.authInfo), // per-request instance; deps SHARED
  { legacy: 'stateless', responseMode: 'auto', onerror }
);
// web-standard:
const response = await handler.fetch(request, { authInfo });
// node:http / Express / Fastify: wrap once with toNodeHandler(handler)
//   from @modelcontextprotocol/node — NEW DEPENDENCY, NOT INSTALLED.
// shutdown: await handler.close()
```
The factory keeps the same tool/resource registration; only the entrypoint changes (`:477-489`). `createMcpServerInstance` currently takes only `deps` (`src/server.ts:144`), so a small signature change is needed to thread `ctx.authInfo` into per-user tool context.

---

## 2. OAuth 2.1 Resource Server support in the installed SDK

**Verdict: substantial RS-side plumbing exists; JWT verification does NOT.** A grep of all `dist/*.mjs` for `jwtVerify|decodeJwt|createRemoteJWKSet|jose|jsonwebtoken` returned **nothing**. You must implement `OAuthTokenVerifier` yourself.

### 2.1 Bearer gate (all exported from `@modelcontextprotocol/server`)

```ts
interface OAuthTokenVerifier {
  verifyAccessToken(token: string): Promise<AuthInfo>;   // throw OAuthError(InvalidToken) on failure
}
interface BearerAuthOptions {
  verifier: OAuthTokenVerifier;
  requiredScopes?: string[];
  resourceMetadataUrl?: string;   // RFC 9728, advertised in WWW-Authenticate
}
interface VerifyBearerTokenOptions extends BearerAuthOptions {
  expectedResource?: URL;         // RFC 8707 aud/resource check
}
declare function verifyBearerToken(authorizationHeader: string | null | undefined,
                                   options: VerifyBearerTokenOptions): Promise<AuthInfo>;
declare function bearerAuthChallengeResponse(
  error: unknown,
  options?: Pick<BearerAuthOptions, 'requiredScopes' | 'resourceMetadataUrl'>
): Response;
declare function requireBearerAuth(options: VerifyBearerTokenOptions):
  (request: Request) => Promise<AuthInfo | Response>;
```
— `dist/index.d.mts:63-176`. Important caveat at `:72-75`: tokens with unset `expiresAt` are **rejected**, so the verifier must populate it. `AuthInfo` fields (`dist/mcp-BCJHyo7l.d.mts:774-800+`): `token`, `clientId`, `scopes`, `expiresAt?`, `resource?: URL`, `resourceMetadataUrl?`.

Usage pattern straight from the SDK docs (`index.d.mts:165-174`):
```ts
const gate = requireBearerAuth({ verifier, requiredScopes: ['mcp'], resourceMetadataUrl });
async function fetchHandler(request) {
  const auth = await gate(request);
  if (auth instanceof Response) return auth;      // 401/403 challenge
  return handler.fetch(request, { authInfo: auth }); // pass-through, no re-verification
}
```

### 2.2 PRM / AS metadata / discovery helpers

```ts
interface AuthMetadataOptions {
  oauthMetadata: OAuthMetadata;       // RFC 8414 doc, served verbatim
  resourceServerUrl: URL;
  serviceDocumentationUrl?: URL;
  scopesSupported?: string[];
  resourceName?: string;
  dangerouslyAllowInsecureIssuerUrl?: boolean; // local testing only
}
declare function buildOAuthProtectedResourceMetadata(options: AuthMetadataOptions): OAuthProtectedResourceMetadata;
declare function getOAuthProtectedResourceMetadataUrl(serverUrl: URL): string;
declare function oauthMetadataResponse(request: Request, options: AuthMetadataOptions): Response | undefined;
```
— `dist/index.d.mts:214-294`. `oauthMetadataResponse` serves `/.well-known/oauth-protected-resource[/<path>]` (RFC 9728) **and** `/.well-known/oauth-authorization-server` (RFC 8414) from a fetch handler (`:270-292`). Helper `resourceUrlFromServerUrl` / `checkResourceAllowed` at `dist/mcp-BCJHyo7l.d.mts:305, 316`.

`OAuthProtectedResourceMetadata` fields — `node_modules/@modelcontextprotocol/core/dist/auth-B7cIpDZF.d.mts:12-27`: `resource`, `authorization_servers?`, `jwks_uri?`, `scopes_supported?`, `bearer_methods_supported?`, `resource_signing_alg_values_supported?`, `resource_name?`, `resource_documentation?`, `resource_policy_uri?`, `resource_tos_uri?`, `tls_client_certificate_bound_access_tokens?`, `authorization_details_types_supported?`, `dpop_signing_alg_values_supported?`, `dpop_bound_access_tokens_required?`.

`OAuthMetadata` (RFC 8414) fields — same file `:31-57` include `issuer`, `authorization_endpoint`, `token_endpoint`, `revocation_endpoint?`, `introspection_endpoint?`, `code_challenge_methods_supported?`, `client_id_metadata_document_supported?`, **`authorization_response_iss_parameter_supported?`** (RFC 9207 `iss`), `dpop_signing_alg_values_supported?`. So the SDK's *types* can describe all the 2026-era discovery vocabulary; they do not make Reddit an AS.

### 2.3 Scope challenges

```ts
interface ScopeChallenge { scopes: readonly [string, ...string[]]; errorDescription?: string; }
type ScopeChallengeHandler = (context: { request: JSONRPCRequest; authInfo?: AuthInfo })
  => ScopeChallenge | undefined | Promise<...>;
declare function requireScopes(...scopes: readonly [string, ...string[]]): ScopeChallengeHandler;
```
— `dist/mcp-BCJHyo7l.d.mts:2803-2819`. Wire it with `transport.setScopeChallengeResolver(...)` (`index.d.mts:684`).

### 2.4 What `server/discover` can advertise

`DiscoverResult` — `node_modules/@modelcontextprotocol/core/dist/schemas-DBHuY3cl.d.mts:931-989`: `_meta["io.modelcontextprotocol/serverInfo"]`, `supportedVersions`, `capabilities` (`experimental`, `logging`, `completions`, `prompts`, `resources`, `tools`, `tasks`, `extensions`), `instructions`.

**There is no auth/issuer/resource field in `server/discover`.** OAuth discovery is HTTP-layer only (well-known documents + `WWW-Authenticate`). Do not try to advertise PRM through `server/discover` or `capabilities`.

### 2.5 OAuth-related packages present

Schemas/types live in `@modelcontextprotocol/core@2.4.0` (`dist/auth-B7cIpDZF.d.mts`, re-exported through `@modelcontextprotocol/core/internal` and the server's `index.d.mts:810`). Types include `OAuthTokens`, `StoredOAuthTokens`, `OAuthClientInformation`, `OAuthClientMetadata`, `OAuthError*`, `OAuthTokenRevocationRequest`, `OpenIdProviderMetadata`, `AuthorizationServerMetadata`, `IdJagTokenExchangeResponse`. No JWT library ships with the server package.

---

## 3. Reddit capabilities (existing code + official docs)

### 3.1 PKCE — NOT implemented, and not documented by Reddit

- Authorize URL construction: `src/cli.ts:183-190` uses exactly `client_id`, `response_type=code`, `state`, `redirect_uri`, `duration=permanent`, `scope`. **No `code_challenge` or `code_challenge_method`.**
- `randomBytes(24)` at `src/cli.ts:173` produces the **CSRF `state`** only; there is no `code_verifier` generated, retained, or sent.
- Token exchange `TokenManager.exchangeAuthorizationCode` (`src/reddit/auth.ts:232-252`) sends `grant_type`, `code`, `redirect_uri` only (`:234-238`) — no `code_verifier`.
- Official canonical Reddit OAuth2 wiki (github.com/reddit-archive/reddit/wiki/oauth2, fetched 2026-11-22; repo archived 2017) documents the authorize parameters `client_id`, `response_type`, `state`, `redirect_uri`, `duration`, `scope` — **no PKCE parameters anywhere**; the repo's own `docs/research-and-plan.md:266` likewise records "PKCE: not documented for Reddit".
- **Verdict:** PKCE S256 is **unverified / not documented** by Reddit (absence of evidence, not proof of server-side rejection). Do not assume PKCE can harden the Reddit leg; if PKCE is required for the *MCP-facing* authorization, terminate that flow at your own AS, not at Reddit.

### 3.2 Redirect handling and hard-coded endpoints

- `REDDIT_AUTHORIZE_URL = "https://www.reddit.com/api/v1/authorize"` — `src/reddit/auth.ts:18`
- `REDDIT_TOKEN_URL = "https://www.reddit.com/api/v1/access_token"` — `src/reddit/auth.ts:19`
- `REDDIT_API_BASE_URL = "https://oauth.reddit.com"` — `src/reddit/auth.ts:20`
- Hard-coded deliberately for anti-spoofing: `src/reddit/auth.ts:17` (no env override for auth endpoints; `tokenUrl` is a test seam only, `:47`).
- Redirect URI default `"http://localhost:8888/callback"` — `src/config/index.ts:151`; constrained to `http:` + hostname `localhost` at `src/cli.ts:174-180` (exit otherwise). Callback listener parses `error`/`state`/`code`, rejects state mismatch, binds `127.0.0.1` (`src/cli.ts:200-244`) and enforces a 5-minute timeout (`:236-239`).
- Official wiki: redirect_uri must match the registered redirect_uri exactly — **verified online**. This localhost-only constraint is a local-CLI artifact that will need a redesign for a hosted multi-user flow.

### 3.3 Refresh-token rotation — dropped (confirmed exact lines)

`TokenManager.requestToken` — `src/reddit/auth.ts:254-270`:

```ts
const response = await this.tokenRequest(body);          // :262
const cached: CachedToken = {
  token: response.access_token,                          // :264
  expiresAt: this.now() + response.expires_in * 1000,    // :265
};                                                       // :266
```

`response.refresh_token` is **never read** in this method. The only place a refresh token is extracted is `exchangeAuthorizationCode` (`auth.ts:240-251`), and the only write to the token file is the login CLI (`src/cli.ts:265-271`). Consequently, if Reddit ever returns a rotated `refresh_token` on a refresh grant, it is silently discarded and the stored token goes stale. `RedditTokenResponse` does declare `refresh_token?: string` (`src/reddit/types.ts:275`), so the field is typed but unused on the refresh path.

- Official wiki's refresh-grant response example contains only `access_token`, `token_type`, `expires_in`, `scope` — **no rotated refresh token documented**; "revoking a refresh token will also revoke any related access tokens" is documented. Rotation itself: **unverified / not documented**.

### 3.4 Revocation endpoint

- No revocation call exists anywhere in `src/**`. `logout` merely deletes the local file (`src/cli.ts:61-65`). The `00` grep of src for `revoke|revocation` finds only comments/messages (`auth.ts:294, 308`), no HTTP call.
- Official wiki **verified online**: `POST https://www.reddit.com/api/v1/revoke_token`, body `token=TOKEN&token_type_hint=refresh_token|access_token`, HTTP Basic client auth, returns `204` even for an invalid token (RFC 7009). This is a real capability Stage 6 could adopt for logout.

### 3.5 Shared rate-limit wiring (relevant to C3)

`buildDependencies` creates **one** `TokenManager` and **one** `RateLimiter` (`src/server.ts:55-67`) and shares them across every `createMcpServerInstance` (`:144`; see the file header at `:5-6`). `REDDIT_RATE_LIMIT_QPM` is validated to `1..100` (`src/config/index.ts:158-161`). So today's design already has a single process-wide bucket — which is exactly the shape needed for the global ceiling; per-user buckets must be *additional*, not a replacement.

---

## 4. Concrete recommendations

### 4.1 Transport wiring in `src/http.ts`

1. Use `createMcpHandler` from `@modelcontextprotocol/server` as the entry. **Do not** hand-wire `PerRequestHTTPServerTransport` unless you need custom routing; if you do, you must call `classifyInboundRequest` first, enforce `Content-Type: application/json` (415) yourself, and supply a single-use transport per exchange.
2. Reuse the existing `buildDependencies` object; pass a per-request factory `(ctx) => createMcpServerInstance(deps, ctx.authInfo)` so tools see the authenticated principal via the existing `AsyncLocalStorage` request-context seam (`src/util/request-context.ts`, already used for scope/gate context per `src/server.ts:83-85`).
3. Mount `handler.fetch` via `toNodeHandler(handler)` from `@modelcontextprotocol/node`, or adapt the Node request to a Web `Request` yourself. Add the adapter package as an explicit dependency (approval required).
4. Add the auth gate **before** `handler.fetch`: `oauthMetadataResponse(request, options) ?? gate(request)` then `handler.fetch(request, { authInfo })`.
5. Keep `legacy: 'stateless'` and `responseMode: 'auto'`; call `handler.close()` on shutdown, mirroring `serveStdio`'s handle (`src/index.ts:37-42`).
6. Add Host/Origin validation in front (`hostHeaderValidationResponse` / `originValidationResponse`, `index.d.mts:207` and `:355`); the entry is deliberately validation-free (`:460-462`).

### 4.2 JWT verification

Hand-roll an `OAuthTokenVerifier` — the SDK does not. The verifier must: validate signature/alg/exp/aud against **your** AS's JWKS; set `AuthInfo.expiresAt`, `clientId`, `scopes`, `resource` (from `aud`); throw `OAuthError(InvalidToken)` on failure.

- **Do not** attempt JWT verification against Reddit: Reddit access tokens are opaque strings and Reddit exposes no OIDC discovery/JWKS/`iss` for them. Reddit remains the *upstream resource* your server calls with its own app credentials; the MCP-facing AS must be a separate component you control (or a trusted third-party IdP).
- If you choose `jose` (6.2.18 is already on disk transitively), **add it as a direct runtime dependency first** — it currently arrives only through the dev dependency `@modelcontextprotocol/client` and would vanish from a production install. That is a new dependency requiring approval. Alternative: implement a verifier by calling your AS's RFC 7662 introspection endpoint with `fetch` and zero new deps (the SDK's `AuthInfo.expiresAt` note explicitly mentions introspection `exp`, `index.d.mts:74-75`).

### 4.3 Corrected header list

Keep the table in §1.3. The critical correction: `Mcp-Method` (always) and `MCP-Protocol-Version` (always) are genuine required headers on modern request POSTs; `Mcp-Name` is conditional; `Mcp-Session-Id` must not appear; `WWW-Authenticate` is emitted with `resource_metadata`; prefer PRM well-known discovery over any `server/discover` meta field.

### 4.4 Verdicts on C1 / C2 / C3

- **C1 — PARTLY FALSE / mis-composed.** `createMcpHandler` and `PerRequestHTTPServerTransport` **both exist** and are exported from `@modelcontextprotocol/server@2.4.0` (`index.d.mts:810`; definitions at `createMcpHandler-DzlXH0KL.d.mts:50, 495`). `Mcp-Method` / `Mcp-Name` **also exist** and are genuine SEP-2243 headers (`index.mjs:935-941`; `src-DdvbAHrR.mjs:4947`). What is wrong: the doc treats them as one API ("createMcpHandler + a Node HTTP server with PerRequestHTTPServerTransport") when they are alternative composition levels; it omits that Node mounting needs the uninstalled `@modelcontextprotocol/node`; and it overstates "sessions removed" — `Mcp-Session-Id` still exists for legacy stateful transports but not on the stateless modern path. **Action:** rewrite `docs/architecture.md:135` to name `createMcpHandler(factory, { legacy: 'stateless' })`, `toNodeHandler`, `requireBearerAuth`, and `oauthMetadataResponse`, with the corrected header list.
- **C2 — DIRECTIONALLY RIGHT, but "no OAuth support" would be wrong.** Reddit is not an OIDC/JWT/iss Authorization Server — confirmed from code and the official wiki. But the installed SDK ships a full *Resource Server* toolkit (Bearer gate, PRM builder/response, WWW-Authenticate, scope challenges, RFC 8707 resource checks — §2). The correct architecture is: your own AS issues verifiable tokens; the MCP server is a Resource Server using the SDK helpers; Reddit is just an upstream opaque-token API. Pointing PRM/AS metadata at Reddit would be incorrect. **Action:** replace the conflated paragraph with this three-party model.
- **C3 — CORRECT.** Reddit's 100 QPM ceiling is per **OAuth client ID**, and `REDDIT_CLIENT_ID` is process-wide (`src/server.ts:55-65`). Independent per-user buckets each sized 25 QPM cannot enforce a global cap (4 users × 25 only holds if exactly 4; a 5th or a burst breaks it). Keep the single shared `RateLimiter` as the hard global gate; add per-user fairness/quota only as an *additional* layer, and rate-limit against the client ID, not the user. `REDDIT_RATE_LIMIT_QPM ≤ 100` validation already exists (`src/config/index.ts:158-161`).

---

## 5. Unknowns and reversal triggers

- **Unverified:** whether Reddit accepts PKCE S256 and whether it rotates refresh tokens — its canonical public wiki is archived (2017) and the current developer docs are login-gated. Reversal trigger: obtain current Reddit developer documentation or a live test app and re-check `code_challenge` and refresh responses.
- **Not spiked:** a running HTTP server. This was a source/type-level spike only; the next step is a minimal `createMcpHandler` + `toNodeHandler` + `requireBearerAuth` smoke test once the adapter dependency is approved. Reversal trigger: runtime behavior of header validation differs from the source comments.
- **Community/secondary sources** about MCP middleware packages were not relied on; only installed source and the public Reddit wiki were cited here.

## 6. Sources cited (all read)

- `node_modules/@modelcontextprotocol/server/dist/index.d.mts` (lines 1-320, 463-581, 810), `createMcpHandler-DzlXH0KL.d.mts` (18-41, 50-100, 206-360, 450-497), `mcp-BCJHyo7l.d.mts` (290-322, 774-800, 1212-1223, 2803-2819), `stdio.d.mts` (5-115), `index.mjs` (351-394, 655-675, 900-975), `src-DdvbAHrR.mjs` (4947, 5031-5259), `mcp-oHn3ureC.mjs` (314-426), `README.md` (5-16)
- `node_modules/@modelcontextprotocol/core/dist/auth-B7cIpDZF.d.mts:12-57`, `schemas-DBHuY3cl.d.mts:931-989`
- `package.json`, `npm ls jose`, all `node_modules/@modelcontextprotocol/*/package.json`
- Repo: `src/index.ts`, `src/server.ts`, `src/config/index.ts`, `src/reddit/auth.ts`, `src/cli.ts`, `src/reddit/types.ts`, `docs/architecture.md:100, 131, 135`, `docs/research-and-plan.md:127, 214, 266, 358, 606`
- Web: `https://github.com/reddit-archive/reddit/wiki/oauth2` (fetched 2026-11-22; public, archived 2017) — revocation endpoint and authorize/token parameter list verified there.
