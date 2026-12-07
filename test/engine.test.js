// Integration tests against the bundled fixture service on 127.0.0.1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runScenario } from '../src/engine/run.js';
import { loadScenarioText } from '../src/scenario/load.js';
import { example, shop, EXAMPLES } from './helpers.js';

let flawed; let fixed;
before(async () => { flawed = await shop('flawed'); fixed = await shop('fixed'); });
after(async () => { await flawed.close(); await fixed.close(); });

for (const name of EXAMPLES) {
  test(`${name}: violation detected against the flawed service`, async () => {
    const { scenario } = example(name, flawed.url);
    let fails = 0;
    for (let seed = 1; seed <= 3; seed++) {
      const run = await runScenario(scenario, { seed });
      assert.equal(run.status, 'completed', run.error ?? '');
      if (run.verdict === 'fail') fails++;
    }
    assert.ok(fails >= 2, `expected the flawed ${name} to fail in most runs, failed ${fails}/3`);
  });
  test(`${name}: invariants hold against the fixed service`, async () => {
    const { scenario } = example(name, fixed.url);
    for (let seed = 1; seed <= 3; seed++) {
      const run = await runScenario(scenario, { seed });
      assert.equal(run.verdict, 'pass', JSON.stringify(run.invariants.filter((i) => i.status !== 'pass')));
    }
  });
}

test('run record captures schedule, timings, server events and witnesses', async () => {
  const { scenario } = example('idempotency', flawed.url);
  const run = await runScenario(scenario, { seed: 11 });
  assert.equal(run.seed, 11);
  const b = run.barriers[0];
  assert.equal(b.id, 'w0:start');
  assert.equal(b.parties.length, 8);
  assert.equal(b.clientOrder.length, 8);
  assert.equal(b.serverOrder.length, 8, 'every race request matched to a server event');
  assert.ok(b.releaseSpreadMs < 20, `release spread ${b.releaseSpreadMs} ms`);
  const race = run.requests.filter((r) => r.phase === 'race');
  for (const r of race) {
    assert.ok(r.timings.connected <= r.timings.staged && r.timings.staged <= r.timings.released && r.timings.released <= r.timings.done);
    assert.equal(r.barrier, 'w0:start');
    assert.ok(r.serverEvents.length >= 1);
  }
  const inv = run.invariants.find((i) => i.id === 'same-order-for-every-success');
  assert.equal(inv.status, 'fail');
  assert.ok(inv.witnesses.length >= 2);
  assert.ok(inv.parts.length >= 2);
  assert.equal(run.environment.target.address, '127.0.0.1');
  // same seed → same planned client schedule
  const run2 = await runScenario(scenario, { seed: 11 });
  assert.deepEqual(run2.barriers[0].plannedOrder, b.plannedOrder);
  assert.deepEqual(run2.vars, run.vars, 'seeded vars are reproducible');
});

test('retries are recorded as separate attempts', async () => {
  const { scenario } = example('retry-timeout', flawed.url);
  const run = await runScenario(scenario, { seed: 3 });
  const attempts = run.requests.filter((r) => r.step === 'charge');
  assert.ok(attempts.length >= 2);
  assert.equal(attempts[0].error.kind, 'timeout');
  assert.deepEqual(attempts.map((a) => a.attempt), attempts.map((_, i) => i + 1));
  assert.equal(attempts.at(-1).final, true);
});

const minimal = (url, extra = '') => loadScenarioText(`racedrill: 1
name: t
target: { baseUrl: "${url}" }
${extra}
race:
  actors:
    - name: a
      count: 4
      steps:
        - { name: s, method: GET, path: /health }
invariants:
  - { id: i, assert: "count(race.a.s, r -> r.ok) == 4" }
`).scenario;

test('maxRequests is enforced', async () => {
  const sc = minimal(fixed.url, 'limits: { maxRequests: 3 }');
  const run = await runScenario(sc, { seed: 1 });
  assert.equal(run.status, 'error');
  assert.match(run.error, /at least 4 requests/);
  assert.equal(run.invariants[0].status, 'skipped');
});

test('cancellation stops the run and keeps what was recorded', async () => {
  const sc = loadScenarioText(`racedrill: 1
name: slow
target: { baseUrl: "${flawed.url}" }
race:
  barrier: none
  actors:
    - name: a
      count: 2
      steps:
        - { name: s, method: POST, path: /charges, headers: { Idempotency-Key: k }, json: { ref: x }, timeoutMs: 5000 }
        - { name: t, method: GET, path: /health }
invariants:
  - { id: i, assert: "true" }
`).scenario;
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 40);
  const t = Date.now();
  const run = await runScenario(sc, { seed: 1, signal: ac.signal });
  assert.ok(Date.now() - t < 1000, 'cancelled promptly');
  assert.equal(run.status, 'cancelled');
  assert.equal(run.verdict, 'cancelled');
  assert.ok(run.requests.some((r) => r.error?.kind === 'cancelled'));
  assert.ok(!run.requests.some((r) => r.step === 't'), 'no new requests after cancellation');
});

test('the run deadline cancels a run', async () => {
  const sc = loadScenarioText(`racedrill: 1
name: deadline
target: { baseUrl: "${flawed.url}" }
limits: { deadlineMs: 100 }
race:
  barrier: none
  actors:
    - name: a
      steps:
        - { name: s, method: POST, path: /charges, headers: { Idempotency-Key: k2 }, json: { ref: y } }
invariants:
  - { id: i, assert: "true" }
`).scenario;
  const run = await runScenario(sc, { seed: 1 });
  assert.equal(run.status, 'cancelled');
  assert.match(run.error, /deadline of 100 ms/);
});

test('secrets are used in requests but redacted from the record', async () => {
  const sc = loadScenarioText(`racedrill: 1
name: secret
target: { baseUrl: "${fixed.url}", headers: { Authorization: "Bearer {{ secrets.RL_TOKEN }}" } }
secrets: [RL_TOKEN]
race:
  actors:
    - name: a
      steps:
        - { name: s, method: POST, path: /items/sku-1/purchase, json: { qty: 1, user: "{{ secrets.RL_TOKEN }}" } }
invariants:
  - { id: i, assert: "race.a.s[0].body.user == secrets.RL_TOKEN" }
`).scenario;
  const token = 'tok_live_SHOULD_NOT_LEAK_123';
  const run = await runScenario(sc, { seed: 1, env: { RL_TOKEN: token } });
  assert.equal(run.verdict, 'pass', 'the secret reached the service');
  const json = JSON.stringify(run);
  assert.ok(!json.includes(token), 'secret value appears nowhere in the run record');
  assert.equal(run.requests[0].requestHeaders.Authorization, '[REDACTED]');
  await assert.rejects(runScenario(sc, { seed: 1, env: {} }), /secret RL_TOKEN is not set/);
});

test('targets outside private address space are refused before any traffic', async () => {
  const sc = minimal('http://198.51.100.7:80');
  await assert.rejects(runScenario(sc, { seed: 1 }), /refusing to send traffic/);
});

test('waves: more instances than concurrency run in several synchronised waves', async () => {
  const sc = minimal(fixed.url, 'limits: { concurrency: 2 }');
  const run = await runScenario(sc, { seed: 1 });
  assert.equal(run.verdict, 'pass');
  assert.equal(run.barriers.length, 2);
  assert.equal(run.schedule.waves, 2);
});
