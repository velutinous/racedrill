# Security model

Racedrill sends deliberately overlapping traffic and stores what it saw. That
makes two things matter: it must not be easy to point at systems you do not
own, and recordings must not leak credentials.

## Assets and trust boundaries

| Item | Trust |
|---|---|
| Command-line flags | The operator. Trusted. |
| Scenario files | Usually written by the operator, but may come from a repository or a bug report. Treated as untrusted input: validated, and unable to run code. |
| Responses and server events | Untrusted data from the service under test. |
| Run records and bundles | Written by Racedrill; may be shared, so they must not contain secrets. |

## Controls

**Explicit, restricted target.** `target.baseUrl` is required; there is no
default host. The host is resolved once and every address must be loopback,
RFC 1918, link-local, CGNAT (100.64/10), IPv6 ULA or IPv6 link-local. If any
address is public the run is refused unless the scenario sets
`target.allowRemote: true` **and** the operator passes `--allow-remote <host>`
for the same host. A scenario from someone else therefore cannot make
Racedrill send traffic to a public host by itself. The resolved address is
pinned for the whole run, so DNS rebinding during a run cannot redirect
traffic. URLs with embedded credentials are rejected. `insecureTls` is only
accepted for private targets.

**Bounded traffic.** `limits.maxRequests` (≤ 5000), `limits.concurrency`
(≤ 256), per-request timeouts, a barrier timeout and a whole-run deadline
(≤ 10 minutes) are enforced by the engine, not by convention. The request
budget is checked before the first request. Redirects are never followed.
Ctrl-C closes every socket and records the run as cancelled.

**No code execution from scenarios.** The expression language is a small
interpreter: no `eval`/`Function`, only built-in functions, property access
limited to own data properties (no `__proto__`, `constructor` or functions),
and an evaluation step budget. Header values containing CR or LF are refused
(no header injection).

**Secrets.** Secrets are read from environment variables listed in
`secrets:`; a missing secret stops the run before any traffic. Their values
are replaced with `[REDACTED]` in every string of the run record, including
URLs, bodies, captured values and invariant explanations, before anything is
written. `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`,
`X-Api-Key`, `X-Auth-Token` and any `target.redactHeaders` are redacted in
recorded headers. Secrets shorter than 4 characters are not searched for,
to avoid shredding unrelated output; do not use such secrets.

**Reports.** The HTML report embeds run data as JSON with `<`, `>`, `&`,
U+2028 and U+2029 escaped, so a response body cannot close the script
element. All text is inserted with escaping. The page's Content Security
Policy is `default-src 'none'` plus inline styles/scripts, so it makes no
network requests. `racedrill view` listens on 127.0.0.1 only and requires a
random token in the URL.

**Storage.** Runs are written atomically (temporary file and rename) to
`.racedrill/` in the working directory. Run lookups only match ids found in
that directory, so a crafted id cannot read other files.

## Out of scope

- Protecting the service under test from a malicious operator: someone who
  controls the command line can target their own public host on purpose.
- Confidentiality of response data. Responses are stored as received (apart
  from redaction). Do not run Racedrill against environments holding real
  personal data.
- Supply-chain review beyond pinning the single runtime dependency (`yaml`).

## Using Racedrill responsibly

Only test services you own or are explicitly authorised to test, in test
environments. Concurrency tests can leave inconsistent data behind by
design; use resettable fixtures. Racedrill is not a load-testing tool and its
limits are deliberately low.
