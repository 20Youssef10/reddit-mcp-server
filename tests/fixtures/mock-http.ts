/**
 * Deterministic HTTP fixture replay for the injected fetch layer.
 *
 * Replaces nock/MSW: nock cannot intercept Node's native (undici) fetch, and
 * MSW would add a dependency for what a route table already provides. The
 * adapter takes `fetchImpl` by design (see docs/architecture.md), so tests
 * inject this implementation and get full determinism — including
 * X-Ratelimit headers, Retry-After, and HTML outage bodies.
 */

import type { FetchLike } from "../../src/reddit/fetch-like.js";

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export interface MockRoute {
  method: "GET" | "POST";
  /** Exact URL string or substring/regexp match. */
  match: string | RegExp;
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** When set, the route is consumed (fails further matches). */
  once?: boolean;
  /** Optional dynamic response computed from the request. */
  respond?: (request: RecordedRequest) => { status: number; body?: unknown; headers?: Record<string, string> };
}

export interface MockHttp {
  fetchImpl: FetchLike;
  calls: RecordedRequest[];
  push(route: MockRoute): void;
  /** All routes that were never matched (for asserting unreachable mocks). */
  unmatchedCount(): number;
}

export function createMockHttp(routes: MockRoute[]): MockHttp {
  const pending = [...routes];
  const calls: RecordedRequest[] = [];

  const fetchImpl: FetchLike = async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    const headerPairs = init?.headers;
    if (headerPairs) {
      if (headerPairs instanceof Headers) {
        headerPairs.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
      } else if (typeof headerPairs === "object") {
        for (const [key, value] of Object.entries(headerPairs)) {
          headers[key.toLowerCase()] = String(value);
        }
      }
    }
    const request: RecordedRequest = {
      url,
      method,
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(request);

    const index = pending.findIndex((route) => {
      if (route.method !== method) return false;
      return typeof route.match === "string" ? url.includes(route.match) : route.match.test(url);
    });
    if (index === -1) {
      throw new Error(`MockHttp: no route for ${method} ${url}`);
    }
    const route = pending[index]!;
    if (route.once) pending.splice(index, 1);

    const response =
      route.respond !== undefined
        ? route.respond(request)
        : { status: route.status ?? 200, body: route.body, headers: route.headers };

    const bodyText =
      response.body === undefined
        ? ""
        : typeof response.body === "string"
          ? response.body
          : JSON.stringify(response.body);
    return new Response(bodyText, {
      status: response.status,
      headers: response.headers ?? { "Content-Type": "application/json" },
    });
  };

  return {
    fetchImpl,
    calls,
    push: (route) => pending.push(route),
    unmatchedCount: () => pending.length,
  };
}

export const TOKEN_URL_SUBSTRING = "api/v1/access_token";
export const API_HOST = "https://oauth.reddit.com";
