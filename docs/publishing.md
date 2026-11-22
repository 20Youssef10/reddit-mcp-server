# Publishing to npm — Operator Runbook (OIDC trusted publishing)

> **STATUS: NOTHING HAS BEEN PUBLISHED YET.**
> This repository is *publish-ready* only. As of this writing
> `@shinzero/reddit-mcp-server@1.1.0` does **not** exist on the npm registry
> (`https://registry.npmjs.org/%40shinzero%2Freddit-mcp-server` returns 404).
> Do not claim an npm release in user-facing docs or support answers until the
> verification steps in [Verify the release](#verify-the-release) pass.

## Identity (fixed facts)

| Field | Value |
| --- | --- |
| Package name | `@shinzero/reddit-mcp-server` |
| Version | `1.1.0` |
| npm account / scope owner | `shinzero` |
| GitHub repository | `20Youssef10/reddit-mcp-server` (public) |
| Workflow that publishes | `.github/workflows/publish.yml` (filename `publish.yml`) |
| Protected Environment | `npm-publish` |
| Authentication | **npm OIDC trusted publishing — no npm token, no `NPM_TOKEN` secret** |
| Access | public (`publishConfig.access`, plus explicit `--access public`) |
| Provenance | automatic for OIDC publishes from a public repo (`publishConfig.provenance: true` retained) |
| Bin names (intentionally unscoped) | `reddit-mcp-server`, `reddit-mcp-cli` |

The **unscoped** name `reddit-mcp-server` is already taken on npm by a different
project (`jordanburke/reddit-mcp-server`). Never publish under it. An earlier
plan used the scope `20youssef10` and a long-lived `NPM_TOKEN`; **that plan is
superseded and must not be used** — no npm token should be created or stored.

## Why OIDC trusted publishing

npm exchanges a short-lived GitHub Actions OIDC id-token (minted via
`permissions: id-token: write`) for a publish credential scoped to the exact
repository, workflow file, and environment configured on npm. There is no
long-lived secret to create, paste, rotate, or leak. `publish.yml` contains
**no** `NODE_AUTH_TOKEN` and no `secrets.*` references.

Provenance attestations are generated automatically by npm when publishing via
trusted publishing from a **public repository** and a **public package**. The
`--provenance` flag is therefore unnecessary; `publishConfig.provenance: true`
is kept as a declarative reminder and harmless redundancy.

## Prerequisites

1. **npm account** `shinzero`, logged in locally for the one-time `npm trust`
   setup (the human owner performs the browser login; no agent should print or
   handle credentials).
2. **npm CLI >= 11.5.1 and Node >= 22.14.0** locally to run `npm trust`
   (check with `npm --version` and `node --version`).
3. **Public GitHub repository** `20Youssef10/reddit-mcp-server` with the exact
   workflow file `.github/workflows/publish.yml`, and a `package.json`
   `repository.url` that matches this repository.
4. **GitHub Environment** named exactly `npm-publish`, with **required
   reviewers** (at least one maintainer who is not the releaser). The trusted
   publisher configuration must use this exact environment name — case matters.
5. **Green CI** on `main`; branch protection should require the
   `CI / Verify (…)` check. No publish step exists in `ci.yml` and none may be
   added.
6. **Timing:** a new trusted publisher configuration must achieve its first
   successful publish **within 2 days** of creation (below).

## Configure the trusted publisher (CLI — works before the first publish)

Run this once, as the `shinzero` npm account, from a checkout that has the
final `publish.yml` committed:

```bash
npm trust github @shinzero/reddit-mcp-server \
  --file publish.yml \
  --repo 20Youssef10/reddit-mcp-server \
  --environment npm-publish \
  --allow-publish
```

Flags were verified against `npm trust github --help`:

- `--file` (required): workflow **filename only**, ending in `.yml`/`.yaml`,
  located in `.github/workflows/` — do not pass a path.
- `--repo` / `--repository`: `owner/repo`.
- `--environment` / `--env`: must match the GitHub Environment name exactly.
- `--allow-publish`: **critical.** Trusted publisher configurations created
  after 2026-09-03 default to allowing only `npm stage publish`. Without this
  flag the configuration cannot run `npm publish` and the release will fail.
  (`--allow-stage-publish` is a separate, independent permission; `--dry-run`
  previews the change, `-y/--yes` skips confirmation.)

All fields are case-sensitive: `20Youssef10` (capital Y), `publish.yml`,
`npm-publish`. npm does **not** validate the configuration when it is saved —
mismatches only surface as `ENEEDAUTH` at publish time. List what was created
with:

```bash
npm trust list @shinzero/reddit-mcp-server
```

### The npmjs.com UI path (for a package that already exists)

After the first publish, trusted publishers can also be managed at
**npmjs.com → avatar → Packages → `@shinzero/reddit-mcp-server` → Settings →
Trusted publishing → Add trusted publisher → GitHub Actions**, filling in:
Organization or user `20Youssef10`, Repository `reddit-mcp-server`, Workflow
filename `publish.yml`, Environment name `npm-publish`, and under Allowed
actions select **Allow npm publish**. Use this path only after the package
exists; the CLI command above is what makes the *first* publish possible.

### Two-day validation window

A newly created trusted publisher configuration must complete its **first
successful publish within 2 days**. That first publish validates the
configuration and binds it to the repository's immutable identity. If it is not
used in time, the configuration expires and becomes unusable and uneditable;
delete it and create a new one (which starts a fresh 2-day window). Do not
create the trust configuration weeks before a planned release.

## Toolchain requirement (why the publish job upgrades npm)

npm trusted publishing requires **npm CLI >= 11.5.1 and Node >= 22.14.0**.
`ci.yml` (and this project's `engines.node`) pins Node 22, whose bundled npm is
10.x — too old. In `publish.yml` we therefore keep `node-version: '22'` for
build parity with the CI job that verified the commit, and immediately run
`npm install -g npm@11`, then assert both versions before any registry
operation. This keeps the published artifact built on the same runtime CI
verified while satisfying npm's CLI floor; choosing Node 24 instead (npm's
generic docs example) would break that runtime parity and conflict with
`engines.node`.

The npm major is deliberately pinned to **11** rather than using `npm@latest`:
at the time of writing `npm@latest` resolves to npm 12.2.3, whose engines are
`^22.22.2 || ^24.15.0 || >=26.0.0` — not guaranteed by a `node-version: '22'`
pin, and an unnecessary major bump. `npm@11` currently resolves to 11.21.3,
which supports Node 22 and comfortably exceeds the 11.5.1 floor. Both
toolchain assertions in the workflow fail closed.

## Release flow

The shorthand is "tag `v*` → publish", but there are two distinct stages:

1. **Push a `v*` tag** (e.g. `v1.1.0`) from a green `main` commit.
   `ci.yml` runs the job `Verify (lint, typecheck, build, test, conformance)`
   and, on the tag, `Release artifacts (tag push)` (tarball + `SHA256SUMS`).
   No registry write happens here.
2. **Publish a GitHub Release for that tag.** A `release: published` event is
   the **only** trigger for `publish.yml`. Pre-releases are ignored. The
   `npm-publish` Environment approval prompt appears before the job starts;
   reviewers must confirm the tag, green CI, and version before approving.

The publish job runs these steps in order — each is a gate:

| # | Step | Why it exists |
| --- | --- | --- |
| 1 | **Verify CI passed for the tagged commit** | Fail closed: `GET /repos/{owner}/{repo}/commits/{sha}/check-runs` with `checks: read`; requires every GitHub Actions check run named `Verify (` to be `success`. `MISSING`/`pending`/`failure`/mixed aborts before any install. |
| 2 | `actions/checkout` | Checks out the release tag / exact commit. |
| 3 | `actions/setup-node` (Node 22, registry URL, no package-manager cache) | Runtime parity with CI; cold cache for a release build. |
| 4 | **Ensure OIDC trusted-publishing toolchain** | `npm install -g npm@latest`; asserts Node >= 22.14.0 and npm >= 11.5.1. |
| 5 | `npm ci` | Clean, lockfile-exact install. |
| 6 | `npm audit signatures` | Rejects dependencies with invalid/missing registry signatures. |
| 7 | `npm run build:clean` | Removes stale `dist/**`, rebuilds from the release commit. |
| 8 | `npm test` | Final test gate. |
| 9 | `npm publish --access public` | npm detects GitHub Actions OIDC and exchanges `id-token: write` for a short-lived credential. **No token.** Provenance is automatic. |

`prepublishOnly` in `package.json` additionally runs
`check → lint → build:clean → test` as part of `npm publish`.

**Failure policy:** a red pipeline stops the release. Never work around a gate
by muting a step, skipping a check, or forcing a publish. Fix the cause in a new
commit and re-tag. Any emergency bypass requires explicit maintainer approval
and an audit note in the release record. A stale failed `Verify (…)` run on the
same commit also blocks step 1 — re-run CI cleanly rather than loosening the
query.

## Verify the release

After the `Publish to npm` workflow succeeds:

```bash
# 1. Package and dist-tag exist at the intended version.
npm view @shinzero/reddit-mcp-server dist-tags
npm view @shinzero/reddit-mcp-server version
# expected: { latest: '1.1.0' }  and  1.1.0

# 2. Inspect exactly what ships (works before publish too).
npm pack --dry-run
# expected tarball name: shinzero-reddit-mcp-server-1.1.0.tgz
# expected contents: dist/**, README.md, LICENSE, CHANGELOG.md, package.json only
# .env.example, src/**, tests/**, scripts/** and workflow files must NOT appear.

# 3. Verify signatures and provenance attestations as a consumer.
npm audit signatures

# 4. Show the trusted publisher configuration.
npm trust list @shinzero/reddit-mcp-server
```

On <https://www.npmjs.com/package/@shinzero/reddit-mcp-server> confirm the
provenance badge links to the correct GitHub repository and workflow run, and
that version `1.1.0` is listed with the expected publish date. If any check
fails, treat the release as **not verified** and escalate before announcing it.

## Revoke stale tokens / reconfigure the trusted publisher

There is **no token to rotate** under this design. The relevant maintenance is:

- If any long-lived npm token was created under the superseded plan, revoke it
  at <https://www.npmjs.com/settings/shinzero/tokens>. It is not needed and
  should not exist.
- Inspect configurations with `npm trust list @shinzero/reddit-mcp-server`.
- **Existing trusted publisher configurations cannot be edited.** To change
  any field (workflow filename, environment, repository, or allowed action),
  delete and recreate it:
  `npm trust revoke @shinzero/reddit-mcp-server --id=<trust-id>` (get the id from
  `npm trust list`), then re-run the `npm trust github … --allow-publish`
  command above. The recreated configuration gets a fresh 2-day validation
  window, so cut a release promptly.
- Hardening once trusted publishing is confirmed working: npmjs.com → package
  **Settings → Publishing access → "Require two-factor authentication and
  disallow tokens"** → Update Package Settings. Trusted publishing keeps
  working because it uses OIDC, not tokens.
- Revoking/reconfiguring a trusted publisher does not affect already-published
  versions or their provenance attestations.

### Troubleshooting `ENEEDAUTH`

Verify, exactly: the workflow filename `publish.yml` in the trusted publisher
record; the repository `20Youssef10/reddit-mcp-server` and the `repository.url`
in `package.json`; the environment name `npm-publish`; `id-token: write` in
`publish.yml`; a GitHub-hosted runner; and that the repo/package are public.

## Rollback / bad release policy

Prefer non-destructive remediation — users may already have installed the
version, and removals break lockfiles and mirrors.

1. **Preferred — deprecate** the bad version and publish a fixed patch through
   the normal tag → Release → `publish.yml` flow (still requiring Environment
   approval):

   ```bash
   npm deprecate @shinzero/reddit-mcp-server@1.1.0 "Do not use — replaced by 1.1.1 due to <reason>"
   ```

2. **Use with extreme care — unpublish:** `npm unpublish` is heavily restricted
   by npm policy (generally only within a short window after publish), so do not
   plan around it. If blocked, deprecation + a fixed release is the rollback.
3. Do **not** delete or rewrite the `v*` tag of a published release — it is
   referenced by the provenance attestation. Fix forward.

Registry rollback actions require the same two-person approval as a publish and
must be recorded in the release record.

## Manual prerequisites still outstanding

Nothing has been published. The human owner must:

- [ ] Be logged into npm as `shinzero` locally, then run the one-time
      `npm trust github … --file publish.yml --repo 20Youssef10/reddit-mcp-server
      --environment npm-publish --allow-publish` command (verify with
      `npm trust list @shinzero/reddit-mcp-server`).
- [ ] Create the GitHub Environment `npm-publish` with required reviewers if it
      does not already exist. **No `NPM_TOKEN` secret is needed** — remove one if
      it was created under the old plan.
- [ ] Confirm the repo is public, `repository.url` matches, and `publish.yml`
      is committed before creating the trust configuration.
- [ ] Cut a green `v1.1.0` tag, publish the GitHub Release, and complete the
      first publish **within 2 days** of creating the trust configuration.
