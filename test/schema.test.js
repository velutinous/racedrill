import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadScenarioFile, loadScenarioText, ScenarioError } from '../src/scenario/load.js';

const base = `racedrill: 1
name: t
target: { baseUrl: "http://127.0.0.1:1" }
race:
  actors:
    - name: a
      count: 2
      steps:
        - { name: s, method: POST, path: /x }
invariants:
  - { id: i, assert: "count(race.a.s, r -> r.ok) <= 1" }
`;

/** @param {string} text */
function issues(text) {
  try { loadScenarioText(text, 't.yaml'); } catch (e) { if (e instanceof ScenarioError) return e; throw e; }
  return null;
}

test('every bundled example validates', () => {
  const dir = new URL('../examples/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.yaml'));
  assert.ok(files.length >= 6);
  for (const f of files) loadScenarioFile(fileURLToPath(new URL(f, dir)));
});

test('defaults are applied', () => {
  const { scenario } = loadScenarioText(base);
  assert.equal(scenario.race.barrier, 'last-byte');
  assert.equal(scenario.race.schedule.strategy, 'simultaneous');
  assert.equal(scenario.limits.concurrency, 32);
  assert.equal(scenario.target.requestIdHeader, 'x-racedrill-request');
});

test('schema errors carry path, line and a suggestion', () => {
  const e = issues(base.replace('method: POST', 'method: POTS'));
  assert.ok(e);
  assert.match(e.format(), /t\.yaml:9:\d+\s+race\.actors\[0\]\.steps\[0\]\.method must be one of GET, POST/);
  const e2 = issues(base.replace('count: 2', 'cuont: 2'));
  assert.match(e2.format(), /is not a known property; did you mean 'count'\?/);
  const e3 = issues(base.replace('racedrill: 1\n', ''));
  assert.match(e3.format(), /missing required property 'racedrill'/);
});

test('semantic checks catch broken references', () => {
  assert.match(issues(base.replace('race.a.s', 'race.b.s')).format(), /actor 'b' does not exist; did you mean 'a'\?/);
  assert.match(issues(base.replace('race.a.s', 'race.a.t')).format(), /actor 'a' has no step 't'/);
  assert.match(issues(base.replace('count(race.a.s, r -> r.ok) <= 1', 'cuont(race.a.s) <= 1')).format(), /unknown function 'cuont\(\)'; did you mean 'count'\?/);
  assert.match(issues(base.replace('count(race.a.s, r -> r.ok) <= 1', 'len(after.x) == 0')).format(), /after step 'x' does not exist/);
  assert.match(issues(base.replace('count(race.a.s, r -> r.ok) <= 1', 'x > 1')).format(), /unknown name 'x'/);
  assert.match(issues(base.replace('path: /x }', 'path: /x, json: {a: 1}, body: "b" }')).format(), /either json or body/);
  assert.match(issues(base.replace('path: /x }', 'path: "/x/{{ vars.nope }}" }')).format(), /variable 'nope' is not defined/);
  assert.match(issues(base.replace('<= 1"', '<= "').replace('count(', 'count(')).format(), /unexpected end/);
});

test('YAML syntax errors and duplicate keys are reported with a location', () => {
  const e = issues('racedrill: 1\nname: a\nname: b\n');
  assert.match(e.format(), /t\.yaml:3:1/);
  const e2 = issues('racedrill: [1\n');
  assert.ok(e2.issues.length);
});

test('a target URL is required and must be http(s)', () => {
  assert.match(issues(base.replace('http://127.0.0.1:1', 'ftp://x')).format(), /http:\/\/ or https:\/\/ URL/);
});
