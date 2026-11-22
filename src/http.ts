/**
 * Stage 6 placeholder (plan §10.4 layout): remote Streamable HTTP entrypoint.
 * Not implemented in v1.0.0 — this stub fails fast with guidance instead of
 * silently running a different transport than configured.
 */

export function startHttpServer(): never {
  throw new Error(
    "Streamable HTTP transport (Stage 6) is not implemented in v1.0.0. " +
      "The local stdio entrypoint (dist/index.js) is the supported deployment; " +
      "see docs/architecture.md#stage-6 for the planned HTTP work.",
  );
}
