# Guarantees and limitations

This page separates what Racedrill guarantees, what it measures, and what it
cannot know. If a claim elsewhere disagrees with this page, this page wins.

## Guaranteed (implemented and covered by tests)

- **Deterministic client schedule.** For a given scenario and seed, the
  release order, the offsets, the wave layout and every seeded value
  (`uuid()`, `randomInt()`) are identical on every run and platform
  (`test/schedule.test.js`, `test/engine.test.js`).
- **Staging before release.** With `barrier: last-byte`, every byte of a
  request except the last is written before the barrier opens; the final bytes
  of all arrived requests with offset 0 are written back to back in one
  event-loop turn (`test/net.test.js`).
- **Complete recording.** Every request attempt is recorded with its rendered
  request, timings, response or error kind, barrier and planned offset,
  including requests that time out, fail or are cancelled. Interrupted runs are
  saved with `status: cancelled` (`test/cli.test.js`).
- **Bounded traffic.** Never more than `limits.maxRequests` requests per run,
  never more than `limits.concurrency` instances in flight, per-request
  timeouts and a whole-run deadline (`test/engine.test.js`).
- **Target restriction.** No traffic to non-private addresses without both the
  scenario opt-in and the command-line opt-in (`test/net.test.js`, `test/cli.test.js`).
- **Secret redaction.** Declared secret values never appear in run records,
  reports or bundles (`test/engine.test.js`).
- **Reduction preserves the failure it was asked about.** Every edit the
  reducer keeps was followed by a run in which the same invariant failed.

## Measured, not guaranteed

- **Reproduction frequency.** `--repeat` and `reproduce` report how often an
  invariant failed, with a 95% Wilson interval. The rate belongs to the
  combination of service, machine, load and network at that time.
- **Release spread** (how far apart the final bytes left the client) and the
  server arrival spread in [benchmarks.md](benchmarks.md).
- **Server order**, only when the service exposes an event log; Racedrill
  trusts the `seq` the service reports.

## Not controlled

- **Server-side execution order.** Racedrill controls when requests leave the
  client. The server's thread scheduler, connection accept order, database
  locks and replicas decide the interleaving. A seed does not make a
  distributed system deterministic.
- **The network and operating system**, including TCP segmenting, Nagle on
  the server side and kernel scheduling.
- **Minimality beyond the edits tried.** The reducer is greedy and
  1-minimal only for its edits (removing actors, steps, retries, sync flags,
  captures and headers, lowering counts, simplifying the schedule) and only
  within the trial and run budgets. A flaky failure can make it keep more than
  necessary or stop early; the output says which.

## Current limitations

- HTTP/1.1 over TCP or TLS only. No HTTP/2, so no single-packet attack mode.
- One connection per request (`Connection: close`). Keep-alive and pipelining
  are not exercised.
- Non-zero offsets use timers with roughly millisecond resolution; the
  recorded release time shows what actually happened.
- Responses are buffered in memory up to `limits.maxBodyBytes` (1 MiB default);
  larger bodies are truncated and flagged.
- No streaming responses, WebSockets, gRPC or multipart uploads.
- Invariants see what the client recorded plus optional server events; they
  cannot inspect the database directly. Add an `after` step that reads state.
- The fixture service keeps state in memory and simulates latency with
  timers. It demonstrates bug shapes; it is not a model of any real system.
- Only tested on Linux in this environment; CI runs Linux, macOS and Windows,
  but the Windows Ctrl-C test is skipped because signals differ there.
- Single client process. Racedrill does not coordinate several load generators.
