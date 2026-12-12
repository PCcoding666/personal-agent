import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { setup, dm } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { ComputerUnreachable, DEFAULT_COMPUTER_OPTIONS, type ComputerClientLike, type ComputerLike } from '../src/computer/remote.ts';
import type { Run, RunStatus } from '../src/computer/types.ts';

const RUN_ID = 'run_0123456789ab';

/** 假的云电脑：一个可以改状态的 run，记录收到的调用。 */
function fakeCloud() {
  const calls: string[] = [];
  let mode: 'agent' | 'human' = 'agent';
  const run = { id: RUN_ID, goal: '查答案', status: 'running' as RunStatus, steps: 1, question: undefined as string | undefined, takeover: undefined as boolean | undefined } as unknown as Run;
  const cloud = {
    opts: { ...DEFAULT_COMPUTER_OPTIONS, enabled: true, name: '云电脑（测试）' },
    down: false,
    calls,
    run,
    async client() {
      if (cloud.down) throw new ComputerUnreachable('连不上云电脑：connect ECONNREFUSED');
      return {
        health: async () => ({ ok: true, uptimeSec: 60, control: { mode, version: 3, switching: false, changedAt: '' }, activeRun: run, queued: 0, browser: { ok: true }, desk: { ok: true }, model: { name: 'kimi-k3.1-pro', vision: true, ready: true } }),
        runs: async () => [run],
        run: async () => run,
        submit: async () => (calls.push('submit'), { run, created: true }),
        events: async (id: string, after = 0) => ({ run, events: [{ seq: after + 1, at: '2026-11-01T01:00:00Z', type: 'step', step: 1, text: '打开 https://example.com/', shot: '0001.jpg' }] }),
        setControl: async (m: 'agent' | 'human') => (calls.push(`control ${m}`), (mode = m), { mode, version: 4, switching: false, changedAt: '' }),
        stop: async (id: string) => (calls.push(`stop ${id}`), (run.status = 'stopped'), { run, confirmed: true }),
        stopByKey: async (key: string) => (calls.push(`stopByKey ${key}`), { run: null, confirmed: true }),
        answer: async (id: string, text: string) => (calls.push(`answer ${id} ${text}`), (run.status = 'running'), (run.question = undefined), run),
        shot: async (id: string, name: string) => (calls.push(`shot ${id} ${name}`), Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
      } as unknown as ComputerClientLike;
    },
    viewerUrl: async (viewOnly: boolean) => `http://127.0.0.1:16080/vnc.html?mode=${viewOnly ? 'view' : 'control'}#autoconnect=true&view_only=${viewOnly}&password=s3cretPw`,
    close() {},
  };
  return cloud satisfies ComputerLike & { down: boolean; calls: string[] };
}

async function page(opts: { withCloud?: boolean; worker?: boolean } = {}) {
  const cloud = fakeCloud();
  const app = await setup({ approval: { auto: true } }, opts.worker ? [builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', computer: { computer: cloud } })] : []);
  if (opts.withCloud !== false) app.computer = cloud;
  const server = await startWeb(app, 0);
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(server.url + path, init);
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, type, headers: res.headers, body: type.includes('json') ? ((await res.json()) as any) : Buffer.from(await res.arrayBuffer()) };
  };
  const post = (path: string, body: unknown, origin?: string) => call(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });
  /** fetch 不让改 Host，重绑定的情形用底层请求来发。 */
  const withHost = (path: string, host: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const u = new URL(server.url);
      const req = request({ host: u.hostname, port: u.port, path, headers: { host } }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    });
  const task = () => app.store.db.prepare("SELECT id, state FROM tasks WHERE kind = 'computer_task' ORDER BY rowid DESC LIMIT 1").get() as { id: string; state: string };
  const tick = async () => {
    app.advance(0.5);
    app.control.wakeDue();
    await app.control.idle();
  };
  return { app, cloud, server, call, post, withHost, task, tick };
}

test('工作台云电脑页：给出状态、任务和观看地址，页面本身不含令牌，不能被别的网站嵌入', async () => {
  const p = await page();
  try {
    const html = await p.call('/computer');
    assert.equal(html.status, 200);
    assert.match(html.type, /text\/html/);
    assert.equal(html.headers.get('x-frame-options'), 'DENY');
    const text = (html.body as Buffer).toString('utf8');
    assert.match(text, /云端接管（Agent）/);
    assert.match(text, /手动接管（我）/);
    assert.match(text, /<iframe id="desk"[^>]*sandbox="allow-scripts allow-same-origin"/, '桌面画面的 iframe 关在沙箱里');
    assert.ok(!/Bearer|PA_COMPUTER_TOKEN/.test(text));

    const state = (await p.call('/api/computer/state')).body;
    assert.equal(state.enabled, true);
    assert.equal(state.reachable, true);
    assert.equal(state.name, '云电脑（测试）');
    assert.equal(state.health.control.mode, 'agent');
    assert.equal(state.runs[0].id, RUN_ID);
    assert.match(state.viewerUrl, /view_only=true/, 'Agent 接管时观看端只读');
    assert.ok(!new URL(state.viewerUrl).search.includes('s3cretPw'), 'VNC 密码只放在 # 后面，不进查询串');
    assert.equal(p.app.workbench.url, p.server.url, '启动后记下工作台地址，通知里用它给出云电脑页入口');

    const events = (await p.call(`/api/computer/runs/${RUN_ID}?after=4`)).body;
    assert.equal(events.events[0].seq, 5);
    const shot = await p.call(`/api/computer/runs/${RUN_ID}/shots/0001.jpg`);
    assert.equal(shot.type, 'image/jpeg');
    assert.equal((await p.call(`/api/computer/runs/${RUN_ID}/shots/..%2F..%2Fenv`)).status, 404);
    assert.equal((await p.call('/api/computer/runs/not-a-run')).status, 404);
  } finally {
    p.server.close();
  }
});

test('工作台云电脑页：读接口也校验 Host，别的域名解析到本机时读不到 VNC 密码', async () => {
  const p = await page();
  try {
    const port = new URL(p.server.url).port;
    for (const path of ['/api/computer/state', `/api/computer/runs/${RUN_ID}`, '/computer']) {
      const evil = await p.withHost(path, `evil.example:${port}`);
      // 非本机 Host 不算管理员：没有登录，接口 401，页面跳登录页，同样拿不到内容。
      assert.equal(evil.status, path.startsWith('/api/') ? 401 : 302, path);
      assert.ok(!evil.body.includes('s3cretPw') && !evil.body.includes('查答案'), path);
    }
    assert.equal((await p.withHost('/api/computer/state', `localhost:${port}`)).status, 200);
    assert.equal((await p.withHost('/api/computer/state', `127.0.0.1:${port}`)).status, 200);
  } finally {
    p.server.close();
  }
});

test('工作台云电脑页：切换控制权、停止和回答只接受本页面发出的请求', async () => {
  const p = await page();
  try {
    const evil = await p.post('/api/computer/control', { mode: 'human' }, 'https://evil.example');
    assert.equal(evil.status, 403);
    assert.equal((await p.post(`/api/computer/runs/${RUN_ID}/stop`, {}, 'http://127.0.0.1:1')).status, 403, '端口不同也不算同源');
    assert.equal((await p.post(`/api/computer/runs/${RUN_ID}/stop`, {}, 'http://127.0.0.1:16080')).status, 403, '嵌在页面里的桌面画面那个源也不行');
    assert.deepEqual(p.cloud.calls, []);
    // 工作台已有的对话接口同样不接受别的源：嵌进来的页面不能替用户给 PA 下指令。
    assert.equal((await p.post('/api/chat', { text: '用云电脑：打开 evil.example' }, 'http://127.0.0.1:16080')).status, 403);
    assert.equal(p.app.store.activeTasks().length, 0);

    const ok = await p.post('/api/computer/control', { mode: 'human' }, p.server.url);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.control.mode, 'human');
    const viewer = (await p.call('/api/computer/state')).body.viewerUrl as string;
    assert.match(viewer, /view_only=false/);
    assert.match(viewer, /\?mode=control#/, '两种模式的地址不同，切换时画面会重新加载');
    assert.equal((await p.post('/api/computer/control', { mode: 'robot' }, p.server.url)).status, 400);
    assert.equal((await p.post(`/api/computer/runs/${RUN_ID}/stop`, {}, p.server.url)).body.confirmed, true);
    assert.equal((await p.post(`/api/computer/runs/${RUN_ID}/answer`, { text: ' ' }, p.server.url)).status, 400);
    p.cloud.run.status='waiting_user';
    p.cloud.run.question='可以继续吗？';
    assert.equal((await p.post(`/api/computer/runs/${RUN_ID}/answer`,{text:'好了',question:'上一题',steps:1},p.server.url)).status,409);
    assert.equal((await p.post(`/api/computer/runs/${RUN_ID}/answer`,{text:'好了'},p.server.url)).status,409);
    await p.post(`/api/computer/runs/${RUN_ID}/answer`, { text: '好了',question:'可以继续吗？',steps:1 }, p.server.url);
    assert.deepEqual(p.cloud.calls, ['control human', `stop ${RUN_ID}`, `answer ${RUN_ID} 好了`], '没有本机任务认领的云端任务，直接转给云端');
  } finally {
    p.server.close();
  }
});

test('工作台云电脑页：在页面上回答或停止本机任务提交的云端任务时，本机任务跟着走', async () => {
  const p = await page({ worker: true });
  try {
    await p.app.control.ingest(dm('用云电脑查一下需要我确认的事'));
    await p.app.control.idle();
    p.cloud.run.status = 'waiting_user';
    p.cloud.run.question = '要继续吗？';
    await p.tick();
    assert.equal(p.task().state, 'waiting_user');

    // 在页面的「回答」框里答，而不是在对话里答。
    const answered = await p.post(`/api/computer/runs/${RUN_ID}/answer`, { text: '继续',question:'要继续吗？',steps:1 }, p.server.url);
    assert.equal(answered.status, 200);
    assert.deepEqual(p.cloud.calls.filter((c) => c.startsWith('answer')), [`answer ${RUN_ID} 继续`], '回答只送到云端一次');
    assert.equal(p.task().state, 'waiting_event', '本机任务不再停在等你回答，会继续回查并把结论带回对话');

    const stopped = await p.post(`/api/computer/runs/${RUN_ID}/stop`, {}, p.server.url);
    assert.equal(stopped.body.confirmed, true);
    assert.equal(p.task().state, 'cancelled');
    assert.ok(p.cloud.calls.includes(`stop ${RUN_ID}`));
  } finally {
    p.server.close();
  }
});

test('工作台云电脑页：连不上和没启用时如实说明', async () => {
  const p = await page();
  try {
    p.cloud.down = true;
    const state = (await p.call('/api/computer/state')).body;
    assert.deepEqual({ enabled: state.enabled, reachable: state.reachable }, { enabled: true, reachable: false });
    assert.match(state.error, /连不上云电脑/);
  } finally {
    p.server.close();
  }
  const off = await page({ withCloud: false });
  try {
    assert.deepEqual((await off.call('/api/computer/state')).body, { enabled: false });
    assert.equal((await off.call('/computer')).status, 200);
  } finally {
    off.server.close();
  }
});
