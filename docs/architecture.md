# Architecture

Racedrill is a Node.js command-line tool written as plain ES modules with JSDoc
types checked by TypeScript (`npm run typecheck`), so the published package
is the source: no build step, no bundler, one runtime dependency (`yaml`).

```
scenario.yaml ─► scenario/load ──► engine/run ──────────────► run record (JSON)
                 (YAML, schema,     │  net/target  (resolve, restrict, pin)     │
                  semantics,        │  engine/schedule + rng (seeded plan)      ├─► record/store (.racedrill/)
                  defaults)         │  engine/barrier (staged release)          ├─► viewer/report (HTML timeline)
                                    │  net/http1 (staged HTTP/1.1 client)       ├─► reduce/reduce (shrink)
                                    │  expr/* (templates, captures, invariants) └─► reduce/export (bundle)
                                    └─ record/redact
```

## Modules

| Module | Responsibility |
|---|---|
| `src/scenario/scenario.schema.json` | The scenario format as JSON Schema (single source of truth; also used by editors). |
| `src/scenario/validate.js` | Interprets the subset of JSON Schema the format uses, then semantic checks (unique names, expression syntax, references). |
| `src/scenario/load.js` | YAML/JSON parsing with source positions, error formatting, defaults. |
| `src/expr/` | Lexer, Pratt parser and evaluator for the expression language; templates; explanations and witnesses. |
| `src/net/target.js` | Target URL validation, DNS resolution, private-address policy, address pinning. |
| `src/net/http1.js` | HTTP/1.1 client with staged sending and an incremental response parser. |
| `src/engine/rng.js`, `schedule.js` | sfc32 PRNG seeded through splitmix32; per-barrier plans (order, offsets); waves. |
| `src/engine/barrier.js` | One-shot barrier: arrive/drop, timeout, ordered release. |
| `src/engine/run.js` | Orchestrates a run and builds the run record. |
| `src/engine/stats.js` | Wilson intervals and batch summaries. |
| `src/reduce/` | Failure reduction and reproduction bundles. |
| `src/record/` | Atomic JSON storage and redaction. |
| `src/viewer/` | Self-contained HTML report and the loopback run browser. |
| `src/fixtures/shop.js` | Flawed/fixed sample service used by the demo and tests. |
| `src/cli.js` | Commands, output, exit codes, Ctrl-C handling. |

## Key decisions

**Own HTTP/1.1 client instead of `fetch`/`undici`.** Last-byte
synchronisation needs to write all of a request except its final byte, wait,
then write the rest. Node's `http` module and `fetch` do not expose that
control for requests without bodies (the held byte is the last header line
feed). A small client over `net`/`tls` gives exact control, exact timings for
each phase, and uniform error kinds, at the cost of supporting only HTTP/1.1
with `Connection: close`. The response parser handles Content-Length, chunked
and close-delimited bodies, interim 1xx responses, HEAD/204/304 and a body cap.

**One connection per request.** Each request gets a fresh connection, opened
before the barrier. This keeps requests independent (no head-of-line
blocking between racing requests on one connection) and makes timings easy to
interpret. It does not test connection reuse.

**Barrier release in one event-loop turn.** When the barrier opens, all
zero-offset releases run in a plain loop with no `await`, so their final
bytes are handed to the kernel back to back, with `TCP_NODELAY` set. Planned
order is seeded; offsets use timers.

**Seeds control the client only.** The run record stores the planned order,
the planned offsets, the actual release times and (when available) the server
event order separately, and reports talk about rates over repeated runs.

**Expression language instead of JavaScript assertions.** Invariants must be
explicit, inspectable and safe to load from a file someone else wrote. A small
interpreter gives that, plus explanations: the value of every sub-expression
and the requests that satisfied (or for `all`, violated) each predicate.

**JSON Schema interpreted in-house.** Using the schema file as the validator's
input keeps one definition of the format and enables editor completion,
without pulling in a validator dependency. Only the keywords the schema uses
are implemented; semantic checks cover what JSON Schema cannot express.

**Reduction as greedy delta debugging with repeated trials.** Races are
probabilistic, so each candidate is run up to `--trials` times with
consecutive seeds and kept if the same invariant fails at least once. Passes
repeat until no edit is kept (1-minimal for the edit set) or the run budget is
spent. The result is then re-run `--confirm` times with the original seed to
report how reliably the minimal scenario fails.

**Files, not a database.** Runs are JSON files written atomically. They are
easy to attach to a bug report, diff and archive; the volume (one file per
run) does not need a database.

**Node.js ≥ 22.** Node 22, 24 and 26 are the LTS lines at the time of
writing; CI tests all three. `node:test`, `util.parseArgs` and
`AbortSignal` are built in, so there is no test or CLI framework dependency.

## Run record

`.racedrill/runs/<id>.json` holds: scenario name, file, hash and full text;
seed; environment (Racedrill and Node versions, platform, CPU count, target URL
and pinned address); schedule; each barrier's parties, planned order and
offsets, opening time, timed-out and dropped parties, release spread, client
release order and server order; vars; every request (see
[scenario-format.md](scenario-format.md)); server events; invariant results
with explanations; counts; and notes on what the seed does and does not
control. Batches (`--repeat`, `reproduce`) are stored in `.racedrill/batches/`.
