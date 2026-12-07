# Scenario format

A scenario is a YAML (or JSON) file validated against
[`src/scenario/scenario.schema.json`](../src/scenario/scenario.schema.json)
(print it with `racedrill schema`) plus semantic checks: unique names,
expression syntax, and references to steps, actors and variables that exist.
Errors are reported as `file:line:col path message`, with "did you mean"
suggestions for misspelled properties and functions.

To get completion in editors that support YAML schemas, add this first line:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/velutinous/racedrill/main/src/scenario/scenario.schema.json
```

## Execution order

1. `vars` are evaluated in order. `uuid()` and `randomInt()` draw from the run seed.
2. `setup` steps run one after another.
3. `race`: actor instances run in **waves** of at most `limits.concurrency`.
   In each wave every instance stages its first step (connection open, all but
   the final byte written for `last-byte`) and waits at the wave's start
   barrier. When all instances have arrived (or dropped out, or
   `barrierTimeoutMs` passes) the barrier releases them in the seeded order
   with the seeded offsets. Later steps of an instance run sequentially; a step
   with `sync: true` waits at its own barrier with the other instances of the
   same actor in the wave.
4. `after` steps run one after another (observations of the final state).
5. If `events` is set, the server's event log is fetched and matched to requests.
6. Invariants are evaluated.

An instance stops after a step whose final attempt ended in a transport error
(timeout, refused, reset): later steps would act on missing data. HTTP error
statuses are outcomes, not errors, and do not stop the instance.

## Top-level keys

| Key | Required | Meaning |
|---|---|---|
| `racedrill` | yes | Format version, `1`. |
| `name` | yes | Scenario name used in reports. |
| `description` | | Free text. |
| `target` | yes | `baseUrl` (required), `headers`, `allowRemote`, `insecureTls`, `requestIdHeader` (default `x-racedrill-request`, empty string disables), `redactHeaders`. |
| `limits` | | `concurrency` (32), `maxRequests` (500), `requestTimeoutMs` (5000), `barrierTimeoutMs` (5000), `deadlineMs` (60000), `maxBodyBytes` (1 MiB). |
| `secrets` | | Environment variable names exposed as `secrets.NAME`; values are redacted from all output. |
| `vars` | | Values computed once per run. |
| `setup` / `after` | | Lists of steps. |
| `race` | yes | `barrier` (`last-byte` default, `full`, `none`), `schedule`, `actors`. |
| `events` | | `path` of a server event log and optional `select` expression. |
| `invariants` | yes | `id`, `description`, `assert`. |

### Schedule

| `strategy` | Release |
|---|---|
| `simultaneous` (default) | all at once, in a seeded order, written back to back in one event-loop turn |
| `jitter` | each request delayed by a seeded offset in `[0, jitterMs]` |
| `stagger` | seeded order, `staggerMs` apart |

`seed` pins the seed; `--seed` overrides it.

### Steps

| Key | Meaning |
|---|---|
| `name` | Identifier (letters, digits, `_`). |
| `method`, `path` | HTTP method and path (templated). |
| `query`, `headers` | Maps (templated values). |
| `json` / `body` | JSON body (templated, types kept for whole placeholders) or raw string body. |
| `timeoutMs` | Client timeout. The client gives up; **the server may still complete the request**, which is exactly what the retry scenario tests. |
| `retry` | `attempts` (total), `on` (`timeout`, `network`, `5xx`, `429`, `409`; default `timeout, network, 5xx`), `backoffMs`. Each attempt is recorded separately with `attempt` and `final`. Retries reuse the rendered request (same idempotency key). |
| `capture` | `name: expression` over `res`. Actor captures are per instance (`cap.name`); setup/after captures are global. |
| `sync` | Barrier before this (non-first) step. |
| `delayMs` | Wait before sending. |
| `keep` | The reducer must not remove this step. Use it for state resets. |

### Templates

Any string may contain `{{ expression }}`. A string that is exactly one
placeholder keeps the expression's type, so `json: { qty: "{{ vars.n }}" }`
sends a number. Available names: `vars`, `setup`, `cap`, `instance` (actor
instance number), `secrets`; `after` steps can also read `race`, `requests`
and `instances`.

## Expression language

Used by `assert`, `capture`, `events.select` and templates. It is small on
purpose and cannot reach the host: no `eval`, no I/O, no prototype or function
access (`x.constructor` is `null`).

- Literals: numbers, `'single'` or `"double"` strings, `true`, `false`, `null`, lists `[1, 2]`.
- Access: `a.b`, `a[0]`, `a[-1]` (from the end), `a["key"]`. Missing values are `null`.
- Operators: `! - * / % + - < <= > >= == != && || ??` and `cond ? a : b`.
  `==` is deep equality. Comparisons with `null` are `false`, so a missing
  value never satisfies `>= 0` by accident. `+` concatenates strings and lists.
- Lambdas: `r -> r.ok`, `(a, b) -> a + b`.

Functions:

| Function | Result |
|---|---|
| `count(list, pred?)` | number of items (matching `pred`) |
| `filter(list, pred)`, `map(list, fn)` | list |
| `all(list, pred?)`, `any(list, pred?)`, `none(list, pred?)` | boolean |
| `sum(list, fn?)`, `min(list, fn?)`, `max(list, fn?)` | number (`min`/`max` of an empty list is `null`) |
| `distinct(list, fn?)`, `sort(list, fn?)`, `flatten(list)` | list |
| `first(list)`, `last(list)`, `len(x)` | item / number |
| `keys(obj)`, `values(obj)`, `contains(haystack, needle)` | |
| `default(x, d)`, `int(x)`, `number(x)`, `str(x)`, `concat(...)`, `abs(x)`, `type(x)` | |
| `ok(request)` | status is 2xx and no transport error |
| `before(list, request)` | requests in `list` whose response completed before `request` was released (client-observed happens-before) |
| `overlapping(list, request)` | requests whose client-side lifetime overlapped `request` |
| `uuid()`, `randomInt(lo, hi)` | seeded; only in `vars` and templates |

Evaluation is bounded (2,000,000 steps) so a quadratic assertion over a large
run fails with a clear error instead of hanging.

### Names available to invariants

| Name | Value |
|---|---|
| `race.<actor>.<step>` | list of request records for that step, all attempts |
| `requests` | every race request |
| `instances.<actor>` | `{actor, instance, cap, ok, records (request ids), stoppedAt}` per instance |
| `setup.<step>`, `after.<step>` | the final attempt's record |
| `vars`, `cap`, `secrets`, `events` | |

A request record has: `id`, `actor`, `instance`, `step`, `attempt`, `final`,
`method`, `path`, `status`, `ok`, `headers` (lower-case), `body` (parsed JSON
when possible), `error` (`{kind, message}` or `null`; kinds: `timeout`,
`connect-timeout`, `refused`, `reset`, `network`, `protocol`, `tls`,
`cancelled`), `timedOut`, `sentAt` (release time), `endAt`, `durationMs`,
`timings` (`queued`, `connected`, `staged`, `released`, `firstByte`, `done`;
ms since the run started), `serverSeq` and `serverEvents` (when events are
configured), and `cap` (the instance's captures).

### Writing good invariants

- Assert on **observed state** (`after` steps) as well as on responses: the
  idempotency example checks both the order list and the order ids returned.
- Say what "success" means for the semantics you test. Under compare-and-set,
  rejected writes (412) are correct; under last-writer-wins, they would not be.
  The lost-update example counts only `r.ok` writes for that reason.
- Use `before()` for read-after-write rules that depend on what the client
  could have known.

## Server events (optional)

If the service under test can expose an event log in test environments,
Racedrill matches events to requests and shows the server's order next to the
client's release order. The log is `GET <path>` returning `{"events": [...]}`
or a bare list, each event with:

```json
{ "seq": 12, "type": "order.created", "requestId": "a1b2c3-r7", "at": 3.41, "detail": {} }
```

`requestId` is the value Racedrill sent in `x-racedrill-request` (configurable).
`seq` must reflect the order the server performed the work. The bundled
fixture shows one way to do it.
