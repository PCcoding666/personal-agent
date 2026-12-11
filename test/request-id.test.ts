import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setup, dm } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { Store } from '../src/control/store.ts';
import { Access } from '../src/control/access.ts';
import { serverInfoPath } from '../src/web/server.ts';
import { isRequestId, newRequestId } from '../src/control/trace.ts';
import { LlmRouter } from '../src/router/router.ts';
import { runMobile } from '../src/mobile/runtime.ts';
import type { ModelProvider } from '../src/core/plugin.ts';

function fakePythonRunner(dir: string, payload: object): string {
  const py = join(dir, 'fake_python.sh');
  const helper = join(dir, 'fake_python.mjs');
  writeFileSync(
    helper,
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const req = JSON.parse(readFileSync(0, 'utf8'));",
      `const out = ${JSON.stringify(payload)};`,
      "if (req.artifactDir) writeFileSync(join(req.artifactDir, 'result.json'), JSON.stringify({ ...out, requestId: req.requestId }));",
      "console.log('PA_RESULT ' + JSON.stringify(out));",
    ].join('\n'),
  );
  writeFileSync(py, `#!/bin/sh\nexec "${process.execPath}" "${helper}"\n`, { mode: 0o755 });
  return py;
}

test('requestId 生成、去重幂等、无任务直接回复与路由失败均可独立查询', async () => {
  let failRouter = false;
  const app = await setup({}, [
    {
      name: 'test-router',
      apply(ctx) {
        ctx.router = {
          async decide(event) {
            if (failRouter) throw new Error('upstream 502');
            if (event.text.includes('直接回答')) return { action: 'reply', text: '这是直接回复' };
            return { action: 'ignore', reason: 'no_action' };
          },
        };
      },
    },
  ]);
  const server = await startWeb(app, 0);
  try {
    const req1 = newRequestId();
    assert.ok(isRequestId(req1));
    const r1 = await app.control.ingest({ ...dm('请直接回答这个问题'), externalId: 'dup-1', requestId: req1 });
    assert.equal(r1.outcome, 'routed');
    assert.equal(r1.requestId, req1);
    const dup = await app.control.ingest({ ...dm('请直接回答这个问题'), externalId: 'dup-1' });
    assert.deepEqual(dup, { outcome: 'duplicate', requestId: req1 });

    // 路由失败的无任务请求
    failRouter = true;
    const rFail = await app.control.ingest({ ...dm('触发路由失败'), externalId: 'err-1' });
    assert.equal(rFail.outcome, 'routed');
    assert.ok(isRequestId(rFail.requestId));

    // 被过滤的非 owner 请求
    const rFiltered = await app.control.ingest({
      source: 'cli',
      externalId: 'filt-1',
      ownerId: 'other',
      kind: 'dm',
      senderId: 'other',
      text: '别人的请求',
    });
    assert.equal(rFiltered.outcome, 'filtered_out');
    assert.ok(isRequestId(rFiltered.requestId));

    // 被过滤的非 owner 请求不能通过 /api/traces/:reqId 或 /api/requests/:reqId 查到（必须 404）
    assert.equal((await fetch(`${server.url}/api/traces/${rFiltered.requestId}`)).status, 404);
    assert.equal((await fetch(`${server.url}/api/requests/${rFiltered.requestId}`)).status, 404);

    // 全部请求列表包含直接回复与路由失败（均归属 me）
    const listRes = await fetch(`${server.url}/api/requests`);
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json() as any;
    assert.equal(listBody.total, 2);
    assert.ok(listBody.requests.some((r: any) => r.requestId === req1 && r.status === 'replied' && r.replyCount === 1));
    assert.ok(listBody.requests.some((r: any) => r.requestId === rFail.requestId && r.status === 'new'));

    // 按 req1 独立查询直接回复轨迹（无 task）
    const traceRes = await fetch(`${server.url}/api/traces/${req1}`);
    assert.equal(traceRes.status, 200);
    const traceBody = await traceRes.json() as any;
    assert.equal(traceBody.matchedBy, 'request_id');
    assert.equal(traceBody.requestId, req1);
    assert.equal(traceBody.task, null);
    assert.equal(traceBody.request.requestId, req1);
    assert.equal(traceBody.request.status, 'replied');
    assert.ok(traceBody.trace.some((s: any) => s.name === 'receive' && s.requestId === req1));
    assert.ok(traceBody.trace.some((s: any) => s.name === 'route' && s.requestId === req1));
    assert.ok(traceBody.trace.some((s: any) => s.name === 'result_send' && s.requestId === req1));
    assert.ok(traceBody.records.some((r: any) => r.name === 'message_record' && r.requestId === req1 && r.text === '这是直接回复'));

    // /api/requests/:id 别名与错误请求查询
    const failTrace = await (await fetch(`${server.url}/api/requests/${rFail.requestId}`)).json() as any;
    assert.equal(failTrace.task, null);
    assert.ok(failTrace.trace.some((s: any) => s.name === 'route' && s.status === 'error' && s.requestId === rFail.requestId));

    // ControlService.logLines 带 [req_...] 标记
    assert.ok(app.control.logLines.some((l) => l.includes(`[${req1}]`)));
  } finally {
    server.close();
    await app.close();
  }
});

test('new_task + append 多轮请求：各自保留步骤级 requestId，router.log 与轨迹双向可查', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-req-append-'));
  const dbPath = join(dir, 'pa.db');
  const routerLogPath = join(dir, 'router.log');
  let turn = 0;
  let lastTaskId = '';
  const model: ModelProvider = {
    name: 'mock',
    async chat() {
      turn++;
      if (turn === 1) {
        return JSON.stringify({
          action: 'new_task',
          title: '运行示例任务',
          kind: 'run',
          args: { harness: 'codex', cwd: dir, prompt: '补全 README' },
          ack: '开始准备',
        });
      }
      return JSON.stringify({
        action: 'append',
        taskId: lastTaskId,
        ack: '已追加到任务',
      });
    },
  };
  const routerLines: unknown[] = [];
  const app = await setup({ dbPath }, [
    {
      name: 'llm-router-with-log',
      apply(ctx) {
        ctx.router = new LlmRouter(model, 'qwen-test', (entry) => {
          routerLines.push(entry);
          writeFileSync(routerLogPath, routerLines.map((x) => JSON.stringify(x)).join('\n') + '\n');
        });
      },
    },
  ]);
  const server = await startWeb(app, 0);
  try {
    const r1 = await app.control.ingest({ ...dm('查测试活动官网'), externalId: 'turn-1' });
    assert.equal(r1.outcome, 'routed');
    assert.equal(r1.decision, 'new_task');
    lastTaskId = r1.taskId!;
    const req1 = r1.requestId!;
    assert.ok(isRequestId(req1));

    const r2 = await app.control.ingest({ ...dm(`继续刚才那个任务 ${lastTaskId}`), externalId: 'turn-2' });
    assert.equal(r2.outcome, 'routed');
    assert.equal(r2.decision, 'append');
    assert.equal(r2.taskId, lastTaskId);
    const req2 = r2.requestId!;
    assert.ok(isRequestId(req2));
    assert.notEqual(req1, req2);
    await app.control.idle();

    // router.log 写入了 requestId 与 traceId
    assert.equal(routerLines.length, 2);
    assert.equal((routerLines[0] as any).requestId, req1);
    assert.equal((routerLines[1] as any).requestId, req2);
    assert.ok((routerLines[0] as any).traceId);

    // 按 req2 查询：命中同一个 task，relatedRequests 含两轮请求，step 保留各自的 requestId
    const byReq2 = await (await fetch(`${server.url}/api/traces/${req2}`)).json() as any;
    assert.equal(byReq2.matchedBy, 'request_id');
    assert.equal(byReq2.requestId, req2);
    assert.equal(byReq2.task.id, lastTaskId);
    assert.equal(byReq2.task.requestId, req1);
    assert.deepEqual(byReq2.relatedRequests.map((x: any) => x.requestId), [req1, req2]);
    assert.ok(byReq2.trace.some((s: any) => s.name === 'route' && s.requestId === req1));
    assert.ok(byReq2.trace.some((s: any) => s.name === 'route' && s.requestId === req2));
    assert.equal(byReq2.routerDecisions.length, 2);
    assert.deepEqual(byReq2.routerDecisions.map((d: any) => d.requestId), [req1, req2]);

    // 按 traceId 也能查到
    const byTrace = await (await fetch(`${server.url}/api/traces/${byReq2.traceId}`)).json() as any;
    assert.equal(byTrace.matchedBy, 'trace_id');
    assert.equal(byTrace.task.id, lastTaskId);
  } finally {
    server.close();
    await app.close();
  }
});

test('runMobile 独立运行写 requestId 并保持 runId 为 UUID，可通过 /api/traces/:reqId 查到', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-mobile-req-'));
  const artifactsDir = join(dir, 'runs');
  mkdirSync(artifactsDir, { recursive: true });
  const py = fakePythonRunner(dir, { status: 'ready', submitted: false, summary: '手机检查通过', steps: 1 });
  const app = await setup({ mobile: { enabled: true, device: 'emulator-5554', python: py, model: 'm', apiBase: 'https://x', apiKeyEnv: 'K', maxSteps: 5, timeoutSec: 30, artifactsDir } });
  const server = await startWeb(app, 0);
  try {
    const traceId = randomUUID();
    const res = await runMobile({
      ...app.config.mobile,
      goal: '检查手机连接',
      mode: 'doctor',
      traceId,
    });
    assert.ok(isRequestId(res.requestId));
    const reqJson = JSON.parse(readFileSync(join(res.artifactDir, 'request.json'), 'utf8'));
    const sumJson = JSON.parse(readFileSync(join(res.artifactDir, 'trajectory-summary.json'), 'utf8'));
    assert.equal(reqJson.runId, traceId);
    assert.equal(reqJson.requestId, res.requestId);
    assert.equal(sumJson.requestId, res.requestId);

    const byReq = await (await fetch(`${server.url}/api/traces/${res.requestId}`)).json() as any;
    assert.equal(byReq.matchedBy, 'request_id');
    assert.equal(byReq.requestId, res.requestId);
    assert.equal(byReq.task, null);
    assert.equal(byReq.runs.length, 1);
    assert.equal(byReq.runs[0].requestId, res.requestId);
    assert.equal(byReq.runs[0].status, 'ready');
  } finally {
    server.close();
    await app.close();
  }
});

test('HTTP chat/ask/lab 入口返回 requestId 与响应头，工作台 snapshot 透出 requestId', async () => {
  const app = await setup();
  const server = await startWeb(app, 0);
  try {
    // /api/ask
    const askRes = await fetch(`${server.url}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '你好' }),
    });
    assert.equal(askRes.status, 200);
    const askHdr = askRes.headers.get('x-pa-request-id');
    const askBody = await askRes.json() as any;
    assert.ok(isRequestId(askHdr));
    assert.equal(askBody.requestId, askHdr);

    // /api/chat
    const chatRes = await fetch(`${server.url}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '你好' }),
    });
    assert.equal(chatRes.status, 202);
    const chatHdr = chatRes.headers.get('x-pa-request-id');
    const chatBody = await chatRes.json() as any;
    assert.ok(isRequestId(chatHdr));
    assert.equal(chatBody.requestId, chatHdr);
    await app.control.idle();

    // /api/lab/sessions/:id/chat 幂等重试返回同一 requestId
    const sess = await (await fetch(`${server.url}/api/lab/sessions`, { method: 'POST', body: '{}' })).json() as any;
    const lab1 = await fetch(`${server.url}/api/lab/sessions/${sess.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '帮我查一下附近粤菜', clientId: 'lab-client-001' }),
    });
    assert.equal(lab1.status, 202);
    const labReq1 = lab1.headers.get('x-pa-request-id');
    assert.ok(isRequestId(labReq1));
    assert.equal(((await lab1.json()) as any).requestId, labReq1);
    await app.control.idle();

    const labDup = await fetch(`${server.url}/api/lab/sessions/${sess.id}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '帮我查一下附近粤菜', clientId: 'lab-client-001' }),
    });
    assert.equal(labDup.headers.get('x-pa-request-id'), labReq1);

    const snap = await (await fetch(`${server.url}/api/lab/sessions/${sess.id}`)).json() as any;
    assert.ok(snap.messages.some((m: any) => m.role === 'user' && m.requestId === labReq1));
    assert.ok(snap.tasks.some((t: any) => t.requestId === labReq1));
  } finally {
    server.close();
    await app.close();
  }
});

test('pa trace CLI 以只读模式查询 requestId 与 --recent，0 DB 写入', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-cli-trace-'));
  const dbPath = join(dir, 'pa.db');
  const configPath = join(dir, 'config.json');
  const app = await setup({ dbPath });
  const r = await app.control.ingest({ ...dm('你好'), externalId: 'cli-trace-1' });
  await app.control.idle();
  const reqId = r.requestId!;
  await app.close();

  writeFileSync(configPath, JSON.stringify({ dbPath, owner: { id: 'me', name: '我' }, mobile: { artifactsDir: join(dir, 'runs') } }));
  const before = new Store(dbPath).db.prepare('SELECT COUNT(*) n FROM events').get()!.n;

  const recent = spawnSync(process.execPath, ['--no-warnings', resolve('src/main.ts'), 'trace', '--recent', '5', '--json', '--config', configPath], { encoding: 'utf8' });
  assert.equal(recent.status, 0, recent.stderr);
  const recentJson = JSON.parse(recent.stdout);
  assert.equal(recentJson.requests[0].requestId, reqId);

  const lookup = spawnSync(process.execPath, ['--no-warnings', resolve('src/main.ts'), 'trace', reqId, '--json', '--config', configPath], { encoding: 'utf8' });
  assert.equal(lookup.status, 0, lookup.stderr);
  const lookupJson = JSON.parse(lookup.stdout);
  assert.equal(lookupJson.matchedBy, 'request_id');
  assert.equal(lookupJson.requestId, reqId);
  assert.equal(lookupJson.request.status, 'replied');

  const missing = spawnSync(process.execPath, ['--no-warnings', resolve('src/main.ts'), 'trace', 'req_000000000000', '--config', configPath], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);

  const check = new Store(dbPath);
  try {
    assert.equal(check.db.prepare('SELECT COUNT(*) n FROM events').get()!.n, before);
  } finally {
    check.close();
  }
});

test('new_task -> waiting_event -> append -> done 续跑将 worker/result_send/消息归因到触发本次续跑的 req2', async () => {
  const seenWorkerReqs: Array<string | undefined> = [];
  let workerCall = 0;
  let lastTaskId = '';
  let routerTurn = 0;
  const app = await setup({}, [
    {
      name: 'resume-router-and-worker',
      apply(ctx) {
        ctx.router = {
          async decide() {
            routerTurn++;
            if (routerTurn === 1) {
              return { action: 'new_task', title: '两轮等待事件任务', kind: 'run', args: { harness: 'codex', cwd: '/tmp', prompt: 'p1' }, ack: '第1轮受理' };
            }
            return { action: 'append', taskId: lastTaskId, ack: '第2轮追加已收到' };
          },
        };
        ctx.workers.set('builtin', {
          name: 'builtin',
          async run(task: any) {
            workerCall++;
            seenWorkerReqs.push(task.requestId);
            if (workerCall === 1) return { status: 'waiting_event', checkpoint: { turn: 1 } };
            return { status: 'done', summary: '二轮已完成' };
          },
        } as any);
      },
    },
  ]);
  const server = await startWeb(app, 0);
  try {
    const r1 = await app.control.ingest({ ...dm('发起第一轮'), externalId: 'resume-1' });
    assert.equal(r1.outcome, 'routed');
    assert.equal(r1.decision, 'new_task');
    lastTaskId = r1.taskId!;
    const req1 = r1.requestId!;
    await app.control.idle();

    const r2 = await app.control.ingest({ ...dm(`继续任务 ${lastTaskId}`), externalId: 'resume-2' });
    assert.equal(r2.outcome, 'routed');
    assert.equal(r2.decision, 'append');
    const req2 = r2.requestId!;
    assert.notEqual(req2, req1);
    await app.control.idle();

    // 任务原始 requestId 保留为 req1，而 worker 两轮分别拿到 req1 与 req2
    assert.equal(app.store.getTask(lastTaskId)?.requestId, req1);
    assert.deepEqual(seenWorkerReqs, [req1, req2]);

    const res = await (await fetch(`${server.url}/api/traces/${req2}`)).json() as any;
    const workerSpans = res.trace.filter((s: any) => s.name === 'worker');
    assert.equal(workerSpans.length, 2);
    assert.equal(workerSpans[0].requestId, req1);
    assert.equal(workerSpans[1].requestId, req2);

    const sendSpans = res.trace.filter((s: any) => s.name === 'result_send');
    assert.ok(sendSpans.some((s: any) => s.requestId === req2));
    assert.ok(res.records.some((r: any) => r.name === 'message_record' && r.requestId === req2 && r.text === '二轮已完成'));
  } finally {
    server.close();
    await app.close();
  }
});

// ---- Issue #64 回归：requestId 碰撞不得把不同事件当成重复丢弃 ----

test('强制相同 requestId 的两条不同事件都要落库，且各自拿到不同的 requestId；真重复仍去重', () => {
  const store = new Store(':memory:');
  try {
    const forced = 'req_000000000001';
    assert.ok(isRequestId(forced));
    const a = store.insertEvent({ source: 'cli', externalId: 'collide-a', ownerId: 'me', kind: 'dm', senderId: 'me', text: '第一条', requestId: forced });
    assert.ok(a, '第一条事件应落库');
    assert.equal(a!.requestId, forced);
    // 不同 (source, external_id)，但 requestId 撞上了第一条：INSERT OR IGNORE 命中 request_id 唯一索引。
    const b = store.insertEvent({ source: 'cli', externalId: 'collide-b', ownerId: 'me', kind: 'dm', senderId: 'me', text: '第二条', requestId: forced });
    assert.ok(b, '碰撞不是重复：第二条事件不能被静默丢弃');
    assert.ok(isRequestId(b!.requestId));
    assert.notEqual(b!.requestId, forced, '碰撞后应换一个新的 requestId');
    assert.notEqual(b!.requestId, a!.requestId);
    assert.ok(store.getEventByExternalId('cli', 'collide-a'));
    assert.ok(store.getEventByExternalId('cli', 'collide-b'));
    assert.equal(store.getEventByRequestId(forced)!.externalId, 'collide-a');
    assert.equal(store.getEventByRequestId(b!.requestId)!.externalId, 'collide-b');
    // 真重复（同 source + externalId）仍然返回 null。
    assert.equal(store.insertEvent({ source: 'cli', externalId: 'collide-a', ownerId: 'me', kind: 'dm', senderId: 'me', text: '第一条重发', requestId: forced }), null);
    assert.equal(store.insertEvent({ source: 'cli', externalId: 'collide-b', ownerId: 'me', kind: 'dm', senderId: 'me', text: '第二条重发' }), null);
    assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM events').get()!.n), 2);
  } finally {
    store.close();
  }
});

test('ingest 公共入口：requestId 碰撞的第二条消息不被当成 duplicate', async () => {
  const app = await setup({}, [
    { name: 'reply-router', apply: (ctx) => { ctx.router = { async decide() { return { action: 'reply', text: '收到' }; } }; } },
  ]);
  try {
    const forced = 'req_000000000002';
    const r1 = await app.control.ingest({ ...dm('碰撞测试第一条'), externalId: 'ingest-collide-1', requestId: forced });
    assert.equal(r1.outcome, 'routed');
    assert.equal(r1.requestId, forced);
    const r2 = await app.control.ingest({ ...dm('碰撞测试第二条'), externalId: 'ingest-collide-2', requestId: forced });
    assert.notEqual(r2.outcome, 'duplicate', '不同 externalId 的消息不能因 requestId 碰撞被去重丢弃');
    assert.equal(r2.outcome, 'routed');
    assert.ok(isRequestId(r2.requestId));
    assert.notEqual(r2.requestId, forced);
    // 真正的重发仍然去重，并返回已落库事件的 requestId。
    const dup = await app.control.ingest({ ...dm('碰撞测试第二条重发'), externalId: 'ingest-collide-2' });
    assert.deepEqual(dup, { outcome: 'duplicate', requestId: r2.requestId });
  } finally {
    await app.close();
  }
});

// ---- Issue #64 审查补充（Low）：服务进程在跑但探测不到时，CLI 不得静默本地吊销 ----

test('pa invite revoke：server.json 在册且进程活着但探测失败时退出 1 并提示重试，不静默本地吊销', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-cli-revoke-'));
  const dbPath = join(dir, 'pa.db');
  const configPath = join(dir, 'config.json');
  // 45999 起的探测端口在测试环境无人监听：连接立即被拒，模拟“服务事件循环被占住、HTTP 无响应”。
  writeFileSync(configPath, JSON.stringify({ dbPath, owner: { id: 'me', name: '我' }, web: { port: 45999 }, mobile: { artifactsDir: join(dir, 'runs') } }));
  const makeInvite = (label: string) => {
    const s = new Store(dbPath);
    try { return new Access(s.db).createInvite({ label }); } finally { s.close(); }
  };
  const revokedAt = (id: string) => {
    const s = new Store(dbPath);
    try { return (s.db.prepare('SELECT revoked_at FROM invites WHERE id=?').get(id) as any)?.revoked_at ?? null; } finally { s.close(); }
  };
  const run = (id: string) => spawnSync(process.execPath, ['--no-warnings', resolve('src/main.ts'), 'invite', 'revoke', id, '--config', configPath], { encoding: 'utf8', timeout: 60000 });

  // 1) 没有 server.json：服务没开，直接本地吊销成功。
  const a = makeInvite('无服务');
  const noServer = run(a.id);
  assert.equal(noServer.status, 0, noServer.stderr);
  assert.match(noServer.stdout, /已吊销/);
  assert.ok(revokedAt(a.id));

  // 2) server.json 在册、pid 活着（本测试进程），但端口无人应答：必须退出 1 提示重试，邀请不得被本地吊销。
  const b = makeInvite('服务阻塞');
  writeFileSync(serverInfoPath(dbPath), JSON.stringify({ url: 'http://127.0.0.1:45999', pid: process.pid, startedAt: new Date().toISOString(), adminToken: 'fixture-token' }));
  const blocked = run(b.id);
  assert.equal(blocked.status, 1, `应退出 1，实际 stdout=${blocked.stdout} stderr=${blocked.stderr}`);
  assert.match(blocked.stderr, /服务进程在跑但暂时无响应，请稍后重试/);
  assert.equal(revokedAt(b.id), null, '探测失败时不得静默本地吊销');

  // 3) pid 已死（进程不存在）：回退本地吊销。
  writeFileSync(serverInfoPath(dbPath), JSON.stringify({ url: 'http://127.0.0.1:45999', pid: 2147483647, startedAt: new Date().toISOString(), adminToken: 'fixture-token' }));
  const dead = run(b.id);
  assert.equal(dead.status, 0, dead.stderr);
  assert.match(dead.stdout, /已吊销/);
  assert.ok(revokedAt(b.id));

  // 4) 旧版 server.json 没有 pid 字段：按无服务记录处理，本地吊销。
  const c = makeInvite('旧记录');
  writeFileSync(serverInfoPath(dbPath), JSON.stringify({ url: 'http://127.0.0.1:45999', adminToken: 'fixture-token' }));
  const legacy = run(c.id);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.stdout, /已吊销/);
  assert.ok(revokedAt(c.id));
});
