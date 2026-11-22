# Support

## Where to get help

- **Bug reports and reproducible problems:** open an issue using the
  [Bug report form](https://github.com/20Youssef10/reddit-mcp-server/issues/new/choose).
- **Questions, setup help, and feature requests:** open an issue using the
  appropriate form in the same issue chooser. GitHub Discussions may help if it
  is enabled for this repository, but it is not guaranteed to be available —
  Issues with a template are the reliable channel.
- **Configuration reference:** [README.md](README.md), [.env.example](.env.example),
  and the [tool reference](docs/tools.md).
- **Security vulnerabilities:** do **not** open a public issue. Follow
  [SECURITY.md](SECURITY.md) and use GitHub's private Security advisory
  reporting channel.

## What to include in a support request

Please provide enough information to reproduce the problem:

- **Version:** the `reddit-mcp-server` version (from `package.json` or
  `CHANGELOG.md`) and the install method.
- **Node version:** output of `node -v` (Node 22 is expected; see `.nvmrc`).
- **Transport and protocol era:** `stdio` (default) or `http`, and the MCP
  client you are using.
- **Steps to reproduce:** what you did, what you expected, and what happened.
- **Redacted configuration:** list the environment variable names and
  non-sensitive values you set (for example which gates are enabled and which
  transport is selected), but **remove all values** for credentials, tokens,
  client secrets, keys, salts, and redirect-specific identifiers.
- **Logs with secrets removed:** paste relevant stderr/log lines after
  redacting tokens, secrets, account names, principal IDs, and any user content.
  Logs may contain argument text from mutating tool calls — scrub them too.
- **Diagnostics:** output of `npm run doctor` (redacted) for local config/auth
  issues, plus the result of `npm run check`, `npm run lint`, and `npm test`
  when reporting a build or test failure.

A redaction warning is also shown in the issue forms. If you accidentally post
a secret, rotate it immediately and tell the maintainer through the private
Security advisory channel.

## What is not supported

- Reddit account bans, suspensions, content removals, rate-limit enforcement,
  or questions about Reddit's terms — contact Reddit.
- Debugging third-party MCP clients or hosts; their behaviour is outside this
  project.
- Troubleshooting your own OIDC authorization server, identity provider, or
  reverse-proxy deployment beyond what this server's configuration requires.
- Help performing bulk voting, messaging, or other activity that may breach
  Reddit's Data API Terms or Responsible Builder Policy. The relevant gates are
  off by default and are not enabled for you by support.
- Production incident response for your deployment that needs private data or
  credentials. Use the published runbooks under `docs/runbooks/` as a starting
  point, and keep secrets out of public threads.
- Guaranteed response times. Support is best effort and depends on maintainer
  availability.
