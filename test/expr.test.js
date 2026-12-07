import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, explain } from '../src/expr/eval.js';
import { parse, references } from '../src/expr/parse.js';
import { render } from '../src/expr/template.js';
import { createRng } from '../src/engine/rng.js';

const reqs = [
  { id: 'r1', status: 201, ok: true, body: { orderId: 'a' }, sentAt: 1, endAt: 5 },
  { id: 'r2', status: 201, ok: true, body: { orderId: 'b' }, sentAt: 1, endAt: 6 },
  { id: 'r3', status: 409, ok: false, body: { error: 'x' }, sentAt: 7, endAt: 9 },
];

test('arithmetic, comparison and precedence', () => {
  assert.equal(evaluate('1 + 2 * 3', {}), 7);
  assert.equal(evaluate('(1 + 2) * 3', {}), 9);
  assert.equal(evaluate('10 % 4 == 2 && !false', {}), true);
  assert.equal(evaluate('-3 + 5', {}), 2);
  assert.equal(evaluate('"a" + 1', {}), 'a1');
  assert.equal(evaluate('null ?? 4', {}), 4);
  assert.equal(evaluate('1 < 2 ? "y" : "n"', {}), 'y');
});

test('comparisons with null are false, never true by accident', () => {
  assert.equal(evaluate('x.missing >= 0', { x: {} }), false);
  assert.equal(evaluate('x.missing < 0', { x: {} }), false);
});

test('list functions with lambdas', () => {
  const s = { race: { c: { pay: reqs } } };
  assert.equal(evaluate('count(race.c.pay, r -> r.ok)', s), 2);
  assert.equal(evaluate('len(distinct(filter(race.c.pay, r -> r.ok), r -> r.body.orderId))', s), 2);
  assert.equal(evaluate('all(race.c.pay, r -> r.status < 500)', s), true);
  assert.equal(evaluate('any(race.c.pay, r -> r.status == 409)', s), true);
  assert.equal(evaluate('sum(race.c.pay, r -> r.status)', s), 811);
  assert.equal(evaluate('max(race.c.pay, r -> r.endAt)', s), 9);
  assert.equal(evaluate('min([])', s), null);
  assert.equal(evaluate('len(before(race.c.pay, race.c.pay[2]))', s), 2);
  assert.equal(evaluate('last(race.c.pay).id', s), 'r3');
  assert.equal(evaluate('race.c.pay[-1].id', s), 'r3');
  assert.equal(evaluate('map([1,2,3], (x) -> x * 2)', s).join(), '2,4,6');
  assert.equal(evaluate('ok(race.c.pay[0])', s), true);
});

test('explain gives sub-expression values and witnesses', () => {
  const s = { race: { c: { pay: reqs } } };
  const ex = explain('count(race.c.pay, r -> r.ok) <= 1', s);
  assert.equal(ex.value, false);
  assert.deepEqual(ex.witnesses.sort(), ['r1', 'r2']);
  assert.ok(ex.parts.some((p) => p.text === 'count(race.c.pay, r -> r.ok)' && p.value === 2));
  assert.ok(!ex.parts.some((p) => p.text === 'r.ok'), 'lambda bodies are not listed per element');
});

test('no access to prototypes, constructors or functions', () => {
  assert.equal(evaluate('x.constructor', { x: {} }), null);
  assert.equal(evaluate('x.__proto__', { x: {} }), null);
  assert.equal(evaluate('x["constructor"]', { x: [] }), null);
  assert.equal(evaluate('s.length', { s: 'abc' }), 3);
  assert.throws(() => evaluate('process', {}), /unknown name 'process'/);
  assert.throws(() => evaluate('eval("1")', {}), /unknown function 'eval\(\)'/);
  assert.throws(() => evaluate('x()', { x: 1 }), /unknown function/);
});

test('parse errors point at the problem', () => {
  assert.throws(() => parse('count(a,'), /unexpected end/);
  assert.throws(() => parse('a == '), /unexpected end/);
  assert.throws(() => parse('a # b'), /unexpected character '#' at 3/);
  assert.throws(() => parse('"abc'), /unterminated string/);
  assert.throws(() => evaluate('1 / 0', {}), /division by zero/);
  assert.throws(() => evaluate('"a" < 1', {}), /cannot compare/);
});

test('references lists free paths but not lambda parameters', () => {
  const refs = references(parse('count(race.a.b, r -> r.ok && r.x == vars.k) + len(after.o.body)')).map((p) => p.join('.'));
  assert.deepEqual(refs.sort(), ['after.o.body', 'race.a.b', 'vars.k']);
});

test('templates keep types for whole placeholders and interpolate otherwise', () => {
  const scope = { vars: { n: 3, ref: 'x' }, cap: { v: 4 } };
  assert.equal(render('{{ vars.n }}', scope), 3);
  assert.equal(render('{{ cap.v + 1 }}', scope), 5);
  assert.equal(render('id-{{ vars.ref }}-{{ vars.n }}', scope), 'id-x-3');
  assert.deepEqual(render({ a: ['{{ vars.n }}'], b: 'k' }, scope), { a: [3], b: 'k' });
  assert.throws(() => render('{{ nope }}', scope), /in template/);
});

test('uuid() and randomInt() are deterministic for a seed and unavailable without one', () => {
  const a = evaluate('uuid()', {}, { rng: createRng(5) });
  const b = evaluate('uuid()', {}, { rng: createRng(5) });
  const c = evaluate('uuid()', {}, { rng: createRng(6) });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const n = evaluate('randomInt(10, 12)', {}, { rng: createRng(1) });
  assert.ok(n >= 10 && n <= 12);
  assert.throws(() => evaluate('uuid()', {}), /only available in vars and templates/);
});

test('step budget stops runaway evaluation', () => {
  const big = Array.from({ length: 2000 }, (_, i) => i);
  assert.throws(() => evaluate('count(xs, a -> count(xs, b -> a == b) > 0)', { xs: big }), /step budget/);
});
