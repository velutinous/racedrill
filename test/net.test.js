import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { stagedRequest, ResponseParser, serialiseRequest } from '../src/net/http1.js';
import { resolveTarget, isPrivateAddress, TargetError } from '../src/net/target.js';

const t0 = process.hrtime.bigint();
const clock = () => Number(process.hrtime.bigint() - t0) / 1e6;

test('response parser handles content-length, chunked and close-delimited bodies', () => {
  const p = new ResponseParser('GET', 1 << 20);
  assert.equal(p.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 5\r\nX-A: 1\r\nX-A: 2\r\n\r\nhel')), false);
  assert.equal(p.push(Buffer.from('lo')), true);
  assert.equal(p.result().body.toString(), 'hello');
  assert.equal(p.headers['x-a'], '1, 2');

  const c = new ResponseParser('GET', 1 << 20);
  const raw = 'HTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nWiki\r\n5;ext=1\r\npedia\r\n0\r\n\r\n';
  let done = false;
  for (const ch of raw) done = c.push(Buffer.from(ch)) || done; // byte by byte
  assert.ok(done);
  assert.equal(c.result().body.toString(), 'Wikipedia');

  const k = new ResponseParser('GET', 1 << 20);
  assert.equal(k.push(Buffer.from('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.0 200 OK\r\n\r\nabc')), false);
  k.end();
  assert.ok(k.complete);
  assert.equal(k.result().body.toString(), 'abc');

  const h = new ResponseParser('HEAD', 10);
  assert.equal(h.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n')), true);

  const big = new ResponseParser('GET', 4);
  big.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n0123456789'));
  assert.equal(big.result().truncated, true);
  assert.equal(big.result().body.length, 4);

  assert.throws(() => new ResponseParser('GET', 10).push(Buffer.from('HTTP/2 200\r\n\r\n')), /bad status line/);
});

test('serialiseRequest rejects header injection', () => {
  assert.throws(() => serialiseRequest({ method: 'GET', path: '/', host: 'h', headers: { a: 'x\r\nEvil: 1' }, body: null }), /line break/);
  const b = serialiseRequest({ method: 'POST', path: '/p', host: 'h:1', headers: {}, body: Buffer.from('{}') }).toString();
  assert.match(b, /^POST \/p HTTP\/1\.1\r\nHost: h:1\r\nConnection: close\r\nContent-Length: 2\r\n\r\n\{\}$/);
});

/** Raw TCP server that records what arrives and when. */
async function rawServer(onRequest) {
  const seen = [];
  const srv = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('latin1');
      seen.push({ at: clock(), len: buf.length });
      if (buf.includes('\r\n\r\n')) onRequest(s, buf);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port, seen, close: () => new Promise((r) => srv.close(r)) };
}

test('last-byte staging holds the request until release', async () => {
  const srv = await rawServer((s) => s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
  const h = stagedRequest({ protocol: 'http:', address: '127.0.0.1', port: srv.port, servername: '127.0.0.1', method: 'GET', path: '/', hostHeader: 'x', headers: {}, body: null, hold: 'last-byte', timeoutMs: 2000, maxBodyBytes: 1000, clock });
  assert.equal(await h.ready, true);
  await new Promise((r) => setTimeout(r, 60));
  const before = srv.seen.at(-1)?.len ?? 0;
  const full = serialiseRequest({ method: 'GET', path: '/', host: 'x', headers: {}, body: null }).length;
  assert.equal(before, full - 1, 'all but the final byte arrived before release');
  h.release();
  const res = await h.result;
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), 'ok');
  assert.ok(res.timings.staged < res.timings.released && res.timings.released <= res.timings.done);
  await srv.close();
});

test('client timeout, refused connection and cancellation resolve with an error kind', async () => {
  const srv = await rawServer(() => { /* never answer */ });
  const base = { protocol: 'http:', address: '127.0.0.1', servername: '127.0.0.1', method: 'GET', path: '/', hostHeader: 'x', headers: {}, body: null, hold: 'none', maxBodyBytes: 1000, clock };
  const r1 = await stagedRequest({ ...base, port: srv.port, timeoutMs: 80 }).result;
  assert.equal(r1.error.kind, 'timeout');
  assert.equal(r1.status, null);

  const ac = new AbortController();
  const h = stagedRequest({ ...base, port: srv.port, timeoutMs: 5000, signal: ac.signal });
  setTimeout(() => ac.abort(), 30);
  assert.equal((await h.result).error.kind, 'cancelled');
  await srv.close();

  const free = net.createServer(); await new Promise((r) => free.listen(0, '127.0.0.1', r)); const port = free.address().port; await new Promise((r) => free.close(r));
  const r3 = await stagedRequest({ ...base, port, timeoutMs: 1000 }).result;
  assert.equal(r3.error.kind, 'refused');
});

test('private address classification', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.1.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '100.64.0.1']) assert.ok(isPrivateAddress(a), a);
  for (const a of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8', 'not-an-ip']) assert.ok(!isPrivateAddress(a), a);
});

test('public targets need both scenario and command-line opt-in', async () => {
  const lookupFn = async () => [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(resolveTarget({ baseUrl: 'https://api.example.test' }, { lookupFn }), TargetError);
  await assert.rejects(resolveTarget({ baseUrl: 'https://api.example.test', allowRemote: true }, { lookupFn }), /--allow-remote api\.example\.test/);
  await assert.rejects(resolveTarget({ baseUrl: 'https://api.example.test' }, { lookupFn, allowRemote: ['api.example.test'] }), TargetError);
  const ok = await resolveTarget({ baseUrl: 'https://api.example.test/v1/', allowRemote: true }, { lookupFn, allowRemote: ['API.example.test'] });
  assert.equal(ok.remote, true);
  assert.equal(ok.basePath, '/v1');
  assert.equal(ok.port, 443);
  // a name resolving to a mix of private and public addresses is treated as public
  const mixed = async () => [{ address: '10.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }];
  await assert.rejects(resolveTarget({ baseUrl: 'http://mixed.test' }, { lookupFn: mixed }), TargetError);
  await assert.rejects(resolveTarget({ baseUrl: 'http://user:pw@127.0.0.1' }), /credentials/);
  await assert.rejects(resolveTarget({ baseUrl: 'https://api.example.test', allowRemote: true, insecureTls: true }, { lookupFn, allowRemote: ['api.example.test'] }), /insecureTls/);
  const local = await resolveTarget({ baseUrl: 'http://127.0.0.1:9' });
  assert.equal(local.remote, false);
  assert.equal(local.address, '127.0.0.1');
});
