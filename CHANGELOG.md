# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0-beta.1] - 2026-12-07

First public beta.

### Added
- Scenario format (YAML/JSON) with JSON Schema, semantic validation and `file:line:col` errors.
- Expression language for invariants, captures and templates, with explanations and involved-request witnesses.
- HTTP/1.1 client with last-byte and full-request staging, per-phase timings and uniform error kinds.
- Seeded schedules (simultaneous, jitter, stagger), barriers, waves, per-step `sync` barriers.
- Retries after simulated client timeouts, captures between steps, per-run seeded variables.
- Limits: max requests, concurrency, request timeout, barrier timeout, run deadline; Ctrl-C cancellation.
- Target restriction to loopback/private addresses with a double opt-in for remote hosts; address pinning.
- Secret handling with redaction from all records.
- Run recording, repeated runs with Wilson intervals, `reproduce` with a fixed seed.
- Failure reduction (`reduce`) and reproduction bundles (`export`).
- Self-contained HTML timeline (`report`) and a loopback run browser (`view`).
- Sample shop fixture with six deliberate concurrency bugs and their fixes; `racedrill demo`.
- Six example scenarios, 61 tests, CI on Linux, macOS and Windows with Node 22, 24 and 26.
