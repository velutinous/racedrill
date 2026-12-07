# Research: alternatives, complaints and sources

Done on 2026-12-07 before implementation. The aim was to find what developers
already use for API concurrency bugs, where it falls short, and which
primary documents define the behaviour Racedrill tests.

## Existing tools

| Tool | What it does well | Gap for API developers |
|---|---|---|
| Burp Suite Turbo Intruder / Repeater "send group in parallel" ([PortSwigger, *Smashing the state machine*](https://portswigger.net/research/smashing-the-state-machine); [race conditions guide](https://portswigger.net/web-security/race-conditions)) | Best-in-class synchronisation: HTTP/2 single-packet attack and HTTP/1.1 last-byte sync. | Built for security testing inside Burp. Judging the outcome, checking invariants, reducing and re-running are manual. |
| [requests-racer](https://github.com/nccgroup/requests-racer) (NCC Group) | Python library that synchronises requests by withholding their ends. | A library, not a workflow: no scenario format, invariants, recording or reduction. |
| [race-the-web](https://github.com/aaronhnatiw/race-the-web) | Sends a batch of concurrent requests and compares responses. | Response comparison only; no state checks, schedules or reproduction. |
| [Nuclei race templates](https://docs.projectdiscovery.io/templates/protocols/http/race-conditions) | Race requests inside a scanner template. | Detection-oriented scanning, not developer test scenarios with explicit invariants. |
| Load testers (k6, Locust, JMeter) | Volume, ramping, latency percentiles. | No barrier semantics or correctness invariants; races are hit by chance. |
| Jepsen / Elle | Rigorous consistency checking of distributed databases from operation histories. | Aimed at databases and their clients, with a Clojure harness; heavy for checking one HTTP endpoint. |

## What developers report

- Race tests are hard to make reliable without controlling timing: authors
  end up adding hooks or sleeps inside the application to force an
  interleaving ([DEV: How to guarantee race conditions when integration
  testing](https://dev.to/jonashdown/how-to-guarantee-race-conditions-when-integration-testing-5292);
  [Doppler: Reliably testing race conditions](https://www.doppler.com/blog/reliably-testing-race-conditions)).
- Concurrency is a recognised source of flaky tests in large suites
  ([GitLab testing guide: unhealthy tests](https://docs.gitlab.com/development/testing_guide/flaky_tests/);
  [Google Testing Blog posts on flakiness](https://testing.googleblog.com/search/label/George%20Pirocanac)).
- The behaviour that idempotency keys must have under concurrency is still
  being standardised, so services implement it differently: the IETF draft
  recommends **409** for a request whose key is still being processed and
  **422** when a key is reused with a different payload
  ([draft-ietf-httpapi-idempotency-key-header-09](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/),
  sections 2.6-2.7); Stripe documents that a request conflicting with a
  concurrently executing one is not saved and can be retried, and that a key
  reused with different parameters is an error
  ([Stripe: Idempotent requests](https://docs.stripe.com/api/idempotent_requests)).
  Racedrill's fixed fixture follows the draft for `/charges` (409 while in
  flight) and shows the other common choice for `/payments` (wait and replay).

## The specific advantage

No tool found combines, for ordinary API development:

1. a **validated scenario file** that describes operations and invariants,
2. **synchronised release** (last-byte) with a **seeded, recorded schedule**,
3. **explicit invariants with explanations** instead of eyeballing responses,
4. **reproduction rates** with confidence intervals, honestly separating client
   scheduling from server execution,
5. **automatic reduction** to a minimal failing scenario and an **exportable
   reproduction bundle**, and
6. an **interactive timeline** of each run.

Racedrill does not try to beat Burp at packet-level synchronisation (it has no
HTTP/2 single-packet mode yet) or Jepsen at formal consistency checking.

## Primary documentation used

- Node.js: [releases](https://nodejs.org/about/releases/) (v22, v24 and v26
  are LTS lines as of 2026-12-07), `node:net` `socket.setNoDelay`,
  `node:test`, `util.parseArgs`.
- [RFC 9112](https://www.rfc-editor.org/rfc/rfc9112) (HTTP/1.1 message syntax:
  status line, chunked transfer coding, message body length).
- [RFC 1918](https://www.rfc-editor.org/rfc/rfc1918), [RFC 6598](https://www.rfc-editor.org/rfc/rfc6598),
  [RFC 4193](https://www.rfc-editor.org/rfc/rfc4193), [RFC 3927](https://www.rfc-editor.org/rfc/rfc3927)
  for the private address ranges.
- [JSON Schema 2020-12](https://json-schema.org/draft/2020-12) for the scenario schema.
- [yaml](https://eemeli.org/yaml/) 2.x documentation (`parseDocument`, `LineCounter`).
- E. B. Wilson (1927), the score interval used for reproduction rates.
- A. Zeller and R. Hildebrandt (2002), *Simplifying and Isolating
  Failure-Inducing Input* (delta debugging), the basis of the reducer.

## Name check

The brief called the project **RaceLab**. On 2026-12-07 that name was crowded:
GitHub search found about 65 repositories named racelab, including two
same-concept projects (a full-stack lab reproducing PostgreSQL double-booking
races, and a workbench for reproducing async failures); RaceLab is also an
established sim-racing overlay product, and the PyPI name `racelab` is taken.
Using it would have made the tool hard to find and easy to confuse.

The project was renamed **Racedrill** ("drill" as in rehearsing a race until
it reproduces). Checked on 2026-12-07: no GitHub repositories with that name,
`racedrill` unclaimed on npm and PyPI, and no software product found by web
search (results were unrelated drill hardware).
