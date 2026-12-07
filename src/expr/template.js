// String templates: "{{ expr }}" placeholders inside scenario values.
// A string that is exactly one placeholder keeps the expression's type
// (so `json: { qty: "{{ vars.qty }}" }` sends a number).

import { evaluate, typeName } from './eval.js';
import { ExprError } from './parse.js';

const RE = /\{\{([\s\S]*?)\}\}/g;
const WHOLE = /^\{\{([\s\S]*?)\}\}$/;

/** @param {string} s */
export function hasTemplate(s) { return typeof s === 'string' && s.includes('{{'); }

/** @param {string} s @returns {string[]} expressions inside a template string */
export function templateExpressions(s) {
  if (typeof s !== 'string') return [];
  return [...s.matchAll(RE)].map((m) => m[1].trim());
}

/**
 * @param {any} value  string/object/array tree
 * @param {Record<string, any>} scope
 * @param {import('./eval.js').EvalOptions} [opts]
 * @returns {any}
 */
export function render(value, scope, opts) {
  if (typeof value === 'string') {
    if (!value.includes('{{')) return value;
    const whole = WHOLE.exec(value);
    if (whole && !whole[1].includes('}}')) return wrap(whole[1], scope, opts);
    return value.replace(RE, (_m, src) => {
      const v = wrap(src, scope, opts);
      if (v === null || v === undefined) return '';
      if (typeof v === 'object') return JSON.stringify(v);
      return String(v);
    });
  }
  if (Array.isArray(value)) return value.map((x) => render(x, scope, opts));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = render(v, scope, opts);
    return out;
  }
  return value;
}

/** @param {string} src @param {Record<string, any>} scope @param {import('./eval.js').EvalOptions} [opts] */
function wrap(src, scope, opts) {
  try {
    const v = evaluate(src.trim(), scope, opts);
    if (typeof v === 'function') throw new ExprError('a template cannot produce a lambda');
    return v;
  } catch (err) {
    const e = new ExprError(`in template {{${src}}}: ${/** @type {Error} */ (err).message}`);
    throw e;
  }
}

export { typeName };
