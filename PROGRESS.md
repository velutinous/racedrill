# Progress

## Current objective

Ship Racedrill 0.1.0-beta.1: a concurrency-testing CLI for HTTP/JSON APIs,
published as a public GitHub repository with passing CI, a static demo on
GitHub Pages and a beta release with tested artifacts and checksums.

## Completed

- Research of alternatives, developer complaints and primary docs
  ([docs/research.md](docs/research.md)). Name check: "RaceLab" was crowded
  (≈65 GitHub repos incl. same-concept ones, a sim-racing product, PyPI taken),
  so the project was renamed **Racedrill** (free on GitHub, npm and PyPI).
- Scenario format: JSON Schema + in-house interpreter + semantic checks, YAML
  errors with `file:line:col` and suggestions.
- Expression language (parser, evaluator, templates, explanations, witnesses,
  step budget, no host access).
- HTTP/1.1 client with last-byte/full staging, response parser, error kinds.
- Engine: target restriction and pinning, seeded schedules, barriers, waves,
  sync steps, retries, captures, limits, deadline, cancellation, secrets,
  server-event matching, invariant evaluation, run record.
- Storage, repeated runs with Wilson intervals, `reproduce`.
- Reducer (greedy, trial-based, 1-minimal for its edits) and reproduction bundles.
- HTML timeline report and loopback run browser.
- Fixture service with six bug classes (flawed/fixed) and six example scenarios.
- CLI: validate, run, reproduce, reduce, export, report, view, runs, fixture,
  demo, init, schema.
- Docs: README, scenario format, architecture, security model, guarantees,
  research, benchmarks, roadmap; CONTRIBUTING, SECURITY, CHANGELOG, NOTICE,
  licence (Apache-2.0), issue and PR templates.
- CI (Linux/macOS/Windows × Node 22/24/26, lint, typecheck, tests, package +
  clean install + demo), Pages workflow for the static demo, release
  verification workflow.

## Decisions

| Decision | Why |
|---|---|
| Node.js ≥ 22, plain ESM + JSDoc, TypeScript only for checking | No build step; the package is the source; one runtime dependency. |
| Own HTTP/1.1 client | Needed to hold back a request's final byte; exact per-phase timings. |
| One connection per request | Independent requests, readable timings; keep-alive is on the roadmap. |
| Expression language, not JS | Explicit, inspectable, safe to load from untrusted files, explainable. |
| JSON Schema interpreted in-house | One definition of the format, editor support, no validator dependency. |
| Reproduction reported as rates | A seed fixes client scheduling only. |
| Remote targets need two opt-ins | A shared scenario file must not be able to aim traffic at a public host. |
| Rename to Racedrill | Avoid a crowded, same-concept name. |

## Test results

- 2026-12-07, Linux x64, Node v22.23.5: `npm test` 61/61 pass; `npm run
  typecheck` clean; `npm run lint` clean.
- `racedrill demo` (10 runs per scenario): every scenario violated against the flawed fixture (9-10 of 10 runs;
  read-after-write is the least reliable), 0 violations in 10/10 runs against the
  fixed fixture; idempotency failure reduced 11 → 5 requests and failed in
  10/10 confirmation runs.
- Benchmarks in [docs/benchmarks.md](docs/benchmarks.md).

## Remaining blockers

- None. Published 2026-12-07; see the publication log.

## Next concrete action

Collect feedback on the beta (scenario format, reduction output), then the
roadmap items in docs/roadmap.md, starting with keep-alive connections and
HTTP/2.

## Publication log

- 2026-12-07: signed-in GitHub account checked in Chrome: velutinous.
- 2026-12-07: public repository velutinous/racedrill created in Chrome (empty).
- 2026-12-07 07:11 UTC: 69 files uploaded in Chrome as one commit (182471a);
  the payload's sha256 was checked in the browser before attaching.
- Pages source set to GitHub Actions; Pages demo deployed to
  https://velutinous.github.io/racedrill/ and checked in Chrome.
- About: description, website and topics set in Chrome.
- CI #1: Linux and macOS green on Node 22/24/26; Windows failed one test
  (CRLF checkout broke a string replace in test/cli.test.js). Fixed with
  .gitattributes (eol=lf) and a line-ending-safe test.
- Every uploaded file was fetched back from GitHub and its sha256 compared
  with the local tree: all 70 match.
- CI #3: all 9 test jobs (3 OS x Node 22/24/26) and the package + clean
  install job green.
- Release v0.1.0-beta.1 published as a pre-release in Chrome with
  racedrill-0.1.0-beta.1.tgz and SHA256SUMS. Verify release #1 (checksum
  check and install from the release on Linux, macOS and Windows) green.
- 2026-12-07: release tarball rebuilt (79,537 bytes, 43 files); sha256
  c1d7faf9c1fed25b0973aae275b10a691f8700b8ee26fa47f44651ca20c67168.
