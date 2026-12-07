# Racedrill

**Concurrency testing for HTTP/JSON APIs.** Describe the operations and the
invariants that must hold. Racedrill fires synchronised, overlapping requests
from a seeded schedule, records everything, checks your invariants, shrinks a
failure to a minimal scenario and exports a reproduction you can hand to
someone else.

> **Status: beta (0.1.0-beta.1).** The core workflow is implemented and
> tested; see [what is and is not guaranteed](docs/guarantees.md). Intended
> only for services you run in a test environment.

**Live demo:** [a recording of `racedrill demo` with every interactive timeline](https://velutinous.github.io/racedrill/), rebuilt by GitHub Actions on each push. Click any result to open its timeline.

![Racedrill timeline of a lost update: six writers read version 1, wait at a barrier, then all overwrite the counter. Six writes succeed but the final value is 1.](docs/img/timeline-lost-update.png)

## Why

Duplicate orders, oversold stock, double-booked seats and silently lost
updates are bugs that unit tests rarely see: they need two requests to overlap
inside a window that is often a few milliseconds wide. The usual tools each
cover part of the problem:

- **Load testers** (k6, Locust, JMeter) produce lots of traffic but have no
  notion of "these 8 requests must land together" or of correctness invariants.
- **Security race tools** (Burp Turbo Intruder's single-packet attack,
  requests-racer, race-the-web) synchronise requests very well but leave
  judging the outcome, reducing it and re-running it to you.
- **Hand-written test scripts** with `Promise.all` work until the bug becomes
  flaky and nobody can say how often it happens or which interleaving caused it.

Racedrill joins the pieces into one workflow aimed at API developers: a small
**validated scenario language**, **last-byte synchronised barriers**,
**explicit and explainable invariants**, **seeded schedules with measured
reproduction rates**, **automatic failure reduction** and an **interactive
timeline** that separates what the client controlled from what the server did.
The research behind these choices, with sources, is in
[docs/research.md](docs/research.md).

## Install

Racedrill needs Node.js 22 or newer and has one runtime dependency (`yaml`).

```sh
# from the beta release tarball
npm install -g https://github.com/velutinous/racedrill/releases/download/v0.1.0-beta.1/racedrill-0.1.0-beta.1.tgz
racedrill --version

# or from source
git clone https://github.com/velutinous/racedrill.git
cd racedrill && npm ci && npm link
```

Verify the download against `SHA256SUMS` from the same release:
`sha256sum -c SHA256SUMS --ignore-missing`.

## Try it in one command

```sh
racedrill demo
```

The demo starts the bundled sample shop service on `127.0.0.1` twice, first
with six deliberate concurrency bugs and then fixed, runs every example
scenario 10 times against each, reduces one failure and writes the timelines
and a reproduction bundle to `./racedrill-demo`. Actual output from this
machine:

![Terminal output of racedrill demo: every scenario is violated against the flawed service (read-after-write in 9 of 10 runs, the others in 10 of 10) and holds in 10/10 runs against the fixed one](docs/img/demo-terminal.png)

Rates vary between machines and runs; the read-after-write bug depends on replica lag timing and is the least reliable of the six.

## A scenario

```yaml
racedrill: 1
name: duplicate-payment-idempotency
target:
  baseUrl: http://127.0.0.1:4310          # loopback/private only, see Security
vars:
  ref: "pay-{{ randomInt(100000, 999999) }}" # seeded: same seed, same values
  key: "{{ uuid() }}"
setup:
  - { name: reset, keep: true, method: POST, path: /__reset }
race:
  barrier: last-byte                     # hold every request's final byte, then release together
  schedule: { strategy: simultaneous }   # or jitter / stagger, in a seeded order
  actors:
    - name: client
      count: 8
      steps:
        - name: pay
          method: POST
          path: /payments
          headers: { Idempotency-Key: "{{ vars.key }}" }
          json: { ref: "{{ vars.ref }}", amount: 4200 }
after:
  - { name: orders, method: GET, path: /orders, query: { ref: "{{ vars.ref }}" } }
events: { path: /__events }              # optional server-side event log
invariants:
  - id: one-order-per-payment
    description: One payment reference produces at most one order.
    assert: len(after.orders.body.orders) <= 1
  - id: same-order-for-every-success
    assert: len(distinct(filter(race.client.pay, r -> r.ok), r -> r.body.orderId)) <= 1
```

Invariants are plain expressions over the recorded requests: no JavaScript,
no hidden helpers, and every failure shows the value of each sub-expression
and the requests involved. The full language is in
[docs/scenario-format.md](docs/scenario-format.md); the JSON Schema
(`racedrill schema`) gives editor completion.

The bundled [examples](examples/) cover the five scenario families the
project set out to support:

| Example | Concurrency hazard | Invariant |
|---|---|---|
| [idempotency.yaml](examples/idempotency.yaml) | many requests with one Idempotency-Key | one payment reference → at most one order |
| [lost-update.yaml](examples/lost-update.yaml) | concurrent read-modify-write | every successful update is reflected (compare-and-set semantics) |
| [retry-timeout.yaml](examples/retry-timeout.yaml) | retry after a simulated client timeout | one key → at most one charge |
| [reservations.yaml](examples/reservations.yaml) | competing reservations | a seat is never assigned to two users |
| [inventory.yaml](examples/inventory.yaml) | concurrent purchases | stock never negative; sales ≤ stock |
| [read-after-write.yaml](examples/read-after-write.yaml) | lagging read replica | a client never reads older than its own write |

## Workflow

```sh
racedrill validate checkout.yaml                  # schema + reference checks, file:line:col errors
racedrill run checkout.yaml --seed 42             # one run; exit code 1 if an invariant fails
racedrill run checkout.yaml --repeat 50           # seeds 42..91: violation rate with a 95% interval
racedrill reproduce latest-fail --repeat 20       # same scenario, same seed, 20 times
racedrill reduce latest-fail -o minimal.yaml      # shrink while the same invariant still fails
racedrill export latest-fail --out repro/         # scenario + script + evidence + timeline
racedrill report latest-fail -o timeline.html     # self-contained interactive timeline
racedrill view                                    # browse all recorded runs on 127.0.0.1
```

Runs are stored as JSON in `./.racedrill/` (atomic writes; secrets redacted).
Exit codes: `0` invariants held, `1` an invariant was violated, `2` usage,
scenario or target error, `3` run error or cancelled. `--json` gives
machine-readable output for CI.

### Reduction

`racedrill reduce` removes actors, lowers instance counts (binary search),
drops steps, retries, sync points, captures and headers, and simplifies the
schedule, keeping each change only if the **same invariant** still fails
within `--trials` runs. Steps marked `keep: true` (state resets) and steps the
invariant reads are never removed. On the demo's lost-update failure:

```
reduced 16 → 8 requests in 17 runs; kept edits:
  - set writer.count 6 → 3
  - set writer.count 3 → 2
  - remove sync from writer.write
  - remove header If-Match from writer.write
confirmation with seed 7: violated in 10/10 runs, 100% (95% CI 72%–100%)
```

### The timeline

`racedrill report` writes one HTML file with no external requests. It shows
each request's connection, the time it was **held at the barrier**, its
release and its response; the barrier opening; invariant explanations with
"highlight involved requests"; full request/response detail; and, when the
service exposes an event log, a **client release order vs server order**
comparison. With `--repeat`, the report includes every run and the
reproduction frequency table.

## Security

Racedrill is for test environments you control.

- **Explicit target.** `target.baseUrl` is required. It must resolve only to
  loopback or private addresses. A remote host needs `target.allowRemote: true`
  in the scenario **and** `--allow-remote <host>` on the command line. The
  address is resolved once and pinned for the run.
- **Bounded traffic.** Hard caps on requests per run (`limits.maxRequests`,
  ≤ 5000), concurrency (≤ 256), per-request timeouts and a whole-run deadline.
  No redirects are followed.
- **No secrets at rest.** Secrets come from named environment variables and
  are replaced with `[REDACTED]` everywhere in recordings, reports and bundles;
  `Authorization`, `Cookie` and similar headers are always redacted.
- **Untrusted content.** Response bodies are data: the expression language
  has no access to the host, and reports escape everything they embed.

Details: [docs/security-model.md](docs/security-model.md) ·
reporting vulnerabilities: [SECURITY.md](SECURITY.md).

## Guarantees and limitations

What Racedrill controls is the **client side**: which requests exist, when they
connect, the order and offsets in which their final bytes are released, and
what was observed. It does **not** control the server's scheduler, the OS or
the network, so a seed reproduces Racedrill's schedule, not the server's
interleaving. That is why every report talks in reproduction **rates** over
repeated runs. Other current limits: HTTP/1.1 only (no HTTP/2 single-packet
mode yet), one connection per request, millisecond timer resolution for
non-zero offsets, and in-memory fixtures rather than a real database. The full
list is in [docs/guarantees.md](docs/guarantees.md); measurements are in
[docs/benchmarks.md](docs/benchmarks.md).

## Documentation

- [Scenario format and expression language](docs/scenario-format.md)
- [Architecture](docs/architecture.md)
- [Security model](docs/security-model.md)
- [Guarantees and limitations](docs/guarantees.md)
- [Research, alternatives and sources](docs/research.md)
- [Benchmarks](docs/benchmarks.md)
- [Roadmap](docs/roadmap.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Progress log](PROGRESS.md)

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md) for the
third-party notice.
