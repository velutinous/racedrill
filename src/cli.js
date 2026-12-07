// Racedrill command-line interface.

import { parseArgs } from 'node:util';
import { writeFileSync, mkdirSync, existsSync, readFileSync, cpSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import YAML from 'yaml';
import { loadScenarioFile, loadScenarioText, ScenarioError, parseText, validateScenario } from './scenario/load.js';
import { runScenario, RunError } from './engine/run.js';
import { TargetError } from './net/target.js';
import { summariseBatch, fmtRate } from './engine/stats.js';
import { Store } from './record/store.js';
import { buildReport, serveRuns } from './viewer/report.js';
import { reduceScenario, requestCount } from './reduce/reduce.js';
import { exportBundle } from './reduce/export.js';
import { createShop } from './fixtures/shop.js';
import { randomSeed } from './engine/rng.js';
import { VERSION } from './version.js';

const useColour = !process.env.NO_COLOR && (process.stdout.isTTY || !!process.env.FORCE_COLOR);
const c = (/** @type {string} */ code) => (/** @type {any} */ s) => (useColour ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c('1'); const dim = c('2'); const red = c('31'); const green = c('32'); const yellow = c('33'); const cyan = c('36');
const verdictColour = (/** @type {string} */ v) => (v === 'pass' ? green(v) : v === 'fail' ? red(v) : yellow(v));

const HELP = `Racedrill ${VERSION} — concurrency testing for HTTP/JSON APIs

Usage: racedrill <command> [options]

Commands
  validate <scenario...>        Check scenario files against the schema and references
  run <scenario>                Run a scenario (use --repeat N to measure reproduction frequency)
  reproduce <run>               Re-run a recorded run's scenario and seed N times
  reduce <run>                  Shrink a failing run to a minimal scenario that still fails
  export <run> --out <dir>      Write a reproduction bundle (scenario, script, evidence, timeline)
  report <run|batch>            Write the interactive HTML timeline (-o file.html)
  view                          Browse recorded runs in a local web viewer (127.0.0.1 only)
  runs                          List recorded runs, newest first
  fixture                       Start the sample shop service (--mode flawed|fixed)
  demo                          Run the full demonstration against the flawed and fixed fixture
  init [file]                   Write a starter scenario
  schema                        Print the scenario JSON Schema

<run> is a run id, an id prefix, "latest", "latest-fail" or a path to a run JSON file.

Common options
  --seed <n>                    Seed for the client-side schedule (default: scenario seed or random)
  --repeat <n>                  Run n times with seeds seed, seed+1, ...
  --base-url <url>              Override target.baseUrl (safety checks still apply)
  --allow-remote <host>         Permit a non-private target host (also needs target.allowRemote: true)
  --dir <path>                  Where runs are stored (default .racedrill)
  --report <file>               Also write an HTML timeline after run/reproduce
  --json                        Machine-readable output
  -q, --quiet                   Less output
  -h, --help                    Show help;  -v, --version  show version

Exit codes: 0 all invariants held · 1 an invariant was violated · 2 usage or scenario error · 3 run error or cancelled
Docs: https://github.com/velutinous/racedrill`;

/** @param {string[]} argv @returns {Promise<number>} */
export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') { console.log(HELP); return 0; }
  if (cmd === '-v' || cmd === '--version' || cmd === 'version') { console.log(VERSION); return 0; }
  const commands = /** @type {Record<string, (a: string[]) => Promise<number>>} */ ({
    validate: cmdValidate, run: cmdRun, reproduce: cmdReproduce, reduce: cmdReduce, export: cmdExport,
    report: cmdReport, view: cmdView, runs: cmdRuns, fixture: cmdFixture, demo: cmdDemo, init: cmdInit, schema: cmdSchema,
  });
  const fn = commands[cmd];
  if (!fn) { console.error(`racedrill: unknown command '${cmd}'. Run racedrill --help.`); return 2; }
  try {
    return await fn(rest);
  } catch (e) {
    return reportError(e);
  }
}

/** @param {any} e */
function reportError(e) {
  if (e instanceof ScenarioError) { console.error(red('scenario error: ') + e.format()); return 2; }
  if (e instanceof TargetError) { console.error(red('target refused: ') + e.message); return 2; }
  if (e instanceof RunError) { console.error(red('run error: ') + e.message); return 3; }
  if (e?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || e?.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' || e?.code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') { console.error(`racedrill: ${e.message}`); return 2; }
  if (e?.usage) { console.error(`racedrill: ${e.message}`); return 2; }
  console.error(red('error: ') + (e?.stack ?? e));
  return 3;
}

/** parseArgs with loosely typed results. @param {any} o @returns {{positionals: string[], values: any}} */
const pa = (o) => /** @type {any} */ (parseArgs(o));

/** @param {string} m */
const usage = (m) => Object.assign(new Error(m), { usage: true });

const COMMON = /** @type {const} */ ({
  seed: { type: 'string' }, repeat: { type: 'string' }, 'base-url': { type: 'string' }, 'allow-remote': { type: 'string', multiple: true },
  dir: { type: 'string' }, report: { type: 'string' }, json: { type: 'boolean' }, quiet: { type: 'boolean', short: 'q' },
});

/** @param {string|undefined} v @param {string} name @param {number} min @param {number} max */
function intOpt(v, name, min, max) {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v)) throw usage(`--${name} must be a whole number`);
  const n = Number(v);
  if (n < min || n > max) throw usage(`--${name} must be between ${min} and ${max}`);
  return n;
}

/** Install a SIGINT handler that cancels runs cleanly. */
function cancellation() {
  const ac = new AbortController();
  let count = 0;
  const handler = () => {
    count++;
    if (count === 1) { process.stderr.write(yellow('\ncancelling: closing connections and saving what was recorded (Ctrl-C again to force)\n')); ac.abort(); }
    else process.exit(130);
  };
  process.on('SIGINT', handler);
  return { signal: ac.signal, dispose: () => process.off('SIGINT', handler) };
}

async function cmdValidate(/** @type {string[]} */ args) {
  const { positionals, values } = pa({ args, allowPositionals: true, options: { json: { type: 'boolean' } } });
  if (!positionals.length) throw usage('validate needs at least one scenario file');
  let bad = 0;
  for (const f of positionals) {
    try {
      const { scenario } = loadScenarioFile(f);
      const n = scenario.race.actors.reduce((/** @type {number} */ a, /** @type {any} */ x) => a + x.count, 0);
      if (!values.json) console.log(`${green('ok')}  ${f}  ${dim(`${scenario.name}: ${scenario.race.actors.length} actor(s), ${n} instance(s), ${scenario.invariants.length} invariant(s)`)}`);
    } catch (e) {
      bad++;
      if (e instanceof ScenarioError) console.error(`${red('bad')} ${e.format()}`); else throw e;
    }
  }
  if (values.json) console.log(JSON.stringify({ files: positionals.length, invalid: bad }));
  return bad ? 2 : 0;
}

/**
 * @param {any} scenario @param {any} raw
 * @param {{text: string, hash: string, file: string}} src
 * @param {any} values parsed options
 */
async function runMany(scenario, raw, src, values) {
  const store = new Store(values.dir);
  const repeat = intOpt(values.repeat, 'repeat', 1, 1000) ?? 1;
  const baseSeed = intOpt(values.seed, 'seed', 0, 4294967295) ?? scenario.race.schedule.seed ?? randomSeed();
  const { signal, dispose } = cancellation();
  const runs = [];
  const quiet = values.quiet || values.json;
  try {
    for (let i = 0; i < repeat; i++) {
      if (signal.aborted) break;
      const seed = (baseSeed + i) >>> 0;
      const run = await runScenario(scenario, {
        seed, allowRemote: values['allow-remote'], signal, scenarioFile: src.file, scenarioText: src.text, scenarioHash: src.hash,
      });
      store.saveRun(run);
      runs.push(run);
      if (!quiet) printRun(run, repeat > 1 ? i : null, repeat);
    }
  } finally { dispose(); }
  let batch = null;
  if (runs.length > 1) {
    batch = { kind: 'batch', id: `batch-${runs[0].id}`, scenario: scenario.name, baseSeed, runIds: runs.map((r) => r.id), summary: summariseBatch(runs), createdAt: new Date().toISOString() };
    store.saveBatch(batch);
    if (!quiet) printBatch(batch);
  }
  if (values.report) {
    writeFileSync(values.report, buildReport({ runs, batch: batch?.summary }));
    if (!quiet) console.log(`timeline written to ${cyan(values.report)}`);
  }
  if (values.json) console.log(JSON.stringify(runs.length === 1 ? summaryJson(runs[0]) : { batch: batch?.summary, runs: runs.map(summaryJson) }, null, 1));
  else if (!values.quiet && runs.length) console.log(dim(`recorded in ${store.dir}  ·  racedrill report ${runs.length > 1 ? batch?.id : runs[0].id} -o timeline.html`));
  if (runs.some((r) => r.status !== 'completed')) return runs.some((r) => r.verdict === 'fail') ? 1 : 3;
  return runs.some((r) => r.verdict === 'fail' || r.verdict === 'error') ? 1 : 0;
}

/** @param {any} run */
function summaryJson(run) {
  return { id: run.id, seed: run.seed, status: run.status, verdict: run.verdict, error: run.error, durationMs: run.durationMs, counts: run.counts,
    invariants: run.invariants.map((/** @type {any} */ i) => ({ id: i.id, status: i.status, ...(i.error ? { error: i.error } : {}) })),
    barriers: run.barriers.map((/** @type {any} */ b) => ({ id: b.id, releaseSpreadMs: b.releaseSpreadMs })) };
}

/** @param {any} run @param {number|null} idx @param {number} total */
function printRun(run, idx, total) {
  const prefix = idx === null ? '' : dim(`[${String(idx + 1).padStart(String(total).length)}/${total}] `);
  const spread = run.barriers.filter((/** @type {any} */ b) => b.releaseSpreadMs !== null).map((/** @type {any} */ b) => b.releaseSpreadMs);
  const spreadTxt = spread.length ? ` · release spread ≤${Math.max(...spread).toFixed(3)} ms` : '';
  console.log(`${prefix}${bold(run.scenario.name)} seed ${run.seed} · ${run.counts.requests} requests · ${run.durationMs.toFixed(0)} ms${spreadTxt} · ${verdictColour(run.verdict)}${run.error ? ` (${run.error})` : ''}`);
  if (idx !== null && total > 1 && run.verdict === 'pass') return;
  for (const inv of run.invariants) {
    const mark = inv.status === 'pass' ? green('✓') : inv.status === 'fail' ? red('✗') : yellow('!');
    console.log(`  ${mark} ${inv.id}${inv.description ? dim(` — ${inv.description}`) : ''}`);
    if (inv.status === 'fail' && idx === null) {
      for (const p of (inv.parts ?? []).slice(0, 6)) console.log(dim(`      ${p.text.length > 70 ? `${p.text.slice(0, 69)}…` : p.text}  =  ${JSON.stringify(p.value)?.slice(0, 120)}`));
      if (inv.witnesses?.length) console.log(dim(`      involved requests: ${inv.witnesses.slice(0, 12).join(', ')}${inv.witnesses.length > 12 ? ' …' : ''}`));
    }
    if (inv.status === 'error') console.log(yellow(`      ${inv.error}`));
  }
}

/** @param {any} batch */
function printBatch(batch) {
  const s = batch.summary;
  console.log('');
  console.log(bold(`Reproduction frequency over ${s.completed} completed run(s)`) + (s.cancelled || s.errored ? dim(` (${s.cancelled} cancelled, ${s.errored} errored)`) : ''));
  for (const i of s.invariants) {
    const col = i.fails ? red : green;
    console.log(`  ${col(`${String(i.fails).padStart(3)}/${i.runs}`)}  ${i.id.padEnd(32)} ${dim(fmtRate(i))}${i.errors ? yellow(` · ${i.errors} evaluation errors`) : ''}`);
  }
  console.log(dim('  Rates describe this service on this machine. A seed fixes client scheduling, not server execution.'));
}

/** @param {any} values @param {any} raw */
function applyBaseUrl(values, raw) {
  if (values['base-url']) raw.target.baseUrl = values['base-url'];
  return raw;
}

async function cmdRun(/** @type {string[]} */ args) {
  const { positionals, values } = pa({ args, allowPositionals: true, options: COMMON });
  if (positionals.length !== 1) throw usage('run needs exactly one scenario file');
  const file = positionals[0];
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { throw new ScenarioError(`cannot read scenario ${file}: ${/** @type {any} */ (e).code}`); }
  const { data, locate } = parseText(text, file);
  applyBaseUrl(values, data);
  const scenario = validateScenario(data, { file, locate });
  const { hash } = loadScenarioText(text, file);
  return runMany(scenario, data, { text: values['base-url'] ? YAML.stringify(data) : text, hash, file }, values);
}

/** @param {any} run @param {string|undefined} baseUrl */
function scenarioFromRun(run, baseUrl) {
  if (!run.scenario?.text) throw usage(`run ${run.id} does not include its scenario text`);
  const { data } = parseText(run.scenario.text, run.scenario.file ?? 'recorded scenario');
  if (baseUrl) data.target.baseUrl = baseUrl;
  return { raw: data, scenario: validateScenario(structuredClone(data), { file: run.scenario.file ?? 'recorded scenario' }) };
}

async function cmdReproduce(/** @type {string[]} */ args) {
  const { positionals, values } = pa({ args, allowPositionals: true, options: COMMON });
  if (positionals.length !== 1) throw usage('reproduce needs one run id');
  const store = new Store(values.dir);
  const run = store.loadRun(positionals[0]);
  const { raw, scenario } = scenarioFromRun(run, values['base-url']);
  values.seed = values.seed ?? String(run.seed);
  values.repeat = values.repeat ?? '20';
  if (!values.quiet && !values.json) console.log(dim(`reproducing ${run.id} (${run.verdict}) with seed ${values.seed}, ${values.repeat} runs; each repetition uses the same seed`));
  // Same seed for every repetition: measures how stable the recorded schedule is.
  const repeat = intOpt(values.repeat, 'repeat', 1, 1000) ?? 20;
  const { signal, dispose } = cancellation();
  const runs = [];
  try {
    for (let i = 0; i < repeat && !signal.aborted; i++) {
      const r = await runScenario(scenario, { seed: Number(values.seed), allowRemote: values['allow-remote'], signal, scenarioFile: run.scenario.file, scenarioText: run.scenario.text, scenarioHash: run.scenario.hash });
      store.saveRun(r); runs.push(r);
      if (!values.quiet && !values.json) printRun(r, i, repeat);
    }
  } finally { dispose(); }
  const batch = { kind: 'batch', id: `batch-${runs[0]?.id ?? 'empty'}`, scenario: scenario.name, reproduces: run.id, baseSeed: Number(values.seed), sameSeed: true, runIds: runs.map((r) => r.id), summary: summariseBatch(runs), createdAt: new Date().toISOString() };
  store.saveBatch(batch);
  if (values.json) console.log(JSON.stringify(batch.summary, null, 1)); else printBatch(batch);
  if (values.report) writeFileSync(values.report, buildReport({ runs, batch: batch.summary }));
  void raw;
  return runs.some((r) => r.verdict === 'fail') ? 1 : runs.every((r) => r.status === 'completed') ? 0 : 3;
}

async function cmdReduce(/** @type {string[]} */ args) {
  const { positionals, values } = pa(({ args, allowPositionals: true, options: {
    ...COMMON, invariant: { type: 'string' }, trials: { type: 'string' }, budget: { type: 'string' }, out: { type: 'string', short: 'o' }, confirm: { type: 'string' },
  } }));
  if (positionals.length !== 1) throw usage('reduce needs one run id (a failing run)');
  const store = new Store(values.dir);
  const run = store.loadRun(positionals[0]);
  const failed = run.invariants.filter((/** @type {any} */ i) => i.status === 'fail').map((/** @type {any} */ i) => i.id);
  const invariant = values.invariant ?? failed[0];
  if (!invariant) throw usage(`run ${run.id} has no violated invariant to reduce`);
  const { raw } = scenarioFromRun(run, values['base-url']);
  const trials = intOpt(values.trials, 'trials', 1, 50) ?? 5;
  const budget = intOpt(values.budget, 'budget', 1, 5000) ?? 200;
  const confirm = intOpt(values.confirm, 'confirm', 0, 1000) ?? 20;
  const { signal, dispose } = cancellation();
  const quiet = values.quiet || values.json;
  if (!quiet) console.log(`reducing ${bold(run.scenario.name)} for invariant ${bold(invariant)} (seed ${run.seed}, ${trials} trial(s) per candidate, budget ${budget} runs)`);
  let res;
  try {
    res = await reduceScenario(raw, { seed: run.seed, invariant, trials, budget, signal, runOptions: { allowRemote: values['allow-remote'] }, log: quiet ? undefined : (m) => console.log(dim(`  ${m}`)) });
  } finally { dispose(); }
  if (!res.reproduced) { console.error(yellow(res.message)); return 3; }
  const before = requestCount(raw); const after = requestCount(res.scenario);
  // Confirm: how often does the reduced scenario fail with the same seed?
  const reducedSc = validateScenario(structuredClone(res.scenario));
  const conf = [];
  for (let i = 0; i < confirm; i++) conf.push(await runScenario(reducedSc, { seed: run.seed, allowRemote: values['allow-remote'] }));
  const summary = conf.length ? summariseBatch(conf).invariants.find((i) => i.id === invariant) : null;
  const freq = summary ? `${summary.fails}/${summary.runs} runs, ${fmtRate(summary)}` : 'not measured (--confirm 0)';
  const header = [
    `Reduced by racedrill reduce: ${before} → ${after} requests (${res.runsUsed} runs, ${res.message}).`,
    `Target invariant: ${invariant}. With seed ${run.seed} the reduced scenario failed in ${freq}.`,
  ];
  const out = values.out ?? `${run.scenario.name}.min.yaml`;
  const pinned = structuredClone(res.scenario);
  pinned.race.schedule = { ...(pinned.race.schedule ?? {}), seed: run.seed };
  writeFileSync(out, header.map((l) => `# ${l}`).join('\n') + '\n' + YAML.stringify(pinned, { lineWidth: 0 }));
  if (values.json) console.log(JSON.stringify({ invariant, requestsBefore: before, requestsAfter: after, runsUsed: res.runsUsed, edits: res.history, confirm: summary, out }, null, 1));
  else {
    console.log('');
    console.log(`${green('reduced')} ${before} → ${after} requests in ${res.runsUsed} runs; kept edits:`);
    for (const h of res.history.filter((x) => x.kept)) console.log(`  - ${h.edit}`);
    console.log(`confirmation with seed ${run.seed}: violated in ${freq}`);
    console.log(`minimal scenario written to ${cyan(out)}`);
  }
  if (conf.length) {
    const failing = conf.find((r) => r.invariants.some((/** @type {any} */ i) => i.id === invariant && i.status === 'fail'));
    if (failing) store.saveRun(failing);
  }
  return 0;
}

async function cmdExport(/** @type {string[]} */ args) {
  const { positionals, values } = pa(({ args, allowPositionals: true, options: { dir: { type: 'string' }, out: { type: 'string', short: 'o' }, scenario: { type: 'string' } } }));
  if (positionals.length !== 1 || !values.out) throw usage('usage: racedrill export <run> --out <dir> [--scenario reduced.yaml]');
  const store = new Store(values.dir);
  const run = store.loadRun(positionals[0]);
  let raw;
  if (values.scenario) raw = parseText(readFileSync(values.scenario, 'utf8'), values.scenario).data;
  else raw = scenarioFromRun(run, undefined).raw;
  const res = exportBundle({ run, raw, dir: values.out });
  console.log(`reproduction bundle written to ${cyan(res.dir)}: ${res.files.join(', ')}`);
  return 0;
}

async function cmdReport(/** @type {string[]} */ args) {
  const { positionals, values } = pa({ args, allowPositionals: true, options: { dir: { type: 'string' }, out: { type: 'string', short: 'o' } } });
  if (positionals.length !== 1) throw usage('report needs a run id or batch id');
  const store = new Store(values.dir);
  const ref = positionals[0];
  let data;
  if (ref.startsWith('batch-')) {
    const f = join(store.path('batches'), `${ref}.json`);
    if (!existsSync(f)) throw usage(`no batch ${ref}`);
    const batch = JSON.parse(readFileSync(f, 'utf8'));
    data = { runs: batch.runIds.map((/** @type {string} */ id) => store.loadRun(id)), batch: batch.summary };
  } else data = { runs: [store.loadRun(ref)] };
  const out = values.out ?? 'racedrill-report.html';
  writeFileSync(out, buildReport(data));
  console.log(`timeline written to ${cyan(out)} (${data.runs.length} run${data.runs.length === 1 ? '' : 's'}); open it in a browser`);
  return 0;
}

async function cmdView(/** @type {string[]} */ args) {
  const { values } = pa({ args, options: { dir: { type: 'string' }, port: { type: 'string' } } });
  const store = new Store(values.dir);
  const { url } = /** @type {any} */ (await serveRuns(store, { port: intOpt(values.port, 'port', 0, 65535) }));
  console.log(`Racedrill viewer for ${store.dir}\n  ${cyan(url)}\nPress Ctrl-C to stop.`);
  await new Promise((r) => process.once('SIGINT', r));
  return 0;
}

async function cmdRuns(/** @type {string[]} */ args) {
  const { values } = pa({ args, options: { dir: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' } } });
  const list = new Store(values.dir).listRuns(intOpt(values.limit, 'limit', 1, 10000) ?? 20);
  if (values.json) { console.log(JSON.stringify(list, null, 1)); return 0; }
  if (!list.length) { console.log('no runs recorded yet'); return 0; }
  for (const r of list) console.log(`${r.id}  ${verdictColour(r.verdict).padEnd(useColour ? 13 : 4)}  ${r.scenario}${r.failed.length ? red(`  ✗ ${r.failed.join(', ')}`) : ''}`);
  return 0;
}

async function cmdFixture(/** @type {string[]} */ args) {
  const { values } = pa({ args, options: { mode: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, latency: { type: 'string' } } });
  const mode = values.mode ?? 'flawed';
  if (mode !== 'flawed' && mode !== 'fixed') throw usage('--mode must be flawed or fixed');
  const host = values.host ?? '127.0.0.1';
  const shop = createShop({ mode, host, port: intOpt(values.port, 'port', 0, 65535) ?? 4310, latencyMs: intOpt(values.latency, 'latency', 0, 1000) });
  const url = await shop.listen();
  console.log(`Racedrill shop fixture (${mode}) listening on ${cyan(url)}`);
  console.log(dim('Endpoints: /payments /orders /charges /counters/:id /items/:sku /seats/:id /profiles/:id /__reset /__events. Ctrl-C to stop.'));
  await new Promise((r) => process.once('SIGINT', r));
  await shop.close();
  return 0;
}

const EXAMPLES = ['idempotency', 'lost-update', 'retry-timeout', 'reservations', 'inventory', 'read-after-write'];

async function cmdDemo(/** @type {string[]} */ args) {
  const { values } = pa({ args, options: { out: { type: 'string' }, repeat: { type: 'string' }, seed: { type: 'string' }, quick: { type: 'boolean' } } });
  const out = resolve(values.out ?? 'racedrill-demo');
  const repeat = intOpt(values.repeat, 'repeat', 1, 200) ?? (values.quick ? 5 : 10);
  const seed = intOpt(values.seed, 'seed', 0, 4294967295) ?? 1;
  mkdirSync(out, { recursive: true });
  const store = new Store(join(out, '.racedrill'));
  const exDir = new URL('../examples/', import.meta.url);
  const results = /** @type {any[]} */ ([]);
  console.log(bold('Racedrill demonstration') + dim(` — results in ${out}`));
  console.log(dim('Starts the sample shop service on 127.0.0.1 twice: with deliberate concurrency bugs, then fixed.\n'));
  for (const mode of /** @type {const} */ (['flawed', 'fixed'])) {
    const shop = createShop({ mode });
    const url = await shop.listen();
    console.log(bold(`${mode.toUpperCase()} service`) + dim(` at ${url}`));
    try {
      for (const name of EXAMPLES) {
        const text = readFileSync(new URL(`${name}.yaml`, exDir), 'utf8');
        const { data } = parseText(text, `${name}.yaml`);
        data.target.baseUrl = url;
        const sc = validateScenario(structuredClone(data), { file: `${name}.yaml` });
        const runs = [];
        for (let i = 0; i < repeat; i++) {
          const r = await runScenario(sc, { seed: seed + i, scenarioFile: `examples/${name}.yaml`, scenarioText: YAML.stringify(data), scenarioHash: name });
          store.saveRun(r); runs.push(r);
        }
        const s = summariseBatch(runs);
        const batch = { kind: 'batch', id: `batch-${mode}-${name}`, scenario: sc.name, baseSeed: seed, runIds: runs.map((r) => r.id), summary: s, createdAt: new Date().toISOString() };
        store.saveBatch(batch);
        writeFileSync(join(out, `${mode}-${name}.html`), buildReport({ runs, batch: s }));
        const bad = s.invariants.filter((i) => i.fails > 0);
        const line = bad.length ? red(`violated in ${s.violatingRuns}/${s.completed} runs`) + dim(` (${bad.map((i) => `${i.id} ${i.fails}/${i.runs}`).join(', ')})`) : green(`held in ${s.completed}/${s.completed} runs`);
        console.log(`  ${name.padEnd(18)} ${line}`);
        results.push({ mode, name, summary: s, firstFail: runs.find((r) => r.verdict === 'fail')?.id ?? null, data });
      }
      // Reduce and export one failure from the flawed service.
      if (mode === 'flawed') {
        const target = results.find((r) => r.mode === 'flawed' && r.name === 'idempotency' && r.firstFail);
        if (target) {
          const run = store.loadRun(target.firstFail);
          const inv = run.invariants.find((/** @type {any} */ i) => i.status === 'fail').id;
          console.log(dim(`\n  reducing ${run.scenario.name} (${inv}) ...`));
          const red2 = await reduceScenario(target.data, { seed: run.seed, invariant: inv, trials: 5, budget: values.quick ? 40 : 80 });
          if (red2.reproduced) {
            const reducedSc = validateScenario(structuredClone(red2.scenario));
            const conf = [];
            for (let i = 0; i < repeat; i++) conf.push(await runScenario(reducedSc, { seed: run.seed }));
            const cs = summariseBatch(conf).invariants[0];
            const header = [`Reduced from ${requestCount(target.data)} to ${requestCount(red2.scenario)} requests; with seed ${run.seed} it failed in ${cs.fails}/${cs.runs} runs.`];
            const bundle = exportBundle({ run, raw: red2.scenario, dir: join(out, 'repro-idempotency'), header, frequency: `${cs.fails}/${cs.runs} runs (${fmtRate(cs)})` });
            console.log(`  reduced ${requestCount(target.data)} → ${requestCount(red2.scenario)} requests; minimal scenario failed in ${cs.fails}/${cs.runs} runs with seed ${run.seed}`);
            console.log(`  reproduction bundle: ${cyan(bundle.dir)}`);
          } else console.log(yellow(`  ${red2.message}`));
        }
        console.log('');
      }
    } finally { await shop.close(); }
  }
  const flawedBad = results.filter((r) => r.mode === 'flawed' && r.summary.violatingRuns > 0).length;
  const fixedBad = results.filter((r) => r.mode === 'fixed' && r.summary.violatingRuns > 0).length;
  writeFileSync(join(out, 'summary.json'), JSON.stringify({ racedrill: VERSION, repeat, seed, results: results.map(({ data, ...r }) => r) }, null, 1));
  console.log(bold('\nSummary'));
  console.log(`  flawed service: ${flawedBad}/${EXAMPLES.length} scenarios found a violation`);
  console.log(`  fixed service:  ${fixedBad === 0 ? green(`0/${EXAMPLES.length} scenarios found a violation`) : red(`${fixedBad}/${EXAMPLES.length} scenarios found a violation`)}`);
  console.log(dim(`  timelines: ${out}/<mode>-<scenario>.html · runs: racedrill runs --dir ${join(out, '.racedrill')}`));
  return fixedBad === 0 ? 0 : 1;
}

async function cmdInit(/** @type {string[]} */ args) {
  const { positionals, values } = pa({ args, allowPositionals: true, options: { force: { type: 'boolean' } } });
  const file = positionals[0] ?? 'racedrill.yaml';
  if (existsSync(file) && !values.force) throw usage(`${file} exists; use --force to overwrite`);
  cpSync(new URL('../examples/idempotency.yaml', import.meta.url), file);
  console.log(`wrote ${cyan(file)} (an idempotency-key scenario). Edit target.baseUrl, then: racedrill validate ${file} && racedrill run ${file}`);
  return 0;
}

async function cmdSchema() {
  console.log(readFileSync(new URL('./scenario/scenario.schema.json', import.meta.url), 'utf8').trimEnd());
  return 0;
}

export { dirname };
