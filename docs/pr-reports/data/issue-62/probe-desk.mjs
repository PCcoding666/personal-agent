// Issue #62 probe 1: LocalDesk.exec login-shell tax.
// 20 sequential exec('echo ok') against a fresh LocalDesk with a tmp workDir.
// Run: node --no-warnings docs/pr-reports/data/issue-62/probe-desk.mjs
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDesk } from '../../../../src/computer/desk.ts';

const workDir = mkdtempSync(join(tmpdir(), 'pa-issue62-desk-'));
const desk = new LocalDesk({ workDir });
const times = [];
for (let i = 0; i < 20; i++) {
  const t0 = performance.now();
  const r = await desk.exec('echo ok');
  const dt = performance.now() - t0;
  if (r.code !== 0 || r.stdout.trim() !== 'ok' || r.timedOut) throw new Error(`unexpected exec result: ${JSON.stringify(r)}`);
  times.push(Number(dt.toFixed(2)));
}
const sum = times.reduce((a, b) => a + b, 0);
const sorted = [...times].sort((a, b) => a - b);
const steady = times.slice(1);
console.log(JSON.stringify({
  probe: 'desk-exec-echo-ok-x20',
  node: process.version,
  count: times.length,
  firstMs: times[0],
  totalMs: Number(sum.toFixed(1)),
  avgMs: Number((sum / times.length).toFixed(2)),
  medianMs: sorted[Math.floor(sorted.length / 2)],
  steadyAvgMs: Number((steady.reduce((a, b) => a + b, 0) / steady.length).toFixed(2)),
  timesMs: times,
}, null, 2));
