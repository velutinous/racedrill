import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shop } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/racedrill.js', import.meta.url));
const EX = (n) => fileURLToPath(new URL(`../examples/${n}.yaml`, import.meta.url));

/** @returns {Promise<{code:number, out:string, err:string}>} */
function cli(args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { cwd: opts.cwd, env: { ...process.env, NO_COLOR: '1', ...(opts.env ?? {}) } });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    if (opts.onSpawn) opts.onSpawn(p);
    p.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : -1), out, err }));
  });
}

let flawed; let fixed; let dir;
before(async () => { flawed = await shop('flawed'); fixed = await shop('fixed'); dir = mkdtempSync(join(tmpdir(), 'racedrill-cli-')); });
after(async () => { await flawed.close(); await fixed.close(); });

test('--help and --version', async () => {
  const h = await cli(['--help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /Commands/);
  const v = await cli(['--version']);
  assert.match(v.out.trim(), /^\d+\.\d+\.\d+/);
  const u = await cli(['frobnicate']);
  assert.equal(u.code, 2);
});

test('validate reports file:line:col and exits 2', async () => {
  const bad = join(dir, 'bad.yaml');
  writeFileSync(bad, readFileSync(EX('idempotency'), 'utf8').replace(/\r\n/g, '\n').replace('method: POST\n          path: /payments', 'method: POSTT\n          path: /payments'));
  const r = await cli(['validate', bad]);
  assert.equal(r.code, 2);
  assert.match(r.err, /bad\.yaml:\d+:\d+\s+race\.actors\[0\]\.steps\[0\]\.method must be one of/);
  const ok = await cli(['validate', EX('idempotency'), EX('lost-update')]);
  assert.equal(ok.code, 0);
});

test('run exits 1 on a violation and 0 when invariants hold; report and export work', async () => {
  const store = join(dir, 'store');
  const f = await cli(['run', EX('lost-update'), '--base-url', flawed.url, '--seed', '3', '--dir', store]);
  assert.equal(f.code, 1, f.err);
  assert.match(f.out, /✗ no-lost-update/);
  assert.match(f.out, /involved requests:/);
  const p = await cli(['run', EX('lost-update'), '--base-url', fixed.url, '--seed', '3', '--dir', store, '--repeat', '3', '--report', join(dir, 'fixed.html')]);
  assert.equal(p.code, 0, p.out + p.err);
  assert.match(p.out, /0\/3\s+no-lost-update/);
  assert.ok(readFileSync(join(dir, 'fixed.html'), 'utf8').includes('counter-lost-update'));

  const runs = await cli(['runs', '--dir', store, '--json']);
  const list = JSON.parse(runs.out);
  assert.equal(list.length, 4);

  const rep = await cli(['report', 'latest-fail', '--dir', store, '-o', join(dir, 'fail.html')]);
  assert.equal(rep.code, 0, rep.err);
  const html = readFileSync(join(dir, 'fail.html'), 'utf8');
  assert.match(html, /Racedrill timeline/);
  assert.match(html, /no-lost-update/);

  const exp = await cli(['export', 'latest-fail', '--dir', store, '--out', join(dir, 'bundle')]);
  assert.equal(exp.code, 0, exp.err);
  assert.deepEqual(readdirSync(join(dir, 'bundle')).sort(), ['README.md', 'recorded-run.json', 'reproduce.sh', 'scenario.yaml', 'timeline.html']);
  assert.match(readFileSync(join(dir, 'bundle', 'scenario.yaml'), 'utf8'), /seed: 3/);

  const again = await cli(['reproduce', 'latest-fail', '--dir', store, '--repeat', '3', '--base-url', flawed.url]);
  assert.equal(again.code, 1);
  assert.match(again.out, /\d\/3\s+no-lost-update/);

  const json = await cli(['run', EX('reservations'), '--base-url', fixed.url, '--seed', '1', '--dir', store, '--json']);
  const parsed = JSON.parse(json.out);
  assert.equal(parsed.verdict, 'pass');
});

test('reduce writes a smaller scenario', async () => {
  const store = join(dir, 'store2');
  await cli(['run', EX('reservations'), '--base-url', flawed.url, '--seed', '4', '--dir', store]);
  const out = join(dir, 'min.yaml');
  const r = await cli(['reduce', 'latest-fail', '--dir', store, '--trials', '3', '--budget', '40', '--confirm', '3', '-o', out, '--base-url', flawed.url]);
  assert.equal(r.code, 0, r.out + r.err);
  const text = readFileSync(out, 'utf8');
  assert.match(text, /count: 2/);
  assert.match(text, /Reduced by racedrill reduce: \d+ → \d+ requests/);
  const v = await cli(['validate', out]);
  assert.equal(v.code, 0, v.err);
});

test('public targets are refused with exit code 2', async () => {
  const r = await cli(['run', EX('idempotency'), '--base-url', 'http://203.0.113.9:8080', '--dir', join(dir, 's3')]);
  assert.equal(r.code, 2);
  assert.match(r.err, /refusing to send traffic to 203\.0\.113\.9/);
});

test('Ctrl-C cancels a run, saves it and exits 3', { skip: process.platform === 'win32' }, async () => {
  const store = join(dir, 'store4');
  const slow = join(dir, 'slow.yaml');
  writeFileSync(slow, `racedrill: 1
name: slow
target: { baseUrl: "${flawed.url}" }
race:
  barrier: none
  actors:
    - name: a
      count: 3
      steps:
        - { name: s, method: POST, path: /charges, headers: { Idempotency-Key: k }, json: { ref: z }, timeoutMs: 10000 }
        - { name: t, method: POST, path: /charges, headers: { Idempotency-Key: k9 }, json: { ref: z }, timeoutMs: 10000 }
invariants:
  - { id: i, assert: "true" }
`);
  const r = await cli(['run', slow, '--dir', store, '--repeat', '50'], { onSpawn: (p) => setTimeout(() => p.kill('SIGINT'), 400) });
  assert.equal(r.code, 3, r.out + r.err);
  assert.match(r.err, /cancelling/);
  assert.ok(existsSync(join(store, 'runs')));
  const runs = readdirSync(join(store, 'runs'));
  const last = runs.map((f) => JSON.parse(readFileSync(join(store, 'runs', f), 'utf8'))).find((x) => x.status === 'cancelled');
  assert.ok(last, 'the interrupted run was recorded as cancelled');
});

test('init and schema', async () => {
  const f = join(dir, 'init.yaml');
  const r = await cli(['init', f]);
  assert.equal(r.code, 0);
  assert.ok(existsSync(f));
  assert.equal((await cli(['init', f])).code, 2);
  const s = await cli(['schema']);
  assert.equal(JSON.parse(s.out).title, 'Racedrill scenario');
});
