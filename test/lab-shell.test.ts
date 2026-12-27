import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {setup} from './helpers.ts';
import {startWeb} from '../src/web/server.ts';
import {formatTaskProgress, latestRunnerProgress} from '../src/web/lab-status.ts';

type JsonRow = Record<string, any>;
type Session = {id: string; title: string; created_at: string; updated_at: string};
type SessionHelpers = {
  untouched(session: Session): boolean;
  matchSessions(rows: Session[], query: string): Session[];
  groupSessions(rows: Session[], now: number, timeZone: string): {label: string; rows: Session[]}[];
  greeting(hour: number): string;
};

const web = (file: string) => new URL('../src/web/' + file, import.meta.url);
// The browser module is plain JavaScript; load it by URL so the type checker does not need a declaration.
const helpers = await import(web('lab-sessions.js').href) as SessionHelpers;
const conversationHelpers = await import(web('lab-conversation.js').href) as {
  formatTaskStepLine(task: JsonRow, ctx: {names: Record<string, string>; why: Record<string, string>; stateText: string; prompt?: string}): string;
};

async function fixture(t: TestContext) {
  const app = await setup();
  // Keep the pause switch and screenshots of this run away from the working directory.
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
  const server = await startWeb(app, 0, {deviceBusy: () => false, captureScreen: async () => { throw new Error('No test device'); }});
  t.after(async () => { server.close(); await app.control.idle(); await app.close(); });
  const request = async (path: string, body?: object, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + path, body === undefined ? {headers} : {
      method: 'POST', headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify(body),
    });
    return {status: response.status, body: await response.json() as JsonRow};
  };
  const session = async () => String((await request('/api/lab/sessions', {})).body.id);
  const url = (id: string, action?: string) => '/api/lab/sessions/' + id + (action ? '/' + action : '');
  const list = async () => (await request('/api/lab/sessions')).body.sessions as Session[];
  return {app, server, request, session, url, list};
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return {wait, release};
}

test('a conversation can be renamed, and a later message keeps the chosen title', async t => {
  const f = await fixture(t);
  const id = await f.session();
  f.app.ctx.router = {decide: async () => ({action: 'reply', text: '好的。'})};

  const renamed = await f.request(f.url(id, 'rename'), {title: '  周末  出行\n计划 '});
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.title, '周末 出行 计划');
  await f.request(f.url(id, 'chat'), {text: '这条消息不该变成标题', clientId: 'rename-keeps-title'});
  await f.app.control.idle();
  assert.equal((await f.list()).find(s => s.id === id)?.title, '周末 出行 计划');

  assert.equal((await f.request(f.url(id, 'rename'), {title: '长'.repeat(60)})).status, 200);
  assert.equal((await f.request(f.url(id, 'rename'), {title: '周末 出行 计划'})).status, 200);
  // "新对话" marks a conversation nobody has named; taking it would let the next message rename it again.
  for (const title of ['', '   ', 'x'.repeat(61), 42, undefined, '新对话', ' 新对话 ']) {
    assert.equal((await f.request(f.url(id, 'rename'), {title})).status, 400, `title ${JSON.stringify(title)}`);
  }
  assert.equal((await f.request(f.url(id, 'rename'), {title: '别的站点'}, {origin: 'https://example.com'})).status, 403);
  assert.equal((await f.request(f.url(id, 'delete'), {}, {origin: 'https://example.com'})).status, 403);
  assert.equal((await f.request(f.url(id, 'rename'))).status, 405);
  assert.equal((await f.request(f.url(id, 'delete'))).status, 405);
  assert.ok((await f.list()).some(s => s.id === id));
  const privateTitle = await f.request(f.url(id, 'rename'), {title: '手机号：13900000000'});
  assert.equal(privateTitle.status, 400);
  assert.doesNotMatch(JSON.stringify(privateTitle.body), /13900000000/);
  assert.equal((await f.list()).find(s => s.id === id)?.title, '周末 出行 计划');
  assert.equal((await f.request(f.url('00000000-0000-0000-0000-000000000000', 'rename'), {title: '不存在'})).status, 400);
});

test('deleting a settled conversation removes only the workbench entry', async t => {
  const f = await fixture(t);
  const keep = await f.session(), gone = await f.session();
  f.app.ctx.router = {decide: async () => ({action: 'new_task', kind: 'generic', title: '已结束的任务'})};
  f.app.ctx.workers.set('builtin', {name: 'builtin', run: async () => ({status: 'done', summary: '办完了'})});
  await f.request(f.url(gone, 'chat'), {text: '办一件事', clientId: 'delete-settled-1'});
  await f.app.control.idle();
  const [task] = (await f.request(f.url(gone))).body.tasks;
  assert.equal(task.state, 'done');

  assert.deepEqual((await f.request(f.url(gone, 'delete'), {})).body, {deleted: true});
  assert.deepEqual((await f.list()).map(s => s.id), [keep]);
  assert.equal((await f.request(f.url(gone))).status, 400);
  assert.equal((await f.request(f.url(gone, 'chat'), {text: '还在吗', clientId: 'delete-settled-2'})).status, 400);
  assert.equal((await f.request(f.url(gone, 'delete'), {})).status, 400);
  // The work itself is still on record.
  assert.equal(f.app.store.getTask(task.id)?.state, 'done');
  assert.equal((await f.request('/api/tasks/' + task.id)).body.task.id, task.id);
  assert.equal((await f.request(f.url(keep))).status, 200);
});

test('a conversation with work in flight cannot be deleted until that work is settled', async t => {
  const f = await fixture(t);
  const id = await f.session(), other = await f.session();
  const enteredRouter = gate(), allowRoute = gate();
  f.app.ctx.router = {decide: async () => {
    enteredRouter.release();
    await allowRoute.wait;
    return {action: 'new_task', kind: 'generic', title: '等你回答的任务'};
  }};
  f.app.ctx.workers.set('builtin', {name: 'builtin', run: async () =>
    ({status: 'waiting_user', reason: 'question', prompt: '几个人？', checkpoint: {waitPrompt: '几个人？'}})});
  try {
    await f.request(f.url(id, 'chat'), {text: '订位', clientId: 'delete-busy-1'});
    await enteredRouter.wait;
    // Still being routed: no task exists yet, but the request is not settled.
    assert.equal((await f.request(f.url(id, 'delete'), {})).status, 409);
    allowRoute.release();
    await f.app.control.idle();
    const [waiting] = (await f.request(f.url(other))).body.inbox;
    assert.equal(waiting.sessionId, id);
    const refused = await f.request(f.url(id, 'delete'), {});
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /没结束的任务/);
    assert.ok((await f.list()).some(s => s.id === id));

    assert.equal((await f.request(f.url(id, 'cancel'), {taskId: waiting.id})).status, 200);
    await f.app.control.idle();
    assert.equal((await f.request(f.url(id, 'delete'), {})).status, 200);
    assert.deepEqual((await f.list()).map(s => s.id), [other]);
  } finally { allowRoute.release(); }
});

test('a task whose conversation is gone is reached through the trace page, not a dead conversation', async t => {
  const f = await fixture(t);
  const id = await f.session(), other = await f.session();
  f.app.ctx.router = {decide: async () => ({action: 'new_task', kind: 'generic', title: '孤立的待办'})};
  f.app.ctx.workers.set('builtin', {name: 'builtin', run: async () =>
    ({status: 'waiting_user', reason: 'question', prompt: '选哪家？', checkpoint: {waitPrompt: '选哪家？'}})});
  await f.request(f.url(id, 'chat'), {text: '查分店', clientId: 'orphan-task-1'});
  await f.app.control.idle();
  // The interface refuses this; removing the row directly stands in for a lost race.
  f.app.store.db.prepare('DELETE FROM lab_sessions WHERE id=?').run(id);
  const [orphan] = (await f.request(f.url(other))).body.inbox;
  assert.equal(orphan.title, '孤立的待办');
  assert.equal(orphan.sessionId, undefined);
  assert.equal(orphan.source, 'lab');
  assert.equal(orphan.canAnswer, false);
  assert.equal(orphan.canCancel, false);
  assert.doesNotMatch(JSON.stringify(orphan), new RegExp(id));
});

test('the page, its scripts and its stylesheet are served, and nothing else under /lab is', async t => {
  const f = await fixture(t);
  const page = await fetch(f.server.url + '/lab');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const html = await page.text();
  for (const path of ['boot.js', 'workspace.js', 'workspace.css']) assert.ok(html.includes(`"/lab/${path}"`), path);
  const script = readFileSync(web('lab-workspace.js'), 'utf8');
  for (const path of ['sessions.js', 'conversation.js', 'detail.js']) assert.ok(script.includes(`from './${path}'`), path);
  for (const [path, type] of [['boot.js', 'text/javascript'], ['workspace.js', 'text/javascript'], ['sessions.js', 'text/javascript'],
    ['conversation.js', 'text/javascript'], ['detail.js', 'text/javascript'], ['workspace.css', 'text/css']]) {
    const asset = await fetch(f.server.url + '/lab/' + path);
    assert.equal(asset.status, 200, path);
    assert.match(asset.headers.get('content-type') ?? '', new RegExp('^' + type));
    assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
    await asset.arrayBuffer();
  }
  const missing = await fetch(f.server.url + '/lab/lab.ts');
  assert.notEqual(missing.status, 200);
  await missing.arrayBuffer();
});

test('every element the page script looks up exists in the page, exactly once', () => {
  const html = readFileSync(web('lab.html'), 'utf8');
  const script = readFileSync(web('lab-workspace.js'), 'utf8');
  const ids = new Set([...script.matchAll(/\$\('([a-z][a-z0-9-]*)'\)/g)].map(m => m[1]));
  // Looked up through a loop or a computed name rather than a literal.
  for (const id of ['error', 'drawer-error', 'pause', 'resume', 'wake', 'new', 'quick-new', 'import',
    'detail-panel', 'phone-panel', 'system-panel']) ids.add(id);
  assert.ok(ids.size > 40, 'the lookup pattern no longer matches the script');
  for (const id of ids) {
    const found = html.split(`id="${id}"`).length - 1;
    assert.equal(found, 1, `#${id} appears ${found} times in lab.html`);
  }
  for (const [, attribute, id] of html.matchAll(/(aria-controls|aria-labelledby)="([^"]+)"/g)) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, `${attribute} points at #${id}`);
  }
  assert.deepEqual([...html.matchAll(/data-act="([a-z]+)"/g)].map(m => m[1]), ['rename', 'delete']);
  assert.match(script, /act==='rename'\) startRename\(id\);else askDelete\(id\)/);
  // Controls another branch hides for guests keep the selectors it relies on.
  assert.match(html, /<a class="nav-item" href="\/tasks">/);
  for (const symbol of new Set([...(html + script).matchAll(/#i-([a-z]+)/g)].map(m => m[1]))) {
    assert.ok(html.includes(`<symbol id="i-${symbol}"`), `icon ${symbol} is not defined`);
  }
});

test('conversation list helpers: unused conversations, title search and calendar-day groups', () => {
  const at = (iso: string, title = '查机票'): Session => ({id: iso, title, created_at: '2026-11-01T00:00:00.000Z', updated_at: iso});
  const fresh: Session = {id: 'n', title: '新对话', created_at: '2026-12-02T01:00:00.000Z', updated_at: '2026-12-02T01:00:00.000Z'};
  assert.equal(helpers.untouched(fresh), true);
  assert.equal(helpers.untouched({...fresh, updated_at: '2026-12-02T01:00:05.000Z'}), false);
  assert.equal(helpers.untouched({...fresh, title: '继续餐厅任务'}), false);

  const rows = [at('2026-12-02T10:00:00Z', '查 Hotel 价格'), at('2026-12-01T10:00:00Z', '订机票'), at('2026-11-30T10:00:00Z', '附近的粤菜')];
  assert.deepEqual(helpers.matchSessions(rows, '  hotel ').map(r => r.title), ['查 Hotel 价格']);
  assert.deepEqual(helpers.matchSessions(rows, '机票').map(r => r.title), ['订机票']);
  assert.equal(helpers.matchSessions(rows, '   '), rows);
  assert.deepEqual(helpers.matchSessions(rows, '没有这个'), []);

  // 00:30 on 3 December in Singapore.
  const now = Date.parse('2026-12-02T16:30:00Z');
  const grouped = helpers.groupSessions([
    at('2026-12-02T16:00:00Z'),      // 3 Dec 00:00 local
    at('2026-12-02T15:59:59Z'),      // 2 Dec 23:59 local
    at('2026-11-26T16:00:00Z'),      // 27 Nov 00:00 local, six days back
    at('2026-11-26T15:59:59Z'),      // 26 Nov 23:59 local, seven days back
    at('not a date'),
  ], now, 'Asia/Singapore');
  assert.deepEqual(grouped.map(g => [g.label, g.rows.map(r => r.id)]), [
    ['今天', ['2026-12-02T16:00:00Z']],
    ['昨天', ['2026-12-02T15:59:59Z']],
    ['7 天内', ['2026-11-26T16:00:00Z']],
    ['更早', ['2026-11-26T15:59:59Z', 'not a date']],
  ]);
  // The same instants fall on different days elsewhere.
  assert.deepEqual(helpers.groupSessions([at('2026-12-02T16:00:00Z')], now, 'America/Los_Angeles').map(g => g.label), ['今天']);
  assert.deepEqual(helpers.groupSessions([at('2026-12-02T07:00:00Z')], now, 'America/Los_Angeles').map(g => g.label), ['昨天']);
  assert.deepEqual(helpers.groupSessions([], now, 'Asia/Singapore'), []);
  // A clock that is slightly behind the server must not create a "future" bucket.
  assert.deepEqual(helpers.groupSessions([at('2026-12-03T18:00:00Z')], now, 'Asia/Singapore').map(g => g.label), ['今天']);

  assert.match(helpers.greeting(8), /^早上好/);
  assert.match(helpers.greeting(12), /^中午好/);
  assert.match(helpers.greeting(15), /^下午好/);
  assert.match(helpers.greeting(21), /^晚上好/);
  assert.match(helpers.greeting(2), /^夜深了/);
});

test('a message whose routing failed does not pin its conversation, and is not retried after the conversation is gone', async t => {
  const f = await fixture(t);
  const id = await f.session();
  f.app.ctx.router = {decide: async () => { throw new Error('模型限流'); }};
  await f.request(f.url(id, 'chat'), {text: '这条消息分派失败', clientId: 'router-failed-1'});
  await f.app.control.idle();
  const stuck = f.app.store.db.prepare("SELECT id,status FROM events WHERE source=?").all('lab:' + id) as JsonRow[];
  assert.deepEqual(stuck.map(e => e.status), ['new']);
  assert.deepEqual(f.app.control.activeRequests(), []);

  assert.equal((await f.request(f.url(id, 'delete'), {})).status, 200);
  assert.deepEqual((await f.list()).map(s => s.id), []);
  assert.equal(f.app.store.db.prepare('SELECT status FROM events WHERE id=?').get(stuck[0].id)?.status, 'ignored');
  // The next start would otherwise route it and create a task for a conversation that no longer exists.
  f.app.ctx.router = {decide: async () => ({action: 'new_task', kind: 'generic', title: '不该出现的任务'})};
  await f.app.control.recover();
  await f.app.control.idle();
  assert.equal(f.app.store.db.prepare("SELECT count(*) AS n FROM tasks WHERE title='不该出现的任务'").get()?.n, 0);
});

test('a cancelled task whose worker has not stopped yet still blocks deletion', async t => {
  const f = await fixture(t);
  const id = await f.session();
  const entered = gate(), allowFinish = gate();
  f.app.ctx.router = {decide: async () => ({action: 'new_task', kind: 'generic', title: '停得慢的任务'})};
  f.app.ctx.workers.set('builtin', {name: 'builtin', run: async () => {
    entered.release();
    await allowFinish.wait;
    return {status: 'done', summary: '晚到的结果'};
  }});
  try {
    await f.request(f.url(id, 'chat'), {text: '开始', clientId: 'stopping-1'});
    await entered.wait;
    const [task] = (await f.request(f.url(id))).body.tasks;
    assert.equal((await f.request(f.url(id, 'delete'), {})).status, 409);
    assert.equal((await f.request(f.url(id, 'cancel'), {taskId: task.id})).status, 200);
    assert.equal(f.app.store.getTask(task.id)?.state, 'cancelled');
    assert.ok(f.app.control.activeWorkerTaskIds().includes(task.id));
    assert.equal((await f.request(f.url(id, 'delete'), {})).status, 409);
    allowFinish.release();
    await f.app.control.idle();
    assert.equal((await f.request(f.url(id, 'delete'), {})).status, 200);
  } finally { allowFinish.release(); }
});

test('starting a conversation reuses one that was never used, and the list helper agrees with the server about which that is', async t => {
  const f = await fixture(t);
  f.app.ctx.router = {decide: async () => ({action: 'reply', text: '好的。'})};
  const start = (body: object = {}) => f.request('/api/lab/sessions', {reuseEmpty: true, ...body});

  const first = await start();
  assert.equal(first.status, 201);
  const again = await start();
  assert.deepEqual([again.status, again.body.id, again.body.reused], [200, first.body.id, true]);
  // Nothing to import: no extra hidden conversation, and the page is told so.
  const nothing = await start({resumeRecent: true});
  assert.deepEqual([nothing.body.id, nothing.body.imported], [first.body.id, 0]);
  assert.equal((await f.list()).length, 1);
  assert.equal(helpers.untouched((await f.list())[0]), true);
  // Without the flag every call still creates its own conversation.
  const separate = await f.session();
  assert.notEqual(separate, first.body.id);
  assert.equal((await f.list()).length, 2);

  f.app.advance(1);
  await f.request(f.url(first.body.id, 'chat'), {text: '第一条消息', clientId: 'reuse-empty-1'});
  await f.request(f.url(separate, 'chat'), {text: '新对话', clientId: 'reuse-empty-2'});
  await f.app.control.idle();
  const used = await f.list();
  // The second conversation keeps the default title, yet it has been used and must stay listed.
  assert.deepEqual(used.map(s => [s.title, helpers.untouched(s)]).sort(), [['新对话', false], ['第一条消息', false]]);
  const fresh = await start();
  assert.equal(fresh.status, 201);
  assert.ok(![first.body.id, separate].includes(fresh.body.id));

  // A conversation that was named but never used is the person's own; it is not handed out again.
  assert.equal((await f.request(f.url(fresh.body.id, 'rename'), {title: '留着以后用'})).status, 200);
  assert.notEqual((await start()).body.id, fresh.body.id);
});

test('工作台发送栏按会话隔离发送状态、使用标准 aria-label 并带超时与状态提示', () => {
  const html = readFileSync(web('lab.html'), 'utf8');
  const script = readFileSync(web('lab-workspace.js'), 'utf8');
  assert.match(html, /id="input-hint"/);
  assert.match(script, /sendingSessions\.has\(sessionId\)/);
  assert.match(script, /\$\('send'\)\.setAttribute\('aria-label',sendLabel\)/);
  assert.doesNotMatch(script, /\.ariaLabel\b/);
  assert.match(script, /new AbortController\(\)/);
  assert.match(script, /正在发送…/);
  assert.match(script, /连接中断，正在重连…/);
});

test('工作台任务卡片进度清洗与拼接逻辑过滤噪声、脱敏并去重', () => {
  assert.equal(formatTaskProgress('PA_PROGRESS 运行事件：{"event":"ToolExecutionEvent"}'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS 正在读取目标应用界面'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS 尝试点击：搜索 com.sankuai.meituan:id/btn'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS 开始目标应用真机预览；模型：kimi-k3.1-pro'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS 已在手机后台虚拟屏 5 运行，锁屏也能继续'), '正在手机后台虚拟屏运行');
  assert.equal(formatTaskProgress('PA_PROGRESS 网络调试（adb）未连上，改用主屏模式：需要手机保持解锁'), '改用手机主屏模式继续');
  assert.equal(formatTaskProgress('PA_PROGRESS 美团在锁屏时被小米省电冻结了，改用手机主屏继续'), '目标应用进程被冻结，改用手机主屏继续');
  assert.equal(formatTaskProgress('PA_PROGRESS 接续说明已写入 /Users/alice/task.md'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS 点击：手机号 13900001234'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS 点击：13900001234'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS 点击：139****1234'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS 点击：user@example.com'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS 点击：验证码 482910'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS Bearer supersecretvalue'), undefined);
  assert.equal(formatTaskProgress('PA_PROGRESS Error: connection reset'), undefined);
  const oldKey = process.env.PA_TEST_SECRET_TOKEN;
  process.env.PA_TEST_SECRET_TOKEN = 'super-secret-env-value-99';
  try {
    assert.equal(formatTaskProgress('PA_PROGRESS 点击：super-secret-env-value-99'), undefined);
  } finally {
    if (oldKey === undefined) delete process.env.PA_TEST_SECRET_TOKEN;
    else process.env.PA_TEST_SECRET_TOKEN = oldKey;
  }
  assert.equal(formatTaskProgress('PA_PROGRESS 点击：' + '长'.repeat(80))?.length, 60);
  assert.equal(
    latestRunnerProgress('PA_PROGRESS 正在打开：美团\nPA_PROGRESS 点击：搜索\nPA_PROGRESS 正在读取目标应用界面\n'),
    '点击：搜索',
  );
  // Incomplete trailing chunk without trailing newline must be ignored.
  assert.equal(
    latestRunnerProgress('PA_PROGRESS 正在打开：美团\nPA_PROGRESS 开始目标应用'),
    '正在打开：美团',
  );

  const ctx = {
    names: {worker: '执行任务', achat: '模型判断', swipe: '滑动', screenshot: '保存页面证据', route: '理解与分派'},
    why: {mobile_queue: '等待前面的手机任务'},
    stateText: '正在执行',
    prompt: undefined,
  };
  assert.equal(
    conversationHelpers.formatTaskStepLine({state: 'running', stepCount: 4, progress: '点击：名创优品', step: {name: 'achat'}}, ctx),
    '第 4 步 · 点击：名创优品 · 模型判断',
  );
  assert.equal(
    conversationHelpers.formatTaskStepLine({state: 'running', stepCount: 2, progress: '点击：搜索', step: {name: 'worker'}}, ctx),
    '第 2 步 · 点击：搜索',
  );
  assert.equal(
    conversationHelpers.formatTaskStepLine({state: 'running', stepCount: 3, progress: '正在通过 GUI 尝试验证码（第 1/6 步）', step: {name: 'achat'}}, ctx),
    '正在通过 GUI 尝试验证码（第 1/6 步） · 模型判断',
  );
  assert.equal(
    conversationHelpers.formatTaskStepLine({state: 'running', progress: '滑动页面', step: {name: 'swipe'}}, ctx),
    '滑动页面',
  );
  assert.equal(
    conversationHelpers.formatTaskStepLine({state: 'running', step: {name: 'worker'}}, ctx),
    '执行任务',
  );
  assert.equal(
    conversationHelpers.formatTaskStepLine({state: 'queued', waitReason: 'mobile_queue'}, ctx),
    '等待前面的手机任务',
  );
  assert.equal(
    conversationHelpers.formatTaskStepLine({state: 'routing', step: {name: 'route'}}, ctx),
    '理解与分派',
  );
});

test('/lab Worker 模型选择器立即切换真实执行模型并严格隔离访客视图', async t => {
  const f = await fixture(t);
  let capturedMobileModel = '';
  f.app.config.mobile.enabled = true;
  f.app.config.mobile.device = 'test-usb';
  f.app.config.mobile.model = 'qwen4-max';
  f.app.config.mobile.apiBase = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
  const builtin = f.app.ctx.workers.get('builtin') as any;
  if (builtin?.opts?.mobile) {
    Object.assign(builtin.opts.mobile, {
      enabled: true,
      device: 'test-usb',
      model: 'qwen4-max',
      run: async (req: any) => {
        capturedMobileModel = req.model;
        return {status: 'preview_ready', summary: '高德最快路线：地铁2号线约41分钟', submitted: false, artifactDir: ''};
      },
    });
  }

  const id = await f.session();
  const initialSnap = (await f.request(f.url(id))).body;
  assert.equal(initialSnap.capabilities.liveDuplex, true);
  assert.equal(initialSnap.workerModels?.current, 'qwen4-max');
  assert.deepEqual(
    initialSnap.workerModels?.options.map((o: any) => o.id),
    ['qwen4-max', 'kimi-k3.1-pro', 'deepseek-v4.1-flash-1214'],
  );

  // 支持简写别名 deepseek-v4.1-1214 自动映射为百炼真实可用 ID deepseek-v4.1-flash-1214
  const aliased = await f.request('/api/lab/worker-model', {model: 'deepseek-v4.1-1214'});
  assert.equal(aliased.status, 200);
  assert.equal(aliased.body.current, 'deepseek-v4.1-flash-1214');

  // 切换 Worker 模型后，下一条 mobile_task 立即拿到新模型
  const switched = await f.request('/api/lab/worker-model', {model: 'kimi-k3.1-pro'});
  assert.equal(switched.status, 200);
  assert.equal(switched.body.current, 'kimi-k3.1-pro');
  assert.equal(f.app.config.worker.model, 'kimi-k3.1-pro');
  assert.equal(f.app.config.mobile.model, 'kimi-k3.1-pro');

  f.app.ctx.router = {
    decide: async () => ({
      action: 'new_task',
      kind: 'mobile_task',
      title: '高德查路线',
      args: {scenario: 'generic_mobile', appName: '高德地图', goal: '查广州南站最快路线'},
    }),
  };
  await f.request(f.url(id, 'chat'), {text: '高德查广州南站', clientId: 'switch-model-check-1'});
  await f.app.control.idle();
  assert.equal(capturedMobileModel, 'kimi-k3.1-pro');

  // 非法或含敏感信息的模型名一律拒绝
  for (const bad of ['', '   ', 'bad model space', '../evil', '13900001234']) {
    assert.equal((await f.request('/api/lab/worker-model', {model: bad})).status, 400);
  }

  // 访客权限边界：快照绝不暴露真实模型名与全双工入口，且禁止读写 /api/lab/worker-model
  const inv = f.app.control.access.createInvite({label: '模型隔离访客', perms: {task: true}});
  const loginRes = await fetch(f.server.url + '/api/auth/login', {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-forwarded-for': '203.0.113.10', 'x-forwarded-proto': 'https'},
    body: JSON.stringify({code: inv.code}),
  });
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0];
  const guestHeaders = {cookie, 'x-forwarded-for': '203.0.113.10', 'x-forwarded-proto': 'https'};
  const guestSess = (await f.request('/api/lab/sessions', {}, guestHeaders)).body.id;
  const guestSnap = (await f.request(f.url(guestSess), undefined, guestHeaders)).body;
  assert.equal(guestSnap.capabilities.liveDuplex, false);
  assert.equal(guestSnap.workerModels, undefined);
  assert.equal(guestSnap.system.worker.model, 'PA');
  assert.doesNotMatch(JSON.stringify(guestSnap), /kimi-k3\.1-pro|qwen4-max/);
  assert.equal((await f.request('/api/lab/worker-model', undefined, guestHeaders)).status, 403);
  assert.equal((await f.request('/api/lab/worker-model', {model: 'qwen4-max'}, guestHeaders)).status, 403);
  assert.equal((await f.request('/api/lab/inbox/cancel', {taskId: 'task_1'}, guestHeaders)).status, 403);
});

test('/lab 全双工模式支持同源嵌入、精确绑定当前对话并在对话流同步语音记录且不重复派单输入', async t => {
  const f = await fixture(t);
  // 创建超过 30 个会话，验证旧会话进入全双工仍精确绑定该 sessionId
  const oldest = await f.session();
  await f.request(f.url(oldest, 'rename'), {title: '第 1 个历史对话'});
  for (let i = 0; i < 32; i++) await f.session();

  const standalone = await fetch(f.server.url + '/lab/live');
  assert.equal(standalone.headers.get('x-frame-options'), 'DENY');
  const embedded = await fetch(`${f.server.url}/lab/live?session=${oldest}&embed=1&autostart=1&debug=0`);
  assert.equal(embedded.status, 200);
  assert.equal(embedded.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(embedded.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/);

  const liveCfg = (await f.request(`/api/live/config?sessionId=${encodeURIComponent(oldest)}`)).body;
  assert.equal(liveCfg.activeSessionId, oldest);
  assert.ok(liveCfg.sessions.some((s: any) => s.id === oldest));

  // 全双工纯语音轮次自动同步进 /lab 对话流；与派单重名的用户口语不重复出现两次
  await f.request(`/api/live/sessions/${oldest}/messages`, {role: 'user', label: '你', text: '今天有什么安排？'});
  await f.request(`/api/live/sessions/${oldest}/messages`, {role: 'assistant', label: 'PA', text: '今天下午三点有个复盘。'});
  f.app.advance(2);
  f.app.ctx.router = {decide: async () => ({action: 'reply', text: '好的，已记下。'})};
  await f.request(`/api/live/sessions/${oldest}/messages`, {role: 'user', label: '你', text: '帮我记一下带充电器'});
  await f.request(f.url(oldest, 'chat'), {text: '帮我记一下带充电器', clientId: 'live-dedupe-check-1'});
  await f.app.control.idle();

  const snap = (await f.request(f.url(oldest))).body;
  const userTexts = snap.timeline
    .filter((e: any) => e.kind === 'message' && e.message.role === 'user')
    .map((e: any) => e.message.text);
  const assistantTexts = snap.timeline
    .filter((e: any) => e.kind === 'message' && e.message.role === 'assistant')
    .map((e: any) => e.message.text);
  assert.deepEqual(userTexts, ['今天有什么安排？', '帮我记一下带充电器']);
  assert.ok(assistantTexts.includes('今天下午三点有个复盘。'));
  assert.ok(assistantTexts.includes('好的，已记下。'));
});

test('/lab 左下角加号文件上传校验图片魔数防 XSS、注入附件文本上下文并严格隔离访客会话', async t => {
  const f = await fixture(t);
  const sid = await f.session();

  // 1. 合法 PNG 上传并可内联读取
  const pngBytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(24, 1)]);
  const pngRes = await fetch(`${f.server.url}/api/lab/upload?sessionId=${sid}&name=${encodeURIComponent('截图.png')}`, {
    method: 'POST',
    headers: {'content-type': 'image/png'},
    body: pngBytes,
  });
  assert.equal(pngRes.status, 201);
  const pngMeta = await pngRes.json() as any;
  assert.equal(pngMeta.isImage, true);
  const getPng = await fetch(f.server.url + pngMeta.url);
  assert.equal(getPng.status, 200);
  assert.equal(getPng.headers.get('content-type'), 'image/png');
  assert.equal(getPng.headers.get('x-content-type-options'), 'nosniff');

  // 2. 伪装成 image/png 的 HTML/SVG 绝不按图片内联渲染，强制转为 attachment 下载防 XSS
  const fakeImgRes = await fetch(`${f.server.url}/api/lab/upload?sessionId=${sid}&name=xss.png`, {
    method: 'POST',
    headers: {'content-type': 'image/png'},
    body: Buffer.from('<script>alert(1)</script>'),
  });
  assert.equal(fakeImgRes.status, 201);
  const fakeMeta = await fakeImgRes.json() as any;
  assert.equal(fakeMeta.isImage, false);
  const getFake = await fetch(f.server.url + fakeMeta.url);
  assert.equal(getFake.headers.get('content-type'), 'application/octet-stream');
  assert.match(getFake.headers.get('content-disposition') ?? '', /^attachment;/);

  // 3. 文本附件随 chat 发送：对话气泡保留附件列表且将文件内容摘录注入 Router conversationContext
  const noteRes = await fetch(`${f.server.url}/api/lab/upload?sessionId=${sid}&name=todo.md`, {
    method: 'POST',
    headers: {'content-type': 'text/markdown'},
    body: Buffer.from('# 出行清单\n- 身份证\n- 充电宝'),
  });
  const noteMeta = await noteRes.json() as any;
  let routedEvent: any;
  f.app.ctx.router = {
    decide: async ev => {
      routedEvent = ev;
      return {action: 'reply', text: '已读取你的出行清单。'};
    },
  };
  const chatRes = await f.request(f.url(sid, 'chat'), {
    text: '',
    attachments: [pngMeta.id, noteMeta.id],
    clientId: 'upload-chat-check-1',
  });
  assert.equal(chatRes.status, 202);
  await f.app.control.idle();
  const ctxText = JSON.stringify(routedEvent?.payload?.conversationContext ?? []);
  assert.match(ctxText, /出行清单/);
  assert.match(ctxText, /充电宝/);

  const snap = (await f.request(f.url(sid))).body;
  const firstUserMsg = snap.messages.find((m: any) => m.role === 'user');
  assert.equal(firstUserMsg.attachments?.length, 2);
  assert.equal(firstUserMsg.attachments[0].isImage, true);
  assert.equal(firstUserMsg.attachments[1].name, 'todo.md');

  // 4. 访客隔离：访客不能读取管理员会话的上传文件
  const inv = f.app.control.access.createInvite({label: '上传隔离访客', perms: {task: true}});
  const loginRes = await fetch(f.server.url + '/api/auth/login', {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-forwarded-for': '203.0.113.19', 'x-forwarded-proto': 'https'},
    body: JSON.stringify({code: inv.code}),
  });
  const cookie = loginRes.headers.get('set-cookie')!.split(';')[0];
  const guestGetAdminFile = await fetch(f.server.url + pngMeta.url, {
    headers: {cookie, 'x-forwarded-for': '203.0.113.19', 'x-forwarded-proto': 'https'},
  });
  assert.equal(guestGetAdminFile.status, 404);
});

test('/lab 上传图片自动调用多模态识图注入上下文，且纯文本 Worker 模型自动回退到 qwen4-max 识图', async t => {
  const {OpenAICompatibleModel} = await import('../src/plugins/models/index.ts');
  let seenVisionBody: any;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith('https://token-plan.example.test/')) {
      seenVisionBody = JSON.parse(String(init?.body ?? '{}'));
      return Response.json({choices: [{message: {content: '图中写着：广州南站西进站口，检票口 B12'}}]});
    }
    return (t.mock as any).originalFetch ? (t.mock as any).originalFetch(url, init) : Response.error();
  });
  const visionModel = new OpenAICompatibleModel('dashscope', 'https://token-plan.example.test/v1', 'sk-vision-test');
  const desc = await visionModel.describeImage(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), 'image/png', {
    prompt: '检票口是哪个',
    model: 'deepseek-v4.1-flash-1214',
  });
  assert.equal(desc, '图中写着：广州南站西进站口，检票口 B12');
  assert.equal(seenVisionBody?.model, 'qwen4-max');
  assert.equal(seenVisionBody?.enable_thinking, false);
  assert.match(seenVisionBody?.messages?.[1]?.content?.[0]?.image_url?.url ?? '', /^data:image\/png;base64,/);
  t.mock.restoreAll();

  const app = await setup();
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
  const seenPrompts: string[] = [];
  const server = await startWeb(app, 0, {
    deviceBusy: () => false,
    captureScreen: async () => { throw new Error('No test device'); },
    describeImage: async (_img, _mime, prompt) => {
      seenPrompts.push(prompt ?? '');
      return '图中显示：登机口 A18，起飞时间 19:35';
    },
  });
  t.after(async () => { server.close(); await app.control.idle(); await app.close(); });

  const sid = ((await (await fetch(server.url + '/api/lab/sessions', {
    method: 'POST', headers: {'content-type': 'application/json'}, body: '{}',
  })).json()) as any).id as string;
  const pngBytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(24, 2)]);
  const up = await (await fetch(`${server.url}/api/lab/upload?sessionId=${sid}&name=ticket.png`, {
    method: 'POST', headers: {'content-type': 'image/png'}, body: pngBytes,
  })).json() as any;

  let capturedCtx = '';
  app.ctx.router = {
    decide: async ev => {
      capturedCtx = JSON.stringify((ev.payload as any)?.conversationContext ?? []);
      return {action: 'reply', text: '你的登机口是 A18，19:35 起飞。'};
    },
  };
  const chat = await fetch(`${server.url}/api/lab/sessions/${sid}/chat`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({text: '帮我看一下图里登机口是几号', attachments: [up.id], clientId: 'vision-chat-1'}),
  });
  assert.equal(chat.status, 202);
  await app.control.idle();
  assert.deepEqual(seenPrompts, ['帮我看一下图里登机口是几号']);
  assert.match(capturedCtx, /图片视觉识别内容/);
  assert.match(capturedCtx, /登机口 A18/);
});
