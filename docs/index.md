# Documentation index

This is the reading guide for `reddit-mcp-server` v1.1.2. Every document in this
repository is listed below, including this [index](index.md). Start with the
group that matches what you are trying to do; follow the links for depth.

## Getting started

| Document | Use it when |
|---|---|
| [README](../README.md) | You want the quickstart, MCP-host config, transport overview and the full tool catalogue. |
| [FAQ](faq.md) | You want short, source-grounded answers to "why is it designed this way?". |
| [.env.example](../.env.example) | You need the annotated reference for every configuration variable (stdio and HTTP). |
| [Tool reference](tools.md) | You need the generated, per-tool list of titles, scopes, profiles and annotations. |

> `docs/tools.md` is **generated** by `npm run docs:tools` from
> `src/tools/registry.ts`. Regenerate it after a registry change; do not
> hand-edit it.

## Architecture and design

| Document | Use it when |
|---|---|
| [Research & planning report](research-and-plan.md) | You need the authoritative requirements, research, constraints and the original (pre-Stage-6) plan. |
| [Architecture](architecture.md) | You need what was actually built: layered view, protocol-era support, tool governance, safety wrapper, port/adapter seam, Stage 6 design, deviations and residual risks. |
| [Stage 6 verification spike](stage6-spike.md) | You need the SDK/Reddit evidence behind the HTTP design and the corrected C1/C2/C3 verdicts. |
| [Scope matrix](scope-matrix.md) | You need the tool→OAuth-scope mapping and the pending live-probe instructions (all cells currently `source-only`). |

## Tools

| Document | Use it when |
|---|---|
| [README — tool catalogue (39)](../README.md#tool-catalogue-39) | You want the human-readable catalogue grouped by domain and gate. |
| [Tool reference](tools.md) | You want the generated table of all 39 tools with titles, required scopes, profile tier and annotations. |
| [Scope matrix](scope-matrix.md) | You need to know which OAuth scopes a tool declares and which gate exposes it. |

## Operations and runbooks

| Document | Use it when |
|---|---|
| [Troubleshooting](troubleshooting.md) | Startup, auth, rate-limit, cache, safeguard or HTTP-deployment problems — and how to diagnose them with `npm run doctor`. |
| [README — remote / HTTP deployment](../README.md#remote--http-deployment-stage-6) | You are deploying the Streamable HTTP / OAuth 2.1 resource-server mode. |
| [Token revocation & credential rotation](runbooks/token-revocation.md) | You are rotating or revoking stdio-mode credentials, or responding to a suspected compromise. |
| [Stage 6 key rotation](runbooks/stage6-key-rotation.md) | You are rotating the token-store KEK, the Reddit client secret or AS signing keys. |
| [Stage 6 user unlink](runbooks/stage6-user-unlink.md) | You need to disconnect a principal, interpret `needsRelink` or attribute an audit record. |
| [Stage 6 Reddit outage / rate-limit incident](runbooks/stage6-reddit-outage.md) | Reddit is degraded, returning 429s, or the circuit breaker has opened. |
| [Publishing to npm](publishing.md) | You are preparing or verifying a scoped npm release (`shinzero` npm account) via GitHub Actions OIDC trusted publishing with provenance — no stored npm token. 1.1.0 was a local-CLI bootstrap publish; v1.1.2+ is published by `publish.yml`. |

## Security

| Document | Use it when |
|---|---|
| [README — security model](../README.md#security-model) | You want the controls table: gates, confirmations, caps, audit, NSFW policy, injection handling and residual risks. |
| [Architecture — Stage 6](architecture.md#stage-6--remote-http-transport-implemented) | You need the two-layer auth model, per-principal token store, JWKS/SSRF handling and Stage 6 residual risks. |
| [Security policy](../SECURITY.md) | You need supported versions, private vulnerability reporting, scope and accepted residual risks. |
| [Token revocation & credential rotation](runbooks/token-revocation.md) | You suspect a token or secret has leaked and need a containment procedure. |
| [Stage 6 user unlink](runbooks/stage6-user-unlink.md) | You need to revoke one principal's stored token without touching the others. |

## Contributing and community

| Document | Use it when |
|---|---|
| [Contributing](../CONTRIBUTING.md) | You are setting up a dev environment, running checks or proposing a new tool. |
| [Code of Conduct](../CODE_OF_CONDUCT.md) | You need the community standards and enforcement contacts. |
| [Support](../SUPPORT.md) | You need to know where to ask for help and what to include. |
| [Governance](../GOVERNANCE.md) | You want the maintainer model, decision-making and release process. |
| [Changelog](../CHANGELOG.md) | You want the version-by-version change history. |
| [License](../LICENSE) | You need the license terms (MIT). |
