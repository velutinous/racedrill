// Scenario validation: a JSON Schema interpreter for the subset of keywords
// used by scenario.schema.json (so the schema file is the single source of
// truth and also works in editors), followed by semantic checks the schema
// cannot express (unique names, expression syntax, references).

import { readFileSync } from 'node:fs';
import { parse as parseExpr, references, ExprError } from '../expr/parse.js';
import { FUNCTION_NAMES } from '../expr/eval.js';
import { templateExpressions } from '../expr/template.js';

export const SCHEMA = JSON.parse(readFileSync(new URL('./scenario.schema.json', import.meta.url), 'utf8'));

/** @typedef {{path: (string|number)[], message: string}} Issue */

/** @param {any} v */
function jsonType(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

/** @param {string} ref */
function resolveRef(ref) {
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref ${ref}`);
  return ref.slice(2).split('/').reduce((/** @type {any} */ o, k) => o[k], SCHEMA);
}

/**
 * @param {any} value @param {any} schema @param {(string|number)[]} path @param {Issue[]} out
 */
export function checkSchema(value, schema = SCHEMA, path = [], out = []) {
  if (schema.$ref) return checkSchema(value, resolveRef(schema.$ref), path, out);
  const t = jsonType(value);
  if ('const' in schema && value !== schema.const) { out.push({ path, message: `must be ${JSON.stringify(schema.const)}` }); return out; }
  if (schema.enum && !schema.enum.includes(value)) { out.push({ path, message: `must be one of ${schema.enum.join(', ')} (got ${JSON.stringify(value)})` }); return out; }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((/** @type {string} */ ty) => ty === t || (ty === 'number' && t === 'integer'));
    if (!ok) { out.push({ path, message: `must be ${types.join(' or ')} (got ${t})` }); return out; }
  }
  if (t === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) out.push({ path, message: `must not be empty` });
    if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push({ path, message: `must be at most ${schema.maxLength} characters` });
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) out.push({ path, message: `has an invalid format (${describePattern(schema.pattern)})` });
  }
  if (t === 'number' || t === 'integer') {
    if (schema.minimum !== undefined && value < schema.minimum) out.push({ path, message: `must be ≥ ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) out.push({ path, message: `must be ≤ ${schema.maximum}` });
  }
  if (t === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push({ path, message: `needs at least ${schema.minItems} item(s)` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push({ path, message: `allows at most ${schema.maxItems} items` });
    if (schema.items) value.forEach((/** @type {any} */ x, /** @type {number} */ i) => checkSchema(x, schema.items, [...path, i], out));
  }
  if (t === 'object') {
    for (const r of schema.required ?? []) if (!Object.hasOwn(value, r)) out.push({ path, message: `is missing required property '${r}'` });
    for (const [k, v] of Object.entries(value)) {
      if (schema.propertyNames) {
        const before = out.length;
        checkSchema(k, { type: 'string', ...schema.propertyNames }, [...path, k], out);
        if (out.length > before) { out.splice(before); out.push({ path: [...path, k], message: `'${k}' is not a valid name` }); continue; }
      }
      if (schema.properties && Object.hasOwn(schema.properties, k)) checkSchema(v, schema.properties[k], [...path, k], out);
      else if (schema.additionalProperties === false) out.push({ path: [...path, k], message: `is not a known property${suggest(k, Object.keys(schema.properties ?? {}))}` });
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') checkSchema(v, schema.additionalProperties, [...path, k], out);
    }
  }
  return out;
}

/** @param {string} p */
function describePattern(p) {
  if (p === '^[A-Za-z_][A-Za-z0-9_]*$') return 'letters, digits and _ only, not starting with a digit';
  if (p === '^/') return 'must start with /';
  if (p.startsWith('^https?://')) return 'must be an http:// or https:// URL';
  return `must match ${p}`;
}

/** @param {string} k @param {string[]} keys */
function suggest(k, keys) {
  let best = ''; let bestD = 3;
  for (const c of keys) { const d = lev(k.toLowerCase(), c.toLowerCase()); if (d < bestD) { bestD = d; best = c; } }
  return best ? `; did you mean '${best}'?` : '';
}

/** @param {string} a @param {string} b */
function lev(a, b) {
  const m = a.length; const n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}

const INVARIANT_ROOTS = ['vars', 'setup', 'after', 'race', 'requests', 'events', 'cap', 'instances', 'secrets'];
const TEMPLATE_ROOTS = ['vars', 'setup', 'cap', 'instance', 'secrets', 'res'];

/**
 * Semantic checks. Assumes the schema check passed.
 * @param {any} sc @returns {Issue[]}
 */
export function checkSemantics(sc) {
  /** @type {Issue[]} */
  const out = [];
  const setupNames = new Set();
  const afterNames = new Set();
  const varNames = Object.keys(sc.vars ?? {});
  const actorSteps = new Map();

  /** @param {any[]} steps @param {Set<string>} names @param {(string|number)[]} base */
  const uniq = (steps, names, base) => steps.forEach((s, i) => {
    if (names.has(s.name)) out.push({ path: [...base, i, 'name'], message: `duplicate step name '${s.name}'` });
    names.add(s.name);
  });
  uniq(sc.setup ?? [], setupNames, ['setup']);
  uniq(sc.after ?? [], afterNames, ['after']);
  for (const n of setupNames) if (afterNames.has(n)) out.push({ path: ['after'], message: `step name '${n}' is used in both setup and after` });
  (sc.race.actors).forEach((/** @type {any} */ a, /** @type {number} */ i) => {
    if (actorSteps.has(a.name)) out.push({ path: ['race', 'actors', i, 'name'], message: `duplicate actor name '${a.name}'` });
    const names = new Set();
    uniq(a.steps, names, ['race', 'actors', i, 'steps']);
    actorSteps.set(a.name, names);
  });
  const ids = new Set();
  sc.invariants.forEach((/** @type {any} */ inv, /** @type {number} */ i) => {
    if (ids.has(inv.id)) out.push({ path: ['invariants', i, 'id'], message: `duplicate invariant id '${inv.id}'` });
    ids.add(inv.id);
  });

  /** @param {string} src @param {(string|number)[]} path @param {string[]} roots @param {string[]} [extra] */
  const checkExpr = (src, path, roots, extra = []) => {
    let ast;
    try { ast = parseExpr(src); } catch (e) { out.push({ path, message: /** @type {Error} */ (e).message }); return; }
    // unknown functions
    (function walk(/** @type {any} */ n) {
      if (!n || typeof n !== 'object') return;
      if (n.k === 'call' && !FUNCTION_NAMES.includes(n.fn)) out.push({ path, message: `unknown function '${n.fn}()'${suggest(n.fn, [...FUNCTION_NAMES])}` });
      for (const v of Object.values(n)) { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object' && v.k) walk(v); }
    })(ast);
    for (const ref of references(ast)) {
      const [root, a, b] = ref;
      if (![...roots, ...extra].includes(root)) { out.push({ path, message: `unknown name '${root}'; available here: ${[...roots, ...extra].join(', ')}` }); continue; }
      if (root === 'setup' && a !== undefined && !setupNames.has(a)) out.push({ path, message: `setup step '${a}' does not exist${suggest(a, [...setupNames])}` });
      if (root === 'after' && a !== undefined && !afterNames.has(a)) out.push({ path, message: `after step '${a}' does not exist${suggest(a, [...afterNames])}` });
      if (root === 'vars' && a !== undefined && !varNames.includes(a)) out.push({ path, message: `variable '${a}' is not defined in vars${suggest(a, varNames)}` });
      if (root === 'secrets' && a !== undefined && !(sc.secrets ?? []).includes(a)) out.push({ path, message: `secret '${a}' is not listed in secrets` });
      if ((root === 'race' || root === 'instances') && a !== undefined) {
        if (!actorSteps.has(a)) out.push({ path, message: `actor '${a}' does not exist${suggest(a, [...actorSteps.keys()])}` });
        else if (root === 'race' && b !== undefined && !actorSteps.get(a).has(b)) out.push({ path, message: `actor '${a}' has no step '${b}'${suggest(b, [...actorSteps.get(a)])}` });
      }
    }
  };
  /** @param {any} v @param {(string|number)[]} path @param {string[]} roots */
  const checkTemplates = (v, path, roots) => {
    if (typeof v === 'string') { for (const e of templateExpressions(v)) checkExpr(e, path, roots); }
    else if (Array.isArray(v)) v.forEach((x, i) => checkTemplates(x, [...path, i], roots));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) checkTemplates(x, [...path, k], roots);
  };
  /** @param {any} s @param {(string|number)[]} path @param {string[]} roots */
  const checkStep = (s, path, roots) => {
    if (s.json !== undefined && s.body !== undefined) out.push({ path, message: `use either json or body, not both` });
    if ((s.method === 'GET' || s.method === 'HEAD') && (s.json !== undefined || s.body !== undefined)) out.push({ path, message: `${s.method} requests cannot have a body` });
    for (const k of ['path', 'query', 'headers', 'json', 'body']) if (s[k] !== undefined) checkTemplates(s[k], [...path, k], roots);
    for (const [k, e] of Object.entries(s.capture ?? {})) checkExpr(/** @type {string} */ (e), [...path, 'capture', k], [...roots, 'res']);
  };

  Object.entries(sc.vars ?? {}).forEach(([k, v]) => checkTemplates(v, ['vars', k], ['vars', 'secrets']));
  (sc.setup ?? []).forEach((/** @type {any} */ s, /** @type {number} */ i) => checkStep(s, ['setup', i], ['vars', 'setup', 'cap', 'secrets']));
  sc.race.actors.forEach((/** @type {any} */ a, /** @type {number} */ ai) => a.steps.forEach((/** @type {any} */ s, /** @type {number} */ i) => checkStep(s, ['race', 'actors', ai, 'steps', i], TEMPLATE_ROOTS.filter((r) => r !== 'res'))));
  (sc.after ?? []).forEach((/** @type {any} */ s, /** @type {number} */ i) => checkStep(s, ['after', i], ['vars', 'setup', 'cap', 'secrets', 'race', 'requests', 'instances']));
  if (sc.events?.select) checkExpr(sc.events.select, ['events', 'select'], ['res']);
  sc.invariants.forEach((/** @type {any} */ inv, /** @type {number} */ i) => checkExpr(inv.assert, ['invariants', i, 'assert'], INVARIANT_ROOTS));

  const sched = sc.race.schedule ?? {};
  if (sched.strategy === 'jitter' && !(sched.jitterMs > 0)) out.push({ path: ['race', 'schedule'], message: 'strategy jitter needs jitterMs > 0' });
  if (sched.strategy === 'stagger' && !(sched.staggerMs > 0)) out.push({ path: ['race', 'schedule'], message: 'strategy stagger needs staggerMs > 0' });
  return out;
}

export { ExprError };
