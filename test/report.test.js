import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, serveRuns } from '../src/viewer/report.js';
import { Store } from '../src/record/store.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = {
  id: 'x', seed: 1, verdict: 'fail', status: 'completed', scenario: { name: 'n' }, durationMs: 1, environment: {}, schedule: {}, counts: {},
  barriers: [], events: [], invariants: [], requests: [{ id: 'r1', phase: 'race', actor: 'a', instance: 0, step: 's', attempt: 1, method: 'GET', path: '/', timings: { queued: 0, done: 1 }, status: 200,
    body: '</script><script>alert(1)</script><!--', headers: {}, requestHeaders: {} }],
};

test('response bodies cannot break out of the embedded data block', () => {
  const html = buildReport({ runs: [run] });
  const dataBlock = html.slice(html.indexOf('<script id="data"'), html.indexOf('</script>', html.indexOf('<script id="data"')) + 9);
  assert.ok(!dataBlock.slice(30, -9).includes('</script'), 'no closing tag inside the data');
  assert.ok(!dataBlock.includes('<!--'));
  assert.match(html, /default-src 'none'/);
  const json = dataBlock.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '');
  assert.equal(JSON.parse(json).runs[0].requests[0].body, run.requests[0].body);
});

test('the run viewer serves only on loopback and requires its token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'racedrill-view-'));
  const store = new Store(dir);
  store.saveRun({ ...run, id: 'run-1', invariants: [] });
  const { server, url, port } = await serveRuns(store);
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{24}$/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 403);
    const idx = await fetch(url);
    assert.equal(idx.status, 200);
    assert.match(await idx.text(), /run-1/);
    const token = new URL(url).searchParams.get('t');
    const page = await fetch(`http://127.0.0.1:${port}/run/run-1?t=${token}`);
    assert.match(await page.text(), /Racedrill timeline/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/run/..%2F..%2Fetc?t=${token}`)).status, 404);
  } finally { server.close(); }
});
