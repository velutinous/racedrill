// Run persistence: JSON files under a Racedrill directory (default ./.racedrill).
// Writes are atomic (temp file + rename), so an interrupted run never leaves
// a half-written record behind.

import { mkdirSync, writeFileSync, renameSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';

export class Store {
  /** @param {string} [dir] */
  constructor(dir = '.racedrill') {
    this.dir = resolve(dir);
  }
  /** @param {string} sub */
  path(sub) { return join(this.dir, sub); }

  /** @param {string} sub @param {string} name @param {any} data */
  write(sub, name, data) {
    const d = this.path(sub);
    mkdirSync(d, { recursive: true });
    const file = join(d, `${name}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 1));
    renameSync(tmp, file);
    return file;
  }

  /** @param {any} run */
  saveRun(run) { return this.write('runs', run.id, run); }
  /** @param {any} batch */
  saveBatch(batch) { return this.write('batches', batch.id, batch); }

  /**
   * Load a run by id, unique id prefix, "latest", or a path to a run JSON.
   * @param {string} ref
   */
  loadRun(ref) {
    if (ref.endsWith('.json') && existsSync(ref)) return JSON.parse(readFileSync(ref, 'utf8'));
    const ids = this.listIds('runs');
    if (!ids.length) throw new Error(`no recorded runs in ${this.dir}`);
    let id;
    if (ref === 'latest' || ref === 'last') id = this.listRuns(1)[0]?.id;
    else if (ref === 'latest-fail') id = this.listRuns(500).find((r) => r.verdict === 'fail')?.id;
    else {
      const m = ids.filter((x) => x === ref || x.startsWith(ref));
      if (m.length > 1 && !m.includes(ref)) throw new Error(`run id prefix '${ref}' is ambiguous (${m.length} matches)`);
      id = m.includes(ref) ? ref : m[0];
    }
    if (!id) throw new Error(`no run matching '${ref}' in ${this.dir}`);
    return JSON.parse(readFileSync(join(this.path('runs'), `${id}.json`), 'utf8'));
  }

  /** @param {string} sub */
  listIds(sub) {
    const d = this.path(sub);
    if (!existsSync(d)) return [];
    return readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => basename(f, '.json'));
  }

  /** Newest first. @param {number} [limit] */
  listRuns(limit = 50) {
    const d = this.path('runs');
    return this.listIds('runs')
      .map((id) => ({ id, mtime: statSync(join(d, `${id}.json`)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
      .map(({ id }) => {
        try {
          const r = JSON.parse(readFileSync(join(d, `${id}.json`), 'utf8'));
          return { id, scenario: r.scenario?.name, seed: r.seed, verdict: r.verdict, startedAt: r.startedAt, failed: (r.invariants ?? []).filter((/** @type {any} */ i) => i.status === 'fail').map((/** @type {any} */ i) => i.id) };
        } catch { return { id, scenario: '?', seed: null, verdict: 'unreadable', startedAt: null, failed: [] }; }
      });
  }
}
