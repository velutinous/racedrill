// Failure reduction.
//
// Starting from a scenario and seed that violated an invariant, greedily try
// smaller scenarios and keep any change that still violates the same
// invariant. Because races are probabilistic, each candidate is tried up to
// `trials` times (seed, seed+1, ...) and counts as reproducing if any trial
// fails. Passes repeat until nothing more can be removed, so the result is
// 1-minimal with respect to these edits (as in delta debugging): removing any
// single remaining actor, step, retry or sync flag, or lowering a count,
// made the failure disappear within the trial budget.

import { validateScenario } from '../scenario/load.js';
import { runScenario } from '../engine/run.js';

/**
 * @param {any} raw scenario as written (not normalised)
 * @param {{
 *   seed: number, invariant: string, trials?: number, budget?: number,
 *   runOptions?: import('../engine/run.js').RunOptions,
 *   log?: (msg: string) => void, signal?: AbortSignal,
 * }} opts
 */
export async function reduceScenario(raw, opts) {
  const trials = opts.trials ?? 5;
  const budget = opts.budget ?? 200;
  const log = opts.log ?? (() => {});
  let runsUsed = 0;
  /** @type {{edit: string, kept: boolean, runs: number}[]} */
  const history = [];

  /** @param {any} cand @returns {Promise<{fails: boolean, runs: number, invalid?: boolean}>} */
  async function reproduces(cand) {
    let sc;
    try { sc = validateScenario(structuredClone(cand)); } catch { return { fails: false, runs: 0, invalid: true }; }
    let used = 0;
    for (let t = 0; t < trials; t++) {
      if (runsUsed >= budget || opts.signal?.aborted) break;
      runsUsed++; used++;
      const run = await runScenario(sc, { ...opts.runOptions, seed: (opts.seed + t) >>> 0, signal: opts.signal });
      const inv = run.invariants.find((/** @type {any} */ i) => i.id === opts.invariant);
      if (run.status === 'completed' && inv?.status === 'fail') return { fails: true, runs: used };
    }
    return { fails: false, runs: used };
  }

  let current = structuredClone(raw);
  if (!current.invariants.some((/** @type {any} */ i) => i.id === opts.invariant)) throw new Error(`scenario has no invariant '${opts.invariant}'`);
  // Other invariants do not influence behaviour; keep only the target.
  current.invariants = current.invariants.filter((/** @type {any} */ i) => i.id === opts.invariant);

  const first = await reproduces(current);
  if (!first.fails) {
    return { reproduced: false, scenario: current, runsUsed, history, message: `the violation of '${opts.invariant}' did not reproduce in ${first.runs} trial(s); nothing to reduce` };
  }
  log(`baseline reproduces (${first.runs} trial(s))`);

  /** @param {string} edit @param {(s: any) => boolean} mutate */
  async function attempt(edit, mutate) {
    if (runsUsed >= budget || opts.signal?.aborted) return false;
    const cand = structuredClone(current);
    if (!mutate(cand)) return false;
    const r = await reproduces(cand);
    if (r.invalid) return false;
    history.push({ edit, kept: r.fails, runs: r.runs });
    log(`${r.fails ? 'kept   ' : 'dropped'} ${edit}`);
    if (r.fails) current = cand;
    return r.fails;
  }

  let changed = true;
  let passes = 0;
  while (changed && runsUsed < budget && passes < 10 && !opts.signal?.aborted) {
    changed = false; passes++;
    // 1. whole actors
    for (const name of current.race.actors.map((/** @type {any} */ a) => a.name)) {
      if (current.race.actors.length < 2) break;
      if (await attempt(`remove actor ${name}`, (s) => { s.race.actors = s.race.actors.filter((/** @type {any} */ a) => a.name !== name); return true; })) changed = true;
    }
    // 2. instance counts (binary search for the smallest failing count)
    for (const a of current.race.actors) {
      let lo = 1; let hi = a.count ?? 1;
      while (lo < hi && runsUsed < budget) {
        const mid = Math.floor((lo + hi) / 2);
        const ok = await attempt(`set ${a.name}.count ${hi} → ${mid}`, (s) => { s.race.actors.find((/** @type {any} */ x) => x.name === a.name).count = mid; return true; });
        if (ok) { hi = mid; changed = true; } else lo = mid + 1;
      }
    }
    // 3. steps (actor steps, setup, after)
    for (const a of current.race.actors) {
      for (const st of [...a.steps]) {
        if (st.keep || a.steps.length < 2) continue;
        if (await attempt(`remove step ${a.name}.${st.name}`, (s) => { const x = s.race.actors.find((/** @type {any} */ y) => y.name === a.name); x.steps = x.steps.filter((/** @type {any} */ y) => y.name !== st.name); return true; })) changed = true;
      }
    }
    for (const phase of ['setup', 'after']) {
      for (const st of [...(current[phase] ?? [])]) {
        if (st.keep) continue;
        if (await attempt(`remove ${phase} step ${st.name}`, (s) => { s[phase] = s[phase].filter((/** @type {any} */ y) => y.name !== st.name); return true; })) changed = true;
      }
    }
    // 4. retries, sync flags, delays, headers
    for (const a of current.race.actors) {
      for (const st of a.steps) {
        const find = (/** @type {any} */ s) => s.race.actors.find((/** @type {any} */ x) => x.name === a.name).steps.find((/** @type {any} */ x) => x.name === st.name);
        if (st.retry && await attempt(`remove retry from ${a.name}.${st.name}`, (s) => { delete find(s).retry; return true; })) changed = true;
        if (st.retry?.attempts > 2 && await attempt(`reduce retry attempts of ${a.name}.${st.name} to 2`, (s) => { find(s).retry.attempts = 2; return true; })) changed = true;
        if (st.sync && await attempt(`remove sync from ${a.name}.${st.name}`, (s) => { delete find(s).sync; return true; })) changed = true;
        if (st.delayMs && await attempt(`remove delay from ${a.name}.${st.name}`, (s) => { delete find(s).delayMs; return true; })) changed = true;
        for (const k of Object.keys(st.capture ?? {})) {
          if (await attempt(`remove capture ${k} from ${a.name}.${st.name}`, (s) => { delete find(s).capture[k]; if (!Object.keys(find(s).capture).length) delete find(s).capture; return true; })) changed = true;
        }
        for (const h of Object.keys(st.headers ?? {})) {
          if (await attempt(`remove header ${h} from ${a.name}.${st.name}`, (s) => { delete find(s).headers[h]; if (!Object.keys(find(s).headers).length) delete find(s).headers; return true; })) changed = true;
        }
      }
    }
    // 5. schedule
    const sch = current.race.schedule;
    if (sch && sch.strategy && sch.strategy !== 'simultaneous') {
      if (await attempt(`simplify schedule ${sch.strategy} → simultaneous`, (s) => { s.race.schedule = { strategy: 'simultaneous', ...(sch.seed !== undefined ? { seed: sch.seed } : {}) }; return true; })) changed = true;
    }
  }

  return {
    reproduced: true,
    scenario: current,
    runsUsed,
    history,
    budgetExhausted: runsUsed >= budget,
    message: runsUsed >= budget ? `stopped after the run budget (${budget}); the result is smaller but may not be 1-minimal` : 'reduced to a 1-minimal scenario for these edits',
  };
}

/** Count requests a raw scenario sends without retries. @param {any} raw */
export function requestCount(raw) {
  let n = (raw.setup?.length ?? 0) + (raw.after?.length ?? 0) + (raw.events ? 1 : 0);
  for (const a of raw.race.actors) n += (a.count ?? 1) * a.steps.length;
  return n;
}
