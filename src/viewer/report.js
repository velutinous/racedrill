// Build the self-contained HTML timeline report, and serve recorded runs on
// loopback for `racedrill view`.

import { readFileSync } from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';

const TEMPLATE = readFileSync(new URL('./template.html', import.meta.url), 'utf8');

/**
 * @param {{runs: any[], batch?: any}} data
 * @returns {string}
 */
export function buildReport(data) {
  // Escape so the JSON can never close the <script> element or start a comment.
  const json = JSON.stringify(data)
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return TEMPLATE.replace('/*__RACEDRILL_DATA__*/', () => json);
}

/**
 * Serve reports for stored runs on 127.0.0.1. The URL carries a random token
 * so other local users or web pages cannot read recordings by guessing ports.
 * @param {import('../record/store.js').Store} store @param {{port?: number}} [opts]
 */
export function serveRuns(store, opts = {}) {
  const token = randomBytes(12).toString('hex');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const sec = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };
    if (url.searchParams.get('t') !== token) { res.writeHead(403, sec); res.end('forbidden'); return; }
    if (req.method !== 'GET') { res.writeHead(405, sec); res.end(); return; }
    if (url.pathname === '/') {
      const list = store.listRuns(200);
      const rows = list.map((r) => `<tr><td><a href="/run/${encodeURIComponent(r.id)}?t=${token}">${esc(r.id)}</a></td><td>${esc(r.scenario)}</td><td>${esc(r.seed)}</td><td class="${esc(r.verdict)}">${esc(r.verdict)}</td><td>${esc(r.failed.join(', '))}</td></tr>`).join('');
      res.writeHead(200, { ...sec, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
      res.end(`<!doctype html><meta charset="utf-8"><title>Racedrill runs</title><style>body{font:14px system-ui;margin:24px;background:#0d1117;color:#e6edf3}a{color:#58a6ff}table{border-collapse:collapse}td,th{padding:4px 10px;border-bottom:1px solid #2a3340;text-align:left}.fail{color:#f85149}.pass{color:#3fb950}.error,.cancelled{color:#d29922}</style><h1>Racedrill runs</h1><p>${esc(store.dir)}</p><table><tr><th>Run</th><th>Scenario</th><th>Seed</th><th>Verdict</th><th>Violated</th></tr>${rows || '<tr><td colspan=5>No runs recorded yet.</td></tr>'}</table>`);
      return;
    }
    const m = /^\/run\/([^/]+)$/.exec(url.pathname);
    if (m) {
      try {
        const run = store.loadRun(decodeURIComponent(m[1]));
        res.writeHead(200, { ...sec, 'content-type': 'text/html; charset=utf-8' });
        res.end(buildReport({ runs: [run] }));
      } catch (e) { res.writeHead(404, sec); res.end(String(/** @type {Error} */ (e).message)); }
      return;
    }
    res.writeHead(404, sec); res.end('not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      const a = /** @type {import('node:net').AddressInfo} */ (server.address());
      resolve({ server, url: `http://127.0.0.1:${a.port}/?t=${token}`, token, port: a.port });
    });
  });
}

/** @param {any} s */
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c)); }
