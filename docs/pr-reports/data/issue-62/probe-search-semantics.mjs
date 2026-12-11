// Issue #62 correctness probe: windowed short-term search preserves
// opts.harness / opts.since / opts.limit semantics, AND-of-terms matching and ts DESC ordering.
// Run: node --no-warnings docs/pr-reports/data/issue-62/probe-search-semantics.mjs
import { DatabaseSync } from 'node:sqlite';
import { ContextStore } from '../../../../src/context/store.ts';

const db = new DatabaseSync(':memory:');
const ctx = new ContextStore(db);
const add = (harness, seq, ts, text) => ctx.add({ harness, sessionId: 's1', seq, ts, role: 'user', text }, 'bench');
add('codex', 1, '2026-01-01T00:00:00Z', '美团 A');
add('claude-code', 2, '2026-02-01T00:00:00Z', '美团 B');
add('codex', 3, '2026-03-01T00:00:00Z', '美团 C');
add('codex', 4, '2026-04-01T00:00:00Z', '无关键词');
add('codex', 5, '2026-05-01T00:00:00Z', '美团外卖 D');
add('codex', 6, '2026-06-01T00:00:00Z', '美团外卖配送时间 E');

const texts = (hits) => hits.map((h) => h.text);
const checks = {
  tsDescOrder: JSON.stringify(texts(ctx.search('美团'))) === JSON.stringify(['美团外卖配送时间 E', '美团外卖 D', '美团 C', '美团 B', '美团 A']),
  harnessFilter: JSON.stringify(texts(ctx.search('美团', { harness: 'codex' }))) === JSON.stringify(['美团外卖配送时间 E', '美团外卖 D', '美团 C', '美团 A']),
  sinceFilter: JSON.stringify(texts(ctx.search('美团', { since: '2026-03-01T00:00:00Z' }))) === JSON.stringify(['美团外卖配送时间 E', '美团外卖 D', '美团 C']),
  limit: JSON.stringify(texts(ctx.search('美团', { limit: 2 }))) === JSON.stringify(['美团外卖配送时间 E', '美团外卖 D']),
  andOfShortTerms: JSON.stringify(texts(ctx.search('美团 外卖'))) === JSON.stringify(['美团外卖配送时间 E', '美团外卖 D']),
  mixedLongShortAnd: JSON.stringify(texts(ctx.search('美团 配送时间'))) === JSON.stringify(['美团外卖配送时间 E']),
  harnessAndSince: JSON.stringify(texts(ctx.search('美团', { harness: 'codex', since: '2026-02-01T00:00:00Z', limit: 1 }))) === JSON.stringify(['美团外卖配送时间 E']),
  ftsPathUnchanged: ctx.search('配送时间').length === 1,
  emptyQuery: ctx.search('   ').length === 0,
};
db.close();
const failed = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
console.log(JSON.stringify({ probe: 'search-window-semantics', node: process.version, checks, failed }, null, 2));
if (failed.length) process.exit(1);
