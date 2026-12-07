// "Shop" fixture: a small HTTP/JSON service with deliberate concurrency bugs
// (mode "flawed") and their corrections (mode "fixed"). It exists so Racedrill
// can be demonstrated and tested end to end without touching any real
// service. State lives in memory; POST /__reset restores it.
//
// Every bug is the classic shape: check, then await (simulated database
// latency), then act on the stale check. The fixes make the check and the
// act happen without an await in between, or reserve before awaiting.

import http from 'node:http';

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{mode?: 'flawed'|'fixed', port?: number, host?: string, latencyMs?: number, replicaLagMs?: number, chargeMs?: number}} [opts]
 */
export function createShop(opts = {}) {
  const mode = opts.mode ?? 'flawed';
  if (mode !== 'flawed' && mode !== 'fixed') throw new Error(`mode must be flawed or fixed, got ${mode}`);
  const latency = opts.latencyMs ?? 4;
  const replicaLag = opts.replicaLagMs ?? 60;
  const chargeMs = opts.chargeMs ?? 150;
  const db = () => sleep(latency / 2 + Math.random() * latency);
  const t0 = process.hrtime.bigint();
  const now = () => Math.round(Number(process.hrtime.bigint() - t0) / 1e3) / 1e3;

  /** @type {any} */
  let S;
  function reset(/** @type {any} */ body = {}) {
    S = {
      seq: 0,
      events: /** @type {any[]} */ ([]),
      orders: /** @type {any[]} */ ([]),
      charges: /** @type {any[]} */ ([]),
      idem: new Map(),
      chargeKeys: new Map(),
      counters: new Map([['c1', { value: 0, version: 1 }]]),
      items: new Map([['sku-1', { stock: Number.isInteger(body.stock) ? body.stock : 3 }]]),
      seats: new Map([['7A', { holder: null }], ['7B', { holder: null }]]),
      primary: new Map([['p1', { name: 'initial', version: 1 }]]),
      replica: new Map([['p1', { name: 'initial', version: 1 }]]),
      nextId: 1,
    };
  }
  reset();

  /** @param {string} type @param {string|undefined} requestId @param {any} [detail] */
  const event = (type, requestId, detail) => { S.events.push({ seq: ++S.seq, at: now(), type, requestId: requestId ?? null, ...(detail ? { detail } : {}) }); };

  /** @param {http.ServerResponse} res @param {number} status @param {any} body @param {Record<string,string>} [headers] */
  const send = (res, status, body, headers = {}) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers });
    res.end(text);
  };

  /** @param {http.IncomingMessage} req */
  const readJson = (req) => new Promise((resolve, reject) => {
    let size = 0; const parts = /** @type {Buffer[]} */ ([]);
    req.on('data', (c) => { size += c.length; if (size > 65536) { reject(new Error('body too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { const t = Buffer.concat(parts).toString('utf8'); if (!t) return resolve({}); try { resolve(JSON.parse(t)); } catch { reject(new Error('invalid JSON')); } });
    req.on('error', reject);
  });

  /** @type {[string, RegExp, (ctx: any) => Promise<void>|void][]} */
  const routes = [
    ['GET', /^\/health$/, ({ res }) => send(res, 200, { ok: true, mode })],
    ['POST', /^\/__reset$/, ({ res, body }) => { reset(body); send(res, 200, { ok: true, mode }); }],
    ['GET', /^\/__events$/, ({ res }) => send(res, 200, { events: S.events })],

    // 1. Idempotency keys under concurrency.
    ['POST', /^\/payments$/, async ({ req, res, body, rid }) => {
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !key) return send(res, 400, { error: 'Idempotency-Key header required' });
      const fp = JSON.stringify([body.ref, body.amount]);
      if (mode === 'flawed') {
        const prior = S.idem.get(key);
        if (prior) return send(res, prior.status, prior.body, { 'idempotent-replayed': 'true' });
        await db(); // e.g. fraud check / payment provider call
        const order = { id: `ord_${S.nextId++}`, ref: body.ref, amount: body.amount };
        S.orders.push(order);
        event('order.created', rid, { order: order.id, ref: body.ref });
        const out = { status: 201, body: { orderId: order.id, ref: body.ref } };
        S.idem.set(key, out);
        return send(res, out.status, out.body);
      }
      let entry = S.idem.get(key);
      if (entry) {
        if (entry.fp !== fp) return send(res, 422, { error: 'Idempotency-Key reused with a different request' });
        const out = await entry.promise;
        return send(res, out.status, out.body, { 'idempotent-replayed': 'true' });
      }
      entry = { fp, promise: /** @type {Promise<any>} */ (Promise.resolve()) };
      S.idem.set(key, entry); // reserve before awaiting
      entry.promise = (async () => {
        await db();
        const order = { id: `ord_${S.nextId++}`, ref: body.ref, amount: body.amount };
        S.orders.push(order);
        event('order.created', rid, { order: order.id, ref: body.ref });
        return { status: 201, body: { orderId: order.id, ref: body.ref } };
      })();
      const out = await entry.promise;
      return send(res, out.status, out.body);
    }],
    ['GET', /^\/orders$/, ({ res, url }) => {
      const ref = url.searchParams.get('ref');
      send(res, 200, { orders: S.orders.filter((/** @type {any} */ o) => !ref || o.ref === ref) });
    }],

    // 2. Retry after a client timeout: slow charge, client gives up and retries.
    ['POST', /^\/charges$/, async ({ req, res, body, rid }) => {
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !key) return send(res, 400, { error: 'Idempotency-Key header required' });
      const prior = S.chargeKeys.get(key);
      if (prior?.done) return send(res, prior.status, prior.body, { 'idempotent-replayed': 'true' });
      if (mode === 'fixed') {
        if (prior) return send(res, 409, { error: 'a request with this Idempotency-Key is still in progress; retry later' });
        S.chargeKeys.set(key, { done: false });
      }
      await sleep(chargeMs); // slow downstream provider
      const charge = { id: `ch_${S.nextId++}`, ref: body.ref, amount: body.amount };
      S.charges.push(charge);
      event('charge.created', rid, { charge: charge.id, ref: body.ref });
      const out = { done: true, status: 201, body: { chargeId: charge.id, ref: body.ref } };
      S.chargeKeys.set(key, out); // flawed: key only recorded after completion
      send(res, out.status, out.body);
    }],
    ['GET', /^\/charges$/, ({ res, url }) => {
      const ref = url.searchParams.get('ref');
      send(res, 200, { charges: S.charges.filter((/** @type {any} */ c) => !ref || c.ref === ref) });
    }],

    // 3. Concurrent updates to one resource (read-modify-write).
    ['GET', /^\/counters\/([\w-]+)$/, ({ res, m }) => {
      const c = S.counters.get(m[1]);
      if (!c) return send(res, 404, { error: 'no such counter' });
      send(res, 200, { id: m[1], value: c.value, version: c.version }, { etag: `"${c.version}"` });
    }],
    ['PUT', /^\/counters\/([\w-]+)$/, async ({ req, res, body, m, rid }) => {
      const c = S.counters.get(m[1]);
      if (!c) return send(res, 404, { error: 'no such counter' });
      if (typeof body.value !== 'number') return send(res, 400, { error: 'value must be a number' });
      const ifMatch = req.headers['if-match'];
      if (mode === 'fixed' && !ifMatch) return send(res, 428, { error: 'If-Match required' });
      await db();
      if (mode === 'fixed' && ifMatch !== `"${c.version}"`) {
        event('counter.conflict', rid, { expected: ifMatch, actual: c.version });
        return send(res, 412, { error: 'version mismatch', version: c.version });
      }
      c.value = body.value; c.version += 1; // flawed: blind overwrite
      event('counter.write', rid, { value: c.value, version: c.version });
      send(res, 200, { id: m[1], value: c.value, version: c.version }, { etag: `"${c.version}"` });
    }],

    // 4. Inventory: stock must never go negative.
    ['GET', /^\/items\/([\w-]+)$/, ({ res, m }) => {
      const it = S.items.get(m[1]);
      if (!it) return send(res, 404, { error: 'no such item' });
      send(res, 200, { sku: m[1], stock: it.stock });
    }],
    ['POST', /^\/items\/([\w-]+)\/purchase$/, async ({ res, body, m, rid }) => {
      const it = S.items.get(m[1]);
      if (!it) return send(res, 404, { error: 'no such item' });
      const qty = Number.isInteger(body.qty) && body.qty > 0 ? body.qty : 1;
      if (it.stock < qty) return send(res, 409, { error: 'out of stock' });
      await db(); // payment authorisation
      if (mode === 'fixed' && it.stock < qty) return send(res, 409, { error: 'out of stock' });
      it.stock -= qty;
      event('stock.decrement', rid, { sku: m[1], stock: it.stock });
      send(res, 201, { sku: m[1], qty, remaining: it.stock, user: body.user ?? null });
    }],

    // 5. Competing reservations.
    ['GET', /^\/seats\/([\w-]+)$/, ({ res, m }) => {
      const s = S.seats.get(m[1]);
      if (!s) return send(res, 404, { error: 'no such seat' });
      send(res, 200, { seat: m[1], holder: s.holder });
    }],
    ['POST', /^\/seats\/([\w-]+)\/reserve$/, async ({ res, body, m, rid }) => {
      const s = S.seats.get(m[1]);
      if (!s) return send(res, 404, { error: 'no such seat' });
      if (typeof body.user !== 'string') return send(res, 400, { error: 'user required' });
      if (s.holder) return send(res, 409, { error: 'seat taken' });
      if (mode === 'fixed') s.holder = body.user; // claim before awaiting
      await db();
      s.holder = body.user;
      event('seat.assigned', rid, { seat: m[1], user: body.user });
      send(res, 200, { seat: m[1], holder: body.user });
    }],

    // 6. Read-after-write with an asynchronously replicated read model.
    ['PUT', /^\/profiles\/([\w-]+)$/, async ({ res, body, m, rid }) => {
      const p = S.primary.get(m[1]);
      if (!p) return send(res, 404, { error: 'no such profile' });
      await db();
      p.name = String(body.name ?? ''); p.version += 1;
      const snap = { ...p };
      event('profile.write', rid, { version: snap.version });
      setTimeout(() => { const r = S.replica.get(m[1]); if (r.version < snap.version) S.replica.set(m[1], snap); }, replicaLag);
      send(res, 200, { id: m[1], ...snap });
    }],
    ['GET', /^\/profiles\/([\w-]+)$/, ({ res, m, url, rid }) => {
      const id = m[1];
      if (!S.primary.has(id)) return send(res, 404, { error: 'no such profile' });
      const min = Number(url.searchParams.get('minVersion') ?? 0);
      let p = S.replica.get(id); let source = 'replica';
      if (mode === 'fixed' && p.version < min) { p = S.primary.get(id); source = 'primary'; }
      event('profile.read', rid, { version: p.version, source });
      send(res, 200, { id, ...p, source });
    }],
  ];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const rid = /** @type {string|undefined} */ (req.headers['x-racedrill-request']);
    try {
      for (const [method, re, fn] of routes) {
        const m = re.exec(url.pathname);
        if (!m) continue;
        if (req.method !== method) continue;
        const body = method === 'GET' ? {} : await readJson(req);
        if (!url.pathname.startsWith('/__')) event('recv', rid, { method, path: url.pathname });
        return await fn({ req, res, body, m, url, rid });
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) send(res, 400, { error: /** @type {Error} */ (e).message });
    }
  });
  server.keepAliveTimeout = 1000;

  return {
    server,
    mode,
    /** @returns {Promise<string>} */
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => {
          const a = /** @type {import('node:net').AddressInfo} */ (server.address());
          resolve(`http://${a.address.includes(':') ? `[${a.address}]` : a.address}:${a.port}`);
        });
      });
    },
    close() { return new Promise((r) => { server.closeAllConnections?.(); server.close(() => r(undefined)); }); },
  };
}
