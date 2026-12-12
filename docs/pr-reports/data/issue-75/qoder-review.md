1 warning loading skill configs. Use /skills to see details.
# Independent review — Issue #75 (statement-cache cap + LRU)

Reviewer note: implementation by Qwen/DSH was not trusted; every claim below was re-derived from the diff, runtime behavior, and independent probes. Repo HEAD `7e5aca4` (PR tip), base `origin/main` `85609a3`. Only `src/context/store.ts` + new `test/context-stmt-cache.test.ts` are code; `recall.ts`/guards/property untouched (verified by `git diff --name-status`).

## 1. GO/NO-GO

**GO.** All required behavior is correct, bounded, and regression-free. Both mandated mutations reproduce exactly; working tree restored to a zero-byte diff. Findings are informational / low, none blocking.

## 2. Findings (≤8)

Line-by-line assessment:

| Claim | Verdict |
|---|---|
| Term cap `slice(0, 12)` correct (after split/filter, before empty check; caps LIKE ≤12×4 and FTS) | ✅ correct |
| LRU `lastUsed` via monotonic `stmtClock`, not `Date.now` | ✅ `++this.stmtClock`; probing with `Date.now` poisoned still works |
| Eviction only at prepare time; no UDF/authorizer reentrancy; candidates idle | ✅ sole caller is `prepare()`; repo-wide grep found no `.function`/authorizer; all internal exec is synchronous `.run/.get/.all`; no internal `iterate` callers |
| `openIterators > 0` skipped (in-use never evicted) | ✅ pinned entry survives 300-shape pressure |
| create-iterator-then-pin (arg-error throw leaves no pin) | ✅ `iterate()` throws before increment; `openIterators` stays 0 |
| `next()` done/throw + `return()` finally release | ✅ all three paths verified (incl. mid-stream SQL error) |
| Abandoned iterator permanently pins (disclosed) | ✅ matches comment; unreachable from public API (no internal `iterate`) |
| `finalizeStatement` optional `close?.()` + GC fallback | ✅ on Node v26.4.0 `typeof StatementSync.prototype.close === 'undefined'`; WeakRef GC test passes |
| #62 `close()` semantics preserved | ✅ finalized/db-not-open errors + cache size unchanged |
| Remaining unbounded paths (role-IN/FTS/recentSessions) | ✅ none; measured 68 reachable shapes, 60 headroom |

Findings:

1. **Low — `src/context/store.ts:154-164`**: the comment "全部被占用时暂时超出上限" is not what happens. With all 128 entries pinned, a newly prepared shape is the only idle candidate and is immediately evicted (`newShapeCached=false`, size stays 128). Harmless on v26.4.0 (no `close()`, strong local ref survives `.all()`), but **on a future Node exposing `StatementSync.close()`**, `finalizeStatement` would close the just-prepared statement inside `prepare()` before the caller runs it. Only reachable via whitebox + 128 concurrent iterators; public API never calls `iterate`. Suggest pinning the new entry during eviction or fixing the comment.
2. **Info — `src/context/store.ts:112-151`**: abandoned iterator is permanently pinned (documented). No internal caller uses `iterate`, so not reachable today.
3. **Info — `src/context/store.ts:53-55`**: budget comment says "static ≈10"; measured 11 static + 1 MAX(id) + 48 LIKE + 4 FTS + 4 recentSessions = **68** (≈67 claimed). 60 headroom, no semantic impact.
4. **Info — `src/context/store.ts:162`**: `if (!oldest) break;` is effectively unreachable while `size > LIMIT` (new entry is always idle). Harmless defensive code.
5. **Info — `src/context/store.ts:324-332`**: `MakeWeak` → `sqlite3_finalize` is asserted from Node internals; not source-inspected here, but empirically validated (runtime shows no `close`, WeakRef subprocess proves no residual refs).

## 3. Commands + outputs

```
$ npm run typecheck
> tsc --noEmit                    # exit 0, no errors

$ CI=true node --no-warnings --test test/context-stmt-cache.test.ts test/recall-perf.test.ts test/connectors.test.ts
ℹ tests 17   ℹ pass 17   ℹ fail 0   ℹ skipped 0

$ node --no-warnings docs/pr-reports/data/issue-62/probe-search-semantics.mjs
{ "checks": {/* all 9 true */}, "failed": [] }

$ node --no-warnings docs/pr-reports/data/issue-62/probe-ingest.mjs   (run twice, report 2nd)
run1 second: {ms:516.9, recordsPerSec:38696}
run2 second: {ms:678.7, recordsPerSec:29467}          # load-dependent; baseline was 29,144

$ node --no-warnings --expose-gc /tmp/qoder-75-probes/probe-adversarial.mjs
allPass=true  (13/13 groups, table in §5)

$ node --no-warnings /tmp/qoder-75-probes/probe-shape-budget.mjs
finalSize=68, likeShapes=48, noEvictions=true, headroom=60

$ node --no-warnings /tmp/qoder-75-probes/probe-ab-ingest.mjs        # same-process paired A/B
baselineMs median 471.3 → currentMs median 447.6; throughputRatio_median 1.0176
currentCacheSizeAfterFill: 2

$ node -e "typeof StatementSync.prototype.close"   → undefined
  iterator next/return live on prototype; iterate(...too many args) → ERR_SQLITE_ERROR

$ git diff -- src/context/store.ts | wc -c   → 0
$ git status --porcelain                     → only pre-existing ?? node_modules, ?? docs/pr-reports/data/issue-76/
```

No commits/push/branch/reset/stash/checkout; scratch only in `/tmp/qoder-75-probes/`.

## 4. Mutation tables (both, manual edit + manual restore)

**(a) remove `slice(0, MAX_SEARCH_TERMS)` (`store.ts:268`)**

| | |
|---|---|
| Result | tests 9, **pass 8, fail 1** |
| Failing | `search 词数上限：13 词查询保留前 12 词…` |
| Restore | manual edit → `git diff` 0 bytes → 9/9 green |

**(b) `return;` as first line of `evictIdleStatements()` (`store.ts:155`)**

| | |
|---|---|
| Result | tests 9, **pass 2, fail 7** |
| Failing | 对抗形状≤128；LRU 顺序；迭代器占用；return 释放；参数错不泄漏；role-IN 有界；GC finalize |
| Passing | 13 词上限；close 语义 |
| Restore | manual edit → `git diff` 0 bytes → 9/9 and 17/17 green |

## 5. Probe table + supplementary source

| Probe | Purpose | Result |
|---|---|---|
| termCap13Like | 13th term dropped, 12 LIKE clauses, 14-term reuses shape | PASS |
| termCap13Fts | 13 long terms → FTS with 12 | PASS |
| semanticsUnchanged12 | AND/harness/since/limit/ts DESC (6 assertions) | PASS |
| cacheBoundedShapes | 48 LIKE + 4 FTS + 4 recentSessions + 300 role-IN | PASS, max=128 |
| lruOrderAndClock | touch survives, oldest idle evicted, recompile; `Date.now` poisoned | PASS |
| iteratorPin | pinned across 300 shapes, drain releases | PASS |
| iterateArgThrowNoPin | arg throw leaves 0 pins | PASS |
| iteratorReturnReleases | `return()` releases, evictable | PASS |
| allPinnedEdge | 128 pinned + new shape: new evicted, pinned survive, stmt still executes | PASS (finding 1) |
| abandonedIteratorPinned | perpetual pin (disclosed) | PASS |
| closeSemantics | #62 errors unchanged, no cache mutation | PASS |
| iteratorNextThrowReleases | mid-stream SQL error releases pin | PASS |
| iteratorNoDoubleRelease | done + extra next/return never negative | PASS |
| shape-budget | 68 shapes, 48 LIKE, no eviction, headroom 60 | PASS |
| paired A/B ingest | current/baseline throughput ratio | 1.0176 (no regression) |

Source (scratch, not committed): `/tmp/qoder-75-probes/probe-adversarial.mjs`, `probe-shape-budget.mjs`, `probe-ab-ingest.mjs` (baseline sources extracted via `git show origin/main:src/context/*` into `/tmp/qoder-75-probes/baseline/`).

<details><summary><b>probe-adversarial.mjs</b> (full source)</summary>

```js
// Independent adversarial probe for #75 (statement-cache cap + LRU).
// Run: node --no-warnings --expose-gc /tmp/qoder-75-probes/probe-adversarial.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ContextStore } from '<repo>/src/context/store.ts';

const LIMIT = 128;
const results = {};
const record = (name, fn) => {
  try {
    const info = fn();
    results[name] = { pass: true, ...(info || {}) };
  } catch (e) {
    results[name] = { pass: false, error: String(e && e.message || e) };
  }
};

const mk = () => {
  const db = new DatabaseSync(':memory:');
  return { db, ctx: new ContextStore(db) };
};
const add = (ctx, sessionId, seq, role, text, harness = 'h') =>
  ctx.add({ harness, sessionId, seq, ts: `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z`, role, text }, 'probe');
const size = (ctx) => ctx.stmts.size;
const recordsKey = (n) =>
  `SELECT * FROM ctx_records WHERE harness = ? AND session_id = ?${n ? ` AND role IN (${Array(n).fill('?').join(',')})` : ''} ORDER BY seq DESC LIMIT ?`;

// 1) >12-term cap: 13th term dropped, first 12 kept; LIKE shape = 12.
record('termCap13Like', () => {
  const { db, ctx } = mk();
  const toks = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'b1', 'b2', 'b3', 'b4'];
  add(ctx, 'cap', 1, 'user', 'first12 ' + toks.slice(0, 12).join(' '));
  add(ctx, 'cap', 2, 'user', 'all13 ' + toks.join(' '));
  add(ctx, 'cap', 3, 'user', 'only13 ' + toks[12]);
  const hits = ctx.search(toks.join(' '), { limit: 10 }).map((x) => x.text);
  assert.equal(hits.length, 2, '13th term must be capped away: only13 must not match');
  assert.equal(hits[0], 'all13 ' + toks.join(' '), 'ts DESC first');
  assert.equal(hits[1], 'first12 ' + toks.slice(0, 12).join(' '), 'first12 kept');
  const likeKey = [...ctx.stmts.keys()].find((k) => k.includes('r.text LIKE ?'));
  assert.ok(likeKey, 'LIKE shape cached');
  assert.equal(likeKey.split('r.text LIKE ?').length - 1, 12, 'exactly 12 LIKE clauses');
  const before = size(ctx);
  ctx.search(toks.join(' ') + ' zz');
  assert.equal(size(ctx), before, '14-term query must reuse capped shape');
  db.close();
  return { likeClauses: 12 };
});

// 2) >12-term FTS path (all terms >=3 chars).
record('termCap13Fts', () => {
  const { db, ctx } = mk();
  const toks = Array.from({ length: 13 }, (_, i) => `alpha${String(i + 1).padStart(2, '0')}`);
  add(ctx, 'capf', 1, 'user', 'fts12 ' + toks.slice(0, 12).join(' '));
  add(ctx, 'capf', 2, 'user', 'fts13 ' + toks.join(' '));
  const hits = ctx.search(toks.join(' ')).map((x) => x.text);
  assert.deepEqual(hits, ['fts13 ' + toks.join(' '), 'fts12 ' + toks.slice(0, 12).join(' ')]);
  db.close();
  return { hits: hits.length };
});

// 3) <=12-term semantics: AND-of-terms, harness/since/limit, ts DESC (windowed short path).
record('semanticsUnchanged12', () => {
  const { db, ctx } = mk();
  add(ctx, 's', 1, 'user', '美团 A', 'codex');
  add(ctx, 's', 2, 'user', '美团 B', 'claude-code');
  add(ctx, 's', 3, 'user', '美团 C', 'codex');
  add(ctx, 's', 4, 'user', '无关键词', 'codex');
  add(ctx, 's', 5, 'user', '美团外卖 D', 'codex');
  add(ctx, 's', 6, 'user', '美团外卖配送时间 E', 'codex');
  const t = (h) => h.map((x) => x.text);
  assert.deepEqual(t(ctx.search('美团')), ['美团外卖配送时间 E', '美团外卖 D', '美团 C', '美团 B', '美团 A']);
  assert.deepEqual(t(ctx.search('美团', { harness: 'codex' })), ['美团外卖配送时间 E', '美团外卖 D', '美团 C', '美团 A']);
  assert.deepEqual(t(ctx.search('美团', { since: '2026-01-01T00:00:03Z' })), ['美团外卖配送时间 E', '美团外卖 D', '美团 C']);
  assert.deepEqual(t(ctx.search('美团', { limit: 2 })), ['美团外卖配送时间 E', '美团外卖 D']);
  assert.deepEqual(t(ctx.search('美团 外卖')), ['美团外卖配送时间 E', '美团外卖 D']);
  assert.deepEqual(t(ctx.search('美团 配送时间')), ['美团外卖配送时间 E']);
  db.close();
  return { checks: 6 };
});

// 4) Adversarial shapes: 48 LIKE + 4 FTS + 4 recentSessions + 300 role-IN => always <= LIMIT.
record('cacheBoundedShapes', () => {
  const { db, ctx } = mk();
  add(ctx, 'adv', 1, 'user', 'advU1 s1 s2 marker');
  add(ctx, 'adv', 2, 'assistant', 'advA2 s1 marker');
  const shortToks = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 'sa', 'sb', 'sc'];
  const since = '2026-01-01T00:00:00Z';
  let max = 0;
  for (let n = 1; n <= 12; n++) {
    const q = shortToks.slice(0, n).join(' ');
    for (const opts of [{}, { harness: 'h' }, { since }, { harness: 'h', since }]) {
      ctx.search(q, opts);
      max = Math.max(max, size(ctx));
      assert.ok(size(ctx) <= LIMIT, `LIKE n=${n} size=${size(ctx)}`);
    }
  }
  for (const opts of [{}, { harness: 'h' }, { since }, { harness: 'h', since }]) {
    ctx.search('longtoken', opts);
    max = Math.max(max, size(ctx));
    assert.ok(size(ctx) <= LIMIT);
  }
  for (const opts of [{}, { harness: 'h' }, { cwd: '/tmp' }, { harness: 'h', cwd: '/tmp' }]) {
    ctx.recentSessions(opts);
    max = Math.max(max, size(ctx));
    assert.ok(size(ctx) <= LIMIT);
  }
  for (let n = 1; n <= 300; n++) {
    ctx.records('h', 'adv', { roles: Array(n).fill('user') });
    max = Math.max(max, size(ctx));
    assert.ok(size(ctx) <= LIMIT, `role-IN n=${n} size=${size(ctx)}`);
  }
  assert.deepEqual(ctx.search('s1 s2', { harness: 'h' }).map((x) => x.text), ['advU1 s1 s2 marker']);
  assert.deepEqual(ctx.records('h', 'adv', { roles: ['user'] }).map((x) => x.text), ['advU1 s1 s2 marker']);
  db.close();
  return { maxCacheSize: max };
});

// 5) LRU: touched survives, oldest idle evicted, recompile works; lastUsed monotonic.
record('lruOrderAndClock', () => {
  const { db, ctx } = mk();
  add(ctx, 'lru', 1, 'user', 'lruU1');
  add(ctx, 'lru', 2, 'user', 'lruU2');
  for (let n = 1; n <= LIMIT; n++) ctx.records('h', 'lru', { roles: Array(n).fill('user') });
  assert.equal(size(ctx), LIMIT);
  const k1 = recordsKey(1);
  const k2 = recordsKey(2);
  assert.ok(ctx.stmts.has(k1), 'records SQL shape mismatch');
  const e1 = ctx.stmts.get(k1);
  const beforeClock = e1.lastUsed;
  const s1 = ctx.prepare(k1); // touch
  assert.ok(e1.lastUsed > beforeClock, 'hit must advance monotonic clock');
  const s2 = ctx.stmts.get(k2).stmt;
  ctx.prepare(recordsKey(LIMIT + 1)); // miss -> evict oldest idle
  assert.ok(ctx.stmts.has(k1), 'touched entry must survive');
  assert.ok(!ctx.stmts.has(k2), 'oldest idle must be evicted');
  const s2b = ctx.prepare(k2);
  assert.notEqual(s2b, s2, 'evicted statement must be recompiled');
  assert.deepEqual(s2b.all('h', 'lru', 'user', 'user', 50).map((r) => r.text), ['lruU2', 'lruU1']);
  assert.equal(size(ctx), LIMIT);
  const realNow = Date.now;
  Date.now = () => { throw new Error('Date.now used by cache logic'); };
  try {
    ctx.prepare(k1); // hit
    ctx.prepare(recordsKey(LIMIT + 2)); // miss + evict
  } finally {
    Date.now = realNow;
  }
  db.close();
  return { clockMonotonic: true, dateNowIndependent: true };
});

// 6) Open iterator pin: never evicted during pressure; drain releases.
record('iteratorPin', () => {
  const { db, ctx } = mk();
  add(ctx, 'it', 1, 'user', 'itU1');
  add(ctx, 'it', 2, 'user', 'itU2');
  add(ctx, 'it', 3, 'user', 'itU3');
  ctx.records('h', 'it');
  const sql = [...ctx.stmts.keys()].find((k) => k.startsWith('SELECT * FROM ctx_records WHERE harness') && !k.includes('role IN'));
  const s = ctx.prepare(sql);
  const it = s.iterate('h', 'it', 50);
  assert.equal(it.next().value.text, 'itU3');
  const entry = ctx.stmts.get(sql);
  assert.equal(entry.openIterators, 1, 'one open iterator pinned');
  for (let n = 1; n <= 300; n++) ctx.records('h', 'it', { roles: Array(n).fill('user') });
  assert.equal(ctx.stmts.get(sql)?.stmt, s, 'pinned statement must not be evicted');
  assert.ok(size(ctx) <= LIMIT, `pinned run size=${size(ctx)}`);
  assert.equal(it.next().value.text, 'itU2', 'pinned statement still executes');
  while (!it.next().done) { /* drain */ }
  assert.equal(entry.openIterators, 0, 'drain releases pin');
  for (let n = 301; n <= 360; n++) ctx.records('h', 'it', { roles: Array(n).fill('user') });
  const sAfter = ctx.prepare(sql);
  assert.notEqual(sAfter, s, 'after drain the statement is evictable');
  assert.ok(size(ctx) <= LIMIT);
  assert.deepEqual(sAfter.all('h', 'it', 50).map((r) => r.text), ['itU3', 'itU2', 'itU1']);
  db.close();
  return { pinnedSurvived: true, releasedAfterDrain: true };
});

// 7) iterate() arg-error: no pin leaked, statement evictable.
record('iterateArgThrowNoPin', () => {
  const { db, ctx } = mk();
  add(ctx, 'err', 1, 'user', 'errU1');
  ctx.records('h', 'err');
  const sql = [...ctx.stmts.keys()].find((k) => k.startsWith('SELECT * FROM ctx_records WHERE harness') && !k.includes('role IN'));
  const s = ctx.prepare(sql);
  const entry = ctx.stmts.get(sql);
  assert.throws(() => s.iterate('h', 'err', 50, 'extra'));
  assert.equal(entry.openIterators, 0, 'arg throw must not leave a pin');
  for (let n = 1; n <= 300; n++) ctx.records('h', 'err', { roles: Array(n).fill('user') });
  assert.notEqual(ctx.prepare(sql), s, 'statement must be evictable after arg throw');
  assert.ok(size(ctx) <= LIMIT);
  db.close();
  return { openIteratorsAfterThrow: 0 };
});

// 8) return() early close releases pin.
record('iteratorReturnReleases', () => {
  const { db, ctx } = mk();
  add(ctx, 'ret', 1, 'user', 'retU1');
  add(ctx, 'ret', 2, 'user', 'retU2');
  ctx.records('h', 'ret');
  const sql = [...ctx.stmts.keys()].find((k) => k.startsWith('SELECT * FROM ctx_records WHERE harness') && !k.includes('role IN'));
  const s = ctx.prepare(sql);
  const entry = ctx.stmts.get(sql);
  const it = s.iterate('h', 'ret', 50);
  it.next();
  const ret = it.return();
  assert.equal(ret.done, true, 'return() reports done');
  assert.equal(entry.openIterators, 0, 'return() releases pin');
  for (let n = 1; n <= 300; n++) ctx.records('h', 'ret', { roles: Array(n).fill('user') });
  assert.notEqual(ctx.prepare(sql), s, 'statement evictable after return()');
  assert.ok(size(ctx) <= LIMIT);
  db.close();
  return { returnDone: true };
});

// 9) Edge: all 128 entries pinned -> new shape inserted then immediately evicted as only idle candidate.
record('allPinnedEdge', () => {
  const { db, ctx } = mk();
  add(ctx, 'all', 1, 'user', 'allU1');
  const iters = [];
  for (let n = 1; n <= LIMIT; n++) {
    const sql = recordsKey(n);
    const s = ctx.prepare(sql);
    iters.push({ sql, s, it: s.iterate('h', 'all', ...Array(n).fill('user'), 50) });
  }
  assert.equal(size(ctx), LIMIT);
  const newSql = recordsKey(LIMIT + 1);
  const sNew = ctx.prepare(newSql);
  const sizeNow = size(ctx);
  const newCached = ctx.stmts.has(newSql);
  const rows = sNew.all('h', 'all', ...Array(LIMIT + 1).fill('user'), 50);
  assert.equal(rows.length, 1);
  for (const { sql, s } of iters) assert.equal(ctx.stmts.get(sql)?.stmt, s);
  for (const { it } of iters) it.return();
  db.close();
  return { sizeWhileAllPinned: sizeNow, newShapeCached: newCached, executed: rows.length };
});

// 10) Abandoned iterator (disclosed): pin persists under pressure.
record('abandonedIteratorPinned', () => {
  const { db, ctx } = mk();
  add(ctx, 'ab', 1, 'user', 'abU1');
  add(ctx, 'ab', 2, 'user', 'abU2');
  ctx.records('h', 'ab');
  const sql = [...ctx.stmts.keys()].find((k) => k.startsWith('SELECT * FROM ctx_records WHERE harness') && !k.includes('role IN'));
  const s = ctx.prepare(sql);
  let it = s.iterate('h', 'ab', 50);
  it.next();
  it = null;
  for (let n = 1; n <= 200; n++) ctx.records('h', 'ab', { roles: Array(n).fill('user') });
  assert.equal(ctx.stmts.get(sql)?.stmt, s, 'abandoned iterator keeps pin (documented)');
  db.close();
  return { pinned: true, note: 'permanently pinned until process exit (documented)' };
});

// 11) close() semantics unchanged after #62.
record('closeSemantics', () => {
  const { db, ctx } = mk();
  add(ctx, 'c', 1, 'user', 'closeU1');
  ctx.search('美团');
  ctx.records('h', 'c', { roles: ['user', 'assistant'] });
  const before = size(ctx);
  db.close();
  assert.throws(() => ctx.add({ harness: 'h', sessionId: 'c', seq: 2, ts: '2026-01-01T00:00:02Z', role: 'user', text: 'x' }, 'probe'), /statement has been finalized/);
  assert.throws(() => ctx.search('美团'), /statement has been finalized/);
  assert.throws(() => ctx.records('h', 'c', { roles: Array(7).fill('user') }), /database is not open/);
  assert.equal(size(ctx), before, 'failed calls must not mutate cache');
  return { before };
});

// 12) next() throwing mid-iteration releases the pin.
record('iteratorNextThrowReleases', () => {
  const { db, ctx } = mk();
  db.exec('CREATE TABLE z(a INTEGER); INSERT INTO z VALUES (1),(2),(3)');
  const sql = "SELECT json_extract(CASE WHEN a = 2 THEN 'notjson' ELSE '1' END, '$.x') AS v FROM z";
  const s = ctx.prepare(sql);
  const entry = ctx.stmts.get(sql);
  const it = s.iterate();
  it.next();
  assert.equal(entry.openIterators, 1);
  assert.throws(() => it.next(), /malformed JSON/i, 'row 2 must throw');
  assert.equal(entry.openIterators, 0, 'throw during next() must release pin');
  try { it.next(); } catch { /* ignore */ }
  try { it.return(); } catch { /* ignore */ }
  assert.equal(entry.openIterators, 0, 'no double release');
  db.close();
  return { openIteratorsAfterThrow: entry.openIterators };
});

// 13) done then extra next()/return() does not decrement below zero.
record('iteratorNoDoubleRelease', () => {
  const { db, ctx } = mk();
  add(ctx, 'dd', 1, 'user', 'ddU1');
  ctx.records('h', 'dd');
  const sql = [...ctx.stmts.keys()].find((k) => k.startsWith('SELECT * FROM ctx_records WHERE harness') && !k.includes('role IN'));
  const s = ctx.prepare(sql);
  const entry = ctx.stmts.get(sql);
  const it = s.iterate('h', 'dd', 50);
  while (!it.next().done) { /* drain */ }
  assert.equal(entry.openIterators, 0);
  const again = it.next();
  try { it.return(); } catch { /* ignore */ }
  assert.equal(entry.openIterators, 0, 'guarded release never goes negative');
  db.close();
  return { doneAgain: !!again.done };
});

console.log(JSON.stringify({ node: process.version, results, allPass: Object.values(results).every((r) => r.pass) }, null, 2));
process.exit(Object.values(results).every((r) => r.pass) ? 0 : 1);
```
</details>

<details><summary><b>probe-shape-budget.mjs</b> (full source)</summary>

```js
// Shape-budget probe: exercise every reachable statement shape; expect no eviction and size ~67 < 128.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ContextStore } from '<repo>/src/context/store.ts';

const db = new DatabaseSync(':memory:');
const ctx = new ContextStore(db);
const add = (seq, role, text) =>
  ctx.add({ harness: 'h', sessionId: 's', seq, ts: `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z`, role, text }, 'x');
add(1, 'user', 'seed data');
const snap = (label) => ({ label, size: ctx.stmts.size });

const phases = [];
ctx.setSessionMeta('h', 's', { cwd: '/tmp', title: 'T' }, 'x');
ctx.batchCursor('b');
ctx.setBatchCursor('b', 'c');
ctx.session('h', 's');
ctx.stats();
ctx.bundle('h', 's');
ctx.cursor('/tmp/p');
ctx.setCursor('/tmp/p', { offset: 1, line: 2, size: 3, mtimeMs: 4 });
phases.push(snap('static'));
for (const opts of [{}, { harness: 'h' }, { cwd: '/tmp' }, { harness: 'h', cwd: '/tmp' }]) ctx.recentSessions(opts);
phases.push(snap('recentSessions'));
const toks = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'b1', 'b2', 'b3', 'b4'];
const since = '2026-01-01T00:00:00Z';
for (let n = 1; n <= 12; n++) {
  const q = toks.slice(0, n).join(' ');
  for (const opts of [{}, { harness: 'h' }, { since }, { harness: 'h', since }]) ctx.search(q, opts);
}
const beforeExtra = ctx.stmts.size;
ctx.search(toks.join(' '));
ctx.search(toks.join(' ') + ' zz');
assert.equal(ctx.stmts.size, beforeExtra, '>12-term queries must not add shapes');
phases.push(snap('like48'));
for (const opts of [{}, { harness: 'h' }, { since }, { harness: 'h', since }]) ctx.search('longtoken', opts);
phases.push(snap('fts'));

const finalSize = ctx.stmts.size;
const likeShapes = [...ctx.stmts.keys()].filter((k) => k.includes('r.text LIKE ?')).length;
const noEvictions = phases.every((p, i) => i === 0 || p.size >= phases[i - 1].size);
console.log(JSON.stringify({ node: process.version, phases, finalSize, likeShapes, noEvictions, limit: 128, headroom: 128 - finalSize }, null, 2));
assert.ok(finalSize < 128, 'reachable shapes must fit without eviction');
assert.ok(noEvictions, 'no reachable-shape phase should trigger eviction');
assert.equal(likeShapes, 48, 'LIKE path: 12 term counts x 4 filter combos');
db.close();
```
</details>

<details><summary><b>probe-ab-ingest.mjs</b> (full source)</summary>

```js
// Independent paired A/B ingest benchmark: origin/main (#62) vs PR branch (#75), same process.
import { DatabaseSync } from 'node:sqlite';
import { ContextStore as BaselineStore } from '/tmp/qoder-75-probes/baseline/store.ts';
import { ContextStore as CurrentStore } from '<repo>/src/context/store.ts';
import { fill } from '<repo>/docs/pr-reports/data/issue-62/dataset.mjs';

const N = 20_000;
const SESS = 200;
const run = (Store) => {
  const db = new DatabaseSync(':memory:');
  const ctx = new Store(db);
  const t0 = performance.now();
  fill(ctx, N, SESS);
  const ms = performance.now() - t0;
  const count = db.prepare('SELECT COUNT(*) AS c FROM ctx_records').get().c;
  if (count !== N) throw new Error(`count ${count}`);
  const cacheSize = Store === CurrentStore ? ctx.stmts.size : '(n/a)';
  db.close();
  return { ms, cacheSize };
};
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

run(BaselineStore); run(CurrentStore); // warm-up

const b = [], c = [], ratios = [];
for (let i = 0; i < 8; i++) {
  const first = i % 2 === 0 ? [BaselineStore, CurrentStore] : [CurrentStore, BaselineStore];
  const r1 = run(first[0]);
  const r2 = run(first[1]);
  const rb = first[0] === BaselineStore ? r1 : r2;
  const rc = first[0] === CurrentStore ? r1 : r2;
  b.push(rb.ms); c.push(rc.ms);
  ratios.push(rb.ms / rc.ms);
}
const out = {
  node: process.version,
  n: N,
  sessions: SESS,
  runs: 8,
  baselineMs: { median: +median(b).toFixed(1), samples: b.map((x) => +x.toFixed(1)) },
  currentMs: { median: +median(c).toFixed(1), samples: c.map((x) => +x.toFixed(1)) },
  throughputRatio_median: +median(ratios).toFixed(4),
  baselineRecPerSec: Math.round(N / (median(b) / 1000)),
  currentRecPerSec: Math.round(N / (median(c) / 1000)),
  currentCacheSizeAfterFill: run(CurrentStore).cacheSize,
};
console.log(JSON.stringify(out, null, 2));
```
</details>

## 6. Uncertainties

- I did **not** re-run the full suite (`npm test`); the brief scopes verification to the 3 files. The archived `full-suite-serial.txt` (379 tests / 378 pass / 1 skip = pre-existing W-1, #73 not merged) was cross-checked but not independently reproduced.
- Node's `MakeWeak`/`sqlite3_finalize` internals are asserted by the implementation comment; I verified behavior empirically (no `close` on v26.4.0, WeakRef GC test green) rather than inspecting `node_sqlite.cc`.
- Absolute ingest numbers are machine-load dependent (29.5k–38.7k rec/s this run); the paired same-process A/B (ratio 1.0176) is the reliable no-regression signal.
- Finding 1 is a latent future-runtime edge only; it is unreachable through the public API today (no internal `iterate` caller, requires 128 concurrent pinned iterators).
- Pre-existing untracked `node_modules/` and `docs/pr-reports/data/issue-76/` were present before review; I did not touch them. No repo files were created or committed by me.
qoder exit=0
