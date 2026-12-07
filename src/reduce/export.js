// Reproduction bundles: a directory someone else can run to see the same
// violation, with the recorded evidence next to it.

import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { buildReport } from '../viewer/report.js';
import { VERSION } from '../version.js';

/**
 * @param {{run: any, raw: any, dir: string, header?: string[], frequency?: any}} o
 */
export function exportBundle(o) {
  mkdirSync(o.dir, { recursive: true });
  const raw = structuredClone(o.raw);
  raw.race.schedule = { ...(raw.race.schedule ?? {}), seed: o.run.seed };
  const failed = o.run.invariants.filter((/** @type {any} */ i) => i.status === 'fail').map((/** @type {any} */ i) => i.id);
  const head = [
    `Racedrill reproduction for "${o.run.scenario.name}"`,
    `Recorded run ${o.run.id} (seed ${o.run.seed}) violated: ${failed.join(', ') || 'nothing'}`,
    ...(o.header ?? []),
    'The seed fixes the client-side schedule only. Server behaviour can differ between runs;',
    'run with --repeat to measure how often the violation reproduces.',
  ];
  const yamlText = head.map((l) => `# ${l}`).join('\n') + '\n' + YAML.stringify(raw, { lineWidth: 0 });
  writeFileSync(join(o.dir, 'scenario.yaml'), yamlText);
  writeFileSync(join(o.dir, 'recorded-run.json'), JSON.stringify(o.run, null, 1));
  writeFileSync(join(o.dir, 'timeline.html'), buildReport({ runs: [o.run] }));
  const sh = `#!/bin/sh
# Re-run the recorded scenario with the recorded seed, N times (default 20),
# and report how often each invariant is violated.
# Requires Racedrill ${VERSION} or later on PATH (see README.md).
# Override the target with RACEDRILL_BASE_URL=http://127.0.0.1:PORT
set -eu
cd "$(dirname "$0")"
N="\${1:-20}"
if [ -n "\${RACEDRILL_BASE_URL:-}" ]; then
  exec racedrill run scenario.yaml --seed ${o.run.seed} --repeat "$N" --base-url "$RACEDRILL_BASE_URL" --dir .racedrill
fi
exec racedrill run scenario.yaml --seed ${o.run.seed} --repeat "$N" --dir .racedrill
`;
  writeFileSync(join(o.dir, 'reproduce.sh'), sh);
  try { chmodSync(join(o.dir, 'reproduce.sh'), 0o755); } catch { /* windows */ }
  const freq = o.frequency ? `\nMeasured reproduction frequency when exported: ${o.frequency}\n` : '';
  writeFileSync(join(o.dir, 'README.md'), `# Reproduction: ${o.run.scenario.name}

Recorded run \`${o.run.id}\`, seed \`${o.run.seed}\`, verdict **${o.run.verdict}**.
Violated invariants: ${failed.length ? failed.map((f) => `\`${f}\``).join(', ') : 'none'}.
${freq}
## Files

- \`scenario.yaml\`: the scenario, with the seed pinned in \`race.schedule.seed\`.
- \`reproduce.sh\`: runs it N times (default 20) and prints the violation rate.
- \`recorded-run.json\`: every request, timing, response and invariant result from the original run (secrets redacted).
- \`timeline.html\`: the interactive timeline for the recorded run. Open it in a browser; it needs no network.

## Run it

\`\`\`sh
# start the service under test first, then:
RACEDRILL_BASE_URL=http://127.0.0.1:4310 ./reproduce.sh 20
# or directly
racedrill run scenario.yaml --seed ${o.run.seed} --repeat 20
\`\`\`

The seed fixes Racedrill's client-side schedule (release order and offsets).
It does not control the server, the operating system or the network, so a
violation that depends on server timing may reproduce only some of the time.
`);
  return { dir: o.dir, files: ['scenario.yaml', 'reproduce.sh', 'recorded-run.json', 'timeline.html', 'README.md'] };
}
