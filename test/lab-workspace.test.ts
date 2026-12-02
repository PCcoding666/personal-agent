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
