// Racedrill expression language: lexer and Pratt parser.
//
// The language is deliberately small and has no access to the host: there is
// no eval, no property access on prototypes and no I/O. It is used for
// invariants ("assert"), captures and string templates.
//
//   count(race.buyer.pay, r -> r.status == 201) <= 1
//   final.stock.body.available >= 0
//   r.ok ? r.body.orderId : null

export class ExprError extends Error {
  /** @param {string} message @param {number} [pos] @param {string} [source] */
  constructor(message, pos, source) {
    super(pos === undefined ? message : `${message} at ${pos + 1}${source ? `: ${pointer(source, pos)}` : ''}`);
    this.name = 'ExprError';
    this.pos = pos;
  }
}

/** @param {string} src @param {number} pos */
function pointer(src, pos) {
  const a = Math.max(0, pos - 20);
  return `"${src.slice(a, pos)}⟨${src.slice(pos, pos + 1) || 'end'}⟩${src.slice(pos + 1, pos + 20)}"`;
}

/**
 * @typedef {{t: string, v?: any, pos: number}} Token
 */

const PUNCT = ['->', '==', '!=', '<=', '>=', '&&', '||', '??', '(', ')', '[', ']', ',', '.', '<', '>', '+', '-', '*', '/', '%', '!', '?', ':'];

/** @param {string} src @returns {Token[]} */
export function lex(src) {
  /** @type {Token[]} */
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c >= '0' && c <= '9') {
      const m = /** @type {RegExpExecArray} */ (/^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i)));
      out.push({ t: 'num', v: Number(m[0]), pos: i });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1; let s = '';
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\') {
          const n = src[j + 1];
          s += n === 'n' ? '\n' : n === 't' ? '\t' : n;
          j += 2;
        } else { s += src[j++]; }
      }
      if (j >= src.length) throw new ExprError('unterminated string', i, src);
      out.push({ t: 'str', v: s, pos: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /** @type {RegExpExecArray} */ (/^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i)));
      const w = m[0];
      if (w === 'true' || w === 'false') out.push({ t: 'lit', v: w === 'true', pos: i });
      else if (w === 'null') out.push({ t: 'lit', v: null, pos: i });
      else out.push({ t: 'id', v: w, pos: i });
      i += w.length;
      continue;
    }
    const p = PUNCT.find((q) => src.startsWith(q, i));
    if (!p) throw new ExprError(`unexpected character '${c}'`, i, src);
    out.push({ t: p, pos: i });
    i += p.length;
  }
  out.push({ t: 'eof', pos: src.length });
  return out;
}

/**
 * AST node shapes:
 *  {k:'lit', v} {k:'var', name} {k:'get', obj, key(string)} {k:'idx', obj, index}
 *  {k:'call', fn, args} {k:'un', op, x} {k:'bin', op, a, b} {k:'cond', c, a, b}
 *  {k:'lambda', params, body} {k:'list', items}
 * Every node carries {s, e} source offsets for explanations.
 * @typedef {Record<string, any> & {k: string, s: number, e: number}} Node
 */

const BP = {
  '??': 1, '||': 2, '&&': 3, '==': 4, '!=': 4, '<': 5, '<=': 5, '>': 5, '>=': 5,
  '+': 6, '-': 6, '*': 7, '/': 7, '%': 7,
};

/** @param {string} src @returns {Node} */
export function parse(src) {
  if (typeof src !== 'string') throw new ExprError('expression must be a string');
  if (src.length > 4000) throw new ExprError('expression longer than 4000 characters');
  const toks = lex(src);
  let i = 0;
  let depth = 0;
  const peek = () => toks[i];
  const next = () => toks[i++];
  /** @param {string} t */
  const expect = (t) => {
    const tok = next();
    if (tok.t !== t) throw new ExprError(`expected '${t}' but found '${tok.t === 'eof' ? 'end of expression' : tok.v ?? tok.t}'`, tok.pos, src);
    return tok;
  };
  const prevEnd = () => { const t = toks[i - 1]; return t.pos + (t.t === 'num' || t.t === 'str' || t.t === 'id' || t.t === 'lit' ? rawLen(t) : t.t.length); };
  /** @param {Token} t */
  function rawLen(t) {
    if (t.t === 'str') { let j = t.pos + 1; const q = src[t.pos]; while (src[j] !== q) j += src[j] === '\\' ? 2 : 1; return j - t.pos + 1; }
    if (t.t === 'num') return (/^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(t.pos)) ?? [''])[0].length;
    return String(t.v === null ? 'null' : t.v).length;
  }

  /** @param {number} rbp @returns {Node} */
  function expr(rbp = 0) {
    if (++depth > 200) throw new ExprError('expression nested too deeply', peek().pos, src);
    let left = prefix();
    for (;;) {
      const t = peek();
      if (t.t === '?' && rbp < 1) {
        next();
        const a = expr(0); expect(':'); const b = expr(0);
        left = { k: 'cond', c: left, a, b, s: left.s, e: b.e };
        continue;
      }
      const bp = BP[/** @type {keyof typeof BP} */ (t.t)];
      if (bp === undefined || bp <= rbp) break;
      next();
      const right = expr(bp);
      left = { k: 'bin', op: t.t, a: left, b: right, s: left.s, e: right.e };
    }
    depth--;
    return left;
  }

  /** @returns {Node} */
  function prefix() {
    const t = next();
    /** @type {Node} */
    let node;
    switch (t.t) {
      case 'num': case 'str': case 'lit':
        node = { k: 'lit', v: t.v, s: t.pos, e: prevEnd() }; break;
      case 'id':
        if (peek().t === '->') { // single-param lambda
          next();
          const body = expr(0);
          return { k: 'lambda', params: [t.v], body, s: t.pos, e: body.e };
        }
        node = { k: 'var', name: t.v, s: t.pos, e: prevEnd() }; break;
      case '(': {
        // (a, b) -> body  or (expr)
        const save = i;
        const params = [];
        let isLambda = false;
        if (peek().t === 'id' || peek().t === ')') {
          while (peek().t === 'id') { params.push(next().v); if (peek().t === ',') next(); else break; }
          if (peek().t === ')' && toks[i + 1].t === '->') isLambda = true;
        }
        if (isLambda) {
          next(); next();
          const body = expr(0);
          return { k: 'lambda', params, body, s: t.pos, e: body.e };
        }
        i = save;
        const inner = expr(0);
        expect(')');
        node = { ...inner, s: t.pos, e: prevEnd() };
        break;
      }
      case '[': {
        const items = [];
        if (peek().t !== ']') { do { items.push(expr(0)); } while (peek().t === ',' && next()); }
        expect(']');
        node = { k: 'list', items, s: t.pos, e: prevEnd() };
        break;
      }
      case '!': case '-': {
        const x = expr(8);
        node = { k: 'un', op: t.t, x, s: t.pos, e: x.e };
        break;
      }
      default:
        throw new ExprError(t.t === 'eof' ? 'unexpected end of expression' : `unexpected '${t.v ?? t.t}'`, t.pos, src);
    }
    return postfix(node);
  }

  /** @param {Node} node */
  function postfix(node) {
    for (;;) {
      const t = peek();
      if (t.t === '.') {
        next();
        const name = next();
        if (name.t !== 'id' && name.t !== 'lit') throw new ExprError('expected a property name after "."', name.pos, src);
        const key = name.t === 'lit' ? String(name.v) : name.v;
        node = { k: 'get', obj: node, key, s: node.s, e: prevEnd() };
      } else if (t.t === '[') {
        next();
        const index = expr(0);
        expect(']');
        node = { k: 'idx', obj: node, index, s: node.s, e: prevEnd() };
      } else if (t.t === '(') {
        if (node.k !== 'var') throw new ExprError('only named functions can be called', t.pos, src);
        next();
        const args = [];
        if (peek().t !== ')') { do { args.push(expr(0)); } while (peek().t === ',' && next()); }
        expect(')');
        node = { k: 'call', fn: node.name, args, s: node.s, e: prevEnd() };
      } else return node;
    }
  }

  const root = expr(0);
  if (peek().t !== 'eof') throw new ExprError(`unexpected '${peek().v ?? peek().t}'`, peek().pos, src);
  return root;
}

/**
 * Collect the free variable roots an expression reads (for validation and
 * for the reducer, which needs to know which steps an invariant depends on).
 * @param {Node} node @param {Set<string>} [bound] @param {string[][]} [out]
 * @returns {string[][]} dotted paths such as ['after','stock','body']
 */
export function references(node, bound = new Set(), out = []) {
  const path = pathOf(node);
  if (path && !bound.has(path[0])) { out.push(path); return out; }
  switch (node.k) {
    case 'get': references(node.obj, bound, out); break;
    case 'idx': references(node.obj, bound, out); references(node.index, bound, out); break;
    case 'call': node.args.forEach((/** @type {Node} */ a) => references(a, bound, out)); break;
    case 'un': references(node.x, bound, out); break;
    case 'bin': references(node.a, bound, out); references(node.b, bound, out); break;
    case 'cond': references(node.c, bound, out); references(node.a, bound, out); references(node.b, bound, out); break;
    case 'list': node.items.forEach((/** @type {Node} */ a) => references(a, bound, out)); break;
    case 'lambda': references(node.body, new Set([...bound, ...node.params]), out); break;
    default: break;
  }
  return out;
}

/** @param {Node} node @returns {string[]|null} */
function pathOf(node) {
  if (node.k === 'var') return [node.name];
  if (node.k === 'get') { const p = pathOf(node.obj); return p ? [...p, node.key] : null; }
  return null;
}
