/**
 * Logging (plan NFR-04): pino structured logs to STDERR ONLY.
 * stdout belongs to the MCP stdio transport — nothing may ever write to it
 * from the server (enforced by the no-console ESLint rule).
 *
 * Redaction is always on: credentials, tokens and passwords are censored in
 * every log path.
 */

import pino from "pino";
import { APP_NAME, APP_VERSION } from "./config/index.js";

const REDACTION_PATHS = [
  "clientSecret",
  "client_secret",
  "password",
  "refreshToken",
  "refresh_token",
  "accessToken",
  "access_token",
  "authorization",
  "*.clientSecret",
  "*.client_secret",
  "*.password",
  "*.refreshToken",
  "*.refresh_token",
  "*.accessToken",
  "*.access_token",
  "*.authorization",
];

export function createLogger(level: string, destination: NodeJS.WritableStream = process.stderr) {
  return pino(
    {
      name: APP_NAME,
      level,
      base: { version: APP_VERSION },
      redact: { paths: REDACTION_PATHS, censor: "[REDACTED]" },
    },
    destination,
  );
}

export type Logger = ReturnType<typeof createLogger>;
