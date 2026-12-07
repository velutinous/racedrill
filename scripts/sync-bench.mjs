// Measures how closely the server sees concurrent requests arrive under each
// barrier mode, using the fixture's server-side "recv" events (server clock).
// Usage: node scripts/sync-bench.mjs [clients=8] [runs=50]
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { createShop } from '../src/fixtures/shop.js';
import { runScenario } from '../src/engine/run.js';
import { parseText, validateScenario } from '../src/scenario/load.js';

const clients = Number(process.argv[2] ?? 8);
const N = Number(process.argv[3] ?? 50);
const s = createShop({ mode: 'fixed', latencyMs: 1 });
const url = await s.listen();
const q = (xs, p) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];
console.log(`node ${process.version} ${process.platform}/${process.arch}, ${os.cpus().length} CPUs, ${clients} clients, ${N} runs per mode, loopback`);
console.log('mode       server arrival spread (first→last recv): median   p90     max');
for (const barrier of ['none', 'full', 'last-byte']) {
  const { data } = parseText(readFileSync(new URL('../examples/idempotency.yaml', import.meta.url), 'utf8'));
  data.target.baseUrl = url; data.race.barrier = barrier; data.race.actors[0].count = clients;
  const sc = validateScenario(data);
  const spreads = [];
  for (let i = 0; i < N; i++) {
    const r = await runScenario(sc, { seed: i });
    const ids = new Set(r.requests.filter((x) => x.phase === 'race').map((x) => x.id));
    const at = r.events.filter((e) => e.type === 'recv' && ids.has(e.request)).map((e) => e.at);
    if (at.length === clients) spreads.push(Math.max(...at) - Math.min(...at));
  }
  spreads.sort((a, b) => a - b);
  console.log(`${barrier.padEnd(10)} ${' '.repeat(40)}${q(spreads, 0.5).toFixed(3)} ms  ${q(spreads, 0.9).toFixed(3)} ms  ${spreads.at(-1).toFixed(3)} ms  (n=${spreads.length})`);
}
await s.close();
