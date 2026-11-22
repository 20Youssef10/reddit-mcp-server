/**
 * Stage 6 — Streamable HTTP transport.
 *
 * Serves the MCP 2026-07-28 (and legacy stateless) protocol over Node's
 * `http` module using the official SDK's `createMcpHandler` +
 * `@modelcontextprotocol/node`'s `toNodeHandler`. The transport is STATELESS:
 * there is no `sessionIdGenerator` and no `Mcp-Session-Id` on the wire.
 *
 * Security posture:
 *  - TLS is terminated at a reverse proxy. Node only ever binds loopback
 *    (unless an operator explicitly opts into a non-loopback bind).
 *  - Host / forwarded-host / Origin are validated before any work is done.
 *  - Bearer auth is enforced by the SDK's `requireBearerAuth` on MCP endpoints
 *    ONLY; health and discovery endpoints stay unauthenticated.
 *  - No token is ever accepted from a query string, or written to a log or a
 *    URL. All logging is via the injected (stderr-only) logger.
 *  - One `McpServer` instance is built per HTTP request by the factory; it is
 *    created *inside* an ALS context carrying the verified Principal so the
 *    cache, limiter, safeguards, audit and availability layers all see it.
 *
 * This module never writes to stdout.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import {
  createMcpHandler,
  requireBearerAuth,
  type AuthInfo,
  type McpHttpHandler,
  type OAuthTokenVerifier as SdkOAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import { toNodeHandler, type NodeIncomingMessageLike } from "@modelcontextprotocol/node";

import { validateHttpConfig, type AppConfig } from "./config/index.js";
import { createMcpServerInstance, type BuildServerOptions, type ServerDependencies } from "./server.js";
import type { Logger } from "./logger.js";
import type { Principal } from "./auth/principal.js";
import { runWithContext } from "./util/request-context.js";
import { loadMasterKey } from "./store/keyring.js";

// The parallel OAuth agent owns these modules. Import the named exports from
// the contract; do NOT reimplement them here. `defaultAuthSurface()` below
// binds them to this transport's injectable surface so tests can stay hermetic.
import { createOAuthTokenVerifier, principalFromAuthInfo } from "./auth/verify.js";
import { prmResponse as contractPrmResponse, oauthMetadataResponseFor as contractAsMetadata } from "./auth/metadata.js";
import {
  ONBOARDING_CALLBACK_PATH,
  onboardingStart as contractOnboardingStart,
  onboardingCallback as contractOnboardingCallback,
  isOnboardingPath as contractIsOnboardingPath,
} from "./auth/onboarding.js";

/** Body cap for every inbound request (also enforced by the SDK handler). */
const MAX_REQUEST_BYTES = 1_048_576; // 1 MiB
const SHUTDOWN_DRAIN_MS = 10_000;
const READY_PROBE_TIMEOUT_MS = 3_000;

type MaybePromise<T> = T | Promise<T>;

/** The non-MCP HTTP surface (discovery + onboarding), injectable for tests. */
export interface AuthSurface {
  protectedResourceMetadata(config: AppConfig): MaybePromise<Response>;
  authorizationServerMetadata(config: AppConfig): MaybePromise<Response>;
  isOnboardingPath(pathname: string): boolean;
  onboardingStart(request: Request, config: AppConfig): MaybePromise<Response>;
  onboardingCallback(request: Request, config: AppConfig): MaybePromise<Response>;
}

/** Wire the OAuth agent's real exports into the transport's injectable surface. */
function defaultAuthSurface(): AuthSurface {
  return {
    protectedResourceMetadata: (config) => contractPrmResponse(config),
    authorizationServerMetadata: (config) => contractAsMetadata(config),
    isOnboardingPath: (pathname) => contractIsOnboardingPath(pathname),
    onboardingStart: (request, config) => contractOnboardingStart(request, config),
    onboardingCallback: (request, config) => contractOnboardingCallback(request, config),
  };
}

export interface HttpServerOptions {
  /** Bind host override (test seam). Defaults to `config.httpHost`. */
  host?: string;
  /** Bind port override (test seam; 0 binds an ephemeral port). Defaults to `config.httpPort`. */
  port?: number;
  /**
   * Explicit opt-in for a non-loopback bind. The entrypoint sets this when the
   * operator actually configured `MCP_HTTP_HOST`; tests never need it.
   */
  allowNonLoopbackBind?: boolean;
  /** Verifier injection (test seam). Defaults to the OAuth agent's verifier. */
  verifier?: SdkOAuthTokenVerifier;
  /** Discovery/onboarding injection (test seam). Defaults to the OAuth agent's exports. */
  authSurface?: AuthSurface;
  /** JWKS reachability probe, memoised after first resolution (test seam). */
  jwksProbe?: () => Promise<boolean>;
  /** Maximum inbound body size in bytes. */
  maxRequestBodyBytes?: number;
  /** How long `close()` waits for in-flight requests before forcing shutdown. */
  drainTimeoutMs?: number;
}

export interface HttpServerHandle {
  /** The bound Node server (tests read `address()` for the ephemeral port). */
  server: Server;
  /** The SDK handler (closed during graceful shutdown). */
  handler: McpHttpHandler;
  /** Number of requests currently in flight (observability + drain tests). */
  inFlight(): number;
  /** Stop accepting, drain in-flight work, close the handler and listener. */
  close(): Promise<void>;
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

/** Extract a bare hostname (brackets stripped, lowercased) from Host-style input. */
function hostnameOf(input: string): string {
  const raw = input.split(",")[0]?.trim() ?? "";
  if (raw.length === 0) return "";
  try {
    const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
    return url.hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  } catch {
    return "";
  }
}

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

function isLoopbackHost(host: string): boolean {
  const h = hostnameOf(host);
  return h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1" || /^127\./.test(h);
}

const DEFAULT_ALLOWED_HOSTS = ["localhost", "127.0.0.1", "::1"];
const DEFAULT_ALLOWED_ORIGINS = ["http://localhost", "http://127.0.0.1", "http://[::1]"];
const SENSITIVE_QUERY_KEYS = /^(token|access_token|refresh_token|authorization|auth|bearer|jwt|code|state|client_secret)$/i;
/**
 * A browser returning from Reddit lands on the canonical callback with the
 * short-lived `code`/`state` in the query string. That is the ONLY path where
 * those two parameters are tolerated; everything else (including the other
 * onboarding aliases) keeps rejecting them. The onboarding handler still runs
 * its full HMAC-binding, expiry and single-use checks — this is purely a
 * transport-level routing allowance, never a security bypass.
 */
const CALLBACK_QUERY_ALLOWLIST = new Set(["code", "state"]);

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

/** Write a web-standard Response back to a Node response, honoring backpressure. */
async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  if (res.headersSent || res.writableEnded) return;
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status || 200, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) {
        await new Promise<void>((resolve) => {
          const onDrain = () => {
            res.off("error", onError);
            res.off("close", onError);
            resolve();
          };
          const onError = () => {
            res.off("drain", onDrain);
            res.off("close", onError);
            resolve();
          };
          res.once("drain", onDrain);
          res.once("error", onError);
          res.once("close", onError);
        });
      }
    }
  } finally {
    reader.releaseLock();
    if (!res.writableEnded) res.end();
  }
}

/** Build a header-only Web Request for the bearer gate (never reads the body). */
function probeRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else {
      headers.set(name, value);
    }
  }
  return new Request("http://localhost/", { method: req.method ?? "GET", headers });
}

/**
 * Extract the verified Principal using the OAuth agent's canonical helper.
 * Returns `undefined` on malformed data so the caller can fail closed without
 * ever logging the raw claim (which may carry PII).
 */
function safePrincipal(authInfo: AuthInfo | undefined): Principal | undefined {
  if (authInfo === undefined) return undefined;
  try {
    return principalFromAuthInfo(authInfo);
  } catch {
    return undefined;
  }
}

function defaultJwksProbe(config: AppConfig): () => Promise<boolean> {
  const url =
    config.oauthJwksUrl ??
    `${(config.oauthIssuer ?? "").replace(/\/+$/, "")}/.well-known/openid-configuration`;
  return async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), READY_PROBE_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: controller.signal, redirect: "error" });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start the Streamable HTTP listener. Resolves once the socket is bound.
 * Call {@link HttpServerHandle.close} on SIGTERM/SIGINT for a graceful drain.
 */
export async function startHttpServer(
  config: AppConfig,
  logger: Logger,
  buildDependencies: (options: BuildServerOptions) => Promise<ServerDependencies>,
  options: HttpServerOptions = {},
): Promise<HttpServerHandle> {
  const host = options.host ?? config.httpHost;
  const port = options.port ?? config.httpPort;

  if (!isLoopbackHost(host) && options.allowNonLoopbackBind !== true) {
    throw new Error(
      `Refusing to bind MCP_HTTP_HOST=${JSON.stringify(host)}: non-loopback binding requires an explicit opt-in. Terminate TLS at a reverse proxy and bind 127.0.0.1.`,
    );
  }

  const surface = options.authSurface ?? defaultAuthSurface();
  // Await startup JWKS discovery so the first request cannot race it and a
  // misconfigured AS fails fast at boot rather than on the first token.
  const verifier = options.verifier ?? (await createOAuthTokenVerifier(config));
  const maxBody = options.maxRequestBodyBytes ?? MAX_REQUEST_BYTES;
  const drainMs = options.drainTimeoutMs ?? SHUTDOWN_DRAIN_MS;
  const resourceUrl = new URL(config.publicUrl ?? "http://localhost/");
  const prmUrl = new URL("/.well-known/oauth-protected-resource", resourceUrl).toString();

  const deps = await buildDependencies({ config, logger });

  const handler = createMcpHandler(
    (ctx) => {
      const principal = safePrincipal(ctx.authInfo);
      // The factory runs inside handler.fetch(), which itself runs inside the
      // runWithContext() wrapper in handleRequest() — so the principal stays
      // bound for the whole exchange (tool execution included), not just for
      // the synchronous construction of the server instance.
      return runWithContext(
        { scope: { requiredScopes: ctx.authInfo?.scopes ?? [] }, principal },
        () => createMcpServerInstance(deps, principal),
      );
    },
    {
      legacy: "stateless",
      responseMode: "auto",
      maxRequestBodySize: maxBody,
      onerror: (error) =>
        logger.error({ err: error instanceof Error ? error.message : String(error) }, "http transport error"),
    },
  );

  // `toNodeHandler` forwards `req.auth` as the pass-through authInfo to
  // handler.fetch. We authenticate first, attach it, then dispatch.
  const nodeHandler = toNodeHandler(handler, {
    maxRequestBodySize: maxBody,
    onerror: (error) =>
      logger.error({ err: error instanceof Error ? error.message : String(error) }, "node adapter error"),
  });

  const gate = requireBearerAuth({
    verifier,
    resourceMetadataUrl: prmUrl,
    expectedResource: resourceUrl,
  });

  let jwksState: "pending" | "ok" | "unreachable" = "pending";
  const jwksProbe = options.jwksProbe ?? defaultJwksProbe(config);
  void jwksProbe()
    .then((ok) => {
      jwksState = ok ? "ok" : "unreachable";
    })
    .catch(() => {
      jwksState = "unreachable";
    });

  let inFlight = 0;
  let closePromise: Promise<void> | undefined;

  async function readiness(): Promise<{ ok: boolean; checks: Record<string, string> }> {
    const checks: Record<string, string> = {};
    try {
      validateHttpConfig(config);
      checks.config = "ok";
    } catch {
      checks.config = "invalid";
    }
    try {
      const key = await loadMasterKey(config);
      checks.key = key.kid.length > 0 ? "ok" : "unavailable";
    } catch {
      checks.key = "unavailable";
    }
    try {
      const dir = expandHome(config.tokenStoreDir);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.access(dir, fsConstants.W_OK);
      checks.tokenStore = "ok";
    } catch {
      checks.tokenStore = "unwritable";
    }
    checks.jwks = jwksState;
    const ok =
      checks.config === "ok" &&
      checks.key === "ok" &&
      checks.tokenStore === "ok" &&
      checks.jwks === "ok";
    return { ok, checks };
  }

  function hostAllowed(req: IncomingMessage): boolean {
    const raw = config.trustProxy ? (headerValue(req, "x-forwarded-host") ?? headerValue(req, "host") ?? "") : (headerValue(req, "host") ?? "");
    const hostname = hostnameOf(raw);
    if (hostname.length === 0) return false;
    const allowed = (config.allowedHosts.length > 0 ? config.allowedHosts : DEFAULT_ALLOWED_HOSTS).map(hostnameOf);
    return allowed.includes(hostname);
  }

  function originAllowed(req: IncomingMessage): boolean {
    const origin = headerValue(req, "origin");
    if (origin === undefined) return true; // non-browser MCP clients send none
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    const candidates = config.allowedOrigins.length > 0 ? config.allowedOrigins : DEFAULT_ALLOWED_ORIGINS;
    return candidates.some((entry) => {
      if (entry.includes("://")) {
        try {
          const allowed = new URL(entry);
          return (
            allowed.protocol === parsed.protocol &&
            hostnameOf(allowed.hostname) === hostnameOf(parsed.hostname) &&
            allowed.port === parsed.port
          );
        } catch {
          return false;
        }
      }
      return hostnameOf(entry) === hostnameOf(parsed.hostname);
    });
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    inFlight += 1;
    try {
      const rawUrl = req.url ?? "/";
      const url = new URL(rawUrl, `http://${headerValue(req, "host") ?? "localhost"}`);
      const pathname = url.pathname;

      // Tokens are accepted in the Authorization header only. The single
      // exception is the short-lived OAuth code/state on the exact callback
      // path — a real browser redirect carries them in the query string.
      const isCallback = pathname === ONBOARDING_CALLBACK_PATH;
      for (const key of url.searchParams.keys()) {
        const lowered = key.toLowerCase();
        if (!SENSITIVE_QUERY_KEYS.test(lowered)) continue;
        if (isCallback && CALLBACK_QUERY_ALLOWLIST.has(lowered)) continue;
        writeJson(res, 400, { error: "invalid_request", error_description: "Credentials must not be passed in the query string." });
        return;
      }

      if (req.method === "GET" && pathname === "/healthz") {
        writeJson(res, 200, { status: "ok" });
        return;
      }
      if (req.method === "GET" && pathname === "/readyz") {
        const result = await readiness();
        writeJson(res, result.ok ? 200 : 503, result);
        return;
      }

      // Validation before any protocol work. Failures are answered with 403
      // and a generic, secret-free body.
      if (!hostAllowed(req)) {
        writeJson(res, 403, { error: "forbidden", error_description: "Host is not allowed." });
        return;
      }
      if (!originAllowed(req)) {
        writeJson(res, 403, { error: "forbidden", error_description: "Origin is not allowed." });
        return;
      }

      if (req.method === "GET" && pathname.endsWith("/.well-known/oauth-protected-resource")) {
        await writeResponse(res, await surface.protectedResourceMetadata(config));
        return;
      }
      if (req.method === "GET" && pathname.endsWith("/.well-known/oauth-authorization-server")) {
        await writeResponse(res, await surface.authorizationServerMetadata(config));
        return;
      }
      if (surface.isOnboardingPath(pathname)) {
        const request = await toNodeHandlerRequest(req, maxBody);
        const response = pathname.includes("callback")
          ? await surface.onboardingCallback(request, config)
          : await surface.onboardingStart(request, config);
        await writeResponse(res, response);
        return;
      }

      if (pathname === "/mcp" && (req.method === "POST" || req.method === "GET" || req.method === "DELETE")) {
        const authInfoOrResponse = await gate(probeRequest(req));
        if (authInfoOrResponse instanceof Response) {
          await writeResponse(res, authInfoOrResponse);
          return;
        }
        const principal = safePrincipal(authInfoOrResponse);
        if (authInfoOrResponse.extra?.principal !== undefined && principal === undefined) {
          // Trusted verifier emitted a malformed principal: fail closed. Never
          // log the raw value (it can carry PII).
          logger.error("bearer principal failed validation; refusing request");
          writeJson(res, 401, {
            error: "invalid_token",
            error_description: "Token claims could not be resolved to a principal.",
          });
          return;
        }
        (req as unknown as NodeIncomingMessageLike).auth = authInfoOrResponse;
        await runWithContext(
          {
            scope: { requiredScopes: authInfoOrResponse.scopes ?? [] },
            principal,
          },
          () => nodeHandler(req as unknown as NodeIncomingMessageLike, res),
        );
        return;
      }

      writeJson(res, 404, { error: "not_found" });
    } catch (error) {
      logger.error({ err: error instanceof Error ? error.message : String(error) }, "http request failed");
      if (!res.headersSent && !res.writableEnded) {
        writeJson(res, 500, { error: "server_error" });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      inFlight -= 1;
    }
  }

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res);
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = config.requestTimeoutMs;
  server.keepAliveTimeout = 5_000;
  server.timeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const address = server.address() as AddressInfo | null;
  logger.info(
    { host, port: address?.port ?? port, transport: "http" },
    "reddit-mcp-server listening (streamable http, stateless)",
  );

  async function close(): Promise<void> {
    if (closePromise !== undefined) return closePromise;
    closePromise = (async () => {
      // Stop accepting new connections. Drop IDLE keep-alives only — never
      // closeAllConnections(), which would abort requests still draining.
      const listenerClosed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const started = Date.now();
      while (inFlight > 0 && Date.now() - started < drainMs) {
        await delay(10);
      }
      // Bound the wait so a stuck SSE stream cannot block shutdown forever.
      await Promise.race([listenerClosed, delay(drainMs)]);
      await handler.close();
      logger.info("http listener closed");
    })();
    return closePromise;
  }

  return {
    server,
    handler,
    inFlight: () => inFlight,
    close,
  };
}

/** Convert a Node request to a Web Request for onboarding handlers (reads body once). */
async function toNodeHandlerRequest(req: IncomingMessage, maxBody: number): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else {
      headers.set(name, value);
    }
  }
  const host = headerValue(req, "host") ?? "localhost";
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBody) throw new Error("request body too large");
    chunks.push(buf);
  }
  return new Request(`http://${host}${req.url ?? "/"}`, {
    method: req.method ?? "GET",
    headers,
    body: req.method === "POST" || req.method === "PUT" ? Buffer.concat(chunks) : undefined,
  });
}

/** Convenience predicate for tests/observability: has the listener stopped? */
export function isClosed(handle: HttpServerHandle): boolean {
  return handle.server.listening === false;
}
