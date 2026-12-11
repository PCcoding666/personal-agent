// Issue #75：ContextStore 语句缓存的词数上限 + LRU 淘汰。
// 每个断言用唯一 id/文本区分归属与顺序；白盒访问私有 prepare/stmts 仅用于缓存机制验证。
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ContextStore } from '../src/context/store.ts';
import type { ContextRecord } from '../src/context/types.ts';

const LIMIT = 128; // 与 src/context/store.ts 的 STATEMENT_CACHE_LIMIT 对齐

/** records() 带 n 个 role 占位符时的精确 SQL（与 store.ts 拼接一致）。 */
const recordsSql = (n: number) =>
  `SELECT * FROM ctx_records WHERE harness = ? AND session_id = ? AND role IN (${Array(n).fill('?').join(',')}) ORDER BY seq DESC LIMIT ?`;

const size = (ctx: ContextStore) => ((ctx as any).stmts as Map<string, unknown>).size;
const cache = (ctx: ContextStore) => (ctx as any).stmts as Map<string, { stmt: any }>;
const prepare = (ctx: ContextStore, sql: string) => (ctx as any).prepare(sql) as any;

const add = (ctx: ContextStore, sessionId: string, seq: number, role: ContextRecord['role'], text: string) =>
  ctx.add({ harness: 'h', sessionId, seq, ts: `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z`, role, text }, 'test');

test('search 词数上限：13 词查询保留前 12 词，LIKE 形状被封顶，≤12 词语义不变', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  const tokens = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 'ta', 'tb', 'tc', 'td'];
  const textA = 'recordA ' + tokens.slice(0, 12).join(' '); // 含前 12 词，不含第 13 词 td
  const textB = 'recordB ' + tokens.join(' '); // 含全部 13 词
  const textC = 'recordC t1 only'; // 只含 t1
  add(ctx, 'cap', 1, 'user', textA);
  add(ctx, 'cap', 2, 'user', textB);
  add(ctx, 'cap', 3, 'user', textC);

  // 封顶后第 13 词被截断：A、B 都命中（ts DESC）；未封顶实现会因 AND td 失败而漏掉 A。
  const hits = ctx.search(tokens.join(' '), { limit: 10 });
  assert.deepEqual(hits.map((x) => x.text), [textB, textA]);

  // 白盒：缓存里的 LIKE SQL 恰好 12 个 LIKE 子句（未封顶会是 13）。
  const likeKeys = [...cache(ctx).keys()].filter((k) => k.includes('r.text LIKE ?'));
  assert.equal(likeKeys.length, 1);
  assert.equal(likeKeys[0].split('r.text LIKE ?').length - 1, 12);

  // ≤12 词的 AND 语义不变：t1 t2 只命中同时含两词的 A、B，不含只有 t1 的 C。
  assert.deepEqual(ctx.search('t1 t2', { limit: 10 }).map((x) => x.text), [textB, textA]);

  // 长词（FTS 路径）同样封顶：13 个 ≥3 字符词，含前 12 词的记录仍命中。
  const long = Array.from({ length: 13 }, (_, i) => `alpha${String(i + 1).padStart(2, '0')}`);
  const textD = 'recordD ' + long.slice(0, 12).join(' ');
  const textE = 'recordE ' + long.join(' ');
  add(ctx, 'cap', 4, 'user', textD);
  add(ctx, 'cap', 5, 'user', textE);
  assert.deepEqual(ctx.search(long.join(' '), { limit: 10 }).map((x) => x.text), [textE, textD]);
  db.close();
});

test('对抗性查询形状：48 种短词 LIKE + 4 种 FTS + 160 种 role-IN，缓存语句数始终 ≤128', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  add(ctx, 'adv', 1, 'user', 'advU1 s1 s2 marker');
  add(ctx, 'adv', 2, 'assistant', 'advA2 s1 marker');
  add(ctx, 'adv', 3, 'user', 'advU3 s2 marker');
  const shortTokens = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 'sa', 'sb', 'sc'];
  const since = '2026-01-01T00:00:00Z';
  // 短词 LIKE 形状：词数 1..12 × 过滤组合 {无, harness, since, 两者} = 48 种。
  for (let n = 1; n <= 12; n++) {
    const q = shortTokens.slice(0, n).join(' ');
    ctx.search(q);
    ctx.search(q, { harness: 'h' });
    ctx.search(q, { since });
    ctx.search(q, { harness: 'h', since });
    assert.ok(size(ctx) <= LIMIT, `n=${n} 时缓存 ${size(ctx)} 超过 ${LIMIT}`);
  }
  // FTS 形状：同一 SQL × 4 种过滤组合。
  for (const opts of [{}, { harness: 'h' }, { since }, { harness: 'h', since }]) {
    ctx.search('longtoken', opts);
    assert.ok(size(ctx) <= LIMIT);
  }
  // role-IN 形状：调用方控制的列表长度 1..160，每种一条缓存。
  for (let n = 1; n <= 160; n++) {
    ctx.records('h', 'adv', { roles: Array(n).fill('user') });
    assert.ok(size(ctx) <= LIMIT, `role-IN n=${n} 时缓存 ${size(ctx)} 超过 ${LIMIT}`);
  }
  // 淘汰后重查最早的形状：结果仍正确（唯一文本区分归属）。
  assert.deepEqual(ctx.search('s1 s2', { harness: 'h' }).map((x) => x.text), ['advU1 s1 s2 marker']);
  assert.deepEqual(ctx.records('h', 'adv', { roles: ['user'] }).map((x) => x.text), ['advU1 s1 s2 marker', 'advU3 s2 marker']);
  db.close();
});

test('LRU 淘汰顺序：touch 过的条目存活，最旧闲置条目被淘汰，淘汰后重编译仍可用', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  add(ctx, 'lru', 1, 'user', 'lruU1');
  add(ctx, 'lru', 2, 'user', 'lruU2');
  // 填满 128 个 role-IN 形状（add 的 2 条静态语句先被挤出）。
  for (let n = 1; n <= LIMIT; n++) ctx.records('h', 'lru', { roles: Array(n).fill('user') });
  assert.equal(size(ctx), LIMIT);
  assert.ok(cache(ctx).has(recordsSql(1)), 'recordsSql 与源码 SQL 形状不一致');

  const sql1 = recordsSql(1);
  const sql2 = recordsSql(2);
  const s1 = prepare(ctx, sql1); // touch → 最近使用
  const s2 = cache(ctx).get(sql2)!.stmt; // 只读引用，不 touch
  prepare(ctx, recordsSql(LIMIT + 1)); // 新形状入缓存 → 应淘汰最旧闲置的 sql2
  assert.ok(cache(ctx).has(sql1), 'touch 过的 sql1 不应被淘汰（FIFO/淘汰MRU 的错误实现会失败）');
  assert.ok(!cache(ctx).has(sql2), '最旧闲置的 sql2 应被淘汰');
  const s2b = prepare(ctx, sql2); // 淘汰后重编译
  assert.notEqual(s2b, s2);
  assert.deepEqual(s2b.all('h', 'lru', 'user', 'user', 50).map((r: any) => r.text), ['lruU2', 'lruU1']); // seq DESC
  assert.equal(size(ctx), LIMIT);
  db.close();
});

test('带打开迭代器的语句绝不淘汰；drain 后释放占用才可淘汰', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  add(ctx, 'it', 1, 'user', 'itU1');
  add(ctx, 'it', 2, 'user', 'itU2');
  add(ctx, 'it', 3, 'user', 'itU3');
  ctx.records('h', 'it'); // 缓存无 role 过滤的 records SQL
  const sql = [...cache(ctx).keys()].find((k) => k.startsWith('SELECT * FROM ctx_records WHERE harness') && !k.includes('role IN'))!;
  const s = prepare(ctx, sql);
  const it = s.iterate('h', 'it', 50);
  const r1 = it.next();
  assert.equal(r1.done, false);
  assert.equal(r1.value.text, 'itU3'); // seq DESC，唯一文本

  // 溢出 160 个新形状：迭代器打开期间该语句必须留在缓存里（只读校验，不 touch LRU）。
  for (let n = 1; n <= 160; n++) ctx.records('h', 'it', { roles: Array(n).fill('user') });
  assert.equal(cache(ctx).get(sql)?.stmt, s, '使用中的语句被错误淘汰');
  assert.ok(size(ctx) <= LIMIT + 1, '占用期间最多超出上限 1 条');
  const r2 = it.next();
  assert.equal(r2.value.text, 'itU2'); // 语句仍可正常执行

  // drain 完毕 → 释放占用 → 再溢出时可被淘汰。
  while (!it.next().done) { /* itU1 → done */ }
  for (let n = 161; n <= 200; n++) ctx.records('h', 'it', { roles: Array(n).fill('user') });
  const sAfter = prepare(ctx, sql);
  assert.notEqual(sAfter, s, '释放占用后应可以被淘汰并重编译');
  assert.ok(size(ctx) <= LIMIT);
  assert.deepEqual(sAfter.all('h', 'it', 50).map((r: any) => r.text), ['itU3', 'itU2', 'itU1']);
  db.close();
});

test('迭代器 return() 提前关闭也释放占用', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  add(ctx, 'ret', 1, 'user', 'retU1');
  add(ctx, 'ret', 2, 'user', 'retU2');
  ctx.records('h', 'ret');
  const sql = [...cache(ctx).keys()].find((k) => k.startsWith('SELECT * FROM ctx_records WHERE harness') && !k.includes('role IN'))!;
  const s = prepare(ctx, sql);
  const it = s.iterate('h', 'ret', 50);
  assert.equal(it.next().value.text, 'retU2');
  it.return(); // 提前关闭 → 释放占用
  for (let n = 1; n <= 200; n++) ctx.records('h', 'ret', { roles: Array(n).fill('user') });
  assert.notEqual(prepare(ctx, sql), s, 'return() 后语句应可被淘汰');
  assert.ok(size(ctx) <= LIMIT);
  db.close();
});

test('iterate() 调用即抛错（参数过多）时不留下占用，语句仍可被淘汰', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  add(ctx, 'err', 1, 'user', 'errU1');
  ctx.records('h', 'err');
  const sql = [...cache(ctx).keys()].find((k) => k.startsWith('SELECT * FROM ctx_records WHERE harness') && !k.includes('role IN'))!;
  const s = prepare(ctx, sql);
  // SQL 只有 3 个占位符，给 4 个参数：iterate() 在调用时即抛错，不得留下占用计数。
  assert.throws(() => s.iterate('h', 'err', 50, 'extra'));
  for (let n = 1; n <= 200; n++) ctx.records('h', 'err', { roles: Array(n).fill('user') });
  assert.notEqual(prepare(ctx, sql), s, '抛错的 iterate 不应钉住语句');
  assert.ok(size(ctx) <= LIMIT);
  db.close();
});

test('全占用时新准备语句不被立即淘汰（Qoder F1）：暂时超出上限，释放后恢复', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  add(ctx, 'pin', 1, 'user', 'pinU1');
  // 用 LIMIT 个不同 role-IN 形状填满缓存，并逐一打开迭代器钉住（不 drain、不 next）。
  const iterators: any[] = [];
  for (let n = 1; n <= LIMIT; n++) {
    const s = prepare(ctx, recordsSql(n));
    iterators.push(s.iterate('h', 'pin', ...Array(n).fill('user'), 50));
  }
  assert.equal(size(ctx), LIMIT);

  // 全部条目被占用：刚 prepare 的新形状必须存活（视为使用中），size 暂时 = LIMIT+1。
  const newSql = recordsSql(LIMIT + 1);
  const sNew = prepare(ctx, newSql);
  assert.ok(cache(ctx).has(newSql), '全占用时刚准备的新形状被立即淘汰（F1）');
  assert.equal(cache(ctx).get(newSql)!.stmt, sNew);
  assert.equal(size(ctx), LIMIT + 1, '全占用时应暂时超出上限 1 条而非淘汰新条目');
  // 新语句仍可正常执行（未来 Node 暴露 close() 时不得在 prepare 内被 finalize）。
  assert.deepEqual(sNew.all('h', 'pin', ...Array(LIMIT + 1).fill('user'), 50).map((r: any) => r.text), ['pinU1']);

  // 释放全部迭代器 → 再 prepare 触发淘汰，回到 ≤LIMIT。
  for (const it of iterators) it.return();
  prepare(ctx, recordsSql(LIMIT + 2));
  assert.ok(size(ctx) <= LIMIT, `释放后应恢复有界，实际 ${size(ctx)}`);
  db.close();
});

test('records() role-IN 变体有界且过滤正确（200 种长度，唯一文本校验）', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  add(ctx, 'r', 1, 'user', 'roleU1');
  add(ctx, 'r', 2, 'assistant', 'roleA2');
  add(ctx, 'r', 3, 'tool_call', 'roleT3');
  add(ctx, 'r', 4, 'user', 'roleU4');
  for (let n = 1; n <= 200; n++) {
    const rows = ctx.records('h', 'r', { roles: Array(n).fill('user'), tail: 50 });
    assert.deepEqual(rows.map((x) => x.text), ['roleU1', 'roleU4'], `n=${n} 过滤结果错误`);
    assert.ok(size(ctx) <= LIMIT, `n=${n} 时缓存 ${size(ctx)} 超过 ${LIMIT}`);
  }
  assert.deepEqual(ctx.records('h', 'r', { roles: ['assistant', 'tool_call'] }).map((x) => x.text), ['roleA2', 'roleT3']);
  // 最早变体被淘汰后重查仍正确。
  assert.deepEqual(ctx.records('h', 'r', { roles: ['user'] }).map((x) => x.text), ['roleU1', 'roleU4']);
  db.close();
});

test('淘汰的语句被释放：缓存不再持有引用，GC 可 finalize（--expose-gc 子进程）', () => {
  const storeUrl = new URL('../src/context/store.ts', import.meta.url).href;
  // Node 26.4 的 StatementSync 无显式 finalize API：node_sqlite.cc MakeWeak，
  // 丢掉最后一个引用后 GC 析构调用 sqlite3_finalize。本测试验证淘汰后缓存不残留引用
  // （错误实现把淘汰语句留在私有数组里 → WeakRef 仍存活 → 子进程退出码 1）。
  const script = `
import { DatabaseSync } from 'node:sqlite';
import { ContextStore } from ${JSON.stringify(storeUrl)};
const db = new DatabaseSync(':memory:');
const ctx = new ContextStore(db);
ctx.add({ harness: 'h', sessionId: 'f', seq: 1, ts: '2026-01-01T00:00:01Z', role: 'user', text: 'finU1' }, 'test');
const sql = 'SELECT * FROM ctx_records WHERE harness = ? AND session_id = ?  ORDER BY seq DESC LIMIT ?';
let s = ctx.prepare(sql);
const wr = new WeakRef(s);
for (let n = 1; n <= 200; n++) ctx.records('h', 'f', { roles: Array(n).fill('user') });
if (ctx.stmts.has(sql)) { console.error('target not evicted'); process.exit(3); }
s = null;
ctx.stats();
const statsSql = 'SELECT harness, COUNT(*) AS sessions, SUM(records) AS records, MAX(last_at) AS lastAt FROM ctx_sessions GROUP BY harness ORDER BY harness';
let control = ctx.prepare(statsSql); // 仍在缓存中的对照语句
const cwr = new WeakRef(control);
control = null;
await new Promise((r) => setTimeout(r, 20)); // 跨 job 边界，解除 WeakRef 的当轮保活
gc(); gc();
if (wr.deref() !== undefined) { console.error('evicted statement retained by store'); process.exit(1); }
if (cwr.deref() === undefined) { console.error('control statement collected unexpectedly'); process.exit(2); }
const rows = ctx.prepare(sql).all('h', 'f', 50); // 淘汰后重编译仍可用
if (rows.length !== 1 || rows[0].text !== 'finU1') { console.error('re-prepare broken'); process.exit(4); }
db.close();
process.exit(0);
`;
  execFileSync(process.execPath, ['--expose-gc', '--no-warnings', '--input-type=module', '-e', script], { stdio: 'pipe' });
});

test('close() 语义不变：db 关闭后缓存不被使用/重建，错误与 #62 一致', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  add(ctx, 'c', 1, 'user', 'closeU1');
  ctx.search('美团');
  ctx.records('h', 'c', { roles: ['user', 'assistant', 'tool_call'] });
  const before = size(ctx);
  assert.ok(before > 0);
  db.close(); // 持有方关闭数据库：node:sqlite 统一 finalize 全部语句
  assert.throws(() => ctx.add({ harness: 'h', sessionId: 'c', seq: 2, role: 'user', text: 'closeU2' }, 'test'), /statement has been finalized/);
  assert.throws(() => ctx.search('美团'), /statement has been finalized/);
  // 未缓存过的新形状：prepare 直接报数据库已关闭，而不是吞错重建缓存。
  assert.throws(() => ctx.records('h', 'c', { roles: Array(7).fill('user') }), /database is not open/);
  assert.equal(size(ctx), before, '关闭后的失败调用不得触碰缓存');
});
