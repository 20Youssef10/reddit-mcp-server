/**
 * Stage 6 — RFC 9728 Protected Resource Metadata and RFC 8414 AS metadata.
 *
 * All documents are built with the SDK 2.4.0 helpers
 * (`buildOAuthProtectedResourceMetadata`, `getOAuthProtectedResourceMetadataUrl`,
 * `oauthMetadataResponse`). We never hand-roll a metadata document and never
 * advertise Reddit as an Authorization Server: Reddit is an opaque-token
 * upstream API, not an OIDC/JWT issuer (docs/stage6-spike.md §2 & §3).
 *
 * OAuth discovery lives at the HTTP layer only. Nothing here touches
 * `server/discover`, which has no auth fields in this SDK.
 */

import {
  OAuthError,
  OAuthErrorCode,
  buildOAuthProtectedResourceMetadata,
  getOAuthProtectedResourceMetadataUrl,
  oauthMetadataResponse as sdkOauthMetadataResponse,
  type AuthMetadataOptions,
  type OAuthMetadata,
  type OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/server";
import { computeScopesForGates, type AppConfig } from "../config/index.js";

export interface MetadataConfig {
  publicUrl?: string;
  oauthIssuer?: string;
  gates?: AppConfig["gates"];
}

export interface MetadataOptions {
  /** Override the AS metadata document (test seam). */
  oauthMetadata?: OAuthMetadata;
  /** Override scopes_supported. Defaults to computeScopesForGates(config.gates). */
  scopesSupported?: string[];
  resourceName?: string;
  serviceDocumentationUrl?: URL;
  dangerouslyAllowInsecureIssuerUrl?: boolean;
}

/** Public, secret-free configuration failure. */
export function metadataConfigError(message: string): OAuthError {
  return new OAuthError(OAuthErrorCode.ServerError, message);
}

function requirePublicUrl(config: MetadataConfig): URL {
  if (!config.publicUrl) throw metadataConfigError("MCP_PUBLIC_URL is required for OAuth metadata.");
  try {
    const url = new URL(config.publicUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("bad scheme");
    return url;
  } catch {
    throw metadataConfigError("MCP_PUBLIC_URL must be an absolute URL.");
  }
}

function requireIssuer(config: MetadataConfig): string {
  const issuer = config.oauthIssuer?.trim();
  if (!issuer) throw metadataConfigError("MCP_OAUTH_ISSUER is required for OAuth metadata.");
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw metadataConfigError("MCP_OAUTH_ISSUER must be an absolute URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw metadataConfigError("MCP_OAUTH_ISSUER must be an absolute URL.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (/(^|\.)reddit\.com$/.test(host) || host === "redd.it") {
    throw metadataConfigError("Reddit is not an OAuth Authorization Server for this resource.");
  }
  return issuer;
}

/**
 * Minimal RFC 8414 document for OUR configured AS. Only fields the SDK type
 * requires are emitted; clients discover the AS from this origin, then use its
 * own metadata for the actual authorization flow.
 */
export function authorizationServerMetadataFor(
  config: MetadataConfig,
  options: MetadataOptions = {},
): OAuthMetadata {
  if (options.oauthMetadata) return options.oauthMetadata;
  const issuer = requireIssuer(config);
  const base = issuer.replace(/\/+$/, "");
  return {
    issuer,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: [],
  };
}

/** SDK `AuthMetadataOptions`, built solely from server-side configuration. */
export function authMetadataOptionsFor(
  config: MetadataConfig,
  options: MetadataOptions = {},
): AuthMetadataOptions {
  const resourceServerUrl = requirePublicUrl(config);
  const scopesSupported =
    options.scopesSupported ?? (config.gates ? computeScopesForGates(config.gates) : []);
  return {
    oauthMetadata: authorizationServerMetadataFor(config, options),
    resourceServerUrl,
    ...(scopesSupported.length > 0 ? { scopesSupported } : {}),
    ...(options.resourceName ? { resourceName: options.resourceName } : {}),
    ...(options.serviceDocumentationUrl ? { serviceDocumentationUrl: options.serviceDocumentationUrl } : {}),
    dangerouslyAllowInsecureIssuerUrl:
      options.dangerouslyAllowInsecureIssuerUrl ?? resourceServerUrl.protocol === "http:",
  };
}

/** The PRM document itself (built by the SDK, never hand-written). */
export function prmDocument(
  config: MetadataConfig,
  options: MetadataOptions = {},
): OAuthProtectedResourceMetadata {
  return buildOAuthProtectedResourceMetadata(authMetadataOptionsFor(config, options));
}

/** Well-known PRM URL advertised in WWW-Authenticate challenges. */
export function resourceMetadataUrl(config: MetadataConfig): string {
  return getOAuthProtectedResourceMetadataUrl(requirePublicUrl(config));
}

/**
 * JSON Response for `/.well-known/oauth-protected-resource`. This is the
 * one-argument contract export used by the HTTP transport.
 */
export function prmResponse(config: MetadataConfig, options: MetadataOptions = {}): Response {
  return Response.json(prmDocument(config, options), {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * JSON Response for `/.well-known/oauth-authorization-server` for OUR AS
 * (never Reddit). This is the one-argument contract export used by the HTTP
 * transport.
 */
export function oauthMetadataResponseFor(
  config: MetadataConfig,
  options: MetadataOptions = {},
): Response {
  return Response.json(authorizationServerMetadataFor(config, options), {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Full SDK metadata gate (serves both well-known documents with CORS handling).
 * Optional helper for hosts that want SDK routing rather than explicit routes.
 */
export function oauthMetadataGateFor(
  config: MetadataConfig,
  options: MetadataOptions = {},
): (request: Request) => Response | undefined {
  return (request: Request): Response | undefined =>
    sdkOauthMetadataResponse(request, authMetadataOptionsFor(config, options));
}

/** True for either SDK-served well-known discovery path. */
export function isOAuthMetadataPath(pathname: string): boolean {
  const path = pathname.split("?")[0]?.replace(/\/+$/, "") ?? "";
  return (
    path === "/.well-known/oauth-protected-resource" ||
    path.startsWith("/.well-known/oauth-protected-resource/") ||
    path === "/.well-known/oauth-authorization-server"
  );
}
