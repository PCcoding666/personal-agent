import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ContextStore } from '../src/context/store.ts';
import { queryTerms, recall } from '../src/context/recall.ts';

test('recall 走 ctx_fts 反向索引且无临时 B-tree，长中文提问不被前缀虚词截断', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  ctx.add({ harness: 'claude-code', sessionId: 's1', seq: 1, ts: '2026-12-07T01:00:00Z', role: 'user', text: '微信机器人配置需要开启回调地址' }, 'test');
  ctx.add({ harness: 'claude-code', sessionId: 's1', seq: 2, ts: '2026-12-07T01:00:10Z', role: 'assistant', text: '回调 URL 填在管理后台' }, 'test');
  ctx.add({ harness: 'codex', sessionId: 's2', seq: 1, ts: '2026-12-07T02:00:00Z', role: 'user', text: '如何部署网关服务' }, 'test');
  ctx.add({ harness: 'codex', sessionId: 's2', seq: 2, ts: '2026-12-07T02:00:05Z', role: 'assistant', text: '用 Caddy 反代配网关部署' }, 'test');

  // 长中文句首含较多虚词时，句末核心关键词仍可命中。
  const wx = recall(db, '帮我找一下上次提到的微信机器人配置', { limit: 6 });
  assert.ok(wx.some((h) => h.text.includes('回调地址')), JSON.stringify(wx));

  const gw = recall(db, '今天测试一下网关部署', { limit: 6 });
  assert.ok(gw.some((h) => h.text.includes('网关部署')), JSON.stringify(gw));

  // FTS5 查询计划使用 ctx_fts 且无 USE TEMP B-TREE FOR ORDER BY。
  const ftsPlan = db
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT r.*, s.title FROM ctx_fts f
       JOIN ctx_records r ON r.id = f.rowid
       LEFT JOIN ctx_sessions s ON s.harness = r.harness AND s.session_id = r.session_id
       WHERE ctx_fts MATCH ? AND +r.harness = ? AND r.role IN ('user','assistant','summary')
       ORDER BY f.rowid DESC LIMIT 300`,
    )
    .all('"微信机"', 'claude-code') as { detail: string }[];
  assert.ok(ftsPlan.some((p) => /VIRTUAL TABLE INDEX.*ctx_fts|SCAN f VIRTUAL TABLE/i.test(p.detail)), JSON.stringify(ftsPlan));
  assert.ok(!ftsPlan.some((p) => /TEMP B-TREE/i.test(p.detail)), JSON.stringify(ftsPlan));

  // 短词窗口查询在带 opts.harness 时仍走主键范围索引，不触发全表排序。
  const shortPlan = db
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT r.*, s.title FROM ctx_records r
       LEFT JOIN ctx_sessions s ON s.harness = r.harness AND s.session_id = r.session_id
       WHERE r.id > ? AND +r.harness = ? AND r.role IN ('user','assistant','summary')
         AND (r.text LIKE ? ESCAPE '\\')
       ORDER BY r.id DESC LIMIT 300`,
    )
    .all(0, 'codex', '%美团%') as { detail: string }[];
  assert.ok(shortPlan.some((p) => /INTEGER PRIMARY KEY/i.test(p.detail)), JSON.stringify(shortPlan));
  assert.ok(!shortPlan.some((p) => /TEMP B-TREE/i.test(p.detail)), JSON.stringify(shortPlan));

  // queryTerms 原导出行为保持不变。
  assert.deepEqual(queryTerms('voice-bot 的延迟'), { strong: ['voice-bot'], weak: ['延迟'] });
  db.close();
});

test('recall 在混合查询中保留独立 2 字中文词，平衡强弱词权重并转义 LIKE 通配符', () => {
  const db = new DatabaseSync(':memory:');
  const ctx = new ContextStore(db);
  const now = new Date().toISOString();
  ctx.add({ harness: 'qoder', sessionId: 's1', seq: 1, ts: now, role: 'user', text: '一次性内裤买哪个牌子好' }, 'test');
  ctx.add({ harness: 'qoder', sessionId: 's2', seq: 1, ts: now, role: 'user', text: '美团上买一次性内裤很便宜' }, 'test');
  ctx.add({ harness: 'qoder', sessionId: 's3', seq: 1, ts: now, role: 'user', text: '美团提前取号很方便' }, 'test');
  ctx.add({ harness: 'dsh', sessionId: 's4', seq: 1, ts: now, role: 'user', text: '数据库索引优化记录' }, 'test');
  ctx.add({ harness: 'dsh', sessionId: 's5', seq: 1, ts: now, role: 'user', text: '变量 xa 不是目标，只有 _a 是目标' }, 'test');
  ctx.add({ harness: 'dsh', sessionId: 's6', seq: 1, ts: now, role: 'user', text: '这里只有 xa 没有下划线' }, 'test');

  // 混合查询：同时命中「美团」和「一次性内裤」的记录排在第一。
  const mixed = recall(db, '美团 一次性内裤', { limit: 6 });
  assert.equal(mixed[0]?.text, '美团上买一次性内裤很便宜');
  assert.ok(mixed[0].score > (mixed.find((h) => h.text === '一次性内裤买哪个牌子好')?.score ?? 0));

  // 中文 3-gram 权重为 1：含强词 "go" 时，仅含近期「数据库」（1 + 1 = 2 < 3）不应越过强词门槛。
  const strongGate = recall(db, 'go 数据库', { limit: 6 });
  assert.equal(strongGate.length, 0);

  // 中文中间隔词（trigram 未命中）时自动回落到 2 字短词窗口扫描。
  const gapped = recall(db, '美团取号', { limit: 5 });
  assert.ok(gapped.some((h) => h.text.includes('美团提前取号')));

  // 短强词含下划线 `_a` 时不匹配 `xa`。
  const escaped = recall(db, '_a', { limit: 5 });
  assert.equal(escaped.length, 1);
  assert.ok(escaped[0].text.includes('只有 _a 是目标'));
  db.close();
});
