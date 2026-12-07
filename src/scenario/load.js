// Load a scenario from YAML or JSON, validate it, report errors with
// file:line:column, and apply defaults.

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { checkSchema, checkSemantics } from './validate.js';

export const DEFAULT_LIMITS = Object.freeze({
  concurrency: 32,
  maxRequests: 500,
  requestTimeoutMs: 5000,
  barrierTimeoutMs: 5000,
  deadlineMs: 60000,
  maxBodyBytes: 1048576,
});

export class ScenarioError extends Error {
  /** @param {string} message @param {{file?: string, issues?: {path:(string|number)[], message:string, line?: number, col?: number}[]}} [info] */
  constructor(message, info = {}) {
    super(message);
    this.name = 'ScenarioError';
    this.file = info.file;
    this.issues = info.issues ?? [];
  }
  format() {
    if (!this.issues.length) return this.message;
    const lines = this.issues.map((i) => {
      const loc = i.line ? `${this.file ?? 'scenario'}:${i.line}:${i.col}` : (this.file ?? 'scenario');
      return `  ${loc}  ${formatPath(i.path) || '(root)'} ${i.message}`;
    });
    return `${this.message}\n${lines.join('\n')}`;
  }
}

/** @param {(string|number)[]} path */
export function formatPath(path) {
  return path.map((p, i) => (typeof p === 'number' ? `[${p}]` : i === 0 ? p : `.${p}`)).join('');
}

/**
 * Parse text into a plain object, remembering where each path lives.
 * @param {string} text @param {string} [file]
 */
export function parseText(text, file = 'scenario.yaml') {
  const lc = new YAML.LineCounter();
  const doc = YAML.parseDocument(text, { lineCounter: lc, prettyErrors: false, uniqueKeys: true });
  if (doc.errors.length) {
    throw new ScenarioError(`${file}: not valid YAML/JSON`, {
      file,
      issues: doc.errors.slice(0, 5).map((e) => { const p = lc.linePos(e.pos[0]); return { path: [], message: e.message.split('\n')[0], line: p.line, col: p.col }; }),
    });
  }
  const data = doc.toJS({ maxAliasCount: 100 });
  /** @param {(string|number)[]} path */
  const locate = (path) => {
    for (let n = path.length; n >= 0; n--) {
      const node = /** @type {any} */ (doc.getIn(path.slice(0, n), true));
      const range = node?.range ?? (n === 0 ? doc.contents?.range : null);
      if (range) { const p = lc.linePos(range[0]); return { line: p.line, col: p.col }; }
      // keys: find the pair for the last segment
    }
    return {};
  };
  return { data, locate };
}

/**
 * Validate and normalise.
 * @param {any} data @param {{file?: string, locate?: (p:(string|number)[]) => {line?:number,col?:number}}} [opts]
 */
export function validateScenario(data, opts = {}) {
  const file = opts.file ?? 'scenario';
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new ScenarioError(`${file}: the scenario must be a mapping/object`, { file });
  let issues = checkSchema(data);
  if (!issues.length) issues = checkSemantics(data);
  if (issues.length) {
    const located = issues.slice(0, 25).map((i) => ({ ...i, ...(opts.locate ? opts.locate(i.path) : {}) }));
    throw new ScenarioError(`${file}: ${issues.length} problem${issues.length === 1 ? '' : 's'} found`, { file, issues: located });
  }
  return normalise(data);
}

/** @param {any} raw */
export function normalise(raw) {
  const sc = structuredClone(raw);
  sc.limits = { ...DEFAULT_LIMITS, ...(sc.limits ?? {}) };
  sc.vars = sc.vars ?? {};
  sc.secrets = sc.secrets ?? [];
  sc.setup = sc.setup ?? [];
  sc.after = sc.after ?? [];
  sc.target.headers = sc.target.headers ?? {};
  sc.target.requestIdHeader = sc.target.requestIdHeader ?? 'x-racedrill-request';
  sc.target.redactHeaders = sc.target.redactHeaders ?? [];
  sc.race.barrier = sc.race.barrier ?? 'last-byte';
  sc.race.schedule = { strategy: 'simultaneous', jitterMs: 0, staggerMs: 0, ...(sc.race.schedule ?? {}) };
  for (const a of sc.race.actors) a.count = a.count ?? 1;
  return sc;
}

/** @param {string} file */
export function loadScenarioFile(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    throw new ScenarioError(`cannot read scenario ${file}: ${/** @type {NodeJS.ErrnoException} */ (e).code ?? /** @type {Error} */ (e).message}`);
  }
  return loadScenarioText(text, file);
}

/** @param {string} text @param {string} [file] */
export function loadScenarioText(text, file = 'scenario.yaml') {
  const { data, locate } = parseText(text, file);
  const scenario = validateScenario(data, { file, locate });
  return { scenario, raw: data, text, hash: createHash('sha256').update(text).digest('hex').slice(0, 16) };
}

/** Count requests a scenario will send at minimum and at most (with retries). @param {any} sc */
export function requestBudget(sc) {
  let min = sc.setup.length + sc.after.length + (sc.events ? 1 : 0);
  let max = min;
  for (const a of sc.race.actors) for (const s of a.steps) { min += a.count; max += a.count * (s.retry?.attempts ?? 1); }
  return { min, max };
}
