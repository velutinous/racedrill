import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { reduceScenario, requestCount } from '../src/reduce/reduce.js';
import { example, shop } from './helpers.js';

let flawed; let fixed;
before(async () => { flawed = await shop('flawed'); fixed = await shop('fixed'); });
after(async () => { await flawed.close(); await fixed.close(); });

test('reduces the lost-update scenario to two writers and keeps required steps', async () => {
  const { raw } = example('lost-update', flawed.url);
  const res = await reduceScenario(raw, { seed: 5, invariant: 'no-lost-update', trials: 3, budget: 80 });
  assert.equal(res.reproduced, true);
  const writer = res.scenario.race.actors[0];
  assert.equal(writer.count, 2, 'two concurrent writers are the minimum for a lost update');
  assert.deepEqual(writer.steps.map((s) => s.name), ['read', 'write']);
  assert.ok(res.scenario.setup.some((s) => s.name === 'reset'), 'keep: true steps are never removed');
  assert.ok(res.scenario.setup.some((s) => s.name === 'before'), 'steps the invariant reads cannot be removed');
  assert.ok(requestCount(res.scenario) < requestCount(raw));
  assert.equal(res.scenario.invariants.length, 1);
  assert.ok(res.history.some((h) => h.kept));
});

test('the idempotency reduction keeps the Idempotency-Key header', async () => {
  const { raw } = example('idempotency', flawed.url);
  const res = await reduceScenario(raw, { seed: 2, invariant: 'one-order-per-payment', trials: 3, budget: 60 });
  assert.equal(res.reproduced, true);
  const step = res.scenario.race.actors[0].steps[0];
  assert.equal(res.scenario.race.actors[0].count, 2);
  assert.ok(step.headers?.['Idempotency-Key'], 'without the key the flawed service rejects the request, so the bug needs it');
});

test('a scenario that does not fail is reported, not reduced', async () => {
  const { raw } = example('lost-update', fixed.url);
  const res = await reduceScenario(raw, { seed: 1, invariant: 'no-lost-update', trials: 2, budget: 10 });
  assert.equal(res.reproduced, false);
  assert.match(res.message, /did not reproduce in 2 trial/);
});

test('the run budget is respected', async () => {
  const { raw } = example('inventory', flawed.url);
  const res = await reduceScenario(raw, { seed: 1, invariant: 'stock-never-negative', trials: 2, budget: 4 });
  assert.ok(res.runsUsed <= 4);
});
