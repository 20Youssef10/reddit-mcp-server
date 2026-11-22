# Governance

## Maintainer model

This project uses a lightweight, owner-led maintainer model. The repository
owner (`@20Youssef10`) is the current maintainer and has final say on merges,
releases, and repository settings. Maintainers:

- review and merge pull requests;
- triage issues and keep the issue forms/templates current;
- keep CI, dependencies, and documentation in sync with behaviour;
- cut releases and handle security reports (see [SECURITY.md](SECURITY.md)).

There is no formal foundation, voting membership, or scheduled meeting
cadence. Day-to-day work happens in issues and pull requests.

## Decision-making

- **Routine changes** (bug fixes, docs, tests, small features) are decided by
  pull-request review. A change lands when its checks are green and a maintainer
  approves it. Contributors are encouraged to review each other's PRs.
- **Behavioural and API changes** must be described in the PR: what changes,
  why, and how it affects tools, configuration, or the protocol surface. CI in
  `.github/workflows/ci.yml` must pass (lint, typecheck, build, coverage gates,
  benchmarks, Inspector conformance).
- **Significant design decisions** are recorded in `docs/` so the rationale
  survives the PR. Existing examples are
  [docs/architecture.md](docs/architecture.md),
  [docs/research-and-plan.md](docs/research-and-plan.md), and
  [docs/stage6-spike.md](docs/stage6-spike.md). Record new decisions in the same
  place as an ADR-style document: context, decision, alternatives, and
  consequences. Large changes should be proposed in an issue before
  implementation so the approach can be agreed first.
- **Disagreements** are resolved by discussion on the PR/issue with the
  maintainer's decision as the fallback. Please keep discussion technical and
  follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Release process

Releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html) and
the current release line is `1.1.x`.

1. Update [CHANGELOG.md](CHANGELOG.md) (Keep a Changelog format) and the version
   in `package.json` / `package-lock.json`. Keep `docs/` in sync with any
   behaviour change.
2. Tag the verified commit as `vMAJOR.MINOR.PATCH` (for example `v1.1.0`).
3. `.github/workflows/ci.yml` verifies the tagged commit and builds release
   artifacts with SHA-256 checksums (`npm pack` + `npm run checksums`). No
   registry write happens from CI.
4. Publish a **GitHub release** for the tag. Only
   `.github/workflows/publish.yml` publishes to npm; it is triggered by the
   published release, re-checks that CI passed for that commit, uses the
   protected `npm-publish` environment, and publishes with OIDC provenance
   (`npm publish --provenance --access public`). Tag pushes alone do not
   publish.
5. The `live-conformance` environment is protected and used only for opt-in
   live Reddit smoke tests with secrets; it is never available to pull-request
   runs.

Release tags and artifacts are the authority for supported versions — see
[SECURITY.md](SECURITY.md#supported-versions).

## Becoming a maintainer

There is no formal application process. Sustained, high-quality contributions
are the path: fixing issues, reviewing pull requests, improving tests and
documentation, and helping other users. When a contributor has shown good
judgement and a track record of trusted work, the existing maintainer may
invite them to join as a maintainer. Repository and environment access remain
at the owner's discretion.
