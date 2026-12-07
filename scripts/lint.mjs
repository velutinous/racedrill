// Dependency-free checks: every JS file parses, text files end with a newline
// and have no trailing whitespace or tabs, and no stray debugging output.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { spawnSync } from 'node:child_process';

const roots = ['bin', 'src', 'test', 'scripts', 'examples', 'docs', '.github'];
const files = [];
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else files.push(p); } };
for (const r of roots) walk(r);
for (const f of ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'NOTICE.md', 'PROGRESS.md', 'package.json']) files.push(f);
const problems = [];
for (const f of files) {
  const ext = extname(f);
  if (!['.js', '.mjs', '.cjs', '.json', '.md', '.yaml', '.yml', '.html'].includes(ext)) continue;
  const text = readFileSync(f, 'utf8');
  if (!text.endsWith('\n')) problems.push(`${f}: missing final newline`);
  text.split('\n').forEach((line, i) => {
    if (/[ \t]+$/.test(line)) problems.push(`${f}:${i + 1}: trailing whitespace`);
    if (/\t/.test(line) && ext !== '.md') problems.push(`${f}:${i + 1}: tab character`);
  });
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    if (r.status !== 0) problems.push(`${f}: ${r.stderr.split('\n').slice(0, 4).join(' ')}`);
    if (f.startsWith('src') && /\bdebugger\b/.test(text)) problems.push(`${f}: debugger statement`);
  }
  if (ext === '.json') { try { JSON.parse(text); } catch (e) { problems.push(`${f}: ${e.message}`); } }
}
if (problems.length) { console.error(problems.join('\n')); console.error(`\n${problems.length} problem(s)`); process.exit(1); }
console.log(`lint ok (${files.length} files)`);
