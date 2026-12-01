import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { ComputerUnreachable, DEFAULT_COMPUTER_OPTIONS, type ComputerClientLike, type ComputerLike } from '../src/computer/remote.ts';

function fakeCloud() {
  const calls: string[] = [];
  let mode: 'agent' | 'human' = 'agent';
  const run = { id: 'run_0123456789ab', goal: '查答案', status: 'running', steps: 1 };
  const cloud = {
    opts: { ...DEFAULT_COMPUTER_OPTIONS, enabled: true, name: '云电脑（测试）' },
    down: false,
    calls,
    async client() {
      if (cloud.down) throw new ComputerUnreachable('连不上云电脑：connect ECONNREFUSED');
      return {
        health: async () => ({ ok: true, uptimeSec: 60, control: { mode, version: 3, switching: false, changedAt: '' }, activeRun: run, queued: 0, browser: { ok: true }, desk: { ok: true }, model: { name: 'kimi-k3.1-pro', vision: true, ready: true }, vncPort: 6080 }),
        runs: async () => [run],
        events: async (id: string, after = 0) => (calls.push(`events ${id} ${after}`), { run, events: [{ seq: after + 1, at: '2026-11-01T01:00:00Z', type: 'step', step: 1, text: '打开 https://example.com/', shot: '0001.jpg' }] }),
        setControl: async (m: 'agent' | 'human') => (calls.push(`control ${m}`), (mode = m), { mode, version: 4, switching: false, changedAt: '' }),
        stop: async (id: string) => (calls.push(`stop ${id}`), { run: { ...run, status: 'stopped' }, confirmed: true }),
        answer: async (id: string, text: string) => (calls.push(`answer ${id} ${text}`), run),
        shot: async (id: string, name: string) => (calls.push(`shot ${id} ${name}`), Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
      } as unknown as ComputerClientLike;
    },
    viewerUrl: async (viewOnly: boolean) => `http://127.0.0.1:16080/vnc.html#autoconnect=true&view_only=${viewOnly}&password=s3cretPw`,
    close() {},
  };
  return cloud satisfies ComputerLike & { down: boolean; calls: string[] };
}

async function page(withCloud = true) {
  const app = await setup();
  const cloud = fakeCloud();
  if (withCloud) app.computer = cloud;
  const server = await startWeb(app, 0);
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(server.url + path, init);
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, type, body: type.includes('json') ? ((await res.json()) as any) : Buffer.from(await res.arrayBuffer()) };
  };
  const post = (path: string, body: unknown, origin?: string) => call(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });
  return { app, cloud, server, call, post };
}

test('工作台云电脑页：给出状态、任务和观看地址，页面本身不含令牌', async () => {
  const p = await page();
  try {
    const html = await p.call('/computer');
    assert.equal(html.status, 200);
    assert.match(html.type, /text\/html/);
    const text = (html.body as Buffer).toString('utf8');
    assert.match(text, /云端接管（Agent）/);
    assert.match(text, /手动接管（我）/);
    assert.ok(!/Bearer|PA_COMPUTER_TOKEN/.test(text));

    const state = (await p.call('/api/computer/state')).body;
    assert.equal(state.enabled, true);
    assert.equal(state.reachable, true);
    assert.equal(state.name, '云电脑（测试）');
    assert.equal(state.health.control.mode, 'agent');
    assert.equal(state.runs[0].id, 'run_0123456789ab');
    assert.match(state.viewerUrl, /view_only=true/, 'Agent 接管时观看端只读');
    assert.ok(!new URL(state.viewerUrl).search.includes('s3cretPw'), 'VNC 密码只放在 # 后面，不进查询串');
    assert.equal(p.app.workbench.url, p.server.url, '启动后记下工作台地址，通知里用它给出云电脑页入口');

    const events = (await p.call('/api/computer/runs/run_0123456789ab?after=4')).body;
    assert.equal(events.events[0].seq, 5);
    const shot = await p.call('/api/computer/runs/run_0123456789ab/shots/0001.jpg');
    assert.equal(shot.type, 'image/jpeg');
    assert.equal((await p.call('/api/computer/runs/run_0123456789ab/shots/..%2F..%2Fenv')).status, 404);
    assert.equal((await p.call('/api/computer/runs/not-a-run')).status, 404);
  } finally {
    p.server.close();
  }
});

test('工作台云电脑页：切换控制权、停止和回答只接受本页面发出的请求', async () => {
  const p = await page();
  try {
    const evil = await p.post('/api/computer/control', { mode: 'human' }, 'https://evil.example');
    assert.equal(evil.status, 403);
    assert.equal((await p.post('/api/computer/runs/run_0123456789ab/stop', {}, 'http://127.0.0.1:1')).status, 403, '端口不同也不算同源');
    assert.deepEqual(p.cloud.calls, []);

    const ok = await p.post('/api/computer/control', { mode: 'human' }, p.server.url);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.control.mode, 'human');
    assert.match((await p.call('/api/computer/state')).body.viewerUrl, /view_only=false/);
    assert.equal((await p.post('/api/computer/control', { mode: 'robot' }, p.server.url)).status, 400);
    assert.equal((await p.post('/api/computer/runs/run_0123456789ab/stop', {}, p.server.url)).body.confirmed, true);
    await p.post('/api/computer/runs/run_0123456789ab/answer', { text: '好了' }, p.server.url);
    assert.deepEqual(p.cloud.calls, ['control human', 'stop run_0123456789ab', 'answer run_0123456789ab 好了']);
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
  const off = await page(false);
  try {
    assert.deepEqual((await off.call('/api/computer/state')).body, { enabled: false });
    assert.equal((await off.call('/computer')).status, 200);
  } finally {
    off.server.close();
  }
});
