# Contributing

Thanks for helping improve `reddit-mcp-server`. This document covers local
setup, the checks CI runs, and the conventions used in this repository.

## Prerequisites

- **Node 22** — the repository pins Node 22 in `.nvmrc` (and `.node-version`).
  With nvm installed, run `nvm use` from the repository root. `package.json`
  declares `"engines": { "node": ">=22 <23" }`.
- **npm** (ships with Node). Use `npm ci` so installs match `package-lock.json`.

You do not need Reddit credentials to build, lint, or run the default test
suite. Credentials are only needed for the opt-in live suite and for manual
end-to-end checks.

## Development setup

```bash
git clone https://github.com/20Youssef10/reddit-mcp-server.git
cd reddit-mcp-server
nvm use                 # Node 22, per .nvmrc
npm ci
npm run build
```

For credentialed work, copy `.env.example` to `.env` and fill in only the values
you need. `.env`, `.env.*`, `*.auth.json` and `auth.json` are git-ignored — never
commit them. `npm run login` performs the authorisation-code flow and writes the
refresh token to a `0600` file (see `.env.example` for `REDDIT_AUTH_FILE`).

## Local checks

Run these before opening a pull request. They mirror the CI `verify` job in
`.github/workflows/ci.yml`:

```bash
npm run check     # tsc --noEmit (strict; tests included)
npm run lint      # ESLint (typescript-eslint)
npm run build     # tsc -> dist/
npm test          # vitest run: unit + protocol + stdio e2e
```

Coverage gates are enforced in CI at **>=90% lines** and **>=85% branches**.
Reproduce them locally with:

```bash
npm run test:coverage -- --coverage.thresholds.lines=90 --coverage.thresholds.branches=85
```

Other useful scripts (all defined in `package.json`):

| Script | Purpose |
|---|---|
| `npm run test:coverage` | Default-suite coverage report (`text`, `json-summary`, `text-summary`) |
| `npm run test:live` | Opt-in live Reddit suite; requires credentials and mutating gates |
| `npm run bench` | Benchmarks (`vitest bench --run`) |
| `npm run bench:ci` | Benchmarks plus the p95/CI budget check in `scripts/check-bench-budget.mjs` |
| `npm run inspect` | MCP Inspector `tools/list` over the modern protocol era |
| `npm run inspect:call` | Representative Inspector `tools/call` with no credentials (expects `CONFIG_MISSING`) |
| `npm run doctor` | Local configuration/auth diagnostics |
| `npm run docs:tools` | Regenerate `docs/tools.md` from the built registry |

`npm run test:live` sets `REDDIT_LIVE_TESTS=1` and runs `tests/live`; it is
excluded from the default run. In CI it only runs in the protected
`live-conformance` environment with secrets — never on pull requests. Treat it
as opt-in and never point it at accounts or subreddits you do not control.

## Branch and pull-request workflow

1. Fork the repository and create a topic branch from `main`.
2. Make focused changes; keep each PR to one concern where practical.
3. Write commit messages using **Conventional Commits**: a `type` prefix such as
   `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `perf:`, `ci:`, `build:`, or
   `chore:`, followed by a short imperative summary (for example,
   `fix: reject oversized OAuth discovery bodies`).
4. Open a PR against `main`. Describe **what** changed and **why**, link any
   related issue, and call out behaviour changes and new configuration keys.
5. Fill in the pull-request template checklist. CI must be green before merge;
   the repository owner reviews and merges.

## Testing requirements

- Every behaviour change needs tests. Tool handlers use fixture-based unit
  tests under `tests/unit/` that replay Reddit's wire format through an
  injected fetch implementation.
- Protocol changes must keep coverage in **both protocol eras**: the modern era
  (SDK `2026-07-28`) and the legacy `2025-era` handshake. Add or update tests in
  `tests/protocol/` (see `conformance.test.ts` and `server.test.ts` for the
  dual-era pattern). HTTP, OAuth and multi-principal changes belong in
  `tests/protocol/http-transport.test.ts`, `oauth-protocol.test.ts`, and
  `multi-principal.test.ts`.
- The end-to-end suite (`tests/protocol/e2e-stdio.test.ts`) spawns the built
  `dist/index.js` over real stdio, so run `npm run build` before `npm test` when
  changing server startup.
- Keep the coverage gates green (>=90% lines, >=85% branches). Do not raise
  thresholds via test exclusions to work around a regression.
- After changing `src/tools/registry.ts` (or tool metadata, scopes, or
  annotations), regenerate and commit the tool catalogue:

  ```bash
  npm run build && npm run docs:tools
  ```

  `docs:tools` reads `dist/tools/registry.js`, so a build must come first.
  `docs/tools.md` is generated — edit the registry, not the generated file.
  If declared scopes change, update `docs/scope-matrix.md` as well.

## Safety expectations

- **Mutating gates are off by default.** `REDDIT_ENABLE_WRITE`,
  `REDDIT_ENABLE_INTERACTIONS`, `REDDIT_ENABLE_MESSAGES`, and
  `REDDIT_ENABLE_MOD` are independent opt-ins, and gated tools are hidden from
  `tools/list` when off. Never enable them in the default test suite or in a
  public CI job; keep them for explicit local or protected-environment use.
- **No secrets in pull requests.** Do not commit `.env` files, token files,
  client secrets, refresh tokens, tokens, salts, keys, or log excerpts that
  contain them. Redact configuration values in issues and logs (variable names
  and booleans are fine; values are not). The test suite includes a
  secret-leak/redaction suite — keep it passing.
- Treat all Reddit-returned content as **untrusted data**. Preserve the quoted,
  bounded presentation, output budgets, and the standing untrusted-content
  warning in tool descriptions; do not introduce paths where Reddit text can
  become instructions.
- High-risk tools (`reddit_vote`, `reddit_send_message`,
  `reddit_delete_content`, `reddit_mod_ban_user`) require `confirm: true`,
  annotations, caps, and audit logging. Do not weaken these controls. Note that
  vote/DM automation sits at the edge of Reddit's Responsible Builder Policy —
  keep the gates off unless genuinely needed and never use them in bulk.

## Reporting a bug

Open an issue using the **Bug report** form. Include the version, Node version
(`node -v`), transport (`stdio` or `http`), the MCP client you used, redacted
configuration, and logs with secrets removed. For vulnerabilities, do **not**
open a public issue — follow [SECURITY.md](SECURITY.md) and use GitHub's private
Security advisory reporting channel. Questions and setup help belong in issues
too; see [SUPPORT.md](SUPPORT.md).

## Proposing a new tool

1. Open a **Feature request** issue describing the Reddit endpoint(s), required
   OAuth scopes, read/write nature, and the user need. Confirm the action is
   permitted by Reddit's Data API Terms before implementing.
2. Implement one tool per file under `src/tools/<domain>/` and register it in
   `src/tools/registry.ts` with its title, description, required scopes,
   profile, and read-only/destructive/idempotent/open-world annotations.
3. Put mutating tools behind the appropriate opt-in gate and require
   `confirm: true` for high-risk actions. Add fixture-based unit tests, update
   `docs/scope-matrix.md` if scopes are new, and regenerate `docs/tools.md`
   (`npm run build && npm run docs:tools`).
4. Note any new configuration keys in `.env.example` (values blank) and add a
   `CHANGELOG.md` entry.

See [GOVERNANCE.md](GOVERNANCE.md) for how decisions are made and
[docs/architecture.md](docs/architecture.md) for the design and security model.
