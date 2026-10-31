// 各 harness 连接器：用按摸底结果构造的最小样本验证解析与入库。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/control/store.ts';
import { ContextStore } from '../src/context/store.ts';
import { Ingestor } from '../src/context/ingest.ts';
import { DshConnector } from '../src/plugins/harness/dsh.ts';
import { CodexConnector } from '../src/plugins/harness/codex.ts';
import { CodexSqliteConnector } from '../src/plugins/harness/codex-sqlite.ts';
import { ResponsesJsonlConnector } from '../src/plugins/harness/responses.ts';
import { CursorConnector } from '../src/plugins/harness/cursor.ts';
import { ClaudeCodeConnector } from '../src/plugins/harness/claude-code.ts';
import { HermesConnector, OpencodeConnector, OpenClawConnector } from '../src/plugins/harness/sqlite-generic.ts';
import { resolveHarnesses } from '../src/plugins/harness/index.ts';
import type { AnyConnector } from '../src/context/connector.ts';

const OLD = new Date('2026-10-01T00:00:00Z');
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'pa-conn-'));
}

async function ingest(connectors: AnyConnector[]) {
  const store = new Store(':memory:');
  const ctx = new ContextStore(store.db);
  const events: unknown[] = [];
  const ing = new Ingestor(connectors, ctx, async (e) => void events.push(e), { ownerId: 'me', idleMinutes: 20, batchLimit: 3 });
  const r = await ing.drain();
  return { store, ctx, ing, r, events };
}

test('dsh：zstd 压缩的事件流，整文件解压，标题与 cwd 来自 session 事件', async () => {
  const root = tmp();
  const dir = join(root, '--Users-me-Documents-My_AI_Gateway--', 'session-abc-123');
  mkdirSync(dir, { recursive: true });
  const lines = jl([
    { type: 'session', seq: 0, time: 1761200000000, data: { id: 'abc-123', cwd: '/Users/me/Documents/My_AI_Gateway', createdAt: 1761200000000 } },
    { type: 'user/message', seq: 1, time: 1761200001000, data: { role: 'user', content: [{ type: 'text', text: '把网关的限流改成按用户维度' }], source: { kind: 'user' } } },
    { type: 'assistant/chunk', seq0: 2, time0: 1761200002000, data: { texts: ['好'] } },
    { type: 'tool/call', seq: 3, time: 1761200003000, data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"ls"}' } },
    { type: 'tool/result', seq: 4, time: 1761200004000, data: { message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'c1', content: 'gateway.py', isError: false }] } } },
    { type: 'assistant/message', seq: 5, time: 1761200005000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已在 gateway.py 里把限流键改为 user_id。' }], source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' } } } },
    { type: 'session/title', seq: 6, time: 1761200006000, data: { title: '网关限流改造' } },
  ]);
  // 真实 dsh 文件是按帧追加写的多帧 zstd：这里每行一帧
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(lines.split('\n').filter(Boolean).map((l) => zstdCompressSync(Buffer.from(l + '\n')))));
  writeFileSync(join(dir, 'session.jsonl.zstd'), zstdCompressSync(Buffer.from(jl([{ type: 'session', data: { id: 'old' } }])))); // 旧格式应被忽略
  utimesSync(join(dir, 'session.v4.jsonl.zstd'), OLD, OLD);

  const { ctx, r, ing } = await ingest([new DshConnector(root)]);
  assert.equal(r.records, 4);
  const recs = ctx.records('dsh', 'abc-123');
  assert.deepEqual(recs.map((x) => x.role), ['user', 'tool_call', 'tool_result', 'assistant']);
  assert.equal(recs[3].meta?.model, 'deepseek-v4-pro');
  const s = ctx.session('dsh', 'abc-123')!;
  assert.equal(s.title, '网关限流改造');
  assert.equal(s.cwd, '/Users/me/Documents/My_AI_Gateway');
  assert.equal((await ing.scan()).records, 0); // 未变化不重读
});

test('codex：zstd 归档 rollout 可读；SQLite thread_history 优先并带线程标题', async () => {
  const root = tmp();
  const sessDir = join(root, 'sessions', '2026', '10', '20');
  mkdirSync(sessDir, { recursive: true });
  const sid = '0199bbbb-cccc-7ddd-8eee-ffff00001111';
  const rollout = jl([
    { timestamp: '2026-10-20T01:00:00Z', type: 'session_meta', payload: { id: sid, cwd: '/Users/me/MyProject/LCT' } },
    { timestamp: '2026-10-20T01:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '压缩归档里的问题' }] } },
    { timestamp: '2026-10-20T01:00:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '归档回答' }] } },
  ]);
  const zpath = join(sessDir, `rollout-2026-10-20T01-00-00-${sid}.jsonl.zst`);
  writeFileSync(zpath, zstdCompressSync(Buffer.from(rollout)));
  utimesSync(zpath, OLD, OLD);
  const a = await ingest([new CodexConnector(join(root, 'sessions'))]);
  assert.deepEqual(a.ctx.records('codex', sid).map((x) => x.text), ['压缩归档里的问题', '归档回答']);

  // SQLite
  const hist = new DatabaseSync(join(root, 'thread_history_1.sqlite'));
  hist.exec(`CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json TEXT, item_type TEXT)`);
  const ins = hist.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?)');
  const t1 = 'thread-1';
  ins.run(t1, 'turn1', 'i1', 1, 1761300000000, JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: '给 LCT 加导出' }] }), 'userMessage');
  ins.run(t1, 'turn1', 'i2', 2, 1761300001000, JSON.stringify({ type: 'commandExecution', command: 'pytest -q', aggregatedOutput: '2 failed', exitCode: 1, status: 'completed' }), 'commandExecution');
  ins.run(t1, 'turn1', 'i3', 3, 1761300002000, JSON.stringify({ type: 'reasoning', summary: [] }), 'reasoning');
  ins.run(t1, 'turn1', 'i4', 4, 1761300003000, JSON.stringify({ type: 'fileChange', changes: [{ path: 'export.py', kind: 'update' }] }), 'fileChange');
  ins.run(t1, 'turn1', 'i5', 5, 1761300004000, JSON.stringify({ type: 'agentMessage', text: '导出已完成，用 csv.DictWriter。' }), 'agentMessage');
  hist.close();
  const state = new DatabaseSync(join(root, 'state_5.sqlite'));
  state.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, first_user_message TEXT, created_at_ms INTEGER, updated_at_ms INTEGER)`);
  state.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?)').run(t1, '/Users/me/MyProject/LCT', 'LCT 导出', '给 LCT 加导出', 1761300000000, 1761300004000);
  state.close();

  const b = await ingest([new CodexSqliteConnector(root)]);
  assert.equal(b.r.records, 4); // batchLimit=3 → 两轮拉完
  const recs = b.ctx.records('codex', t1);
  assert.deepEqual(recs.map((x) => x.role), ['user', 'tool_call', 'tool_call', 'assistant']);
  assert.equal(recs[1].isError, true);
  assert.match(recs[1].text, /pytest/);
  const s = b.ctx.session('codex', t1)!;
  assert.equal(s.title, 'LCT 导出');
  assert.equal(s.cwd, '/Users/me/MyProject/LCT');
  assert.equal(b.events.length, 0); // 首轮回灌不产生事件
  // 新写入 → 增量
  const hist2 = new DatabaseSync(join(root, 'thread_history_1.sqlite'));
  hist2.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?)').run(t1, 'turn2', 'i6', 6, 1761300005000, JSON.stringify({ type: 'userMessage', content: [{ type: 'text', text: '再加 JSON 导出' }] }), 'userMessage');
  hist2.close();
  const r2 = await b.ing.scan();
  assert.equal(r2.records, 1);
  assert.ok(b.events.length >= 1); // 回灌结束后的新活动产生事件
  // 配置解析：有 SQLite 时选 SQLite，指定 jsonl 时选 JSONL
  assert.equal(resolveHarnesses({ codex: { enabled: true, root } })[0].connector!.kind, 'batch');
  assert.equal(resolveHarnesses({ codex: { enabled: true, root, source: 'jsonl' } })[0].connector!.kind, undefined);
  assert.equal(resolveHarnesses({ codex: { enabled: 'auto', root: join(root, 'nope') } })[0].connector, undefined);
});

test('codebuddy / workbuddy：Responses item JSONL', async () => {
  const root = tmp();
  const dir = join(root, '-Users-me-MyProject-x');
  mkdirSync(dir, { recursive: true });
  const f = join(dir, 'roles-20261015.jsonl');
  writeFileSync(
    f,
    jl([
      { id: '1', timestamp: 1760500000000, type: 'message', role: 'user', sessionId: 'cb-session-1', cwd: '/Users/me/MyProject/x', content: [{ type: 'input_text', text: '帮我写角色说明' }], providerData: { model: 'kimi-k3' } },
      { id: '2', timestamp: 1760500001000, type: 'reasoning', sessionId: 'cb-session-1', rawContent: [{ type: 'reasoning_text', text: '思考' }] },
      { id: '3', timestamp: 1760500002000, type: 'function_call', sessionId: 'cb-session-1', callId: 'c1', name: 'Read', arguments: '{"path":"README.md"}' },
      { id: '4', timestamp: 1760500003000, type: 'function_call_result', sessionId: 'cb-session-1', callId: 'c1', name: 'Read', status: 'success', output: { type: 'text', text: '# README' } },
      { id: '5', timestamp: 1760500004000, type: 'message', role: 'assistant', sessionId: 'cb-session-1', content: [{ type: 'output_text', text: '角色说明已写入 ROLES.md。' }] },
      { id: '6', timestamp: 1760500005000, type: 'ai-title', sessionId: 'cb-session-1', aiTitle: '角色说明' },
    ]),
  );
  utimesSync(f, OLD, OLD);
  const { ctx } = await ingest([new ResponsesJsonlConnector('codebuddy', root)]);
  const recs = ctx.records('codebuddy', 'cb-session-1');
  assert.deepEqual(recs.map((x) => x.role), ['user', 'tool_call', 'tool_result', 'assistant']);
  assert.equal(recs[0].ts, '2025-10-15T03:46:40.000Z');
  assert.equal(recs[0].meta?.model, 'kimi-k3');
  const s = ctx.session('codebuddy', 'cb-session-1')!;
  assert.equal(s.title, '角色说明');
  assert.equal(s.cwd, '/Users/me/MyProject/x');
});

test('cursor：无时间戳的 transcripts，目录从路径推断', async () => {
  const root = tmp();
  const dir = join(root, 'Users-me-MyProject', 'agent-transcripts', 'uuid-1');
  mkdirSync(dir, { recursive: true });
  const f = join(dir, 'uuid-1.jsonl');
  writeFileSync(f, jl([{ role: 'user', message: { content: [{ type: 'text', text: '重构 utils' }] } }, { role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Shell', input: { command: 'ls' } }, { type: 'text', text: '已重构。' }] } }, { type: 'turn_ended', status: 'success' }]));
  utimesSync(f, OLD, OLD);
  const { ctx } = await ingest([new CursorConnector(root)]);
  const recs = ctx.records('cursor', 'uuid-1');
  assert.deepEqual(recs.map((x) => x.role), ['user', 'tool_call', 'assistant']);
  assert.equal(recs[0].ts, OLD.toISOString());
  assert.equal(ctx.session('cursor', 'uuid-1')!.cwd, '/Users/me/MyProject');
});

test('qoder：复用 Claude Code 连接器，ai-title 成为标题，api-request 等行被跳过', async () => {
  const root = tmp();
  const dir = join(root, '-Users-me-MyProject-y');
  mkdirSync(dir, { recursive: true });
  const sid = 'qoder-sid-1';
  const f = join(dir, `${sid}.jsonl`);
  writeFileSync(
    f,
    jl([
      { type: 'runtime-config', sessionId: sid, model: 'dfmodel' },
      { type: 'user', sessionId: sid, cwd: '/Users/me/MyProject/y', timestamp: '2026-10-30T00:00:00Z', message: { role: 'user', content: '看看 y 项目的测试' } },
      { type: 'api-request', sessionId: sid, timestamp: '2026-10-30T00:00:01Z', shape: {} },
      { type: 'assistant', sessionId: sid, timestamp: '2026-10-30T00:00:02Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '测试共 12 个，全部通过。' }] } },
      { type: 'ai-title', sessionId: sid, aiTitle: 'y 项目测试检查' },
      { type: 'user', sessionId: sid, timestamp: '2026-10-30T00:00:03Z', message: { role: 'user', content: '<command-name>/clear</command-name>' } },
    ]),
  );
  utimesSync(f, OLD, OLD);
  const { ctx } = await ingest([new ClaudeCodeConnector('qoder', root)]);
  assert.deepEqual(ctx.records('qoder', sid).map((x) => x.role), ['user', 'assistant']);
  assert.equal(ctx.session('qoder', sid)!.title, 'y 项目测试检查');
});

test('hermes / opencode / openclaw：SQLite 只读分批拉取', async () => {
  const root = tmp();
  // Hermes
  const hp = join(root, 'state.db');
  const h = new DatabaseSync(hp);
  h.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, cwd TEXT, title TEXT, started_at REAL, ended_at REAL, last_activity_at REAL);
          CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL);`);
  h.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)').run('hs1', 'cli', '/Users/me/MyProject/h', 'Hermes 任务', 1760000000.5, 1760000100, null);
  const hm = h.prepare('INSERT INTO messages (session_id, role, content, tool_calls, tool_name, timestamp) VALUES (?,?,?,?,?,?)');
  hm.run('hs1', 'system', '系统提示', null, null, 1760000000);
  hm.run('hs1', 'user', '查一下今天的新闻', null, null, 1760000001);
  hm.run('hs1', 'assistant', '', JSON.stringify([{ id: 'x', function: { name: 'web_search', arguments: '{"q":"news"}' } }]), null, 1760000002);
  hm.run('hs1', 'tool', '结果 A、B', null, 'web_search', 1760000003);
  hm.run('hs1', 'assistant', '今天的要点有 A 和 B。', null, null, 1760000004);
  h.close();
  // opencode
  const op = join(root, 'opencode.db');
  const o = new DatabaseSync(op);
  o.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
          CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
          CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
  o.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run('os1', '/Users/me/MyProject/o', 'opencode 会话', 1760100000000, 1760100005000);
  o.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m1', 'os1', 1760100001000, JSON.stringify({ role: 'user' }));
  o.prepare('INSERT INTO message VALUES (?,?,?,?)').run('m2', 'os1', 1760100002000, JSON.stringify({ role: 'assistant', modelID: 'gpt-x' }));
  o.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p1', 'm1', 'os1', 1760100001000, JSON.stringify({ type: 'text', text: '把 o 项目的 lint 修了' }));
  o.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p2', 'm2', 'os1', 1760100002000, JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'npm run lint' }, output: 'ok' } }));
  o.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p3', 'm2', 'os1', 1760100003000, JSON.stringify({ type: 'text', text: 'lint 已通过。' }));
  o.close();
  // OpenClaw
  const agentDir = join(root, 'agents', 'main', 'agent');
  mkdirSync(agentDir, { recursive: true });
  const c = new DatabaseSync(join(agentDir, 'openclaw-agent.sqlite'));
  c.exec(`CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, display_name TEXT, started_at TEXT, ended_at TEXT, updated_at TEXT, status TEXT);
          CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at TEXT, event_zstd BLOB, PRIMARY KEY (session_id, seq));`);
  c.prepare('INSERT INTO session_windows VALUES (?,?,?,?,?,?)').run('cs1', '晨报', '2026-10-30T01:00:00Z', null, '2026-10-30T01:05:00Z', 'done');
  const ce = c.prepare('INSERT INTO transcript_events VALUES (?,?,?,?,?)');
  ce.run('cs1', 1, JSON.stringify({ type: 'message', timestamp: '2026-10-30T01:00:01Z', message: { role: 'user', content: 'HEARTBEAT', provenance: { kind: 'internal_system' } } }), '2026-10-30T01:00:01Z', null);
  ce.run('cs1', 2, JSON.stringify({ type: 'message', timestamp: '2026-10-30T01:00:02Z', message: { role: 'user', content: '生成今天的晨报', provenance: { kind: 'user' } } }), '2026-10-30T01:00:02Z', null);
  ce.run('cs1', 3, null, '2026-10-30T01:00:03Z', zstdCompressSync(Buffer.from(JSON.stringify({ type: 'message', timestamp: '2026-10-30T01:00:03Z', message: { role: 'assistant', model: 'deepseek-v4.1-flash', content: [{ type: 'toolCall', id: 't1', name: 'fetch', arguments: { url: 'x' } }, { type: 'text', text: '晨报已生成。' }] } }))));
  ce.run('cs1', 4, JSON.stringify({ type: 'message', timestamp: '2026-10-30T01:00:04Z', message: { role: 'toolResult', toolCallId: 't1', toolName: 'fetch', content: [{ type: 'text', text: 'ok' }], details: { cwd: '/Users/me/.openclaw/workspace-main' } } }), '2026-10-30T01:00:04Z', null);
  c.close();

  const { ctx, r } = await ingest([new HermesConnector(hp), new OpencodeConnector(op), new OpenClawConnector(join(root, 'agents'))]);
  assert.equal(r.errors.length, 0);
  const hr = ctx.records('hermes', 'hs1');
  assert.deepEqual(hr.map((x) => x.role), ['user', 'tool_call', 'tool_result', 'assistant']);
  assert.equal(hr[1].toolName, 'web_search');
  assert.equal(ctx.session('hermes', 'hs1')!.title, 'Hermes 任务');
  assert.equal(ctx.session('hermes', 'hs1')!.startedAt, '2025-10-09T08:53:20.500Z');
  const orc = ctx.records('opencode', 'os1');
  assert.deepEqual(orc.map((x) => x.role), ['user', 'tool_call', 'assistant']);
  assert.equal(orc[2].meta?.model, 'gpt-x');
  assert.equal(ctx.session('opencode', 'os1')!.cwd, '/Users/me/MyProject/o');
  const oc = ctx.records('openclaw', 'main:cs1');
  assert.deepEqual(oc.map((x) => x.role), ['user', 'tool_call', 'assistant', 'tool_result']); // 心跳被过滤
  assert.equal(oc[0].text, '生成今天的晨报');
  assert.equal(ctx.session('openclaw', 'main:cs1')!.title, '[main] 晨报');
  const stats = Object.fromEntries(ctx.stats().map((s) => [s.harness, s.sessions]));
  assert.deepEqual(stats, { hermes: 1, opencode: 1, openclaw: 1 });
});
