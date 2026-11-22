# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| 1.1.x | Yes — current release line |
| < 1.1 | No — please upgrade to the latest 1.1.x release |

The current version is declared in `package.json` (`1.1.0`). Fixes are made on
`main` and released on the 1.1.x line.

## Reporting a Vulnerability

**Do not open a public issue for a security vulnerability.** Report it
privately using GitHub's confidential vulnerability reporting for this
repository:

> Security tab → **Report a vulnerability** (private Security advisory):
> <https://github.com/20Youssef10/reddit-mcp-server/security/advisories/new>

Include, as far as you can:

- a description of the issue and its impact;
- the affected version and configuration (transport, gates, deployment shape);
- steps to reproduce or a proof of concept;
- anything that helps us bound the exposure.

**What to expect:** we will make a best effort to acknowledge your report and
will keep you informed as we investigate. There is no formal response-time SLA
for this project; processing depends on maintainer availability. Please give us
a reasonable opportunity to investigate and prepare a fix before any public
disclosure. Coordinate disclosure with the maintainer through the private
advisory thread.

For non-security bugs and questions, use the issue forms instead — see
[SUPPORT.md](SUPPORT.md).

## Scope

Reports are welcome for the security-sensitive surfaces implemented by this
server:

- **Authentication and token store** — OAuth 2.1 bearer/JWT verification
  (signature, `iss`, `aud`, `exp`, `nbf`, skew), JWKS discovery and its SSRF
  guards, the encrypted per-principal token store (AES-256-GCM, AAD binding,
  `0600`/`0700` file permissions, `kid` rotation), the `0600` stdio auth file,
  token selection/rotation, and principal isolation (no cross-principal
  reads).
- **HTTP and OAuth surface** — Host/Forwarded-Host and Origin validation,
  proxy-trust settings, redirect URI and state/nonce handling, public URL and
  TLS expectations, protected-resource metadata, fail-closed error envelopes,
  and request size/time limits.
- **Safeguards** — the four mutating gates (off by default), confirmation
  requirements, per-hour caps and minimum spacing, rate limiting and circuit
  breaking, audit logging, and secret redaction across all log paths.
- **Prompt injection and untrusted content** — Reddit content must be returned
  as quoted, clearly-bounded data; output budgets and tool-description warnings
  must not be bypassed; tool descriptions must not be inducible to treat
  upstream text as instructions.
- **Supply chain / build** — dependency or workflow issues that could affect
  published artifacts (CI verification, protected publish environment, npm
  provenance).

## Out of Scope

- Reddit's own terms, terms of service, Data API Terms, rate-limit policy,
  account suspensions, moderation decisions, or changes to Reddit's API. Report
  those to Reddit.
- Vulnerabilities in third-party MCP clients, hosts, or your own MCP client's
  handling of tool results.
- Your OIDC authorization server, identity provider, reverse proxy, or local
  machine/account compromise, except where this server's configuration or code
  makes them exploitable.
- Social engineering, phishing, or a user knowingly approving a high-risk tool
  call after being presented with an accurate confirmation prompt.
- Feature requests, general support questions, and best-practice advice — use
  the issue forms (see [SUPPORT.md](SUPPORT.md)).
- Vulnerabilities in dependencies without a demonstrated impact on this
  server; please report those upstream as well.

## Accepted Residual Risks

Some risks are knowingly accepted rather than fixed. They are documented, with
mitigations, in the residual-risks section of
[docs/architecture.md](docs/architecture.md#residual-risks-stage-6-security-review)
and summarised in the "Residual risks, stated honestly" section of
[README.md](README.md#security-model). These include the DNS-rebinding window
in OAuth/JWKS fetches (mitigate by pinning `MCP_OAUTH_JWKS_URL`), `needsRelink`
LRU staleness (fails closed), and process-local token-manager invalidation in
multi-replica deployments. Reports showing a *new* or materially broader impact
than what is documented there are still in scope.
