# Roadmap

A bounded backlog. Items move to the changelog when they ship.

## Next (0.2)

1. **HTTP/2 single-packet mode**: release many requests in one TCP packet over
   one HTTP/2 connection, for targets that support it.
2. **Keep-alive option**: race over pre-warmed reused connections, to test
   servers whose behaviour differs on reused connections.
3. **Schedule exploration**: `racedrill explore` that searches release orders
   and offsets (not just seeds) and reports which orders violate invariants.
4. **Reducer edits for bodies**: remove JSON body fields one at a time.

## Later

- Database-backed fixture (SQLite) showing the same bugs with real transactions.
- JUnit/TAP output for CI dashboards.
- Coordinated multi-process clients for higher concurrency.

## Not planned

- General load testing (use k6 or Locust).
- Scanning or targeting third-party services.
