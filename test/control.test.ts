import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, dm, CC_SESSION, CODEX_SESSION } from './helpers.ts';
import { parseDecision, KeywordRouter, LlmRouter, hasContinuationCue } from '../src/router/router.ts';
import { CliRunner } from '../src/plugins/runners/index.ts';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redact } from '../src/context/redact.ts';
import { queryTerms } from '../src/context/recall.ts';
import { renderBundle } from '../src/context/store.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import type { WorkerRuntime } from '../src/core/plugin.ts';

test('采集：Claude Code 与 Codex 会话归一入库，脱敏，历史回灌不产生事件', async () => {
  const app = await setup();
  const r = await app.ingestor.scan();
  assert.equal(r.events, 0);
  const stats = Object.fromEntries(app.control.context.stats().map((s) => [s.harness, s]));
  assert.equal(stats['claude-code'].sessions, 1);
  assert.equal(stats.codex.sessions, 1);

  const cc = app.control.context.records('claude-code', CC_SESSION);
  assert.deepEqual(cc.map((x) => x.role), ['user', 'assistant', 'tool_call', 'tool_result', 'user']);
  assert.equal(cc[2].toolName, 'Bash');
  assert.equal(cc[3].isError, true);
  assert.match(cc[4].text, /\[密钥已脱敏\]/);
  assert.doesNotMatch(cc[4].text, /sk-abcdef/);
  const s = app.control.context.session('claude-code', CC_SESSION)!;
  assert.equal(s.cwd, '/Users/me/MyProject/voice-bot');
  assert.match(s.title!, /voice-bot/);

  const cx = app.control.context.records('codex', CODEX_SESSION);
  assert.deepEqual(cx.map((x) => x.role), ['user', 'tool_call', 'tool_result', 'assistant']);
  assert.equal(cx[0].text, '给 LCT 的数据导出加一个 CSV 格式'); // 注入的 environment_context 被过滤
  assert.equal(app.control.context.session('codex', CODEX_SESSION)!.cwd, '/Users/me/MyProject/LCT');

  // 再扫一次：无变化不重复
  assert.equal((await app.ingestor.scan()).records, 0);
  await app.close();
});

test('采集：增量追加只读新行，按序号去重', async () => {
  const app = await setup();
  await app.ingestor.scan();
  app.append(app.fx.ccFile, [{ type: 'assistant', sessionId: CC_SESSION, timestamp: '2026-11-01T01:00:00Z', message: { role: 'assistant', content: 'OK，已记下。' } }]);
  const r = await app.ingestor.scan();
  assert.equal(r.records, 1);
  assert.equal(app.control.context.session('claude-code', CC_SESSION)!.records, 6);
  await app.close();
});

test('跨 harness 召回：中英文问题都能命中，并带来源', async () => {
  const app = await setup();
  await app.ingestor.scan();
  const a = app.control.context.recall('我之前在哪调过 jambonz 的延迟？');
  assert.ok(a.length >= 1);
  assert.equal(a[0].harness, 'claude-code');
  const b = app.control.context.recall('LCT 导出 CSV');
  assert.equal(b[0].harness, 'codex');
  const c = app.control.context.recall('静音判定怎么调');
  assert.ok(c.some((h) => h.text.includes('silence_duration_ms')));
  assert.deepEqual(queryTerms('voice-bot 的延迟'), { strong: ['voice-bot'], weak: ['延迟'] });
  // 点名 harness：记录正文不含 "codex" 也能召回 codex 会话的最近对话
  const d = app.control.context.recall('我在 codex 里做过什么');
  assert.ok(d.length >= 1);
  assert.ok(d.every((h) => h.harness === 'codex'), JSON.stringify(d.map((h) => h.harness)));
  await app.close();
});

test('Router（离线版）：提问 → 直接回复召回结果；派任务 → 新建 run 任务并审批', async () => {
  const app = await setup();
  await app.ingestor.scan();
  await app.control.ingest(dm('上次 voice-bot 延迟的结论是什么'));
  assert.equal(app.last()!.type, 'text');
  assert.match(app.last()!.text, /claude-code/);
  assert.match(app.last()!.text, /silence_duration_ms/);

  await app.control.ingest(dm('让 codex 在 /tmp/demo 下把 README 的安装步骤补全'));
  await app.control.idle();
  const task = app.store.activeTasks('me')[0];
  assert.equal(task.kind, 'run');
  assert.equal(task.state, 'waiting_user');
  const approval = app.last()!;
  assert.equal(approval.type, 'approval_card');
  assert.match(approval.text, /codex/);
  assert.match(approval.text, /\/tmp\/demo/);
  assert.equal(app.codex.calls.length, 0);

  await app.control.command('me', { type: 'approval', approvalId: approval.approvalId!, approve: true, cmdId: 'c1' });
  await app.control.idle();
  assert.equal(app.codex.calls.length, 1);
  assert.equal(app.codex.calls[0].cwd, '/tmp/demo');
  assert.match(app.codex.calls[0].prompt, /README/);
  assert.equal(app.store.getTask(task.id)!.state, 'done');
  // 重复批准被拒绝，不重复执行
  assert.equal((await app.control.command('me', { type: 'approval', approvalId: approval.approvalId!, approve: true, cmdId: 'c1' })).outcome, 'error');
  assert.equal(app.codex.calls.length, 1);
  await app.close();
});

test('拒绝审批 → 任务结束，不执行', async () => {
  const app = await setup();
  await app.control.ingest(dm('让 claude 跑一下测试'));
  await app.control.idle();
  const approval = app.last()!;
  await app.control.command('me', { type: 'approval', approvalId: approval.approvalId!, approve: false, cmdId: 'c2' });
  await app.control.idle();
  assert.equal(app.claude.calls.length, 0);
  assert.equal(app.store.getTask(app.store.db.prepare('SELECT id FROM tasks').get()!.id as string)!.state, 'done');
  await app.close();
});

test('接续：整理 claude-code 会话的上下文并交给 codex 继续（审批后执行）', async () => {
  const app = await setup();
  await app.ingestor.scan();
  await app.control.ingest(dm('接续 claude 到 codex 继续：把失败的 test_hangup 修好'));
  await app.control.idle();
  const approval = app.last()!;
  assert.equal(approval.type, 'approval_card');
  assert.match(approval.text, /codex/);
  assert.match(approval.text, /voice-bot/);
  await app.control.command('me', { type: 'approval', approvalId: approval.approvalId!, approve: true, cmdId: 'c3' });
  await app.control.idle();
  assert.equal(app.codex.calls.length, 1);
  assert.equal(app.codex.calls[0].cwd, '/Users/me/MyProject/voice-bot');
  assert.match(app.codex.calls[0].prompt, /test_hangup/);
  assert.match(app.codex.calls[0].prompt, /未解决的错误/);
  await app.close();
});

test('会话空闲且有错误（显式开启 routeSignals: session_idle 时） → 跟进任务；恢复并正常结束 → 自动关闭', async () => {
  const app = await setup({ context: { ...structuredClone(DEFAULT_CONFIG.context), routeSignals: ['session_idle'] } });
  await app.ingestor.scan();
  // 新会话出现（文件刚修改）
  const file = app.fx.ccFile.replace(CC_SESSION, 'aaaaaaaa-0000-0000-0000-000000000001');
  const sid = 'aaaaaaaa-0000-0000-0000-000000000001';
  app.append(file, [
    { type: 'user', sessionId: sid, cwd: '/Users/me/MyProject/x', timestamp: app.now().toISOString(), message: { role: 'user', content: '修一下 CI' } },
    { type: 'user', sessionId: sid, timestamp: app.now().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: 'npm ERR! test failed' }] } },
  ]);
  const r = await app.ingestor.scan();
  assert.ok(r.events >= 1); // session_started / turn_error 事件产生，但默认只路由 session_idle
  assert.equal(app.store.activeTasks('me').length, 0);

  app.advance(21);
  await app.ingestor.checkIdle();
  await app.control.idle();
  const task = app.store.activeTasks('me')[0];
  assert.equal(task.kind, 'follow_up');
  assert.equal(task.state, 'waiting_event');
  assert.match(app.last()!.text, /未解决的错误/);

  // 会话恢复、修好、再次空闲：订阅直通到跟进任务并关闭
  app.append(file, [{ type: 'assistant', sessionId: sid, timestamp: app.now().toISOString(), message: { role: 'assistant', content: 'CI 已修好。' } }]);
  await app.ingestor.scan();
  app.advance(21);
  await app.ingestor.checkIdle();
  await app.control.idle();
  assert.equal(app.store.getTask(task.id)!.state, 'done');
  await app.close();
});

test('每次最多 3 个 Worker 并行，其余排队', async () => {
  const release: (() => void)[] = [];
  let running = 0;
  let maxParallel = 0;
  const slow: WorkerRuntime = {
    name: 'slow',
    async run() {
      running++;
      maxParallel = Math.max(maxParallel, running);
      await new Promise<void>((r) => release.push(r));
      running--;
      return { status: 'done', summary: 'ok' };
    },
  };
  const app = await setup({}, [{ name: 'slow', apply: (ctx) => void ctx.workers.set('builtin', slow) }]);
  for (let i = 0; i < 5; i++) await app.control.ingest(dm(`让 claude 做任务 ${i}`));
  assert.deepEqual(app.store.activeTasks('me').map((t) => t.state).sort(), ['queued', 'queued', 'running', 'running', 'running']);
  while (release.length || app.store.activeTasks('me').length) {
    release.shift()?.();
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(maxParallel, 3);
  await app.close();
});

test('同一工作目录同时只允许一个任务执行 harness', async () => {
  const app = await setup();
  const s = app.store;
  const a = s.acquireLease('workspace:/x', 'agent:t1');
  assert.ok(a);
  assert.equal(s.acquireLease('workspace:/x', 'agent:t2'), null);
  s.releaseLease('workspace:/x', a!);
  assert.ok(s.acquireLease('workspace:/x', 'agent:t2'));
  await app.close();
});

test('重启恢复清掉崩溃遗留的 agent 操作权，人工接管保留（Issue #64）', async () => {
  const app = await setup();
  const s = app.store;
  // 模拟崩溃前：agent 持有工作目录操作权没释放，人工接管另一目录。
  const agentToken = s.acquireLease('workspace:/crashed', 'agent:t-crash');
  assert.ok(agentToken);
  const humanToken = s.acquireLease('workspace:/human', 'human:me');
  assert.ok(humanToken);
  assert.equal(s.acquireLease('workspace:/crashed', 'agent:t-other'), null, '崩溃遗留的锁仍然挡路');
  // 重启：没有任何 agent worker 活下来，recover() 必须清掉 agent:* 租约。
  await app.control.recover();
  assert.equal(s.leaseHolder('workspace:/crashed'), undefined, 'agent 租约应被清除');
  assert.equal(s.checkLease('workspace:/crashed', agentToken!), false);
  assert.ok(s.acquireLease('workspace:/crashed', 'agent:t-other'), '重启后其他任务可以拿到操作权');
  assert.equal(s.leaseHolder('workspace:/human'), 'human:me', '人工接管不能被重启清掉');
  assert.equal(s.checkLease('workspace:/human', humanToken!), true);
  // clearAgentLeases 只删 agent:*，返回删除数量。
  s.acquireLease('workspace:/crashed2', 'agent:t-2');
  assert.equal(s.clearAgentLeases(), 2);
  assert.equal(s.leaseHolder('workspace:/human'), 'human:me');
  assert.equal(s.clearAgentLeases(), 0);
  await app.close();
});

test('审批与内容绑定、有效期；操作记录幂等', async () => {
  const app = await setup({ approvalTtlMinutes: 10 });
  const s = app.store;
  const id = s.createApproval('t1', 'me', '执行', { prompt: 'a', cwd: '/x' }, 10 * 60_000);
  s.decideApproval(id, true);
  assert.equal(s.isApprovalValid(id, { cwd: '/x', prompt: 'a' }), true);
  assert.equal(s.isApprovalValid(id, { cwd: '/x', prompt: 'b' }), false);
  app.advance(11);
  assert.equal(s.isApprovalValid(id, { cwd: '/x', prompt: 'a' }), false);
  const a1 = s.prepareAction('t1', 'run', 'k');
  s.setActionState(a1.id, 'committed', 'done');
  assert.deepEqual(s.prepareAction('t1', 'run', 'k'), { id: a1.id, state: 'committed', result: 'done' });
  await app.close();
});

test('Watchdog：等用户过久时提醒一次', async () => {
  const app = await setup({ approvalTtlMinutes: 1000 });
  await app.control.ingest(dm('让 claude 做点事'));
  await app.control.idle();
  const before = app.channel.sent.length;
  app.advance(121);
  assert.equal((await app.watchdog.check())[0].issue, 'user_waiting_long');
  await app.watchdog.check();
  assert.equal(app.channel.sent.length, before + 1);
  await app.close();
});

test('Router 输出解析：别名归一、非法输出退化为回复', () => {
  const d = parseDecision('{"action":"new_task","title":"x","kind":"run","args":{"harness":"Claude"}}', []);
  assert.equal(d.action, 'new_task');
  assert.equal((d as any).args.harness, 'claude-code');
  assert.deepEqual(parseDecision('纯文本回答', []), { action: 'reply', text: '纯文本回答' });
});

test('脱敏与渲染', async () => {
  assert.match(redact('token="ghp_abcdefghijklmnopqrstuvwxyz0123"'), /已脱敏/);
  assert.match(redact('AKIAABCDEFGHIJKLMNOP'), /AWS/);
  assert.equal(redact('普通文本 sk-short'), '普通文本 sk-short');
  const app = await setup();
  await app.ingestor.scan();
  const text = renderBundle(app.control.context.bundle('claude-code', CC_SESSION)!);
  assert.match(text, /接续上下文/);
  assert.match(text, /未解决的错误/);
  assert.match(text, /AssertionError/);
  const r = new KeywordRouter();
  const d = await r.decide(dm('你好'), [], app.control.routerContext());
  assert.equal(d.action, 'reply');
  await app.close();
});

test('执行器没配密钥时自动换下一个可用执行器并重新审批', async () => {
  const broken: import('../src/core/plugin.ts').HarnessRunner = {
    name: 'claude-code',
    async run() {
      return { ok: false, output: '', error: 'dsh: MISSING_CREDENTIAL: no API key for provider route' };
    },
  };
  const app = await setup({}, [{ name: 'broken', apply: (ctx) => void ctx.runners.set('claude-code', broken) }]);
  await app.control.ingest(dm('让 claude 跑一下测试'));
  await app.control.idle();
  const first = app.last()!;
  assert.equal(first.type, 'approval_card');
  assert.match(first.text, /claude-code/);
  await app.control.command('me', { type: 'approval', approvalId: first.approvalId!, approve: true, cmdId: 'k1' });
  await app.control.idle();
  const second = app.last()!;
  assert.equal(second.type, 'approval_card'); // 换成 codex 后重新审批
  assert.match(second.text, /codex/);
  assert.notEqual(second.approvalId, first.approvalId);
  // 本机可能装了真实的 dsh 等命令，只断言 codex 排第一且 claude-code 已被移除
  assert.equal(app.control.runnerOrder()[0], 'codex');
  assert.ok(!app.control.runnerOrder().includes('claude-code'));
  await app.control.command('me', { type: 'approval', approvalId: second.approvalId!, approve: true, cmdId: 'k2' });
  await app.control.idle();
  assert.equal(app.codex.calls.length, 1);
  await app.close();
});

test('执行器路径通配可跨多层目录', async () => {
  const { expandGlob } = await import('../src/plugins/runners/index.ts');
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'pa-glob-'));
  mkdirSync(join(root, '2.1.309', 'abc', 'claude.app', 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(root, '2.1.309', 'abc', 'claude.app', 'Contents', 'MacOS', 'claude'), '');
  assert.deepEqual(expandGlob(join(root, '*', '*', 'claude.app', 'Contents', 'MacOS', 'claude')), [join(root, '2.1.309', 'abc', 'claude.app', 'Contents', 'MacOS', 'claude')]);
  assert.deepEqual(expandGlob(join(root, '*', 'claude')), []);
});

test('dsh 执行器：没有 DeepSeek 密钥但有 DashScope 密钥时改用千问（--patch），有 DeepSeek 密钥时保持原样', async () => {
  const { resolveDsh, DSH_DASHSCOPE_PATCH } = await import('../src/plugins/runners/index.ts');
  const base = { command: 'dsh', args: ['--profile', 'headless', '{prompt}'] };
  const a = resolveDsh(base, { DASHSCOPE_API_KEY: 'x' });
  assert.deepEqual(a.args, ['--profile', 'headless', '--patch', DSH_DASHSCOPE_PATCH, '{prompt}']);
  assert.equal(a.env?.PA_DSH_MODEL, 'qwen-plus');
  assert.equal(resolveDsh({ ...base, model: 'qwen3-coder-plus' }, { DASHSCOPE_API_KEY: 'x' }).env?.PA_DSH_MODEL, 'qwen3-coder-plus');
  assert.deepEqual(resolveDsh(base, { DASHSCOPE_API_KEY: 'x', DEEPSEEK_API_KEY: 'y' }), base);
  assert.deepEqual(resolveDsh({ ...base, dashscope: false }, { DASHSCOPE_API_KEY: 'x' }).args, base.args);
});

test('审批过期：任务直接关闭并通知，不再提醒，Router 也看不到它', async () => {
  const app = await setup({ approvalTtlMinutes: 30 });
  await app.control.ingest(dm('让 claude 在 /tmp/demo 写个 hello.py'));
  await app.control.idle();
  const approval = app.last()!;
  assert.equal(approval.type, 'approval_card');
  app.advance(31);
  const closed = await app.control.closeExpiredApprovals();
  assert.equal(closed.length, 1);
  const t = app.store.getTask(closed[0])!;
  assert.equal(t.state, 'failed');
  assert.match(app.last()!.text, /已过期/);
  assert.equal(app.store.getApproval(approval.approvalId!)!.state, 'expired');
  assert.equal(app.store.activeTasks('me').length, 0);
  // 之后 watchdog 不再为它发提醒
  const n = app.channel.sent.length;
  app.advance(200);
  await app.watchdog.check();
  assert.equal(app.channel.sent.length, n);
  // 同样的指令再发一次，是一条全新的任务 + 新审批卡
  await app.control.ingest(dm('让 claude 在 /tmp/demo 写个 hello.py'));
  await app.control.idle();
  assert.equal(app.last()!.type, 'approval_card');
  assert.notEqual(app.last()!.approvalId, approval.approvalId);
  await app.close();
});

test('LlmRouter：用户没说"继续"却被判成追加时，去掉任务列表重问一次；原始输出可追踪', async () => {
  const outputs = [
    '{"action":"append","taskId":"task_old","ack":"收到：将让 dsh 创建 hello.py"}',
    '{"action":"new_task","title":"写 hello.py","kind":"run","args":{"harness":"dsh","prompt":"写 hello.py"}}',
  ];
  const prompts: string[] = [];
  const model = { chat: async (_m: string, msgs: { content: string }[]) => (prompts.push(msgs[1].content), outputs.shift()!) } as any;
  const traces: any[] = [];
  const router = new LlmRouter(model, 'test-model', (t) => traces.push(t));
  const ctx = { search: () => [], recentSessions: () => [], runners: () => ['dsh'] };
  const tasks = [{ id: 'task_old', title: '创建并运行 hello.py', kind: 'run', state: 'waiting_user' }] as any;
  const d = await router.decide(dm('让 dsh 在 ~/x 写一个 hello.py'), tasks, ctx);
  assert.equal(d.action, 'new_task');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /不要选 append/);
  assert.equal(traces.length, 2);
  assert.equal(traces[0].decision.action, 'append');
  assert.match(traces[0].raw, /task_old/);
  // 用户明确说"继续"：允许追加，不重问
  outputs.push('{"action":"append","taskId":"task_old","ack":"好"}');
  const d2 = await router.decide(dm('继续刚才那个任务，顺便打印目录'), tasks, ctx);
  assert.equal(d2.action, 'append');
  assert.equal(prompts.length, 3);
  assert.equal(hasContinuationCue('让 dsh 写 hello.py'), false);
  assert.equal(hasContinuationCue('回答 task_abc 可以'), true);
});

test('执行器：工作目录不存在时先创建再运行，而不是报 spawn ENOENT', async () => {
  const cwd = join(tmpdir(), `pa-runner-${Date.now()}`, 'deep');
  const runner = new CliRunner('echo', { command: 'echo', args: ['{prompt}'] } as any, '/bin/echo');
  const r = await runner.run({ prompt: 'hi', cwd });
  assert.equal(r.ok, true);
  assert.equal(r.output, 'hi');
  assert.ok(existsSync(cwd));
  rmSync(join(tmpdir(), cwd.split('/').slice(-2)[0]), { recursive: true, force: true });
});

test('测试模式 approval.auto：run 任务不发审批卡直接执行并回报', async () => {
  const app = await setup({ approval: { auto: true } } as any);
  await app.control.ingest(dm('让 codex 在 /tmp/demo 跑一下测试'));
  await app.control.idle();
  const types = app.channel.sent.map((m) => m.msg.type);
  assert.ok(!types.includes('approval_card'), `不应出现审批卡：${types.join(',')}`);
  assert.ok(app.channel.sent.some((m) => /跳过审批/.test(m.msg.text)));
  const t = app.store.activeTasks('me');
  assert.equal(t.length, 0); // 已执行完
  const done = app.store.db.prepare("select state from tasks order by created_at desc limit 1").get() as any;
  assert.equal(done.state, 'done');
  await app.close();
});

test('旧手机验证等待不再对已经开始后续查询的同一会话发送催促，审批不受影响',async()=>{
 const app=await setup({approval:{auto:true}});
 app.ctx.router={decide:async e=>({action:'new_task',kind:'mobile_task',title:e.text,args:{goal:e.text}})};
 app.ctx.workers.set('builtin',{name:'builtin',run:async()=>({status:'waiting_user',reason:'question',prompt:'请完成验证码',checkpoint:{humanVerification:true}})});
 try {
  const first:any=await app.control.ingest(dm('旧餐厅'));await app.control.idle();app.advance(1);
  const second:any=await app.control.ingest(dm('新餐厅'));await app.control.idle();app.advance(121);
  const findings=await app.watchdog.check();assert.ok(!findings.some(f=>f.taskId===first.taskId));assert.ok(findings.some(f=>f.taskId===second.taskId));
  assert.equal(app.store.getTask(first.taskId)!.state,'waiting_user');
 }finally{await app.close();}
});

test('暂停期间用户追问“哪个APP?”时直接用结构化 waitContext 回答，不重复模板且不重跑任务', async () => {
  const app = await setup({ approval: { auto: true } });
  let runs = 0;
  let routerCalls = 0;
  app.ctx.router = {
    decide: async () => {
      routerCalls++;
      return { action: 'new_task', kind: 'mobile_task', title: '跨APP对比', args: { goal: '对比价格' } };
    },
  };
  app.ctx.workers.set('builtin', {
    name: 'builtin',
    run: async () => {
      runs++;
      return {
        status: 'waiting_user',
        reason: 'question',
        prompt: '「京东」触发了「京东验证」，自动尝试未能通过（已查看：淘宝；待查：拼多多）。请在手机上完成「京东」的验证后回复“好了”，我会继续原任务。',
        checkpoint: {
          humanVerification: true,
          waitReason: 'human_verification',
          waitPrompt: '「京东」触发了「京东验证」',
          waitContext: {
            pausedApp: '京东',
            pausedBarrier: '京东验证',
            visitedApps: ['淘宝', '京东'],
            remainingApps: ['拼多多'],
          },
        },
      };
    },
  });
  try {
    const first: any = await app.control.ingest(dm('对比淘宝京东拼多多五粮液价格'));
    await app.control.idle();
    assert.equal(runs, 1);
    assert.equal(routerCalls, 1);

    const followUp: any = await app.control.ingest(dm('哪个APP?'));
    await app.control.idle();
    assert.equal(followUp.outcome, 'routed');
    assert.equal(followUp.decision, 'reply');
    assert.equal(runs, 1);
    assert.equal(routerCalls, 1);
    assert.equal(app.store.getTask(first.taskId)!.state, 'waiting_user');
    const lastReply = app.channel.sent.at(-1)?.msg.text ?? '';
    assert.match(lastReply, /京东/);
    assert.match(lastReply, /京东验证/);
    assert.match(lastReply, /已查看：淘宝/);
  } finally {
    await app.close();
  }
});
