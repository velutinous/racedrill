// Evaluator for the Racedrill expression language.
//
// Evaluation is pure: functions only see the values passed in. Property access
// is limited to own, enumerable data properties of plain objects and arrays, so
// expressions cannot reach prototypes or functions.
//
// For explanations the evaluator can record a trace of every sub-expression's
// value, and collects "witnesses": recorded requests (objects with a string
// `id`) that satisfied a predicate in count/filter/any, or failed one in all.

import { parse, ExprError } from './parse.js';

const MAX_STEPS = 2_000_000;

/**
 * @typedef {{
 *   trace?: {s:number,e:number,v:any}[] | null,
 *   witnesses?: Set<string> | null,
 *   rng?: (() => number) | null,
 *   steps?: number,
 * }} EvalOptions
 */

/** @param {any} v */
const isRecordLike = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && typeof v.id === 'string';

/** @param {any} v */
export function typeName(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'list';
  if (typeof v === 'function') return 'function';
  return typeof v === 'object' ? 'object' : typeof v;
}

/** @param {any} v */
const truthy = (v) => !(v === false || v === null || v === undefined || v === 0 || v === '' || Number.isNaN(v));

/** @param {any} v @param {string} fn */
function needList(v, fn) {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v)) throw new ExprError(`${fn}() expects a list, got ${typeName(v)}`);
  return v;
}

/** @param {any} a @param {any} b @returns {boolean} */
function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (typeof a === 'object') {
    const ka = Object.keys(a); const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

/** stable key for distinct() @param {any} v */
function keyOf(v) { return JSON.stringify(v === undefined ? null : v); }

/** @param {any} a @param {any} b @param {string} op */
function compare(a, b, op) {
  if (a === null || a === undefined || b === null || b === undefined) return false; // comparisons with null are false
  if (typeof a !== typeof b || (typeof a !== 'number' && typeof a !== 'string')) {
    throw new ExprError(`cannot compare ${typeName(a)} ${op} ${typeName(b)}`);
  }
  switch (op) {
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    default: return a >= b;
  }
}

/** @param {any} v */
function num(v, what = 'value') {
  if (typeof v !== 'number' || Number.isNaN(v)) throw new ExprError(`expected a number for ${what}, got ${typeName(v)}`);
  return v;
}

/**
 * Built-in functions. Each receives already-evaluated args, except that
 * lambda args arrive as callables. `ctx` carries witness collection.
 * @type {Record<string, (ctx: Ctx, ...args: any[]) => any>}
 */
const FUNCS = {
  len: (_c, x) => (x === null || x === undefined ? 0 : Array.isArray(x) || typeof x === 'string' ? x.length : typeof x === 'object' ? Object.keys(x).length : 0),
  count: (c, list, pred) => {
    const l = needList(list, 'count');
    if (!pred) return l.length;
    let n = 0;
    for (const x of l) if (truthy(pred(x))) { n++; c.witness(x); }
    return n;
  },
  filter: (c, list, pred) => needList(list, 'filter').filter((x) => { const ok = truthy(pred(x)); if (ok) c.witness(x); return ok; }),
  map: (_c, list, fn) => needList(list, 'map').map((x) => fn(x)),
  any: (c, list, pred) => needList(list, 'any').some((x) => { const ok = truthy(pred ? pred(x) : x); if (ok) c.witness(x); return ok; }),
  all: (c, list, pred) => {
    let ok = true;
    for (const x of needList(list, 'all')) if (!truthy(pred ? pred(x) : x)) { ok = false; c.witness(x); }
    return ok;
  },
  none: (c, list, pred) => !FUNCS.any(c, list, pred),
  sum: (_c, list, fn) => needList(list, 'sum').reduce((a, x) => a + num(fn ? fn(x) : x, 'sum()'), 0),
  min: (_c, list, fn) => { const v = needList(list, 'min').map((x) => (fn ? fn(x) : x)).filter((x) => x !== null && x !== undefined); return v.length ? v.reduce((a, b) => (compare(b, a, '<') ? b : a)) : null; },
  max: (_c, list, fn) => { const v = needList(list, 'max').map((x) => (fn ? fn(x) : x)).filter((x) => x !== null && x !== undefined); return v.length ? v.reduce((a, b) => (compare(b, a, '>') ? b : a)) : null; },
  distinct: (_c, list, fn) => {
    const seen = new Map();
    for (const x of needList(list, 'distinct')) { const v = fn ? fn(x) : x; const k = keyOf(v); if (!seen.has(k)) seen.set(k, v); }
    return [...seen.values()];
  },
  first: (_c, list) => needList(list, 'first')[0] ?? null,
  last: (_c, list) => { const l = needList(list, 'last'); return l.length ? l[l.length - 1] : null; },
  sort: (_c, list, fn) => [...needList(list, 'sort')].sort((a, b) => { const x = fn ? fn(a) : a; const y = fn ? fn(b) : b; return compare(x, y, '<') ? -1 : compare(y, x, '<') ? 1 : 0; }),
  flatten: (_c, list) => needList(list, 'flatten').flatMap((x) => (Array.isArray(x) ? x : [x])),
  keys: (_c, o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o) : []),
  values: (_c, o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.values(o) : []),
  contains: (_c, hay, needle) => (typeof hay === 'string' ? hay.includes(String(needle)) : needList(hay, 'contains').some((x) => deepEqual(x, needle))),
  default: (_c, v, d) => (v === null || v === undefined ? d : v),
  int: (_c, v) => { const n = typeof v === 'string' ? Number.parseInt(v, 10) : Math.trunc(num(v)); return Number.isNaN(n) ? null : n; },
  number: (_c, v) => { const n = Number(v); return Number.isNaN(n) ? null : n; },
  str: (_c, v) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)),
  concat: (_c, ...xs) => xs.map((v) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))).join(''),
  abs: (_c, v) => Math.abs(num(v)),
  type: (_c, v) => typeName(v),
  ok: (_c, r) => !!(r && typeof r.status === 'number' && r.status >= 200 && r.status < 300),
  // Requests in `list` that completed (response fully received) before `rec` was released.
  before: (c, list, rec) => {
    const t = rec && typeof rec.sentAt === 'number' ? rec.sentAt : null;
    if (t === null) throw new ExprError('before(list, request) needs a recorded request as its second argument');
    return needList(list, 'before').filter((x) => { const ok = x && typeof x.endAt === 'number' && x.endAt <= t; if (ok) c.witness(x); return ok; });
  },
  // Requests in `list` whose client-side lifetime overlapped `rec`.
  overlapping: (_c, list, rec) => needList(list, 'overlapping').filter((x) => x && x !== rec && x.sentAt < rec.endAt && rec.sentAt < x.endAt),
  uuid: (c) => c.uuid(),
  randomInt: (c, lo, hi) => { num(lo, 'randomInt() low'); num(hi, 'randomInt() high'); return lo + Math.floor(c.random() * (hi - lo + 1)); },
};

export const FUNCTION_NAMES = Object.freeze(Object.keys(FUNCS));

class Ctx {
  /** @param {EvalOptions} o */
  constructor(o) {
    this.trace = o.trace ?? null;
    this.witnesses = o.witnesses ?? null;
    this.rng = o.rng ?? null;
    this.steps = 0;
  }
  /** @param {any} x */
  witness(x) { if (this.witnesses && isRecordLike(x)) this.witnesses.add(x.id); }
  random() {
    if (!this.rng) throw new ExprError('random functions are only available in vars and templates, not in invariants');
    return this.rng();
  }
  uuid() {
    const b = Array.from({ length: 16 }, () => Math.floor(this.random() * 256));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = b.map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
}

/** @param {any} obj @param {any} key */
function getProp(obj, key) {
  if (obj === null || obj === undefined) return null;
  if (Array.isArray(obj)) {
    if (key === 'length') return obj.length;
    if (typeof key === 'number' || /^-?\d+$/.test(String(key))) {
      let i = Number(key); if (i < 0) i += obj.length;
      return i >= 0 && i < obj.length ? obj[i] : null;
    }
    return null;
  }
  if (typeof obj === 'string') return key === 'length' ? obj.length : null;
  if (typeof obj !== 'object') return null;
  const k = String(key);
  if (!Object.hasOwn(obj, k)) return null;
  const v = obj[k];
  return typeof v === 'function' ? null : v ?? null;
}

/**
 * @param {import('./parse.js').Node} node
 * @param {Record<string, any>} scope
 * @param {Ctx} ctx
 * @returns {any}
 */
function ev(node, scope, ctx) {
  if (++ctx.steps > MAX_STEPS) throw new ExprError('expression evaluation exceeded its step budget');
  const v = evInner(node, scope, ctx);
  if (ctx.trace && node.k !== 'lit' && node.k !== 'lambda') ctx.trace.push({ s: node.s, e: node.e, v });
  return v;
}

/** @param {import('./parse.js').Node} node @param {Record<string, any>} scope @param {Ctx} ctx */
function evInner(node, scope, ctx) {
  switch (node.k) {
    case 'lit': return node.v;
    case 'var':
      if (Object.hasOwn(scope, node.name)) return scope[node.name] ?? null;
      throw new ExprError(`unknown name '${node.name}'`, node.s);
    case 'get': return getProp(ev(node.obj, scope, ctx), node.key);
    case 'idx': return getProp(ev(node.obj, scope, ctx), ev(node.index, scope, ctx));
    case 'list': return node.items.map((/** @type {any} */ x) => ev(x, scope, ctx));
    case 'un': {
      const x = ev(node.x, scope, ctx);
      return node.op === '!' ? !truthy(x) : -num(x, 'unary minus');
    }
    case 'cond': return truthy(ev(node.c, scope, ctx)) ? ev(node.a, scope, ctx) : ev(node.b, scope, ctx);
    case 'bin': {
      const op = node.op;
      if (op === '&&') { const a = ev(node.a, scope, ctx); return truthy(a) ? truthy(ev(node.b, scope, ctx)) : false; }
      if (op === '||') { const a = ev(node.a, scope, ctx); return truthy(a) ? true : truthy(ev(node.b, scope, ctx)); }
      if (op === '??') { const a = ev(node.a, scope, ctx); return a === null || a === undefined ? ev(node.b, scope, ctx) : a; }
      const a = ev(node.a, scope, ctx); const b = ev(node.b, scope, ctx);
      switch (op) {
        case '==': return deepEqual(a, b);
        case '!=': return !deepEqual(a, b);
        case '<': case '<=': case '>': case '>=': return compare(a, b, op);
        case '+':
          if (typeof a === 'string' || typeof b === 'string') return FUNCS.concat(ctx, a, b);
          if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
          return num(a, "left of '+'") + num(b, "right of '+'");
        case '-': return num(a, "left of '-'") - num(b, "right of '-'");
        case '*': return num(a, "left of '*'") * num(b, "right of '*'");
        case '/': { const d = num(b, "right of '/'"); if (d === 0) throw new ExprError('division by zero', node.s); return num(a) / d; }
        case '%': { const d = num(b, "right of '%'"); if (d === 0) throw new ExprError('modulo by zero', node.s); return num(a) % d; }
        default: throw new ExprError(`unknown operator ${op}`, node.s);
      }
    }
    case 'lambda': {
      return (/** @type {any[]} */ ...args) => {
        const inner = Object.create(null);
        Object.assign(inner, scope);
        node.params.forEach((/** @type {string} */ p, /** @type {number} */ i) => { inner[p] = args[i] ?? null; });
        return ev(node.body, inner, ctx);
      };
    }
    case 'call': {
      const f = FUNCS[node.fn];
      if (!f || !Object.hasOwn(FUNCS, node.fn)) throw new ExprError(`unknown function '${node.fn}()'. Available: ${FUNCTION_NAMES.join(', ')}`, node.s);
      const args = node.args.map((/** @type {any} */ a) => ev(a, scope, ctx));
      return f(ctx, ...args);
    }
    default: throw new ExprError(`bad node ${node.k}`);
  }
}

/** Parsed-expression cache. @type {Map<string, import('./parse.js').Node>} */
const cache = new Map();
/** @param {string} src */
export function compile(src) {
  let n = cache.get(src);
  if (!n) { n = parse(src); if (cache.size > 2000) cache.clear(); cache.set(src, n); }
  return n;
}

/**
 * Evaluate an expression string.
 * @param {string} src @param {Record<string, any>} scope @param {EvalOptions} [opts]
 */
export function evaluate(src, scope, opts = {}) {
  const ctx = new Ctx(opts);
  const s = Object.create(null);
  Object.assign(s, scope);
  try {
    return ev(compile(src), s, ctx);
  } catch (err) {
    if (err instanceof ExprError && err.pos !== undefined && !String(err.message).includes(' at ')) {
      throw new ExprError(err.message, err.pos, src);
    }
    throw err;
  }
}

/**
 * Evaluate and explain: returns the value plus the top-level sub-expression
 * values (deduplicated by source span, outermost first) and witness ids.
 * @param {string} src @param {Record<string, any>} scope
 */
export function explain(src, scope) {
  /** @type {{s:number,e:number,v:any}[]} */
  const trace = [];
  const witnesses = new Set();
  const value = evaluate(src, scope, { trace, witnesses });
  // Keep the first evaluation of each span that is not inside a lambda body
  // evaluated many times; lambda bodies are summarised by the call result.
  const root = compile(src);
  const lambdaSpans = [];
  (function walk(/** @type {any} */ n) {
    if (!n || typeof n !== 'object') return;
    if (n.k === 'lambda') { lambdaSpans.push([n.body.s, n.body.e]); }
    for (const v of Object.values(n)) {
      if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object' && v.k) walk(v);
    }
  })(root);
  const inLambda = (/** @type {{s:number,e:number}} */ t) => lambdaSpans.some(([s, e]) => t.s >= s && t.e <= e);
  const seen = new Set();
  const parts = [];
  for (let i = trace.length - 1; i >= 0; i--) {
    const t = trace[i];
    const key = `${t.s}:${t.e}`;
    if (seen.has(key) || inLambda(t)) continue;
    // Plain paths (after.final.body) are shown only when they reach a scalar;
    // intermediate objects and lists of requests add noise, not information.
    const text = src.slice(t.s, t.e);
    if (/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$0-9]+)*$/.test(text) && t.v !== null && typeof t.v === 'object') continue;
    seen.add(key);
    parts.push({ text: src.slice(t.s, t.e), value: summarise(t.v), start: t.s });
  }
  parts.sort((a, b) => a.start - b.start || b.text.length - a.text.length);
  return { value, parts: parts.map(({ text, value: v }) => ({ text, value: v })), witnesses: [...witnesses] };
}

/** Compact, JSON-safe rendering of a value for explanations. @param {any} v @returns {any} */
export function summarise(v, depth = 0) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'function') return '<lambda>';
  if (Array.isArray(v)) {
    if (depth > 1) return `[list of ${v.length}]`;
    const items = v.slice(0, 8).map((x) => summarise(x, depth + 1));
    return v.length > 8 ? [...items, `… ${v.length - 8} more`] : items;
  }
  if (typeof v === 'object') {
    if (isRecordLike(v) && 'status' in v) return `<request ${v.id} ${v.method ?? ''} ${v.path ?? ''} → ${v.status ?? v.error ?? '?'}>`.replace(/\s+/g, ' ');
    if (depth > 1) return '{…}';
    const out = {};
    for (const k of Object.keys(v).slice(0, 12)) out[k] = summarise(v[k], depth + 1);
    return out;
  }
  if (typeof v === 'string' && v.length > 200) return `${v.slice(0, 200)}…`;
  return v;
}
