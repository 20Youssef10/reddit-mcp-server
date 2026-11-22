/**
 * Stage 6 — hosted Reddit account onboarding for authenticated principals.
 *
 * Reddit is NOT an OIDC provider and does NOT document PKCE (docs/stage6-spike.md
 * §3.1), so this flow deliberately uses:
 *  - CSRF `state` bound cryptographically to the verified Principal.id with an
 *    HMAC (domain-separated from the token-store key) plus an expiry and a
 *    random single-use nonce;
 *  - an exact redirect_uri derived from MCP_PUBLIC_URL (Reddit matches it
 *    byte-for-byte);
 *  - HTTPS Reddit endpoints only, duration=permanent, scopes from the enabled
 *    feature gates.
 *
 * No PKCE parameters are generated or sent, and no identity is ever taken
 * from a tool argument: the Principal must come from the verified Bearer token.
 *
 * Two call shapes are exported:
 *  - HTTP transport contract: `onboardingStart(request, config): Promise<Response>`
 *    and `onboardingCallback(request, config): Promise<Response>` — these verify
 *    the Bearer token themselves, because the transport routes onboarding
 *    paths BEFORE its MCP Bearer gate.
 *  - Test/direct shape: `onboardingStart(principal, config, store?, options?)`
 *    returning a result object; the callback variant mirrors it.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  REDDIT_AUTHORIZE_URL,
  TokenManager,
} from "../reddit/auth.js";
import { RedditError } from "../reddit/errors.js";
import type { FetchLike } from "../reddit/fetch-like.js";
import { computeScopesForGates, type AppConfig } from "../config/index.js";
import { Keyring, loadMasterKey } from "../store/keyring.js";
import { FileTokenStore } from "../store/token-store.js";
import {
  principalFromClaims,
  principalLogFields,
  validatePrincipal,
  type Principal,
} from "./principal.js";
import {
  authenticateAuthorizationHeader,
  invalidTokenError,
  oauthChallengeResponse,
  principalFromAuthInfo,
  type OAuthVerifierOptions,
} from "./verify.js";

/** Reddit's identity endpoint (hard-coded for anti-spoofing). */
export const REDDIT_ME_URL = "https://oauth.reddit.com/api/v1/me";
export const ONBOARDING_START_PATH = "/oauth/start";
export const ONBOARDING_CALLBACK_PATH = "/oauth/callback";
export const ONBOARDING_REDIRECT_PATH = "/oauth/callback";
export const ONBOARDING_STATE_TTL_MS = 5 * 60 * 1000;
const MAX_STATE_LENGTH = 2_048;
const MAX_CODE_LENGTH = 4_096;
const MAX_ME_RESPONSE_BYTES = 64 * 1024;
const STATE_DOMAIN = "reddit-mcp-server/oauth-onboarding-state/v1";
const KEY_DOMAIN = "reddit-mcp-server/oauth-onboarding-key/v1";
const REDDIT_USERNAME_RE = /^[A-Za-z0-9_-]{1,20}$/;
const STATE_VERSION = 1;
const FALLBACK_KEY: Buffer = randomBytes(32);

/** Minimal config surface (AppConfig is assignable). */
export interface OnboardingConfig {
  clientId?: string;
  clientSecret?: string;
  userAgent?: string;
  publicUrl?: string;
  refreshToken?: string;
  authFilePath?: string;
  tokenStoreDir?: string;
  tokenKey?: string;
  tokenKeyFile?: string;
  tokenKeyId?: string;
  gates?: AppConfig["gates"];
  devInsecureHttp?: boolean;
}

/** Structural view of the dependencies onboarding needs. */
export interface OnboardingStoreLike {
  link?: (principalId: string, tokens: {
    refreshToken: string;
    redditUsername: string;
    grantedScopes: string[];
  }, expectedUpdatedAt?: string) => Promise<unknown>;
  markNeedsRelink?: (principalId: string) => Promise<unknown>;
  exchangeAuthorizationCode?: (code: string, redirectUri: string) => Promise<{
    refreshToken: string;
    accessToken: string;
    scope?: string;
  }>;
  tokenStore?: OnboardingStoreLike;
  store?: OnboardingStoreLike;
  tokenManager?: OnboardingStoreLike;
}

/**
 * Single-use enforcement. Implementations MUST make consume() atomic:
 * only one caller may receive `true` for a given nonce.
 */
export interface OnboardingStateStore {
  consume(nonce: string, expiresAtMs: number): Promise<boolean> | boolean;
}

export interface OnboardingDeps {
  config?: OnboardingConfig;
  /** Alternate slot for the token store (accepted for call-site flexibility). */
  store?: OnboardingStoreLike;
  tokenStore?: OnboardingStoreLike;
  tokenManager?: OnboardingStoreLike;
  stateStore?: OnboardingStateStore;
  /** HMAC master key (Buffer or base64/utf8 string). */
  stateKey?: Buffer | string;
  /** JWT verifier options (JWKS/fetch seams) for the Request-based handlers. */
  verifierOptions?: OAuthVerifierOptions;
  fetchImpl?: FetchLike;
  now?: () => number;
  rng?: (size: number) => Buffer;
  redirectUri?: string;
  stateTtlMs?: number;
}

export interface OnboardingStartResult {
  state: string;
  authorizationUrl: string;
  redirectUri: string;
  scopes: string[];
  duration: "permanent";
  expiresAtMs: number;
}

export interface OnboardingResult {
  ok: true;
  principal: Principal;
  redditUsername: string;
  grantedScopes: string[];
  linkedAt?: string;
}

interface StatePayload {
  v: number;
  p: string;
  e: number;
  n: string;
  r: string;
}

/** Process-local single-use store; swap for a shared one in multi-process use. */
export class InMemoryOnboardingStateStore implements OnboardingStateStore {
  private readonly used = new Map<string, number>();

  consume(nonce: string, expiresAtMs: number): boolean {
    const now = Date.now();
    for (const [key, expiry] of this.used) {
      if (expiry <= now) this.used.delete(key);
    }
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, expiresAtMs);
    return true;
  }
}

const defaultStateStore = new InMemoryOnboardingStateStore();

function authRequired(message: string, hint: string): RedditError {
  return new RedditError({ code: "AUTH_REQUIRED", message, hint });
}

function validationError(message: string): RedditError {
  return new RedditError({ code: "VALIDATION", message });
}

function configMissing(message: string): RedditError {
  return new RedditError({ code: "CONFIG_MISSING", message });
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function decodeKey(value: string): Buffer {
  const asBase64 = Buffer.from(value, "base64");
  if (asBase64.length >= 32 && asBase64.toString("base64") === value) return asBase64;
  return Buffer.from(value, "utf8");
}

function resolveKey(config: OnboardingConfig, options: OnboardingDeps): Buffer {
  let master: Buffer;
  if (options.stateKey) {
    master = Buffer.isBuffer(options.stateKey) ? options.stateKey : decodeKey(options.stateKey);
  } else if (config.tokenKey?.trim()) {
    master = decodeKey(config.tokenKey.trim());
  } else {
    // No configured key: in-flight states do not survive a restart, which is
    // acceptable for their <=5 minute lifetime. Never derived from the config
    // PATH (a path is public and would not authenticate anything).
    master = FALLBACK_KEY;
  }
  // Domain separation from the AES token-store key: reusing key material for
  // two different MACs would let a stored record influence state validity.
  return createHmac("sha256", master).update(KEY_DOMAIN, "utf8").digest();
}

/** Tolerate callers that pass the config in the store slot or in options. */
function resolveConfig(
  config: OnboardingConfig,
  store: OnboardingStoreLike,
  options: OnboardingDeps,
): OnboardingConfig {
  const candidates: unknown[] = [options.config, options, store, config];
  for (const candidate of candidates) {
    if (
      candidate &&
      typeof candidate === "object" &&
      ("publicUrl" in candidate || "gates" in candidate || "tokenKey" in candidate || "clientId" in candidate)
    ) {
      return candidate as OnboardingConfig;
    }
  }
  return config;
}

function resolveNow(options: OnboardingDeps): () => number {
  return options.now ?? Date.now;
}

function resolveRng(options: OnboardingDeps): (size: number) => Buffer {
  return options.rng ?? randomBytes;
}

/** The exact redirect_uri registered with Reddit (origin + callback path). */
export function redirectUriFromConfig(
  config: OnboardingConfig,
  options: OnboardingDeps = {},
): string {
  if (options.redirectUri) return options.redirectUri;
  if (!config.publicUrl) throw configMissing("MCP_PUBLIC_URL is required for hosted onboarding.");
  let url: URL;
  try {
    url = new URL(config.publicUrl);
  } catch {
    throw configMissing("MCP_PUBLIC_URL is required for hosted onboarding.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw configMissing("MCP_PUBLIC_URL is required for hosted onboarding.");
  }
  url.pathname = ONBOARDING_REDIRECT_PATH;
  url.search = "";
  url.hash = "";
  return url.href;
}

function resolveStores(store: OnboardingStoreLike, options: OnboardingDeps): {
  tokenStore?: OnboardingStoreLike;
  tokenManager?: OnboardingStoreLike;
} {
  const candidates = [options.tokenStore, options.store, store.tokenStore, store.store, store];
  const tokenStore = candidates.find((item) => typeof item?.link === "function");
  const managers = [options.tokenManager, store.tokenManager, store];
  const tokenManager = managers.find((item) => typeof item?.exchangeAuthorizationCode === "function");
  return { tokenStore, tokenManager };
}

function signState(key: Buffer, body: string): string {
  return createHmac("sha256", key).update(`${STATE_DOMAIN}.${body}`, "utf8").digest("base64url");
}

function createState(
  principal: Principal,
  redirectUri: string,
  key: Buffer,
  options: OnboardingDeps,
  now: () => number,
): { state: string; expiresAtMs: number } {
  const ttl = Math.min(ONBOARDING_STATE_TTL_MS, Math.max(1, options.stateTtlMs ?? ONBOARDING_STATE_TTL_MS));
  const expiresAtMs = now() + ttl;
  const payload: StatePayload = {
    v: STATE_VERSION,
    p: principal.id,
    e: expiresAtMs,
    n: resolveRng(options)(24).toString("hex"),
    r: redirectUri,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return { state: `${body}.${signState(key, body)}`, expiresAtMs };
}

function parseAndBindState(
  state: string,
  principal: Principal,
  redirectUri: string,
  key: Buffer,
  now: () => number,
): StatePayload {
  const invalid = () =>
    authRequired(
      "The onboarding state is invalid. Restart the account link.",
      "Open a fresh onboarding link and try again.",
    );
  if (typeof state !== "string" || state.length === 0 || state.length > MAX_STATE_LENGTH) throw invalid();
  const separator = state.indexOf(".");
  if (separator <= 0 || separator !== state.lastIndexOf(".")) throw invalid();
  const body = state.slice(0, separator);
  const mac = state.slice(separator + 1);
  if (!constantTimeEquals(mac, signState(key, body))) throw invalid();
  let payload: StatePayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as StatePayload;
  } catch {
    throw invalid();
  }
  if (
    !payload ||
    payload.v !== STATE_VERSION ||
    typeof payload.p !== "string" ||
    typeof payload.e !== "number" ||
    !Number.isFinite(payload.e) ||
    typeof payload.n !== "string" ||
    typeof payload.r !== "string"
  ) {
    throw invalid();
  }
  // Constant-time binding to the authenticated principal and the exact
  // redirect: a state minted for A can never complete B's link.
  if (!constantTimeEquals(payload.p, principal.id) || !constantTimeEquals(payload.r, redirectUri)) {
    throw authRequired(
      "The onboarding state belongs to a different principal. Restart the account link.",
      "Start onboarding while authenticated as the same principal.",
    );
  }
  if (payload.e <= now()) {
    throw authRequired("The onboarding state expired. Restart the account link.", "Open a fresh onboarding link and try again.");
  }
  return payload;
}

function isInvalidGrant(error: unknown): boolean {
  return (
    error instanceof RedditError &&
    (error.code === "AUTH_FAILED" || error.code === "AUTH_REQUIRED" || error.status === 400) &&
    /invalid[_ ]grant|expired|revoked|denied/i.test(error.message)
  );
}

async function resolveRedditUsername(accessToken: string, options: OnboardingDeps): Promise<string> {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  let response: Response;
  try {
    response = await fetchImpl(REDDIT_ME_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": options.config?.userAgent ?? "reddit-mcp-server",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw authRequired("Reddit identity could not be reached. Try linking again.", "Check connectivity and start a new onboarding flow.");
  }
  if (!response.ok) {
    throw authRequired("Reddit rejected the account link. Try linking again.", "Start a new onboarding flow and approve the request.");
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw authRequired("Reddit identity could not be read. Try linking again.", "Start a new onboarding flow.");
  }
  if (text.length > MAX_ME_RESPONSE_BYTES) {
    throw authRequired("Reddit identity response was too large. Try linking again.", "Start a new onboarding flow.");
  }
  let name: unknown;
  try {
    name = (JSON.parse(text) as Record<string, unknown>).name;
  } catch {
    throw authRequired("Reddit identity response was invalid. Try linking again.", "Start a new onboarding flow.");
  }
  if (typeof name !== "string" || !REDDIT_USERNAME_RE.test(name)) {
    throw authRequired("Reddit did not return a valid username. Try linking again.", "Start a new onboarding flow.");
  }
  return name;
}

/** Direct/test entry: begin onboarding for an already-authenticated principal. */
export function startForPrincipal(
  principal: Principal,
  config: OnboardingConfig,
  _store: OnboardingStoreLike = {},
  options: OnboardingDeps = {},
): OnboardingStartResult {
  const verified = validatePrincipal(principal);
  const resolvedConfig = resolveConfig(config, _store, options);
  if (!resolvedConfig.clientId) {
    throw configMissing("REDDIT_CLIENT_ID is required for hosted onboarding.");
  }
  const redirectUri = redirectUriFromConfig(resolvedConfig, options);
  const key = resolveKey(resolvedConfig, options);
  const { state, expiresAtMs } = createState(verified, redirectUri, key, options, resolveNow(options));
  const scopes = computeScopesForGates(
    resolvedConfig.gates ?? { write: false, interactions: false, messages: false, mod: false },
  );

  // The start phase is stateless apart from the signed state value. No PKCE.
  const url = new URL(REDDIT_AUTHORIZE_URL);
  url.searchParams.set("client_id", resolvedConfig.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("duration", "permanent");
  url.searchParams.set("scope", scopes.join(" "));
  return {
    state,
    authorizationUrl: url.href,
    redirectUri,
    scopes,
    duration: "permanent",
    expiresAtMs,
  };
}

/** Direct/test entry: redeem the code and link to the AUTHENTICATED principal. */
export async function completeForPrincipal(
  state: string,
  code: string,
  principal: Principal,
  store: OnboardingStoreLike = {},
  options: OnboardingDeps = {},
): Promise<OnboardingResult> {
  const verified = validatePrincipal(principal);
  const resolvedConfig = resolveConfig(options.config ?? {}, store, options);
  const redirectUri = redirectUriFromConfig(resolvedConfig, options);
  const key = resolveKey(resolvedConfig, options);
  const payload = parseAndBindState(state, verified, redirectUri, key, resolveNow(options));

  const stateStore = options.stateStore ?? defaultStateStore;
  const consumed = await stateStore.consume(payload.n, payload.e);
  if (!consumed) {
    throw authRequired("The onboarding state was already used. Restart the account link.", "Open a fresh onboarding link and try again.");
  }

  if (typeof code !== "string" || code.length === 0 || code.length > MAX_CODE_LENGTH || /\s/.test(code)) {
    throw validationError("A valid authorization code is required.");
  }
  const { tokenStore, tokenManager } = resolveStores(store, options);
  if (!tokenStore?.link || !tokenManager?.exchangeAuthorizationCode) {
    throw configMissing("Onboarding requires a token store and a token manager.");
  }

  let tokens: { refreshToken: string; accessToken: string; scope?: string };
  try {
    tokens = await tokenManager.exchangeAuthorizationCode(code, redirectUri);
  } catch (error) {
    if (isInvalidGrant(error) && tokenStore.markNeedsRelink) {
      await tokenStore.markNeedsRelink(verified.id).catch(() => undefined);
    }
    throw authRequired(
      "Reddit rejected the authorization code. Start a new account link.",
      "Open a fresh onboarding link and approve the request again.",
    );
  }

  const redditUsername = await resolveRedditUsername(tokens.accessToken, options);
  const grantedScopes = tokens.scope
    ? tokens.scope.split(" ").filter((scope) => scope.length > 0)
    : computeScopesForGates(
        resolvedConfig.gates ?? { write: false, interactions: false, messages: false, mod: false },
      );
  const linked = principalFromClaims({
    issuer: verified.issuer,
    subject: verified.subject,
    redditUsername,
    redditScopes: grantedScopes.length > 0 ? grantedScopes : undefined,
  });

  // Always key by the verified principal id — never by a value from state,
  // the Reddit username, or the callback arguments.
  let stored: { linkedAt?: string } | undefined;
  try {
    stored = (await tokenStore.link(verified.id, {
      refreshToken: tokens.refreshToken,
      redditUsername,
      grantedScopes,
    })) as { linkedAt?: string } | undefined;
  } catch {
    throw authRequired("Could not store the Reddit account link. Try again.", "Start a new onboarding flow.");
  }
  return {
    ok: true,
    principal: linked,
    redditUsername,
    grantedScopes,
    ...(stored?.linkedAt ? { linkedAt: stored.linkedAt } : {}),
  };
}

/** Build the default store/manager from server config (no extra wiring needed). */
async function defaultDeps(config: AppConfig, options: OnboardingDeps): Promise<OnboardingDeps> {
  const haveStores =
    resolveStores({ tokenStore: options.tokenStore, tokenManager: options.tokenManager }, options);
  if (haveStores.tokenStore && haveStores.tokenManager) {
    return { ...options, config: options.config ?? config };
  }
  const key = await loadMasterKey(config);
  const tokenStore = new FileTokenStore({
    dir: config.tokenStoreDir,
    keyring: new Keyring(key),
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    userAgent: config.userAgent,
  });
  const tokenManager = new TokenManager({
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    userAgent: config.userAgent,
    authFilePath: config.authFilePath,
    fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
  });
  return { ...options, config: options.config ?? config, tokenStore, tokenManager };
}

async function bearerPrincipal(
  request: Request,
  config: AppConfig,
  deps: OnboardingDeps = {},
): Promise<Principal | Response> {
  let authInfo;
  try {
    authInfo = await authenticateAuthorizationHeader(
      request.headers.get("authorization"),
      config,
      deps.verifierOptions ?? {},
    );
  } catch (error) {
    return oauthChallengeResponse(error, config);
  }
  try {
    return principalFromAuthInfo(authInfo);
  } catch {
    return oauthChallengeResponse(invalidTokenError(), config);
  }
}

function errorResponse(error: unknown): Response {
  if (error instanceof RedditError) {
    const status = error.code === "AUTH_REQUIRED" || error.code === "CONFIG_MISSING" ? 401 : 400;
    return Response.json(
      { error: error.code, error_description: error.message, hint: error.hint },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  }
  return Response.json(
    { error: "internal_error", error_description: "Onboarding could not be completed." },
    { status: 500, headers: { "Cache-Control": "no-store" } },
  );
}

async function handleStartRequest(
  request: Request,
  config: AppConfig,
  options: OnboardingDeps,
): Promise<Response> {
  const principal = await bearerPrincipal(request, config, options);
  if (principal instanceof Response) return principal;
  try {
    const result = startForPrincipal(principal, config, {}, options);
    return Response.json(
      {
        state: result.state,
        authorization_url: result.authorizationUrl,
        redirect_uri: result.redirectUri,
        scopes: result.scopes,
        duration: result.duration,
        expires_at: Math.floor(result.expiresAtMs / 1000),
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

async function readCallbackParams(request: Request): Promise<{ state?: string; code?: string }> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? undefined;
  const code = url.searchParams.get("code") ?? undefined;
  if (state && code) return { state, code };
  try {
    const body = (await request.json()) as Record<string, unknown>;
    return {
      state: state ?? (typeof body.state === "string" ? body.state : undefined),
      code: code ?? (typeof body.code === "string" ? body.code : undefined),
    };
  } catch {
    return { state, code };
  }
}

async function handleCallbackRequest(
  request: Request,
  config: AppConfig,
  options: OnboardingDeps,
): Promise<Response> {
  const principal = await bearerPrincipal(request, config, options);
  if (principal instanceof Response) return principal;
  const params = await readCallbackParams(request);
  if (!params.state || !params.code) {
    return Response.json(
      { error: "VALIDATION", error_description: "Both state and code are required." },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  try {
    const deps = await defaultDeps(config, options);
    const result = await completeForPrincipal(params.state, params.code, principal, {}, deps);
    return Response.json(
      {
        ok: true,
        principal: principalLogFields(result.principal),
        reddit_username: result.redditUsername,
        granted_scopes: result.grantedScopes,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

/** HTTP transport contract overload. */
export function onboardingStart(request: Request, config: AppConfig, deps?: OnboardingDeps): Promise<Response>;
/** Direct/test overload. */
export function onboardingStart(
  principal: Principal,
  config: OnboardingConfig,
  store?: OnboardingStoreLike,
  options?: OnboardingDeps,
): OnboardingStartResult;
export function onboardingStart(
  principalOrRequest: Principal | Request,
  config: AppConfig | OnboardingConfig,
  storeOrDeps: OnboardingStoreLike | OnboardingDeps = {},
  options: OnboardingDeps = {},
): OnboardingStartResult | Promise<Response> {
  if (principalOrRequest instanceof Request) {
    return handleStartRequest(principalOrRequest, config as AppConfig, storeOrDeps as OnboardingDeps);
  }
  return startForPrincipal(principalOrRequest, config, storeOrDeps as OnboardingStoreLike, options);
}

/** HTTP transport contract overload. */
export function onboardingCallback(request: Request, config: AppConfig, deps?: OnboardingDeps): Promise<Response>;
/** Direct/test overload. */
export function onboardingCallback(
  state: string,
  code: string,
  principal: Principal,
  store?: OnboardingStoreLike,
  options?: OnboardingDeps,
): Promise<OnboardingResult>;
export async function onboardingCallback(
  stateOrRequest: string | Request,
  codeOrConfig: string | AppConfig,
  principalOrDeps?: Principal | OnboardingDeps,
  store: OnboardingStoreLike | OnboardingDeps = {},
  options: OnboardingDeps = {},
): Promise<OnboardingResult | Response> {
  if (stateOrRequest instanceof Request) {
    // HTTP contract: (request, config, deps). A Principal always has an
    // `issuer` field; OnboardingDeps never does.
    const deps =
      principalOrDeps && !("issuer" in principalOrDeps)
        ? (principalOrDeps as OnboardingDeps)
        : (store as OnboardingDeps);
    return handleCallbackRequest(stateOrRequest, codeOrConfig as AppConfig, deps);
  }
  return completeForPrincipal(
    stateOrRequest,
    codeOrConfig as string,
    principalOrDeps as Principal,
    store as OnboardingStoreLike,
    options,
  );
}

/** True for any path the HTTP layer must route to the onboarding handlers. */
export function isOnboardingPath(pathname: string): boolean {
  const path = pathname.split("?")[0]?.replace(/\/+$/, "") ?? "";
  return (
    path === ONBOARDING_START_PATH ||
    path === ONBOARDING_CALLBACK_PATH ||
    path === "/onboarding/start" ||
    path === "/onboarding/callback" ||
    path === "/oauth/link/start" ||
    path === "/oauth/link/callback"
  );
}

/** Naming aliases for callers that prefer the verb-first names. */
export const startOnboarding = onboardingStart;
export const completeOnboarding = onboardingCallback;
