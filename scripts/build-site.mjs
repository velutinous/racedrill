// Builds the static GitHub Pages site from a `racedrill demo --out <site>/demo`
// result: an index page that links the recorded timelines. Nothing on the
// site runs a backend; every page is a static recording.
// Usage: node scripts/build-site.mjs <site-dir>
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const site = process.argv[2] ?? 'site';
const demo = join(site, 'demo');
const summary = JSON.parse(readFileSync(join(demo, 'summary.json'), 'utf8'));
const sha = (process.env.GITHUB_SHA ?? 'local').slice(0, 7);
const repo = process.env.GITHUB_REPOSITORY ?? 'velutinous/racedrill';
const when = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const names = [...new Set(summary.results.map((r) => r.name))];
const row = (name) => {
  const f = summary.results.find((r) => r.mode === 'flawed' && r.name === name);
  const x = summary.results.find((r) => r.mode === 'fixed' && r.name === name);
  const cell = (r, mode) => {
    const s = r.summary;
    const bad = s.violatingRuns > 0;
    return `<td><a href="demo/${mode}-${esc(name)}.html">${bad ? `<span class="bad">violated in ${s.violatingRuns}/${s.completed}</span>` : `<span class="ok">held in ${s.completed}/${s.completed}</span>`}</a></td>`;
  };
  return `<tr><td><code>${esc(name)}</code></td>${cell(f, 'flawed')}${cell(x, 'fixed')}</tr>`;
};
const hasRepro = readdirSync(demo).includes('repro-idempotency');
writeFileSync(join(site, 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Racedrill demo recording</title>
<meta name="description" content="Static recording of racedrill demo: concurrency bugs found in a flawed sample API and verified fixed.">
<style>
body{margin:0;font:16px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0d1117;color:#e6edf3}
main{max-width:920px;margin:0 auto;padding:32px 20px}a{color:#58a6ff}h1{margin:0 0 4px}h1 b{color:#f0883e}
.banner{border:1px solid #d29922;background:#2a2112;border-radius:8px;padding:12px 16px;margin:18px 0}
table{border-collapse:collapse;width:100%;margin:16px 0}td,th{border-bottom:1px solid #2a3340;padding:8px 10px;text-align:left}
.bad{color:#f85149;font-weight:600}.ok{color:#3fb950;font-weight:600}code{font-family:ui-monospace,Menlo,Consolas,monospace}
pre{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:12px;overflow:auto}.muted{color:#8b949e}
</style></head><body><main>
<h1><b>Race</b>drill demo recording</h1>
<p class="muted">Concurrency testing for HTTP/JSON APIs · <a href="https://github.com/${esc(repo)}">source on GitHub</a></p>
<div class="banner"><b>This is a static recording, not a live service.</b> GitHub Actions ran <code>racedrill demo</code>
(Racedrill ${esc(summary.racedrill)}, ${summary.repeat} runs per scenario, seeds ${summary.seed}–${summary.seed + summary.repeat - 1}) against the bundled
sample shop service on the runner's 127.0.0.1, then saved the timelines below. Commit <code>${esc(sha)}</code>, ${esc(when)}.
GitHub Pages only serves these HTML files.</div>
<p>The sample service has six deliberate concurrency bugs. Each scenario runs against the flawed version and against the fixed one. Click a result to open its interactive timeline.</p>
<table><tr><th>Scenario</th><th>Flawed service</th><th>Fixed service</th></tr>
${names.map(row).join('\n')}
</table>
${hasRepro ? '<p>The demo also reduced one failure to a minimal scenario: <a href="demo/repro-idempotency/timeline.html">timeline</a> · <a href="demo/repro-idempotency/scenario.yaml">minimal scenario.yaml</a> · <a href="demo/repro-idempotency/README.md">bundle README</a>.</p>' : ''}
<h2>Run it yourself</h2>
<pre><code>npm install -g https://github.com/${esc(repo)}/releases/download/v${esc(summary.racedrill)}/racedrill-${esc(summary.racedrill)}.tgz
racedrill demo</code></pre>
<p class="muted">Rates are from one CI machine at one time. A seed fixes Racedrill's client-side schedule, not the server's execution order.</p>
</main></body></html>
`);
console.log(`site written to ${site}/index.html (${names.length} scenarios)`);
