// Seeded schedule generation.
//
// A schedule fixes, for every synchronised step of every actor instance, the
// release order and a release offset (ms after the barrier opens). The same
// scenario + seed always gives the same schedule. It controls only what the
// client does; the server's execution order is observed, not controlled.

import { createRng, deriveSeed, shuffle } from './rng.js';

/**
 * @typedef {{actor: string, instance: number, step: string}} Slot
 * @typedef {{order: string[], offsets: Record<string, number>}} BarrierPlan
 */

/** @param {Slot} s */
export const slotKey = (s) => `${s.actor}#${s.instance}.${s.step}`;

/**
 * @param {{strategy: string, jitterMs?: number, staggerMs?: number}} schedule
 * @param {number} seed
 * @param {string} barrierId  e.g. "wave0:buyer.pay"
 * @param {Slot[]} slots
 * @returns {BarrierPlan}
 */
export function planBarrier(schedule, seed, barrierId, slots) {
  const rng = createRng(deriveSeed(seed, barrierId));
  const order = shuffle(slots.map(slotKey), rng);
  /** @type {Record<string, number>} */
  const offsets = {};
  order.forEach((k, i) => {
    if (schedule.strategy === 'jitter') offsets[k] = round(rng() * (schedule.jitterMs ?? 0));
    else if (schedule.strategy === 'stagger') offsets[k] = round(i * (schedule.staggerMs ?? 0));
    else offsets[k] = 0;
  });
  // Releases happen in offset order; ties keep the shuffled order.
  const ordered = [...order].sort((a, b) => offsets[a] - offsets[b] || order.indexOf(a) - order.indexOf(b));
  return { order: ordered, offsets };
}

/** @param {number} x */
const round = (x) => Math.round(x * 1000) / 1000;

/**
 * Split actor instances into waves of at most `concurrency` instances.
 * Instances are interleaved across actors so each wave mixes actors.
 * @param {{name: string, count: number}[]} actors @param {number} concurrency
 * @returns {{actor: string, instance: number}[][]}
 */
export function planWaves(actors, concurrency) {
  const all = [];
  const max = Math.max(...actors.map((a) => a.count));
  for (let i = 0; i < max; i++) for (const a of actors) if (i < a.count) all.push({ actor: a.name, instance: i });
  const waves = [];
  for (let i = 0; i < all.length; i += concurrency) waves.push(all.slice(i, i + concurrency));
  return waves;
}
