// Redaction for everything Racedrill writes to disk or shows in reports.

export const DEFAULT_REDACT_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token'];
export const REDACTED = '[REDACTED]';

/**
 * @param {Record<string, string>} headers
 * @param {string[]} extra header names to redact
 */
export function redactHeaders(headers, extra = []) {
  const names = new Set([...DEFAULT_REDACT_HEADERS, ...extra.map((h) => h.toLowerCase())]);
  /** @type {Record<string,string>} */
  const out = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k] = names.has(k.toLowerCase()) ? REDACTED : v;
  return out;
}

/**
 * Replace every occurrence of a secret value in any string in the tree.
 * Values shorter than 4 characters are ignored to avoid shredding output.
 * @template T @param {T} value @param {string[]} secrets @returns {T}
 */
export function redactSecrets(value, secrets) {
  const list = secrets.filter((s) => typeof s === 'string' && s.length >= 4).sort((a, b) => b.length - a.length);
  if (!list.length) return value;
  /** @param {any} v @returns {any} */
  const walk = (v) => {
    if (typeof v === 'string') { let s = v; for (const x of list) if (s.includes(x)) s = s.split(x).join(REDACTED); return s; }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = walk(x); return o; }
    return v;
  };
  return walk(value);
}
