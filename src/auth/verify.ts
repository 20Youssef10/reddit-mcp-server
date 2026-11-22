/**
 * Stage 6 — OAuth 2.1 Resource Server token verification.
 *
 * The MCP SDK 2.4.0 ships the Bearer gate, WWW-Authenticate challenges, scope
 * challenges and RFC 9728 metadata helpers, but it deliberately does NOT
 * verify tokens (see docs/stage6-spike.md §2). This module supplies the one
 * missing piece: an `OAuthTokenVerifier` that validates L1 JWTs from OUR
 * configured authorization server with `jose`.
 *
 * Security invariants:
 *  - The issuer and JWKS are pinned by configuration. Discovery is performed
 *    at most once (at construction) with SSRF guards, and the discovered
 *    `issuer` must match the configured value byte-for-byte.
 *  - Only asymmetric RS256/ES256 signatures are accepted. `none`, HS256 and
 *    every other algorithm are rejected before claims are trusted.
 *  - `iss`, `aud`, `exp`, `nbf` and `sub` are enforced. `aud` must contain
 *    MCP_OAUTH_AUDIENCE (RFC 8707 resource restriction). Clock skew <= 60s.
 *  - `AuthInfo.expiresAt` is ALWAYS populated (the SDK rejects tokens without
 *    it) and `extra.principal` is built exclusively by `principalFromClaims`
 *    from verified claims — never from client arguments.
 *  - Every rejection is the same secret-free `OAuthError(invalid_token)` so the
 *    SDK can emit a 401 with a `WWW-Authenticate: Bearer … resource_metadata=…`
 *    challenge. Token material is never logged or echoed in an error.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { lookup as nodeDnsLookup } from "node:dns";
import { isIP } from "node:net";
import {
  OAuthError,
  OAuthErrorCode,
  bearerAuthChallengeResponse,
  getOAuthProtectedResourceMetadataUrl,
  requireBearerAuth,
  verifyBearerToken,
  type AuthInfo,
  type OAuthTokenVerifier as SdkOAuthTokenVerifier,
  type VerifyBearerTokenOptions,
} from "@modelcontextprotocol/server";
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  customFetch,
  jwtVerify,
  type JSONWebKeySet,
} from "jose";
import { principalFromClaims, validatePrincipal, type Principal } from "./principal.js";

/** Config surface actually needed by the verifier (AppConfig is assignable). */
export interface VerifierConfig {
  oauthIssuer?: string;
  oauthAudience?: string;
  oauthJwksUrl?: string;
  publicUrl?: string;
  devInsecureHttp?: boolean;
}

/** One DNS answer, matching the shape of `dns.lookup(host, { all: true })`. */
export interface DnsAddress {
  address: string;
  family: number;
}

/** DNS resolution seam used by the SSRF guard on discovery/JWKS URLs. */
export type DnsLookup = (hostname: string) => Promise<readonly DnsAddress[]>;

export interface OAuthVerifierOptions {
  /** Config overrides (primarily a test seam). */
  issuer?: string;
  audience?: string;
  /** Pinned JWKS URL. Takes precedence over config discovery. */
  jwksUrl?: string;
  /** Static JWKS (test seam; signature verification still applies). */
  jwks?: JSONWebKeySet;
  /** Fetch seam. Production uses global fetch. */
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  /**
   * DNS seam for the SSRF guard. Production uses `dns.lookup` and fails closed
   * on resolution errors; tests inject deterministic answers. When a `fetchImpl`
   * is injected but no `dnsLookup` is, the fake fetch is considered fully
   * controlled by the caller and host resolution is skipped.
   */
  dnsLookup?: DnsLookup;
  /** Maximum accepted Authorization header length. */
  maxHeaderLength?: number;
  /** Discovery/JWKS request timeout. */
  timeoutMs?: number;
  /** One-time discovery overall deadline. Production default: 3s. */
  discoveryTimeoutMs?: number;
  /** Clock skew in seconds. Never exceeds the 60s hard ceiling. */
  clockToleranceSeconds?: number;
  /** Required scopes enforced by the SDK gate. */
  requiredScopes?: string[];
}

export const MAX_AUTHORIZATION_HEADER_LENGTH = 8_192;
export const MAX_TOKEN_LENGTH = 8_192;
export const MAX_CLOCK_SKEW_SECONDS = 60;
const MAX_DISCOVERY_BYTES = 64 * 1024;
const MAX_DISCOVERY_REDIRECTS = 2;
const DISCOVERY_TIMEOUT_MS = 3_000;
const CONFIG_ERROR_TEXT = "OAuth verification is not configured.";
/** One uniform, secret-free failure for every unsafe/failed discovery attempt. */
const DISCOVERY_ERROR_TEXT =
  "Could not discover a JWKS URI for the configured OAuth issuer; set MCP_OAUTH_JWKS_URL.";

/** The single public failure: identical text for every token rejection. */
export function invalidTokenError(): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidToken, "Bearer token is invalid or expired.");
}

/** Config failures are server errors, never token errors, and carry no secrets. */
export function verifierConfigError(message: string): OAuthError {
  return new OAuthError(OAuthErrorCode.ServerError, message);
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseUrl(value: string, allowInsecure: boolean, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw verifierConfigError(`${label} must be an absolute URL.`);
  }
  if (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:")) {
    throw verifierConfigError(`${label} must use https.`);
  }
  if (url.username || url.password || url.hash || url.search) {
    throw verifierConfigError(`${label} must not contain credentials, a query or a fragment.`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" && !allowInsecure) {
    throw verifierConfigError(`${label} must not target loopback.`);
  }
  if (isIP(host)) {
    const loopback = host === "::1" || host === "0:0:0:0:0:0:0:1" || /^127\./.test(host);
    if (!loopback || !allowInsecure) {
      throw verifierConfigError(`${label} must not target an IP literal.`);
    }
  }
  if (/(^|\.)(local|internal)$/.test(host)) {
    throw verifierConfigError(`${label} targets a disallowed host.`);
  }
  return url;
}

/**
 * SSRF guards for the one-time discovery fetch. These are intentionally stricter
 * than `parseUrl`: discovery is HTTPS-only, carries no credentials/query and
 * every hop (including redirect targets) must resolve only to public IPs.
 */

/** True for loopback, private, link-local, metadata and other non-routable IPs. */
export function isDisallowedIp(input: string): boolean {
  let ip = input.replace(/^\[|\]$/g, "").toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped?.[1]) ip = mapped[1];

  if (ip === "::" || ip === "0.0.0.0" || ip === "::1" || ip === "0:0:0:0:0:0:0:1") return true;
  if (/^127\./.test(ip)) return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true; // link-local + AWS/GCP/Azure metadata
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true; // CGNAT
  if (/^100\.100\.100\.200$/.test(ip)) return true; // Alibaba metadata
  if (/^192\.0\.0\./.test(ip)) return true; // IETF protocol assignments / Oracle metadata
  if (/^192\.0\.2\./.test(ip) || /^198\.(18|19)\./.test(ip) || /^198\.51\.100\./.test(ip) || /^203\.0\.113\./.test(ip)) {
    return true; // documentation/benchmark/test ranges
  }
  if (/^(22[4-9]|2[3-5]\d)\./.test(ip)) return true; // multicast + reserved 224/4
  if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true; // IPv6 unique-local (incl. fd00:ec2::254)
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true; // IPv6 link-local
  if (/^ff[0-9a-f]{2}:/.test(ip)) return true; // IPv6 multicast
  if (/^2001:db8:/.test(ip)) return true; // IPv6 documentation
  return false;
}

/** Strict URL parser for discovery/JWKS endpoints (HTTPS, no credentials). */
function parseDiscoveryUrl(value: string, _label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw verifierConfigError(DISCOVERY_ERROR_TEXT);
  }
  if (url.protocol !== "https:") throw verifierConfigError(DISCOVERY_ERROR_TEXT);
  if (url.username || url.password || url.search || url.hash) throw verifierConfigError(DISCOVERY_ERROR_TEXT);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || /(^|\.)(localhost|local|internal|test|invalid)$/.test(host)) {
    throw verifierConfigError(DISCOVERY_ERROR_TEXT);
  }
  if (isIP(host) && isDisallowedIp(host)) throw verifierConfigError(DISCOVERY_ERROR_TEXT);
  return url;
}

const productionDnsLookup: DnsLookup = (hostname) =>
  new Promise<readonly DnsAddress[]>((resolve, reject) => {
    nodeDnsLookup(hostname, { all: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses as readonly DnsAddress[]);
    });
  });

interface DiscoveryGuards {
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  dnsLookup?: DnsLookup;
  /** True when the caller injected a fake fetch (network guards are its job). */
  fetchImplInjected: boolean;
  /** Overall deadline for the discovery exchange. */
  timeoutMs: number;
}

/** Validate a URL (and every resolved address) before it may be fetched. */
async function assertSafeDiscoveryUrl(rawUrl: string, label: string, guards: DiscoveryGuards): Promise<URL> {
  const url = parseDiscoveryUrl(rawUrl, label);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) return url; // already checked by parseDiscoveryUrl

  const lookup = guards.dnsLookup ?? (guards.fetchImplInjected ? undefined : productionDnsLookup);
  if (!lookup) return url; // injected fake fetch: caller owns network behaviour
  let addresses: readonly DnsAddress[];
  try {
    addresses = await lookup(host);
  } catch {
    // Fail closed: an address we cannot verify may not be fetched.
    throw verifierConfigError(DISCOVERY_ERROR_TEXT);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) throw verifierConfigError(DISCOVERY_ERROR_TEXT);
  for (const entry of addresses) {
    if (!entry || typeof entry.address !== "string" || isDisallowedIp(entry.address)) {
      throw verifierConfigError(DISCOVERY_ERROR_TEXT);
    }
  }
  return url;
}

/** Read a response body with a hard byte cap; abort early on overflow. */
async function readCappedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw verifierConfigError(DISCOVERY_ERROR_TEXT);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // An already-cancelled reader may reject release; nothing else to clean.
    }
  }
}

/**
 * One discovery GET with a 3s overall deadline, at most two manual redirects,
 * and an SSRF check re-applied to every hop (DNS re-resolution included).
 */
async function safeDiscoveryFetch(url: URL, guards: DiscoveryGuards): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), guards.timeoutMs);
  try {
    let current = url;
    for (let hop = 0; hop <= MAX_DISCOVERY_REDIRECTS; hop += 1) {
      const checked = await assertSafeDiscoveryUrl(current.href, "discovery URL", guards);
      const response = await guards.fetchImpl(checked.href, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        if (hop === MAX_DISCOVERY_REDIRECTS) throw verifierConfigError(DISCOVERY_ERROR_TEXT);
        const location = response.headers.get("location");
        if (!location) throw verifierConfigError(DISCOVERY_ERROR_TEXT);
        current = new URL(location, checked);
        continue;
      }
      if (!response.ok) throw verifierConfigError(DISCOVERY_ERROR_TEXT);
      return await readCappedText(response, MAX_DISCOVERY_BYTES);
    }
    throw verifierConfigError(DISCOVERY_ERROR_TEXT);
  } finally {
    clearTimeout(timer);
  }
}

function safeString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function splitScopes(value: unknown): string[] {
  const raw = typeof value === "string" ? value.split(" ") : Array.isArray(value) ? value : [];
  const scopes = new Set<string>();
  for (const scope of raw) {
    if (typeof scope === "string" && scope.length > 0) scopes.add(scope);
  }
  return [...scopes];
}

/** Parse an Authorization header with a hard length cap. Never logs the value. */
export function bearerTokenFromHeader(
  header: string | null | undefined,
  maxHeaderLength = MAX_AUTHORIZATION_HEADER_LENGTH,
): string {
  if (typeof header !== "string" || header.length === 0 || header.length > maxHeaderLength) {
    throw invalidTokenError();
  }
  const match = /^Bearer[ ]+([A-Za-z0-9._~+/-]+=*)$/i.exec(header);
  const token = match?.[1];
  if (!token || token.length > MAX_TOKEN_LENGTH) throw invalidTokenError();
  return token;
}

/**
 * Verify a JWT against the pinned AS. Implements the exact SDK verifier
 * interface (`verifyAccessToken(token): Promise<AuthInfo>`).
 */
export class OAuthTokenVerifier implements SdkOAuthTokenVerifier {
  private readonly issuer: string;
  private readonly audience: string;
  private readonly allowInsecure: boolean;
  private readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  private readonly fetchImplInjected: boolean;
  private readonly dnsLookup?: DnsLookup;
  private readonly discoveryTimeoutMs: number;
  private readonly clockTolerance: number;
  private readonly resourceMetadataUrl?: string;
  private readonly expectedResource?: URL;
  private readonly readyPromise: Promise<void>;
  private keyResolver:
    | ReturnType<typeof createRemoteJWKSet>
    | ReturnType<typeof createLocalJWKSet>
    | undefined;

  constructor(config: VerifierConfig, options: OAuthVerifierOptions = {}) {
    this.issuer = (options.issuer ?? config.oauthIssuer ?? "").trim();
    this.audience = (options.audience ?? config.oauthAudience ?? "").trim();
    this.allowInsecure = config.devInsecureHttp === true;
    this.fetchImplInjected = typeof options.fetchImpl === "function";
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.dnsLookup = options.dnsLookup;
    this.discoveryTimeoutMs = Math.max(1, options.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS);
    this.clockTolerance = Math.min(
      MAX_CLOCK_SKEW_SECONDS,
      Math.max(0, options.clockToleranceSeconds ?? MAX_CLOCK_SKEW_SECONDS),
    );

    if (!this.issuer || !this.audience) throw verifierConfigError(CONFIG_ERROR_TEXT);
    parseUrl(this.issuer, this.allowInsecure, "MCP_OAUTH_ISSUER");
    if (config.publicUrl) {
      const publicUrl = parseUrl(config.publicUrl, this.allowInsecure, "MCP_PUBLIC_URL");
      this.resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(publicUrl);
      this.expectedResource = publicUrl;
    }

    const jwksOptions = {
      timeoutDuration: options.timeoutMs ?? 5_000,
      cooldownDuration: 30_000,
      [customFetch]: (url: string, init: { headers: Headers; method: "GET"; redirect: "manual"; signal: AbortSignal }) =>
        this.fetchJwks(url, init),
    };

    if (options.jwks) {
      this.keyResolver = createLocalJWKSet(options.jwks);
      this.readyPromise = Promise.resolve();
      return;
    }
    const pinned = (options.jwksUrl ?? config.oauthJwksUrl ?? "").trim();
    if (pinned) {
      this.keyResolver = createRemoteJWKSet(parseUrl(pinned, this.allowInsecure, "MCP_OAUTH_JWKS_URL"), jwksOptions);
      this.readyPromise = Promise.resolve();
      return;
    }
    // No pin: discovery happens ONCE, at construction. Verification awaits the
    // same cached promise, so a slow first request cannot trigger a second fetch.
    this.readyPromise = this.discover().then((jwksUri) => {
      this.keyResolver = createRemoteJWKSet(jwksUri, jwksOptions);
    });
    // Attach a handler so a startup discovery failure cannot become an
    // unhandled rejection before the first token arrives. ready()/verification
    // still observe the original rejection.
    void this.readyPromise.catch(() => undefined);
  }

  /** Await startup discovery. Failures here are configuration errors. */
  async ready(): Promise<void> {
    await this.readyPromise;
  }

  private async fetchJwks(
    url: string,
    init: { headers: Headers; method: "GET"; redirect: "manual"; signal: AbortSignal },
  ): Promise<Response> {
    parseUrl(url, this.allowInsecure, "jwks_uri");
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: init.headers,
      redirect: "manual",
      signal: init.signal ?? AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error("JWKS endpoint did not return 200.");
    if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
      throw new Error("JWKS endpoint did not return JSON.");
    }
    return response;
  }

  private async discover(): Promise<URL> {
    const issuer = parseDiscoveryUrl(this.issuer, "MCP_OAUTH_ISSUER");
    const suffix = issuer.pathname.replace(/\/+$/, "");
    const candidates = [
      `${issuer.origin}/.well-known/oauth-authorization-server${suffix}`,
      `${issuer.origin}/.well-known/openid-configuration${suffix}`,
    ];
    const guards: DiscoveryGuards = {
      fetchImpl: this.fetchImpl,
      dnsLookup: this.dnsLookup,
      fetchImplInjected: this.fetchImplInjected,
      timeoutMs: this.discoveryTimeoutMs,
    };
    for (const candidate of candidates) {
      try {
        const text = await safeDiscoveryFetch(new URL(candidate), guards);
        const metadata = JSON.parse(text) as Record<string, unknown>;
        if (!constantTimeEquals(safeString(metadata.issuer) ?? "", this.issuer)) continue;
        const jwksUri = safeString(metadata.jwks_uri);
        if (!jwksUri) continue;
        // The discovered JWKS URI is untrusted input too: re-apply the same
        // HTTPS/DNS safety checks before jose ever fetches it.
        return await assertSafeDiscoveryUrl(jwksUri, "jwks_uri", guards);
      } catch {
        // Try the next well-known location; all failures are secret-free.
      }
    }
    throw verifierConfigError(DISCOVERY_ERROR_TEXT);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      throw invalidTokenError();
    }
    try {
      await this.readyPromise;
      if (!this.keyResolver) throw new Error("JWKS resolver unavailable.");
      const { payload } = await jwtVerify(token, this.keyResolver, {
        algorithms: ["RS256", "ES256"],
        issuer: this.issuer,
        audience: this.audience,
        clockTolerance: this.clockTolerance,
      });

      // jose already enforces iss/aud/exp/nbf; repeat the identity checks with
      // constant-time comparisons and require the claims jose cannot.
      if (!constantTimeEquals(safeString(payload.iss) ?? "", this.issuer)) throw new Error("iss");
      const audiences = typeof payload.aud === "string" ? [payload.aud] : payload.aud;
      if (
        !Array.isArray(audiences) ||
        !audiences.some((a) => typeof a === "string" && constantTimeEquals(a, this.audience))
      ) {
        throw new Error("aud");
      }
      const subject = safeString(payload.sub);
      if (!subject) throw new Error("sub");
      if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) throw new Error("exp");
      if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf))) {
        throw new Error("nbf");
      }

      const principal = principalFromClaims({
        issuer: payload.iss,
        subject,
        ...(safeString(payload.reddit_username) ? { redditUsername: safeString(payload.reddit_username) } : {}),
        ...(payload.reddit_scopes !== undefined ? { redditScopes: payload.reddit_scopes } : {}),
        ...(safeString(payload.name) ? { displayName: safeString(payload.name) } : {}),
      });

      // RFC 8707: expose the resource identifier for verifyBearerToken's check.
      const resource =
        this.expectedResource ??
        (audiences.length === 1 ? parseOptionalUrl(audiences[0] ?? "") : undefined);
      const authInfo: AuthInfo = {
        token,
        clientId: safeString(payload.azp) ?? safeString(payload.client_id) ?? principal.id,
        scopes: splitScopes(payload.scope ?? payload.scp),
        expiresAt: payload.exp,
        extra: { principal },
      };
      if (resource) authInfo.resource = resource;
      if (this.resourceMetadataUrl) authInfo.resourceMetadataUrl = this.resourceMetadataUrl;
      return authInfo;
    } catch {
      // One uniform, secret-free failure for every rejection path.
      throw invalidTokenError();
    }
  }
}

function parseOptionalUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Extract the (already verified) Principal from AuthInfo.extra. */
export function principalFromAuthInfo(authInfo: AuthInfo): Principal {
  const principal = authInfo.extra?.principal;
  if (!principal) throw invalidTokenError();
  return validatePrincipal(principal);
}

/** Options used by both the SDK gate and our header-length wrapper. */
export function bearerAuthOptions(
  config: VerifierConfig,
  options: OAuthVerifierOptions = {},
): VerifyBearerTokenOptions {
  const resourceMetadataUrl = config.publicUrl
    ? getOAuthProtectedResourceMetadataUrl(
        parseUrl(config.publicUrl, config.devInsecureHttp === true, "MCP_PUBLIC_URL"),
      )
    : undefined;
  return {
    verifier: new OAuthTokenVerifier(config, options),
    ...(options.requiredScopes ? { requiredScopes: options.requiredScopes } : {}),
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    ...(config.publicUrl
      ? { expectedResource: parseUrl(config.publicUrl, config.devInsecureHttp === true, "MCP_PUBLIC_URL") }
      : {}),
  };
}

/**
 * Build the SDK's Bearer gate. We wrap it only to cap Authorization header
 * length; challenge construction is delegated to `bearerAuthChallengeResponse`.
 */
export function bearerAuthGate(
  config: VerifierConfig,
  options: OAuthVerifierOptions = {},
): (request: Request) => Promise<AuthInfo | Response> {
  const gateOptions = bearerAuthOptions(config, options);
  const gate = requireBearerAuth(gateOptions);
  const max = options.maxHeaderLength ?? MAX_AUTHORIZATION_HEADER_LENGTH;
  return async (request: Request): Promise<AuthInfo | Response> => {
    const header = request.headers.get("authorization");
    if (header !== null && header.length > max) {
      return bearerAuthChallengeResponse(invalidTokenError(), {
        ...(gateOptions.requiredScopes ? { requiredScopes: gateOptions.requiredScopes } : {}),
        ...(gateOptions.resourceMetadataUrl ? { resourceMetadataUrl: gateOptions.resourceMetadataUrl } : {}),
      });
    }
    return gate(request);
  };
}

/** Authenticate a raw Authorization header (SDK core, no HTTP wrapping). */
export async function authenticateAuthorizationHeader(
  header: string | null | undefined,
  config: VerifierConfig,
  options: OAuthVerifierOptions = {},
): Promise<AuthInfo> {
  bearerTokenFromHeader(header, options.maxHeaderLength ?? MAX_AUTHORIZATION_HEADER_LENGTH);
  return verifyBearerToken(header, bearerAuthOptions(config, options));
}

/** Build the 401/403 challenge response for a verification failure. */
export function oauthChallengeResponse(
  error: unknown,
  config: VerifierConfig,
  options: OAuthVerifierOptions = {},
): Response {
  const rmUrl = config.publicUrl
    ? getOAuthProtectedResourceMetadataUrl(
        parseUrl(config.publicUrl, config.devInsecureHttp === true, "MCP_PUBLIC_URL"),
      )
    : undefined;
  return bearerAuthChallengeResponse(error, {
    ...(options.requiredScopes ? { requiredScopes: options.requiredScopes } : {}),
    ...(rmUrl ? { resourceMetadataUrl: rmUrl } : {}),
  });
}

/** Async factory that resolves discovery before the verifier is handed out. */
export async function createOAuthTokenVerifier(
  config: VerifierConfig,
  options: OAuthVerifierOptions = {},
): Promise<OAuthTokenVerifier> {
  const verifier = new OAuthTokenVerifier(config, options);
  await verifier.ready();
  return verifier;
}

/** HMAC helper exposed for the onboarding state domain separation. */
export function domainSeparatedKey(master: Buffer, domain: string): Buffer {
  return createHmac("sha256", master).update(domain, "utf8").digest();
}
