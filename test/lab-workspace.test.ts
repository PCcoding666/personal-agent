import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {join} from 'node:path';
import {mkdirSync, writeFileSync} from 'node:fs';
import {setup} from './helpers.ts';
import {startWeb} from '../src/web/server.ts';

type JsonRow = Record<string, any>;

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return {wait, release};
}

async function fixture(t: TestContext) {
  const app = await setup();
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
  const server = await startWeb(app, 0, {deviceBusy:() => false, captureScreen:async () => { throw new Error('No test device'); }});
  t.after(async () => { server.close(); await app.control.idle(); await app.close(); });
  const request = async (path: string, body?: object) => {
    const response = await fetch(server.url + path, body === undefined ? {} : {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body),
    });
    return {status:response.status, body:await response.json() as JsonRow};
  };
  const session = async () => String((await request('/api/lab/sessions', {})).body.id);
  const url = (id: string, action?: string) => '/api/lab/sessions/' + id + (action ? '/' + action : '');
  const snapshot = async (id: string) => (await request(url(id))).body;
  const chat = (id: string, text: string, clientId: string) => request(url(id, 'chat'), {text, clientId});
  return {app, request, session, url, snapshot, chat};
}

test('a routing placeholder retains its position and identity through worker completion and later messages', async t => {
  const f = await fixture(t);
  const a = await f.session(), b = await f.session();
  const enteredRouter = gate(), allowRoute = gate(), enteredWorker = gate(), allowFinish = gate();
  f.app.ctx.router = {decide:async event => {
    if (event.text === '独立的普通对话') return {action:'reply', text:'这是一条纯对话回复。'};
    enteredRouter.release();
    await allowRoute.wait;
    return {action:'new_task', kind:'generic', title:'查询第二家分店', ack:'我去查询分店。'};
  }};
  f.app.ctx.workers.set('builtin', {name:'builtin', run:async () => {
    enteredWorker.release(); await allowFinish.wait;
    return {status:'done', summary:'本次选中河畔分店，有三桌在等。'};
  }});
  try {
    assert.equal((await f.chat(a, '查询分店', 'origin-message-25')).status, 202);
    await enteredRouter.wait;
    const first = (await f.snapshot(a)).timeline as JsonRow[];
    assert.deepEqual(first.map(row => row.kind), ['message', 'request']);
    const anchor = first[1].key;
    assert.equal((await f.snapshot(b)).timeline.length, 0);
    allowRoute.release(); await enteredWorker.wait;
    const running = (await f.snapshot(a)).timeline as JsonRow[];
    assert.deepEqual(running.map(row => row.kind), ['message', 'task']);
    assert.equal(running[1].key, anchor);
    assert.equal(running[1].task.state, 'running');
    const taskId = running[1].task.id;
    await f.chat(a, '独立的普通对话', 'second-message-25');
    allowFinish.release(); await f.app.control.idle();
    const completed = (await f.snapshot(a)).timeline as JsonRow[];
    assert.deepEqual(completed.map(row => row.kind), ['message', 'task', 'message', 'message']);
    assert.equal(completed[1].key, anchor);
    assert.equal(completed[1].task.id, taskId);
    assert.equal(completed[1].task.state, 'done');
    assert.equal(completed[1].task.result, '本次选中河畔分店，有三桌在等。');
    assert.deepEqual(completed.filter(row => row.kind === 'message').map(row => row.message.text),
      ['查询分店', '独立的普通对话', '这是一条纯对话回复。']);
    assert.equal((await f.snapshot(b)).timeline.length, 0);
    // A completed lookup and delivery of the resulting message are distinct facts.
    const summary = completed[1].task.result;
    const resultMessage = f.app.store.db.prepare(
      "SELECT id FROM messages WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.text')=?",
    ).get(taskId, summary);
    assert.ok(resultMessage);
    f.app.store.db.prepare('UPDATE messages SET sent=0, attempts=1 WHERE id=?').run(resultMessage.id);
    const detail = (await f.request('/api/tasks/' + taskId)).body;
    assert.equal(detail.task.id, taskId);
    assert.equal(detail.task.state, 'done');
    const receipt = detail.records.find((record: JsonRow) => record.id === 'message-' + resultMessage.id);
    assert.equal(receipt.status, 'pending_delivery');
    assert.ok(detail.trace.some((step: JsonRow) => step.name === 'worker'));
    assert.doesNotMatch(JSON.stringify(detail), /这是一条纯对话回复/);
  } finally { allowRoute.release(); allowFinish.release(); }
});

test('a cross-session inbox points back to the current question and stale responses cannot reopen or answer another wait', async t => {
  const f = await fixture(t);
  const home = await f.session(), other = await f.session();
  f.app.ctx.router = {decide:async () => ({action:'new_task', kind:'generic', title:'核对门店需求'})};
  let runs = 0;
  f.app.ctx.workers.set('builtin', {name:'builtin', run:async () => {
    runs++;
    if (runs > 2) return {status:'done', summary:'已核对'};
    const prompt = runs === 1 ? '请给出门店名。' : '请给出到店人数。';
    return {status:'waiting_user', reason:'question', prompt, checkpoint:{waitPrompt:prompt}};
  }});
  await f.chat(home, '核对门店需求', 'wait-message-25');
  await f.app.control.idle();
  const first = (await f.snapshot(other)).inbox as JsonRow[];
  assert.equal(first.length, 1);
  const [target] = first;
  assert.equal(target.sessionId, home);
  assert.equal(target.waitPrompt, '请给出门店名。');
  assert.ok(target.waitToken);
  const answer = (sessionId: string, token: string, text: string) => f.request(f.url(sessionId, 'answer'),
    {taskId:target.id, waitToken:token, text});
  assert.equal((await answer(other, target.waitToken, '第一家')).status, 400);
  const privateReply = '手机号：13900000000';
  const denied = await answer(home, target.waitToken, privateReply);
  assert.equal(denied.status, 400);
  assert.doesNotMatch(JSON.stringify(denied.body), /13900000000/);
  assert.equal(f.app.store.getTask(target.id)?.state, 'waiting_user');
  assert.equal(f.app.store.db.prepare("SELECT 1 FROM events WHERE source='control' AND json_extract(body,'$.text')=?").get(privateReply), undefined);
  assert.equal((await answer(home, target.waitToken, '河畔分店')).status, 200);
  await f.app.control.idle();
  const [next] = (await f.snapshot(other)).inbox;
  assert.equal(next.id, target.id);
  assert.notEqual(next.waitToken, target.waitToken);
  assert.equal(next.waitPrompt, '请给出到店人数。');
  assert.equal((await answer(home, target.waitToken, '旧回复')).status, 400);
  assert.equal((await answer(home, next.waitToken, '4 人')).status, 200);
  await f.app.control.idle();
  assert.deepEqual((await f.snapshot(other)).inbox, []);
  assert.equal((await answer(home, next.waitToken, '重复的旧回复')).status, 400);
  assert.equal((await f.request(f.url(home, 'cancel'), {taskId:target.id})).status, 400);
  assert.equal(f.app.store.getTask(target.id)?.state, 'done');
  const history = (await f.snapshot(home)).timeline as JsonRow[];
  assert.deepEqual(history.filter(row => row.kind === 'message' && row.message.role === 'user').map(row => row.message.text),
    ['核对门店需求', '河畔分店', '4 人']);
  assert.equal(history.filter(row => row.kind === 'task').length, 1);
  assert.equal(runs, 3);
});

test('imported work stays read-only and cross-session inbox includes only current actionable waits of this owner', async t => {
  const f = await fixture(t);
  const home = await f.session();
  const owner = f.app.config.owner.id;
  const event = f.app.store.insertEvent({kind:'dm', source:'weixin', externalId:'imported-event-25', ownerId:owner, senderId:owner, text:'旧的微信查询'})!;
  const imported = f.app.store.createTask(owner, '微信分店', 'generic', 'dm');
  f.app.store.enqueueForTask(imported.id, event.id);
  f.app.store.setEventStatus(event.id, 'delivered', imported.id);
  f.app.store.updateTask(imported.id, {state:'waiting_user', waitingFor:'question', checkpoint:{waitPrompt:'请选择微信里的分店'}});
  f.app.store.db.prepare('UPDATE lab_sessions SET seed_events=? WHERE id=?').run(JSON.stringify([event.id]), home);
  const background = f.app.store.createTask(owner, '后台监听', 'follow_up', 'dm');
  f.app.store.updateTask(background.id, {state:'waiting_event'});
  const foreign = f.app.store.createTask('another-owner', '他人的待办', 'generic', 'dm');
  f.app.store.updateTask(foreign.id, {state:'waiting_user', waitingFor:'question'});
  const data = await f.snapshot(home);
  const [task] = data.timeline.filter((row: JsonRow) => row.kind === 'task');
  assert.equal(task.task.id, imported.id);
  assert.equal(task.imported, true);
  assert.equal(task.canAnswer, false);
  assert.equal(task.canCancel, false);
  assert.doesNotMatch(JSON.stringify(data.inbox), /后台监听|他人的待办/);
  assert.equal((await f.request(f.url(home, 'answer'), {taskId:imported.id, text:'第一家'})).status, 400);
  assert.equal((await f.request(f.url(home, 'cancel'), {taskId:imported.id})).status, 400);
  assert.equal(f.app.store.getTask(imported.id)?.state, 'waiting_user');
});

test('cancelling a pending approval removes it from the inbox and a stale approval button cannot dispatch the task', async t => {
  const f = await fixture(t);
  const home = await f.session(), other = await f.session();
  f.app.ctx.router = {decide:async () => ({action:'new_task', kind:'generic', title:'待审核的任务'})};
  let runs = 0;
  f.app.ctx.workers.set('builtin', {name:'builtin', run:async (_task, _inbox, tools) => {
    runs++;
    const approvalId = tools.requestApproval('允许执行本次操作', {scope:'fixture'});
    return {status:'waiting_user', reason:'approval', approvalId, prompt:'批准一次操作？', checkpoint:{}};
  }});
  await f.chat(home, '检查批准操作', 'approval-issue25');
  await f.app.control.idle();
  const [task] = (await f.snapshot(home)).inbox;
  assert.ok(task.approvalId);
  assert.equal(task.canAnswer, false);
  const decision = {approvalId:task.approvalId, approve:true};
  assert.equal((await f.request(f.url(other, 'approval'), decision)).status, 400);
  assert.equal((await f.request(f.url(home, 'answer'), {taskId:task.id, text:'我批准'})).status, 400);
  assert.equal((await f.request(f.url(home, 'cancel'), {taskId:task.id})).status, 200);
  assert.equal((await f.request(f.url(home, 'approval'), decision)).status, 400);
  assert.equal(f.app.store.getTask(task.id)?.state, 'cancelled');
  assert.deepEqual((await f.snapshot(home)).inbox, []);
  assert.equal(runs, 1);
});

test('an old running phone record cannot claim a live worker or a verified device connection', async t => {
  const f = await fixture(t);
  const id = await f.session();
  const task = f.app.store.createTask(f.app.config.owner.id, '中断前的手机工作', 'mobile_task', 'dm');
  f.app.store.updateTask(task.id, {state:'running'});
  const view = await f.snapshot(id);
  assert.equal(view.system.counts.executing, 0);
  assert.equal(view.system.activity.find((item: JsonRow) => item.id === task.id).state, 'interrupted');
  assert.equal(view.phone.occupancy, 'unconfirmed');
  assert.equal(view.phone.observation.state, 'unknown');
});

test('routine workspace snapshots omit historical evidence while the selected task retains it on demand', async t => {
  const f = await fixture(t);
  const id = await f.session();
  f.app.ctx.router = {decide:async () => ({action:'new_task', kind:'mobile_task', title:'查找附近餐厅'})};
  f.app.ctx.workers.set('builtin', {name:'builtin', run:async () => ({status:'done', summary:'已找到分店'})});
  await f.chat(id, '找附近餐厅', 'compact-snapshot-25');
  await f.app.control.idle();

  const [task] = (await f.snapshot(id)).tasks;
  const traceId = f.app.control.trace.lookup('task:' + task.id);
  assert.ok(traceId);
  const run = '2026-11-01T01-00-00-000Z-1234abcd';
  const dir = join(f.app.config.mobile.artifactsDir, run);
  mkdirSync(dir, {recursive:true});
  writeFileSync(join(dir, 'request.json'), JSON.stringify({traceId}));
  writeFileSync(join(dir, 'trajectory.jsonl'), JSON.stringify({runId:traceId, stepId:'1', event:'end', name:'get_state',
    phase:'observe', startedAt:f.app.now().toISOString(), durationMs:40, status:'success'}));
  writeFileSync(join(dir, 'result.json'), JSON.stringify({status:'preview_ready', summary:'仅属于本次的步骤记录'}));

  const full = await f.snapshot(id);
  const compact = (await f.request(f.url(id) + '?view=workspace')).body;
  assert.deepEqual(full.runs.map((entry: JsonRow) => entry.id), [run]);
  assert.ok(full.trace.length > 0);
  assert.deepEqual(compact.runs, []);
  assert.deepEqual(compact.trace, []);
  assert.deepEqual(compact.timeline, full.timeline);
  assert.deepEqual(compact.inbox, full.inbox);
  const details = (await f.request('/api/tasks/' + task.id)).body;
  assert.deepEqual(details.runs.map((entry: JsonRow) => entry.id), [run]);
});

test('running tasks surface sanitized semantic progress and step count, and hide progress on private runs', async t => {
  const f = await fixture(t);
  const id = await f.session();
  const entered = gate(), allowFinish = gate();
  let emitLog!: (msg: string) => void;
  f.app.ctx.router = {decide:async () => ({action:'new_task', kind:'mobile_task', title:'美团买一次性内裤'})};
  f.app.ctx.workers.set('builtin', {name:'builtin', run:async (_task, _inbox, tools) => {
    emitLog = tools.log;
    tools.log('已在手机后台虚拟屏 3 运行，锁屏也能继续，主屏可照常使用');
    tools.log('开始目标应用真机预览；模型：secret-model-x');
    entered.release();
    await allowFinish.wait;
    return {status:'done', summary:'已查好'};
  }});
  try {
    await f.chat(id, '帮我查一次性内裤', 'progress-task-47');
    await entered.wait;
    // Before runner.log exists, live worker tools.log supplies sanitized semantic progress (without display id or model name).
    const initial = (await f.request(f.url(id) + '?view=workspace')).body;
    const taskEntry = initial.timeline.find((row: JsonRow) => row.kind === 'task');
    assert.equal(taskEntry.task.state, 'running');
    assert.equal(taskEntry.task.progress, '正在手机后台虚拟屏运行');
    assert.doesNotMatch(JSON.stringify(taskEntry.task), /secret-model-x/);

    // Once runner.log and trajectory.jsonl exist, semantic PA_PROGRESS and achat step count are surfaced.
    const taskId = taskEntry.task.id;
    const traceId = f.app.control.trace.lookup('task:' + taskId);
    assert.ok(traceId);
    const run = '2026-12-08T18-13-34-550Z-8afd9a18';
    const dir = join(f.app.config.mobile.artifactsDir, run);
    mkdirSync(dir, {recursive:true});
    const nowIso = f.app.now().toISOString();
    writeFileSync(join(dir, 'request.json'), JSON.stringify({traceId}));
    writeFileSync(join(dir, 'trajectory.jsonl'), [
      JSON.stringify({runId:traceId, stepId:'0', event:'start', name:'agent_run', phase:'orchestration', startedAt:nowIso}),
      JSON.stringify({runId:traceId, stepId:'1', event:'end', name:'inference_attempt', phase:'model', startedAt:nowIso, durationMs:1200, status:'success'}),
      JSON.stringify({runId:traceId, stepId:'2', event:'end', name:'inference_attempt', phase:'retry', startedAt:nowIso, durationMs:500, status:'success'}),
      JSON.stringify({runId:traceId, stepId:'3', event:'start', name:'inference_attempt', phase:'model', startedAt:nowIso}),
      JSON.stringify({runId:traceId, stepId:'4', event:'start', name:'achat', phase:'model', startedAt:nowIso}),
    ].join('\n') + '\n');
    writeFileSync(join(dir, 'runner.log'), [
      'PA_PROGRESS 正在打开：美团',
      'PA_PROGRESS 尝试点击：名创优品 com.sankuai.meituan:id/item',
      'PA_PROGRESS 点击：【名创优品】一次性女士旅行内裤5条装',
      'PA_PROGRESS 运行事件：{"event":"ToolExecutionEvent","tool_name":"click"}',
      'PA_PROGRESS 正在读取目标应用界面',
      'PA_PROGRESS 目标应用界面读取完成',
    ].join('\n') + '\n');

    const active = (await f.request(f.url(id) + '?view=workspace')).body;
    const activeTask = active.timeline.find((row: JsonRow) => row.kind === 'task').task;
    assert.equal(activeTask.progress, '点击：【名创优品】一次性女士旅行内裤5条装');
    // Retry span does not inflate stepCount.
    assert.equal(activeTask.stepCount, 2);
    assert.equal(activeTask.step.name, 'achat');

    // Sensitive identity text (bare phone, email, spaced OTP) is never leaked through progress.
    writeFileSync(join(dir, 'runner.log'), [
      'PA_PROGRESS 点击：提交订单前核对',
      'PA_PROGRESS 点击：手机号 13900001234',
      'PA_PROGRESS 点击：user@example.com',
      'PA_PROGRESS 点击：验证码 482910',
    ].join('\n') + '\n');
    const redactedView = (await f.request(f.url(id) + '?view=workspace')).body;
    const redactedTask = redactedView.timeline.find((row: JsonRow) => row.kind === 'task').task;
    assert.equal(redactedTask.progress, '点击：提交订单前核对');
    assert.doesNotMatch(JSON.stringify(redactedTask), /13900001234|user@example\.com|482910/);

    // Marking the run as private hides both runner.log and in-memory tools.log progress — even after result.json is written before worker exits.
    emitLog('点击：不该显示的旧动作');
    writeFileSync(join(dir, 'private-evidence'), '');
    const protectedView = (await f.request(f.url(id) + '?view=workspace')).body;
    const protectedTask = protectedView.timeline.find((row: JsonRow) => row.kind === 'task').task;
    assert.equal(protectedTask.progress, undefined);
    assert.equal(protectedTask.stepCount, undefined);

    writeFileSync(join(dir, 'result.json'), JSON.stringify({status:'blocked', summary:'私密阻止'}));
    const settledProtectedView = (await f.request(f.url(id) + '?view=workspace')).body;
    const settledProtectedTask = settledProtectedView.timeline.find((row: JsonRow) => row.kind === 'task').task;
    assert.equal(settledProtectedTask.progress, undefined);
    assert.equal(settledProtectedTask.stepCount, undefined);

    allowFinish.release();
    await f.app.control.idle();
    const doneView = (await f.request(f.url(id) + '?view=workspace')).body;
    const doneTask = doneView.timeline.find((row: JsonRow) => row.kind === 'task').task;
    assert.equal(doneTask.state, 'done');
    assert.equal(doneTask.progress, undefined);
    assert.deepEqual(f.app.control.taskProgressLogs(taskId), []);
    // Late log after completion cannot leak or re-create taskLogs entry.
    emitLog('迟到的日志');
    assert.deepEqual(f.app.control.taskProgressLogs(taskId), []);
  } finally { allowFinish.release(); }
});

test('non-web inbox items expose canDismiss and admin can soft-cancel via /api/lab/inbox/cancel while preserving history', async t => {
  const f = await fixture(t);
  const home = await f.session();
  const owner = f.app.config.owner.id;

  // 1. Weixin-origin waiting_user task.
  const wxEv = f.app.store.insertEvent({
    kind: 'dm', source: 'weixin', externalId: 'wx-zombie-1', ownerId: owner, senderId: owner, text: '微信里查海底捞排队',
  })!;
  const wxTask = f.app.store.createTask(owner, '微信查海底捞排队', 'mobile_task', 'dm');
  f.app.store.enqueueForTask(wxTask.id, wxEv.id);
  f.app.store.setEventStatus(wxEv.id, 'delivered', wxTask.id);
  f.app.store.updateTask(wxTask.id, {
    state: 'waiting_user',
    waitingFor: 'question',
    checkpoint: { waitReason: 'human_verification', waitPrompt: '请完成验证', keepMe: 'wx-cp' },
  }, true);
  const wxTrace = f.app.control.trace.id(`task:${wxTask.id}`);
  f.app.control.trace.start(wxTrace, 'answer_wait', 'user_wait');

  // 2. Deleted lab session waiting_user task.
  const ghostEv = f.app.store.insertEvent({
    kind: 'dm', source: 'lab:deleted-session-0001', externalId: 'ghost-1', ownerId: owner, senderId: owner, text: '旧会话任务',
  })!;
  const ghostTask = f.app.store.createTask(owner, '已删会话的待办', 'generic', 'dm');
  f.app.store.enqueueForTask(ghostTask.id, ghostEv.id);
  f.app.store.setEventStatus(ghostEv.id, 'delivered', ghostTask.id);
  f.app.store.updateTask(ghostTask.id, {
    state: 'waiting_user',
    waitingFor: 'question',
    checkpoint: { waitReason: 'manual_takeover', waitPrompt: '请手动处理', keepMe: 'ghost-cp' },
  }, true);

  const snap = await f.snapshot(home);
  const wxCard = (snap.inbox as JsonRow[]).find((x) => x.id === wxTask.id);
  const ghostCard = (snap.inbox as JsonRow[]).find((x) => x.id === ghostTask.id);
  assert.ok(wxCard && ghostCard);
  assert.equal(wxCard.canCancel, false);
  assert.equal(wxCard.canDismiss, true);
  assert.equal(ghostCard.canCancel, false);
  assert.equal(ghostCard.canDismiss, true);

  // Soft-cancel both via /api/lab/inbox/cancel.
  const r1 = await f.request('/api/lab/inbox/cancel', { taskId: wxTask.id });
  assert.equal(r1.status, 200);
  const r2 = await f.request('/api/lab/inbox/cancel', { taskId: ghostTask.id });
  assert.equal(r2.status, 200);

  // Already-closed task cannot be cancelled again.
  const r3 = await f.request('/api/lab/inbox/cancel', { taskId: wxTask.id });
  assert.equal(r3.status, 400);

  // Both vanish from inbox while keeping task row, checkpoint, events, messages, and trace.
  const after = await f.snapshot(home);
  assert.deepEqual(after.inbox, []);
  const wxRow = f.app.store.getTask(wxTask.id)!;
  const ghostRow = f.app.store.getTask(ghostTask.id)!;
  assert.equal(wxRow.state, 'cancelled');
  assert.equal(ghostRow.state, 'cancelled');
  assert.equal((wxRow.checkpoint as any)?.keepMe, 'wx-cp');
  assert.equal((ghostRow.checkpoint as any)?.keepMe, 'ghost-cp');
  assert.ok(f.app.store.db.prepare('SELECT 1 FROM events WHERE id=?').get(wxEv.id));
  assert.ok(f.app.store.db.prepare('SELECT 1 FROM execution_trace WHERE trace_id=?').get(wxTrace));
  assert.ok(f.app.store.db.prepare("SELECT 1 FROM messages WHERE json_extract(body,'$.taskId')=?").get(wxTask.id));
});
