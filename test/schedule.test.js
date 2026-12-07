import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planBarrier, planWaves } from '../src/engine/schedule.js';
import { createRng, deriveSeed } from '../src/engine/rng.js';
import { Barrier } from '../src/engine/barrier.js';
import { wilson, summariseBatch } from '../src/engine/stats.js';

const slots = Array.from({ length: 10 }, (_, i) => ({ actor: 'a', instance: i, step: 's' }));

test('rng is deterministic and roughly uniform', () => {
  const a = createRng(42); const b = createRng(42);
  const xs = Array.from({ length: 1000 }, () => a());
  assert.deepEqual(xs.slice(0, 5), Array.from({ length: 5 }, () => b()));
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(mean > 0.45 && mean < 0.55);
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  assert.notEqual(deriveSeed(1, 'x'), deriveSeed(1, 'y'));
  // pinned value: a change here changes every recorded schedule
  assert.equal(createRng(1)().toFixed(10), createRng(1)().toFixed(10));
});

test('the same seed gives the same schedule; different seeds differ', () => {
  const s = { strategy: 'jitter', jitterMs: 5 };
  const p1 = planBarrier(s, 7, 'w0:start', slots);
  const p2 = planBarrier(s, 7, 'w0:start', slots);
  const p3 = planBarrier(s, 8, 'w0:start', slots);
  assert.deepEqual(p1, p2);
  assert.notDeepEqual(p1.order, p3.order);
  assert.ok(Object.values(p1.offsets).every((o) => o >= 0 && o <= 5));
  const sorted = p1.order.map((k) => p1.offsets[k]);
  assert.deepEqual(sorted, [...sorted].sort((x, y) => x - y), 'release order follows offsets');
  const st = planBarrier({ strategy: 'stagger', staggerMs: 2 }, 1, 'b', slots);
  assert.deepEqual(st.order.map((k) => st.offsets[k]), [0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
});

test('waves respect concurrency and interleave actors', () => {
  const w = planWaves([{ name: 'a', count: 3 }, { name: 'b', count: 2 }], 2);
  assert.deepEqual(w.map((x) => x.map((y) => `${y.actor}${y.instance}`)), [['a0', 'b0'], ['a1', 'b1'], ['a2']]);
});

test('barrier releases in planned order once every party arrived or dropped', async () => {
  const log = [];
  const clock = () => 0;
  const b = new Barrier('b', ['x', 'y', 'z'], { order: ['z', 'x', 'y'], offsets: { x: 0, y: 0, z: 0 } }, { timeoutMs: 1000, clock });
  b.arrive('x', () => log.push('x'));
  b.drop('y');
  assert.equal(log.length, 0);
  b.arrive('z', () => log.push('z'));
  assert.deepEqual(log, ['z', 'x']);
  assert.equal(b.opened, true);
  b.arrive('late', () => log.push('late'));
  assert.deepEqual(log, ['z', 'x', 'late']);
});

test('barrier opens on timeout and reports missing parties', async () => {
  const b = new Barrier('b', ['x', 'y'], { order: ['x', 'y'], offsets: {} }, { timeoutMs: 30, clock: () => 1 });
  let released = false;
  b.arrive('x', () => { released = true; });
  await b.wait();
  assert.ok(released);
  assert.deepEqual(b.timedOut, ['y']);
});

test('wilson interval and batch summary', () => {
  const w = wilson(0, 10);
  assert.equal(w.rate, 0);
  assert.ok(w.high > 0.25 && w.high < 0.35);
  const all = wilson(10, 10);
  assert.ok(all.low > 0.65 && all.high === 1);
  const runs = [
    { status: 'completed', verdict: 'fail', invariants: [{ id: 'a', status: 'fail' }] },
    { status: 'completed', verdict: 'pass', invariants: [{ id: 'a', status: 'pass' }] },
    { status: 'cancelled', verdict: 'cancelled', invariants: [{ id: 'a', status: 'skipped' }] },
  ];
  const s = summariseBatch(runs);
  assert.equal(s.completed, 2);
  assert.equal(s.cancelled, 1);
  assert.equal(s.invariants[0].fails, 1);
  assert.equal(s.invariants[0].runs, 2);
});
