# Contributing

Thanks for helping. Bug reports with a scenario file and a run record are the
most useful thing you can send.

## Development

```sh
git clone https://github.com/velutinous/racedrill.git
cd racedrill
npm ci
npm test            # node:test suite, starts local fixtures on 127.0.0.1
npm run typecheck   # TypeScript checks the JSDoc-typed JavaScript
npm run lint        # syntax and style checks without extra dependencies
node bin/racedrill.js demo --quick
```

Requirements: Node.js 22 or newer. Tests bind random ports on 127.0.0.1 only
and never contact external hosts.

## Guidelines

- Keep the runtime dependency list short; discuss before adding one.
- Every behaviour change needs a test. Integration tests use the bundled
  fixture (`src/fixtures/shop.js`), never a public service.
- Do not weaken the target restrictions, limits or redaction. Changes to the
  security model need a note in `docs/security-model.md`.
- Keep claims honest: if something is not measured, say so in
  `docs/guarantees.md` rather than implying it.
- Update `CHANGELOG.md` under an "Unreleased" heading.

## Reporting bugs

Use the issue templates. Attach the scenario and, if you can, the run JSON
from `.racedrill/runs/` (secrets are redacted, but check for personal data in
response bodies before sharing). Security issues: see [SECURITY.md](SECURITY.md).
