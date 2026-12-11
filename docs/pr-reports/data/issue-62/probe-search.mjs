// Issue #62 probe 3: ContextStore.search rare-word latency.
// 100k records, zero-hit queries 「量子」 and 「量子 纠缠」 (short terms → LIKE path).
// Also checks semantics: a recent hit must be found; a very old record outside the
// bounded id-window may be missed after the optimization (same tradeoff as recall).
// Run: node --no-warnings docs/pr-reports/data/issue-62/probe-search.mjs
import { DatabaseSync } from 'node:sqlite';
import { ContextStore } from '../../../../src/context/store.ts';
import { fill, text } from './dataset.mjs';

const N = 100_000;
const SESSIONS = 500;
const db = new DatabaseSync(':memory:');
const ctx = new ContextStore(db);
fill(ctx, N, SESSIONS);

const queries = {};
for (const q of ['量子', '量子 纠缠']) {
  const warm = ctx.search(q, { limit: 10 });
  if (warm.length !== 0) throw new Error(`expected zero hits for ${q}, got ${warm.length}`);
  const times = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const hits = ctx.search(q, { limit: 10 });
    times.push(Number((performance.now() - t0).toFixed(2)));
    if (hits.length !== 0) throw new Error(`expected zero hits for ${q}`);
  }
  const sorted = [...times].sort((a, b) => a - b);
  queries[q] = {
    hits: 0,
    timesMs: times,
    avgMs: Number((times.reduce((a, b) => a + b, 0) / times.length).toFixed(2)),
    medianMs: sorted[Math.floor(sorted.length / 2)],
  };
}

// Recent hit: appended after the 100k filler, must be found before AND after.
ctx.add({ harness: 'codex', sessionId: 'recent-probe', seq: 1, ts: new Date(Date.UTC(2026, 5, 1)).toISOString(), role: 'user', text: '量子计算的最新进展综述' }, 'bench');
const recentHits = ctx.search('量子', { limit: 10 });
const recentHitFound = recentHits.some((h) => h.text.includes('量子计算的最新进展'));

// Old record outside the window: first record of a 30k-record store.
const db2 = new DatabaseSync(':memory:');
const ctx2 = new ContextStore(db2);
ctx2.add({ harness: 'claude-code', sessionId: 'old-probe', seq: 1, ts: new Date(Date.UTC(2025, 0, 1)).toISOString(), role: 'user', text: '量子旧记录探针：窗口之外的古老对话' }, 'bench');
fill(ctx2, 29_999, 500);
const oldHits = ctx2.search('量子', { limit: 10 });
const oldRecordFound = oldHits.some((h) => h.text.includes('量子旧记录探针'));
db2.close();
db.close();

console.log(JSON.stringify({
  probe: 'search-rare-word-100k',
  node: process.version,
  records: N,
  sessions: SESSIONS,
  queries,
  semantics: { recentHitFound, oldRecordFound, oldRecordNote: 'old record sits at id 1 of 30k; a 20k recent-id window misses it after the optimization (documented tradeoff, same as recall)' },
}, null, 2));
