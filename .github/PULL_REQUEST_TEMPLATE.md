## Summary

<!-- What changed and why? Link any related issue. Call out behaviour changes,
     new configuration keys, and protocol/transport impact. -->

## Checklist

- [ ] `npm run check`, `npm run lint`, `npm run build`, and `npm test` pass locally
- [ ] Tests added/updated for the change (fixture-based unit tests; **both protocol eras** in `tests/protocol/` when the protocol surface changes)
- [ ] Coverage gates still pass: **>=90% lines** and **>=85% branches** (`npm run test:coverage -- --coverage.thresholds.lines=90 --coverage.thresholds.branches=85`)
- [ ] Tool registry/metadata changes regenerated with `npm run build && npm run docs:tools`; `docs/tools.md` committed; `docs/scope-matrix.md` updated if scopes changed
- [ ] New or changed configuration documented in `.env.example` (values left blank) and README where relevant
- [ ] Security reviewed: no secrets/tokens/logs with secrets committed; secrets redacted from examples and issue references
- [ ] Mutating tools reviewed: opt-in gate in place (off by default), `confirm: true` for high-risk actions, safeguards/annotations/audit intact
- [ ] Prompt-injection posture preserved: Reddit content remains quoted/bounded data; output budgets and untrusted-content warnings intact
- [ ] `CHANGELOG.md` entry added for user-visible changes
- [ ] Commit messages follow Conventional Commits; no generated build artifacts committed
