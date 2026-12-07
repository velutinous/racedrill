# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x beta | yes |

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's
**Security → Report a vulnerability** form on this repository
(private vulnerability reporting). Do not open a public issue.

Include the Racedrill version, Node.js version, platform, a scenario or steps
that show the problem, and its impact. You should get an acknowledgement
within 7 days.

Examples of what counts: a way for a scenario file alone to send traffic to a
public host, to run code, to read files outside the run store, or to make a
secret appear in a run record or report; script injection in the HTML report.

## Intended use

Racedrill is for testing services you own or are authorised to test, in test
environments. See [docs/security-model.md](docs/security-model.md).
