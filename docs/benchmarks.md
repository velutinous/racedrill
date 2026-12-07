# Benchmarks

Measured, not projected. Reproduce with `node scripts/sync-bench.mjs [clients] [runs]`.

## How tightly do concurrent requests reach the server?

Setup: the bundled fixture service (fixed mode, 1 ms simulated latency) and
Racedrill on the same machine over loopback. For each run, the fixture records
a server-side `recv` event, on its own clock, when it starts handling each
race request. The metric is the spread between the first and last `recv` of
the race requests in a run, so it includes the server's own work of accepting
connections and parsing requests one by one on its single thread.

Machine: cloud container, Intel Xeon @ 2.10 GHz, 4 vCPUs, Node.js v22.23.5,
Linux x64. Date: 2026-12-07.

```
node v22.23.5 linux/x64, 4 CPUs, 8 clients, 100 runs per mode, loopback
mode       server arrival spread (first→last recv): median   p90     max
none                                               0.474 ms  1.898 ms  5.702 ms  (n=100)
full                                               0.290 ms  1.196 ms  1.587 ms  (n=100)
last-byte                                          0.283 ms  1.109 ms  1.579 ms  (n=100)

node v22.23.5 linux/x64, 4 CPUs, 32 clients, 50 runs per mode, loopback
mode       server arrival spread (first→last recv): median   p90     max
none                                               4.501 ms  7.862 ms  20.599 ms  (n=50)
full                                               2.103 ms  2.934 ms  8.600 ms  (n=50)
last-byte                                          1.675 ms  2.238 ms  2.821 ms  (n=50)
```

Reading it:

- With 8 clients all three modes are within a millisecond at the median; the
  synchronised modes mostly improve the tail (max 1.6 ms vs 5.7 ms).
- With 32 clients, last-byte synchronisation gave the tightest spread at every
  percentile (median 1.7 ms vs 4.5 ms without a barrier, max 2.8 ms vs 20.6 ms).
- Loopback has almost no network jitter. Over a real network, connection setup
  and routing vary much more, and holding requests at a barrier is designed to
  remove that variation; **this has not been measured for Racedrill yet**.
- These are small samples on one shared machine. Treat them as indicative.

## Bug detection on the fixture

`racedrill demo` (10 runs per scenario, seeds 1-10) on the same machine:
over several demo runs every scenario was violated in 9 or 10 of 10 runs
against the flawed service (read-after-write was the one that sometimes
passed) and held in 10/10 runs against the fixed service. The flawed fixture
has a few milliseconds of simulated latency inside each check-then-act
window, which makes its bugs easy to hit; real services with narrower windows
will show lower rates, which is what `--repeat` is for.
