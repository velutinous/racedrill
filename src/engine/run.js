// The execution engine: setup → race (waves, barriers, seeded releases) →
// after observations → server events → invariants. Produces a run record.

import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { resolveTarget } from '../net/target.js';
import { stagedRequest } from '../net/http1.js';
import { render } from '../expr/template.js';
import { evaluate, explain } from '../expr/eval.js';
import { createRng, deriveSeed, randomSeed } from './rng.js';
import { planBarrier, planWaves, slotKey } from './schedule.js';
import { Barrier } from './barrier.js';
import { redactHeaders, redactSecrets } from '../record/redact.js';
import { VERSION } from '../version.js';

export class RunError extends Error {
  /** @param {string} m @param {string} [code] */
  constructor(m, code = 'RUN_ERROR') { super(m); this.name = 'RunError'; this.code = code; }
}

const RETRY_DEFAULT = ['timeout', 'network', '5xx'];
const NETWORK_KINDS = new Set(['refused', 'reset', 'network', 'connect-timeout', 'protocol', 'tls']);

/**
 * @typedef {{
 *   seed?: number, allowRemote?: string[], signal?: AbortSignal, env?: Record<string, string|undefined>,
 *   onProgress?: (e: {type: string, [k: string]: any}) => void, scenarioFile?: string, scenarioText?: string,
 *   scenarioHash?: string, lookupFn?: any,
 * }} RunOptions
 */

/**
 * @param {any} sc normalised scenario
 * @param {RunOptions} [opts]
 */
export async function runScenario(sc, opts = {}) {
  const seed = (opts.seed ?? sc.race.schedule.seed ?? randomSeed()) >>> 0;
  const startedAt = new Date();
  const t0 = process.hrtime.bigint();
  const clock = () => Math.round(Number(process.hrtime.bigint() - t0) / 1e3) / 1e3;
  const progress = opts.onProgress ?? (() => {});
  const env = opts.env ?? process.env;
  const limits = sc.limits;

  // Secrets
  /** @type {Record<string,string>} */
  const secrets = {};
  for (const name of sc.secrets) {
    const v = env[name];
    if (v === undefined || v === '') throw new RunError(`secret ${name} is not set in the environment`, 'MISSING_SECRET');
    secrets[name] = v;
  }
  const secretValues = Object.values(secrets);

  const target = await resolveTarget(sc.target, { allowRemote: opts.allowRemote, lookupFn: opts.lookupFn });

  // Cancellation and the whole-run deadline share one controller.
  const ac = new AbortController();
  let cancelReason = '';
  const onOuterAbort = () => { cancelReason = 'cancelled by user'; ac.abort(); };
  if (opts.signal?.aborted) onOuterAbort();
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const deadline = setTimeout(() => { cancelReason = `run deadline of ${limits.deadlineMs} ms reached`; ac.abort(); }, limits.deadlineMs);
  const signal = ac.signal;

  /** @type {any[]} */
  const requests = [];
  let seq = 0;
  const runTag = randomBytes(3).toString('hex');

  // Seeded values for vars/templates (uuid(), randomInt()).
  const varRng = createRng(deriveSeed(seed, 'vars'));
  /** @type {Record<string, any>} */
  const vars = {};
  for (const [k, v] of Object.entries(sc.vars)) vars[k] = render(v, { vars, secrets }, { rng: varRng });
  const templRng = createRng(deriveSeed(seed, 'templates'));

  /** @type {Record<string, any>} */ const setup = {};
  /** @type {Record<string, any>} */ const after = {};
  /** @type {Record<string, any>} */ const globalCap = {};
  /** @type {Record<string, Record<string, any[]>>} */ const race = {};
  /** @type {Record<string, any[]>} */ const instances = {};
  for (const a of sc.race.actors) { race[a.name] = Object.fromEntries(a.steps.map((/** @type {any} */ s) => [s.name, []])); instances[a.name] = []; }
  const raceView = () => {
    /** @type {Record<string, Record<string, any[]>>} */
    const v = {};
    for (const a of sc.race.actors) v[a.name] = Object.fromEntries(a.steps.map((/** @type {any} */ s) => [s.name, requests.filter((r) => r.phase === 'race' && r.actor === a.name && r.step === s.name)]));
    return v;
  };
  /** @type {any[]} */ const barriers = [];
  /** @type {any[]} */ let events = [];
  let status = 'completed';
  /** @type {string|null} */ let error = null;

  /**
   * Send one step (with retries). Returns the final attempt's record.
   * @param {any} step
   * @param {Record<string, any>} scope template scope
   * @param {{phase: string, actor?: string, instance?: number, cap?: Record<string, any>}} meta
   * @param {{barrier: Barrier, key: string, offset: number, hold: 'last-byte'|'full'} | null} sync
   */
  async function send(step, scope, meta, sync) {
    const rendered = renderStep(step, { ...scope, secrets }, { headers: sc.target.headers, basePath: target.basePath }, templRng);
    const retry = step.retry ?? { attempts: 1 };
    const on = new Set(retry.on ?? RETRY_DEFAULT);
    let rec = null;
    for (let attempt = 1; attempt <= retry.attempts; attempt++) {
      if (signal.aborted) break;
      if (++seq > limits.maxRequests) {
        sync?.barrier.drop(sync.key);
        throw new RunError(`request limit reached (limits.maxRequests = ${limits.maxRequests})`, 'LIMIT');
      }
      const id = `r${seq}`;
      const headers = { ...rendered.headers };
      if (sc.target.requestIdHeader) headers[sc.target.requestIdHeader] = `${runTag}-${id}`;
      const useSync = attempt === 1 ? sync : null;
      const h = stagedRequest({
        protocol: target.protocol, address: target.address, port: target.port, servername: target.host, insecureTls: target.insecureTls,
        method: step.method, path: rendered.path, hostHeader: target.url.host, headers, body: rendered.body,
        hold: useSync ? useSync.hold : 'none', timeoutMs: step.timeoutMs ?? limits.requestTimeoutMs, maxBodyBytes: limits.maxBodyBytes,
        signal, clock,
      });
      if (useSync) {
        const ready = await h.ready;
        if (ready) useSync.barrier.arrive(useSync.key, h.release); else useSync.barrier.drop(useSync.key);
      }
      const res = await h.result;
      rec = makeRecord({ id, requestId: sc.target.requestIdHeader ? `${runTag}-${id}` : null, step, rendered, headers, res, meta, attempt, barrier: useSync ? useSync.barrier.id : null, offset: useSync ? useSync.offset : null });
      requests.push(rec);
      progress({ type: 'request', record: rec });
      const retryable = (res.error && res.error.kind === 'timeout' && on.has('timeout'))
        || (res.error && NETWORK_KINDS.has(res.error.kind) && on.has('network'))
        || (res.status !== null && res.status >= 500 && on.has('5xx'))
        || (res.status === 429 && on.has('429')) || (res.status === 409 && on.has('409'));
      if (!retryable || attempt === retry.attempts || res.error?.kind === 'cancelled') { rec.final = true; break; }
      if (retry.backoffMs) await sleep(retry.backoffMs, signal);
    }
    if (!rec) { sync?.barrier.drop(sync.key); return null; }
    // captures
    for (const [name, expr] of Object.entries(step.capture ?? {})) {
      try { (meta.cap ?? globalCap)[name] = evaluate(/** @type {string} */ (expr), { ...scope, secrets, res: rec }); }
      catch (e) { rec.captureErrors = [...(rec.captureErrors ?? []), `${name}: ${/** @type {Error} */ (e).message}`]; (meta.cap ?? globalCap)[name] = null; }
    }
    return rec;
  }

  try {
    const budget = minRequests(sc);
    if (budget > limits.maxRequests) throw new RunError(`scenario needs at least ${budget} requests but limits.maxRequests is ${limits.maxRequests}`, 'LIMIT');
    progress({ type: 'phase', phase: 'setup' });
    for (const step of sc.setup) {
      if (signal.aborted) break;
      if (step.delayMs) await sleep(step.delayMs, signal);
      setup[step.name] = await send(step, { vars, setup, cap: globalCap }, { phase: 'setup' }, null);
    }

    progress({ type: 'phase', phase: 'race' });
    const waves = planWaves(sc.race.actors, limits.concurrency);
    const actorsByName = Object.fromEntries(sc.race.actors.map((/** @type {any} */ a) => [a.name, a]));
    const hold = sc.race.barrier === 'none' ? null : sc.race.barrier;
    for (let w = 0; w < waves.length && !signal.aborted; w++) {
      const wave = waves[w];
      // Barriers: one start barrier across all instances in the wave, plus one
      // per actor step marked sync.
      /** @type {Map<string, Barrier>} */
      const bmap = new Map();
      const mk = (/** @type {string} */ id, /** @type {{actor:string,instance:number,step:string}[]} */ slots) => {
        const plan = planBarrier(sc.race.schedule, seed, id, slots);
        const b = new Barrier(id, slots.map(slotKey), plan, { timeoutMs: limits.barrierTimeoutMs, clock, signal });
        bmap.set(id, b);
        barriers.push({ id, wave: w, parties: slots.map(slotKey), plan, barrier: b });
        return b;
      };
      if (hold) mk(`w${w}:start`, wave.map((x) => ({ ...x, step: actorsByName[x.actor].steps[0].name })));
      for (const a of sc.race.actors) {
        a.steps.forEach((/** @type {any} */ s, /** @type {number} */ j) => {
          if (j > 0 && s.sync && hold) {
            const slots = wave.filter((x) => x.actor === a.name).map((x) => ({ ...x, step: s.name }));
            if (slots.length) mk(`w${w}:${a.name}.${s.name}`, slots);
          }
        });
      }
      progress({ type: 'wave', wave: w, of: waves.length, instances: wave.length });
      await Promise.all(wave.map(async ({ actor, instance }) => {
        const a = actorsByName[actor];
        /** @type {Record<string, any>} */
        const cap = {};
        const inst = { actor, instance, cap, ok: true, records: /** @type {string[]} */ ([]), stoppedAt: /** @type {string|null} */ (null) };
        instances[actor].push(inst);
        const syncIds = a.steps.map((/** @type {any} */ s, /** @type {number} */ j) => (hold && j === 0 ? `w${w}:start` : hold && s.sync ? `w${w}:${actor}.${s.name}` : null));
        for (let j = 0; j < a.steps.length; j++) {
          const s = a.steps[j];
          const key = slotKey({ actor, instance, step: s.name });
          if (signal.aborted || inst.stoppedAt) { const bid = syncIds[j]; if (bid) bmap.get(bid)?.drop(key); continue; }
          if (s.delayMs) await sleep(s.delayMs, signal);
          const bid = syncIds[j];
          const b = bid ? bmap.get(bid) : null;
          const sync = b && hold ? { barrier: b, key, offset: b.plan.offsets[key] ?? 0, hold } : null;
          let rec;
          try {
            rec = await send(s, { vars, setup, cap, instance }, { phase: 'race', actor, instance, cap }, sync);
          } catch (e) {
            for (let k = j + 1; k < a.steps.length; k++) { const id2 = syncIds[k]; if (id2) bmap.get(id2)?.drop(slotKey({ actor, instance, step: a.steps[k].name })); }
            throw e;
          }
          if (!rec) { inst.stoppedAt = s.name; inst.ok = false; continue; }
          inst.records.push(rec.id);
          if (!rec.ok) inst.ok = false;
          if (rec.error) inst.stoppedAt = s.name; // transport failure: later steps would act on missing data
        }
      }));
    }

    if (!signal.aborted) {
      progress({ type: 'phase', phase: 'after' });
      for (const step of sc.after) {
        if (signal.aborted) break;
        if (step.delayMs) await sleep(step.delayMs, signal);
        after[step.name] = await send(step, { vars, setup, cap: globalCap, race: raceView(), requests: requests.filter((r) => r.phase === 'race'), instances }, { phase: 'after' }, null);
      }
    }
    if (!signal.aborted && sc.events) {
      progress({ type: 'phase', phase: 'events' });
      const rec = await send({ name: '__events', method: 'GET', path: sc.events.path }, { vars }, { phase: 'events' }, null);
      events = extractEvents(rec, sc.events.select);
      linkEvents(events, requests, runTag);
    }
    // Attach instance captures to race records so invariants can use r.cap.
    for (const list of Object.values(instances)) for (const inst of list) for (const id of inst.records) { const r = requests.find((x) => x.id === id); if (r) r.cap = inst.cap; }
    for (const r of requests) if (r.phase === 'race') race[r.actor][r.step].push(r);
    if (signal.aborted) { status = 'cancelled'; error = cancelReason || 'cancelled'; }
  } catch (e) {
    status = 'error';
    error = /** @type {Error} */ (e).message;
    ac.abort();
  } finally {
    clearTimeout(deadline);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }

  // Invariants
  const scope = {
    vars, setup, after, race, instances, cap: globalCap, events, secrets,
    requests: requests.filter((r) => r.phase === 'race'),
  };
  const invariants = sc.invariants.map((/** @type {any} */ inv) => {
    const base = { id: inv.id, description: inv.description ?? '', assert: inv.assert };
    if (status !== 'completed') return { ...base, status: 'skipped', reason: `run ${status}` };
    try {
      const ex = explain(inv.assert, scope);
      const pass = ex.value === true;
      return { ...base, status: pass ? 'pass' : 'fail', value: ex.value, parts: ex.parts, witnesses: pass ? [] : ex.witnesses, ...(typeof ex.value !== 'boolean' ? { note: `assertion returned ${JSON.stringify(ex.value)}, not true` } : {}) };
    } catch (e) {
      return { ...base, status: 'error', error: /** @type {Error} */ (e).message };
    }
  });

  const barrierInfo = barriers.map(({ id, wave, parties, plan, barrier }) => {
    const recs = requests.filter((r) => r.barrier === id);
    const rel = recs.map((r) => r.timings.released).filter((x) => typeof x === 'number');
    const clientOrder = [...recs].filter((r) => typeof r.timings.released === 'number').sort((a, b) => a.timings.released - b.timings.released).map((r) => r.id);
    const serverOrder = [...recs].filter((r) => r.serverSeq != null).sort((a, b) => a.serverSeq - b.serverSeq).map((r) => r.id);
    return {
      id, wave, parties, plannedOrder: plan.order, plannedOffsets: plan.offsets,
      openedAt: barrier.openedAt, timedOutParties: barrier.timedOut, dropped: [...barrier.dropped],
      releaseSpreadMs: rel.length ? round3(Math.max(...rel) - Math.min(...rel)) : null,
      clientOrder, serverOrder,
    };
  });

  const verdict = status !== 'completed' ? status : invariants.some((/** @type {any} */ i) => i.status === 'error') ? 'error' : invariants.some((/** @type {any} */ i) => i.status === 'fail') ? 'fail' : 'pass';
  const run = {
    racedrill: VERSION,
    kind: 'run',
    id: runId(startedAt, seed),
    scenario: { name: sc.name, file: opts.scenarioFile ?? null, hash: opts.scenarioHash ?? null, text: opts.scenarioText ?? null },
    seed,
    startedAt: startedAt.toISOString(),
    durationMs: clock(),
    status, error, verdict,
    environment: {
      racedrill: VERSION, node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length,
      target: { baseUrl: sc.target.baseUrl, address: target.address, port: target.port, remote: target.remote },
    },
    schedule: { barrier: sc.race.barrier, ...sc.race.schedule, seed, concurrency: limits.concurrency, waves: barrierInfo.length ? Math.max(...barrierInfo.map((b) => b.wave)) + 1 : 1 },
    barriers: barrierInfo,
    vars,
    requests: requests.map(stripForStorage(sc.target.redactHeaders)),
    events,
    invariants,
    counts: {
      requests: requests.length,
      ok: requests.filter((r) => r.ok).length,
      errors: requests.filter((r) => r.error).length,
      timeouts: requests.filter((r) => r.error?.kind === 'timeout').length,
    },
    notes: [
      'Client scheduling (release order and offsets) is controlled by the seed. Server-side execution order is observed only, through server events when configured.',
      'A seed does not make a distributed system deterministic: rerun with --repeat to measure how often an outcome reproduces.',
    ],
  };
  return redactSecrets(run, secretValues);
}

/** @param {any} sc */
function minRequests(sc) {
  let n = sc.setup.length + sc.after.length + (sc.events ? 1 : 0);
  for (const a of sc.race.actors) n += a.count * a.steps.length;
  return n;
}

/** @param {Date} d @param {number} seed */
function runId(d, seed) {
  const iso = d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
  return `${iso}-s${seed}-${randomBytes(2).toString('hex')}`;
}

/** @param {number} x */
const round3 = (x) => Math.round(x * 1000) / 1000;

/** @param {number} ms @param {AbortSignal} signal */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(undefined);
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve(undefined); }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * @param {any} step @param {Record<string, any>} scope @param {any} target @param {() => number} rng
 */
export function renderStep(step, scope, target, rng) {
  const path = String(render(step.path, scope, { rng }));
  const query = step.query ? render(step.query, scope, { rng }) : null;
  /** @type {Record<string,string>} */
  const headers = {};
  for (const [k, v] of Object.entries({ ...(target.headers ?? {}), ...(step.headers ?? {}) })) headers[k] = String(render(v, scope, { rng }) ?? '');
  /** @type {Buffer|null} */
  let body = null;
  if (step.json !== undefined) {
    body = Buffer.from(JSON.stringify(render(step.json, scope, { rng })));
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
  } else if (step.body !== undefined) body = Buffer.from(String(render(step.body, scope, { rng })));
  let full = (target.basePath ?? '') + path;
  if (/[\s]/.test(full)) full = full.replace(/\s/g, encodeURIComponent);
  if (query) {
    const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v ?? '')])).toString();
    if (qs) full += (full.includes('?') ? '&' : '?') + qs;
  }
  return { path: full, headers, body };
}

/** @param {any} o */
function makeRecord(o) {
  const { res } = o;
  const ctype = String(res.headers['content-type'] ?? '');
  const text = res.body.toString('utf8');
  let body = text;
  if (/json/i.test(ctype) || /^\s*[[{]/.test(text)) { try { body = text.length ? JSON.parse(text) : null; } catch { body = text; } }
  const reqText = o.rendered.body ? o.rendered.body.toString('utf8') : null;
  let reqBody = reqText;
  if (reqText && o.step.json !== undefined) { try { reqBody = JSON.parse(reqText); } catch { /* keep text */ } }
  const t = res.timings;
  return {
    id: o.id,
    requestId: o.requestId,
    phase: o.meta.phase,
    actor: o.meta.actor ?? null,
    instance: o.meta.instance ?? null,
    step: o.step.name,
    attempt: o.attempt,
    final: false,
    method: o.step.method,
    path: o.rendered.path,
    requestHeaders: o.headers,
    requestBody: reqBody,
    barrier: o.barrier,
    plannedOffsetMs: o.offset,
    timings: t,
    sentAt: t.released ?? t.queued,
    endAt: t.done ?? null,
    durationMs: t.done !== undefined && t.released !== undefined ? round3(t.done - t.released) : null,
    status: res.status,
    statusText: res.statusText,
    ok: res.status !== null && res.status >= 200 && res.status < 300 && !res.error,
    headers: res.headers,
    body,
    truncated: res.truncated,
    error: res.error,
    timedOut: res.error?.kind === 'timeout',
    serverSeq: null,
    serverEvents: [],
  };
}

/** @param {string[]} redact */
function stripForStorage(redact) {
  return (/** @type {any} */ r) => {
    const { cap, ...rest } = r;
    return { ...rest, cap: cap ?? null, requestHeaders: redactHeaders(r.requestHeaders, redact), headers: redactHeaders(r.headers, redact) };
  };
}

/** @param {any} rec @param {string|undefined} select */
function extractEvents(rec, select) {
  if (!rec || !rec.ok) return [];
  let list;
  try { list = select ? evaluate(select, { res: rec }) : (rec.body?.events ?? rec.body); } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.slice(0, 10000).map((e, i) => (e && typeof e === 'object' ? { seq: typeof e.seq === 'number' ? e.seq : i, ...e } : { seq: i, value: e }));
}

/** @param {any[]} events @param {any[]} requests @param {string} runTag */
function linkEvents(events, requests, runTag) {
  const byReq = new Map(requests.map((r) => [r.requestId, r]));
  for (const e of events) {
    const rid = e.requestId ?? e.request_id;
    if (typeof rid !== 'string' || !rid.startsWith(runTag)) continue;
    const r = byReq.get(rid);
    if (!r) continue;
    e.request = r.id;
    r.serverEvents.push(e.seq);
    if (r.serverSeq === null || e.seq < r.serverSeq) r.serverSeq = e.seq;
  }
}
