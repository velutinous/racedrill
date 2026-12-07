// Reproduction frequency statistics.

/**
 * Wilson score interval for a binomial proportion (95% by default).
 * @param {number} k successes @param {number} n trials @param {number} [z]
 * @returns {{rate: number, low: number, high: number}}
 */
export function wilson(k, n, z = 1.959964) {
  if (n === 0) return { rate: 0, low: 0, high: 1 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  const fix = (/** @type {number} */ x) => Math.min(1, Math.max(0, Math.round(x * 1e9) / 1e9));
  return { rate: p, low: fix(c - h), high: fix(c + h) };
}

/**
 * Summarise a batch of runs: per invariant, how many runs violated it.
 * @param {any[]} runs
 */
export function summariseBatch(runs) {
  const ids = [...new Set(runs.flatMap((r) => r.invariants.map((/** @type {any} */ i) => i.id)))];
  const completed = runs.filter((r) => r.status === 'completed');
  const invariants = ids.map((id) => {
    const statuses = completed.map((r) => r.invariants.find((/** @type {any} */ i) => i.id === id)?.status);
    const fails = statuses.filter((s) => s === 'fail').length;
    const errors = statuses.filter((s) => s === 'error').length;
    return { id, fails, errors, runs: completed.length, ...wilson(fails, completed.length) };
  });
  const anyFail = completed.filter((r) => r.verdict === 'fail').length;
  return {
    runs: runs.length,
    completed: completed.length,
    cancelled: runs.filter((r) => r.status === 'cancelled').length,
    errored: runs.filter((r) => r.status === 'error').length,
    violatingRuns: anyFail,
    violationRate: wilson(anyFail, completed.length),
    invariants,
  };
}

/** @param {{rate:number, low:number, high:number}} w */
export function fmtRate(w) {
  const pct = (/** @type {number} */ x) => `${Math.round(x * 100)}%`;
  return `${pct(w.rate)} (95% CI ${pct(w.low)}–${pct(w.high)})`;
}
