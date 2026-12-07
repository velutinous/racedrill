// Minimal HTTP/1.1 client with staged sending.
//
// Each request uses its own connection (Connection: close). The request is
// "staged" before the barrier:
//   last-byte  connection open, every byte except the final one written
//   full       connection open, nothing written
//   none       written immediately
// release() then writes the remainder. With TCP_NODELAY the final bytes of
// many staged requests leave the client within microseconds of each other,
// which removes most network jitter from the race window. This is the
// "last-byte synchronisation" technique described by James Kettle
// (PortSwigger, "Smashing the state machine", 2023) for HTTP/1.1.
//
// The client never follows redirects and never rejects: every outcome,
// including timeouts, resets and cancellation, resolves to a result object.

import net from 'node:net';
import tls from 'node:tls';

/**
 * @typedef {{
 *   queued: number, connected?: number, staged?: number, released?: number,
 *   firstByte?: number, done?: number,
 * }} Timings
 * @typedef {{
 *   status: number|null, statusText: string, headers: Record<string,string>,
 *   body: Buffer, truncated: boolean, error: null | {kind: string, message: string},
 *   timings: Timings, bytesSent: number,
 * }} HttpResult
 */

const CRLF = '\r\n';

/**
 * @param {{method: string, path: string, host: string, headers: Record<string,string>, body: Buffer|null}} r
 */
export function serialiseRequest(r) {
  const lines = [`${r.method} ${r.path} HTTP/1.1`];
  const lower = new Set(Object.keys(r.headers).map((k) => k.toLowerCase()));
  if (!lower.has('host')) lines.push(`Host: ${r.host}`);
  for (const [k, v] of Object.entries(r.headers)) {
    if (/[\r\n]/.test(k) || /[\r\n]/.test(String(v))) throw new Error(`header ${k} contains a line break`);
    lines.push(`${k}: ${v}`);
  }
  if (!lower.has('connection')) lines.push('Connection: close');
  if (r.body && !lower.has('content-length')) lines.push(`Content-Length: ${r.body.length}`);
  else if (!r.body && ['POST', 'PUT', 'PATCH'].includes(r.method) && !lower.has('content-length')) lines.push('Content-Length: 0');
  const head = Buffer.from(lines.join(CRLF) + CRLF + CRLF, 'latin1');
  return r.body ? Buffer.concat([head, r.body]) : head;
}

/**
 * @param {{
 *   protocol: 'http:'|'https:', address: string, port: number, servername: string, insecureTls?: boolean,
 *   method: string, path: string, hostHeader: string, headers: Record<string,string>, body: Buffer|null,
 *   hold: 'last-byte'|'full'|'none', timeoutMs: number, maxBodyBytes: number,
 *   signal?: AbortSignal, clock: () => number,
 * }} o
 * @returns {{ ready: Promise<boolean>, release: () => void, result: Promise<HttpResult>, timings: Timings }}
 */
export function stagedRequest(o) {
  /** @type {Timings} */
  const timings = { queued: o.clock() };
  const bytes = serialiseRequest({ method: o.method, path: o.path, host: o.hostHeader, headers: o.headers, body: o.body });
  let bytesSent = 0;
  let released = false;
  let finished = false;
  /** @type {net.Socket|tls.TLSSocket} */
  let sock;
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  /** @type {(v: boolean) => void} */
  let readyResolve;
  const ready = new Promise((r) => { readyResolve = r; });
  /** @type {(v: HttpResult) => void} */
  let resolveResult;
  const result = new Promise((r) => { resolveResult = r; });

  const parser = new ResponseParser(o.method, o.maxBodyBytes);

  /** @param {{kind: string, message: string}|null} error */
  const finish = (error) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', onAbort);
    timings.done = o.clock();
    readyResolve(false);
    try { sock?.destroy(); } catch { /* ignore */ }
    const r = parser.result();
    resolveResult({ ...r, error: error ?? r.error, timings, bytesSent });
  };
  const onAbort = () => finish({ kind: 'cancelled', message: 'run cancelled' });
  if (o.signal?.aborted) { queueMicrotask(onAbort); return { ready, release() {}, result, timings }; }
  o.signal?.addEventListener('abort', onAbort, { once: true });

  /** @param {Buffer} chunk */
  const write = (chunk) => { if (chunk.length && !sock.destroyed) { sock.write(chunk); bytesSent += chunk.length; } };

  const onConnect = () => {
    if (finished) return;
    timings.connected = o.clock();
    sock.setNoDelay(true);
    if (o.hold === 'last-byte') { write(bytes.subarray(0, bytes.length - 1)); timings.staged = o.clock(); }
    else if (o.hold === 'full') timings.staged = timings.connected;
    readyResolve(true);
    if (o.hold === 'none') doRelease();
  };

  const doRelease = () => {
    if (released || finished) return;
    released = true;
    timings.released = o.clock();
    write(o.hold === 'last-byte' ? bytes.subarray(bytes.length - 1) : bytes);
    clearTimeout(timer);
    timer = setTimeout(() => finish({ kind: 'timeout', message: `no complete response within ${o.timeoutMs} ms (client gave up; the server may still have processed the request)` }), o.timeoutMs);
  };

  const opts = { host: o.address, port: o.port };
  sock = o.protocol === 'https:'
    ? tls.connect({ ...opts, servername: net.isIP(o.servername) ? undefined : o.servername, rejectUnauthorized: !o.insecureTls, ALPNProtocols: ['http/1.1'] }, onConnect)
    : net.connect(opts, onConnect);
  timer = setTimeout(() => finish({ kind: 'connect-timeout', message: `could not connect within ${o.timeoutMs} ms` }), o.timeoutMs);
  sock.on('data', (/** @type {Buffer} */ chunk) => {
    if (timings.firstByte === undefined) timings.firstByte = o.clock();
    try {
      if (parser.push(chunk)) finish(null);
    } catch (e) { finish({ kind: 'protocol', message: /** @type {Error} */ (e).message }); }
  });
  sock.on('end', () => { parser.end(); finish(parser.complete ? null : parser.status === null ? { kind: 'reset', message: 'connection closed before a response' } : { kind: 'protocol', message: 'connection closed mid-response' }); });
  sock.on('error', (/** @type {NodeJS.ErrnoException} */ e) => {
    const kind = e.code === 'ECONNREFUSED' ? 'refused' : e.code === 'ECONNRESET' || e.code === 'EPIPE' ? 'reset' : e.code?.startsWith('ERR_TLS') || e.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || e.code === 'SELF_SIGNED_CERT_IN_CHAIN' ? 'tls' : 'network';
    finish({ kind, message: `${e.code ?? ''} ${e.message}`.trim() });
  });
  sock.on('close', () => finish(parser.complete ? null : { kind: 'reset', message: 'connection closed' }));

  return { ready, release: doRelease, result, timings };
}

/** Incremental HTTP/1.1 response parser (status line, headers, body). */
export class ResponseParser {
  /** @param {string} method @param {number} maxBodyBytes */
  constructor(method, maxBodyBytes) {
    this.method = method;
    this.max = maxBodyBytes;
    /** @type {Buffer} */
    this.buf = Buffer.alloc(0);
    /** @type {number|null} */
    this.status = null;
    this.statusText = '';
    /** @type {Record<string,string>} */
    this.headers = {};
    /** @type {Buffer[]} */
    this.bodyParts = [];
    this.bodyLen = 0;
    this.truncated = false;
    this.complete = false;
    /** @type {'head'|'length'|'chunked'|'close'|'done'} */
    this.mode = 'head';
    this.remaining = 0;
    /** @type {null | {kind: string, message: string}} */
    this.error = null;
  }

  /** @param {Buffer} b */
  addBody(b) {
    const room = this.max - this.bodyLen;
    if (b.length > room) { this.truncated = true; b = b.subarray(0, Math.max(0, room)); }
    if (b.length) { this.bodyParts.push(b); this.bodyLen += b.length; }
  }

  /** @param {Buffer} chunk @returns {boolean} true when the response is complete */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.mode === 'head') {
        const idx = this.buf.indexOf('\r\n\r\n');
        if (idx < 0) { if (this.buf.length > 65536) throw new Error('response headers larger than 64 KiB'); return false; }
        const head = this.buf.subarray(0, idx).toString('latin1');
        this.buf = this.buf.subarray(idx + 4);
        const [statusLine, ...lines] = head.split('\r\n');
        const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(statusLine);
        if (!m) throw new Error(`bad status line: ${statusLine.slice(0, 80)}`);
        const status = Number(m[1]);
        if (status >= 100 && status < 200 && status !== 101) continue; // interim response
        this.status = status;
        this.statusText = m[2] ?? '';
        for (const l of lines) {
          const c = l.indexOf(':');
          if (c <= 0) continue;
          const k = l.slice(0, c).trim().toLowerCase();
          const v = l.slice(c + 1).trim();
          this.headers[k] = this.headers[k] !== undefined ? `${this.headers[k]}, ${v}` : v;
        }
        if (this.method === 'HEAD' || status === 204 || status === 304) { this.mode = 'done'; }
        else if (/\bchunked\b/i.test(this.headers['transfer-encoding'] ?? '')) { this.mode = 'chunked'; this.remaining = -1; }
        else if (this.headers['content-length'] !== undefined) {
          const n = Number(this.headers['content-length']);
          if (!Number.isInteger(n) || n < 0) throw new Error('bad content-length');
          this.mode = n === 0 ? 'done' : 'length'; this.remaining = n;
        } else this.mode = 'close';
        continue;
      }
      if (this.mode === 'length') {
        const take = this.buf.subarray(0, this.remaining);
        this.addBody(take);
        this.remaining -= take.length;
        this.buf = this.buf.subarray(take.length);
        if (this.remaining === 0) { this.mode = 'done'; continue; }
        return false;
      }
      if (this.mode === 'chunked') {
        if (this.remaining === -1) {
          const idx = this.buf.indexOf('\r\n');
          if (idx < 0) return false;
          const size = parseInt(this.buf.subarray(0, idx).toString('latin1').split(';')[0].trim(), 16);
          if (Number.isNaN(size)) throw new Error('bad chunk size');
          this.buf = this.buf.subarray(idx + 2);
          if (size === 0) { this.mode = 'done'; continue; } // trailers ignored
          this.remaining = size;
        }
        if (this.buf.length < this.remaining + 2) {
          if (this.buf.length > this.remaining) return false;
          this.addBody(this.buf); this.remaining -= this.buf.length; this.buf = Buffer.alloc(0);
          return false;
        }
        this.addBody(this.buf.subarray(0, this.remaining));
        this.buf = this.buf.subarray(this.remaining + 2);
        this.remaining = -1;
        continue;
      }
      if (this.mode === 'close') { this.addBody(this.buf); this.buf = Buffer.alloc(0); return false; }
      if (this.mode === 'done') { this.complete = true; return true; }
    }
  }

  end() { if (this.mode === 'close') { this.mode = 'done'; this.complete = true; } }

  result() {
    return {
      status: this.status, statusText: this.statusText, headers: this.headers,
      body: Buffer.concat(this.bodyParts), truncated: this.truncated, error: this.error,
    };
  }
}
