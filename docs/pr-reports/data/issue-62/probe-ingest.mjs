// Issue #62 probe 2: ContextStore.add ingest throughput.
// In-memory DatabaseSync, transaction-wrapped add() of 20,000 records
// (200 sessions, mixed roles, ~100-char Chinese texts). Run twice, report the second.
// Run: node --no-warnings docs/pr-reports/data/issue-62/probe-ingest.mjs
import { DatabaseSync } from 'node:sqlite';
import { ContextStore } from '../../../../src/context/store.ts';
import { fill } from './dataset.mjs';

const N = 20_000;
const SESSIONS = 200;

function run() {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  const t0 = performance.now();
  fill(ctx, N, SESSIONS);
  const ms = performance.now() - t0;
  const count = db.prepare('SELECT COUNT(*) AS c FROM ctx_records').get().c;
  if (count !== N) throw new Error(`expected ${N} records, got ${count}`);
  db.close();
  return { ms: Number(ms.toFixed(1)), recordsPerSec: Math.round(N / (ms / 1000)) };
}

const first = run();
const second = run();
console.log(JSON.stringify({
  probe: 'ingest-20k-transaction',
  node: process.version,
  records: N,
  sessions: SESSIONS,
  first,
  second,
  reported: second,
}, null, 2));
