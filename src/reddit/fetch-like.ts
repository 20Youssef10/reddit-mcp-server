/**
 * Minimal fetch abstraction so tests can inject a deterministic HTTP layer.
 * Production uses the global fetch (native undici).
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
