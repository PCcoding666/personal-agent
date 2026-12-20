import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { LiveInputPacer } from '../src/web/live-input.ts';
import { startWeb } from '../src/web/server.ts';
import { setup } from './helpers.ts';

const pcm100 = Buffer.alloc(4800).toString('base64');
const rateError = { type: 'error', error: { code: 'input_audio_rate_limit_exceeded' } };

test('PCM pacing drops queued data on rate limit and caps a stalled relay without accumulating credit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const sent: number[] = [], drops: string[] = [];
  const p = new LiveInputPacer(() => sent.push(now), () => 0, (why) => drops.push(why), () => now);
  p.push('initial', pcm100);
  p.push('held', pcm100);
  p.rateLimited();
  p.push('mid-pause', pcm100);
  now += 500;
  t.mock.timers.tick(500);
  assert.deepEqual(sent, [0]);
  assert.deepEqual(drops, ['cooldown', 'cooldown']);
  p.outputReceived();
  for (let i = 0; i < 60; i++, now += 100) p.push('audio', pcm100);
  assert.equal(sent.length, 26);
  assert.equal(drops.filter((r) => r === 'downstream_stall').length, 35);
  for (let i = 0; i < 1000; i++, now += 100) {
    p.outputReceived();
    p.push('fresh', pcm100);
  }
  assert.equal(sent.length, 1026);
  assert.ok(sent.every((at, i) => !i || at - sent[i - 1] >= 100));
  p.close();
});

test('local WS bridge propagates upstream limit, blocks PCM immediately and still forwards commentary', { timeout: 5000 }, async () => {
  const app = await setup({ web: { port: 0, localAdmin: true }, weixin: { enabled: false, tokenSource: 'own' } });
  const listeners = new Map<string, (ev: any) => void>();
  const sent: string[] = [];
  const server = await startWeb(app, 0, { live: {
    env: { OPENAI_API_KEY: 'sk-test-only' },
    createUpstreamWs: () => ({
      readyState: 1,
      addEventListener(type, cb) {
        listeners.set(type, cb);
        if (type === 'open') queueMicrotask(() => cb({}));
      },
      send(raw) {
        const packet = JSON.parse(raw);
        sent.push(packet.type);
        if (packet.type === 'session.input_audio.append') listeners.get('message')!({ data: JSON.stringify(rateError) });
        if (packet.type === 'session.commentary.append') {
          listeners.get('message')!({ data: JSON.stringify({ type: 'session.commentary.appended' }) });
        }
      },
      close() {},
    }),
  } });
  const ws = new WebSocket(server.url.replace(/^http:/, 'ws:') + '/api/live/openai-ws');
  try {
    const received: any[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'pa.start' }));
        for (let i = 0; i < 2; i++) ws.send(JSON.stringify({ type: 'session.input_audio.append', audio: pcm100 }));
        ws.send(JSON.stringify({ type: 'session.commentary.append', content: '任务已完成' }));
      };
      ws.onerror = () => reject(new Error('local WS failed'));
      ws.onmessage = ({ data }) => {
        const packet = JSON.parse(String(data));
        received.push(packet);
        if (packet.type === 'session.commentary.appended') resolve();
      };
    });
    assert.deepEqual(sent, ['session.start', 'session.input_audio.append', 'session.commentary.append']);
    assert.ok(received.some((packet) => packet.error?.code === rateError.error.code));
    assert.ok(received.some((packet) => packet.type === 'pa.audio.drop' && packet.reason === 'cooldown'));
  } finally {
    ws.close();
    server.close();
    await app.close();
  }
});

test('slow cumulative PCM drift does not falsely restart a long call, real recent lag still triggers recovery', async () => {
  const browserModule = '../src/web/live-voice.js';
  const { LiveVoiceMonitor } = await import(browserModule);
  let now = 0;
  const monitor = new LiveVoiceMonitor(() => now);
  monitor.readyAt = now;
  for (let i = 0; i < 9000; i++, now += 100) {
    if (i % 60 !== 59) monitor.audio(100);
    assert.equal(monitor.problem(), '');
  }
  for (let i = 0; i < 100; i++, now += 250) {
    monitor.audio(100);
    if (monitor.problem()) break;
  }
  assert.match(monitor.problem(), /滞后/);
});

// Exercise the browser module's real WS/SSE callbacks without opening a
// microphone, running a device task or sending any traffic outside this VM.
function page(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  const tick = (ms: number) => { clock += ms; t.mock.timers.tick(ms); };
  const getNode = () => ({
    children: [] as any[], style: {}, classList: { contains: () => false, remove() {}, toggle() {} },
    appendChild(n: any) { this.children.push(n); }, prepend() {}, addEventListener() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
  });
  const dom = new Map<string, any>();
  const el = (id: string) => {
    if (!dom.has(id)) dom.set(id, getNode());
    return dom.get(id);
  };
  el('provider-select').value = 'openai-live';
  el('auto-announce-toggle').checked = true;
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    messages: any[] = [];
    onmessage!: (ev: any) => void;
    onclose!: (ev: any) => void;
    onopen!: () => void;
    constructor() { sockets.push(this); }
    event(data: any) { this.onmessage({ data: JSON.stringify(data) }); }
    send(raw: string) { this.messages.push(JSON.parse(raw)); }
    close() { this.readyState = 3; this.onclose({ code: 1000 }); }
    notices() { return this.messages.filter((m) => m.type === 'session.commentary.append'); }
  }
  const callbacks = new Map<string, (e: any) => void>();
  const result = (id: string) => callbacks.get('live')!({ data: JSON.stringify({
    id, kind: 'pa_message', announce: true, taskId: id, title: '任务结果', detail: '已核实 ' + id,
  }) });
  const urls: string[] = [];
  const context = {
    crypto, btoa, atob, performance: { now: () => clock }, setTimeout, clearTimeout, AbortController,
    setInterval: () => 1, clearInterval() {},
    fetch: async (url: string) => { urls.push(url); return { ok: true }; },
    document: { getElementById: el, createElement: getNode, body: getNode() },
    window: { AudioContext: class {
      sampleRate = 24000;
      currentTime = 10;
      createMediaStreamSource() { return { connect() {} }; }
      createScriptProcessor() { return { connect() {}, disconnect() {} }; }
      async close() {}
    } },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) } },
    location: { host: 'localhost', protocol: 'http:' },
    WebSocket: Socket,
    EventSource: class { addEventListener(type: string, cb: any) { callbacks.set(type, cb); } },
  };
  const read = (name: string) => readFileSync(new URL('../src/web/' + name, import.meta.url), 'utf8');
  const script = read('live.js').replace(/^import .*$/m, read('live-voice.js').replace(/^export /gm, ''))
    .split("$('debug-toggle').addEventListener")[0];
  const api = runInNewContext(script + '\nstate.activeSessionId="session"; connectSse(); ({ startCall, stopCall, state })', context);
  return { ...api, sockets, result, tick, urls, el, context };
}

test('502 during reconnect keeps transcript, restores unacknowledged results once and ignores the old socket', async (t) => {
  const p = page(t);
  await p.startCall();
  const first = p.sockets[0];
  first.onopen();
  first.event({ type: 'session.started' });
  p.result('delivered');
  first.event({ type: 'session.commentary.appended' });
  p.result('lost');
  first.event({ type: 'pa.ws.closed', code: 1006 });
  first.close();
  p.tick(500);
  const second = p.sockets[1];
  second.event({ type: 'error', error: { code: 'upstream_ws_error' } });
  second.event({ type: 'pa.ws.closed', code: 1000 });
  p.result('offline');
  p.result('offline');
  assert.equal(p.el('voice-notice').children.at(-1).textContent, '已核实 offline');
  assert.equal(p.el('transcript').children.length, 3);
  p.tick(1999);
  assert.equal(p.sockets.length, 2);
  p.tick(1);
  const restored = p.sockets[2];
  restored.onopen();
  restored.event({ type: 'session.started' });
  restored.event({ type: 'session.created' });
  assert.deepEqual(restored.notices().map((e: any) => e.content), ['「lost」任务结果：已核实 lost', '「offline」任务结果：已核实 offline']);
  const stale = { type: 'session.delegation.created', delegation: { id: 'stale', prompt: '重复查询' } };
  first.event(stale);
  restored.event(stale);
  assert.ok(!p.urls.includes('/api/live/tool'));
  restored.event({ type: 'pa.ws.closed', code: 1006 });
  p.tick(5000);
  p.sockets[3].event({ type: 'session.started' });
  assert.equal(p.sockets[3].notices().length, 1);
  assert.match(p.sockets[3].notices()[0].content, /offline/);
  p.stopCall();
  p.tick(30000);
  assert.equal(p.sockets.length, 4);
});

test('bounded 502 retries, immediate offline text, manual restart and local hangup suppress stale results', async (t) => {
  const p = page(t);
  await p.startCall();
  for (const delay of [500, 2000, 5000, 10000, 20000]) {
    p.sockets.at(-1).close();
    p.tick(delay);
  }
  p.sockets.at(-1).close();
  p.tick(5000);
  assert.equal(p.sockets.length, 6);
  assert.equal(p.state.active, false);
  p.result('after');
  assert.equal(p.el('voice-notice').children.at(-1).textContent, '已核实 after');
  await p.startCall();
  p.sockets.at(-1).event({ type: 'session.started' });
  assert.equal(p.sockets.at(-1).notices().length, 1);
  p.sockets.at(-1).close();
  p.stopCall();
  p.tick(5000);
  assert.equal(p.sockets.length, 7);
  await p.startCall();
  p.sockets.at(-1).event({ type: 'session.started' });
  assert.equal(p.sockets.at(-1).notices().length, 0);
});

test('mute, throttling and reconnect discard stale or partial microphone data', async (t) => {
  const p = page(t);
  await p.startCall();
  const ws = p.sockets[0];
  ws.onopen();
  ws.event({ type: 'session.started' });
  const capture = p.state.pcmCaptureNode.onaudioprocess;
  const mic = (n: number, playbackTime = 10) => capture({ playbackTime,
    inputBuffer: { getChannelData: () => new Float32Array(n).fill(1) } });
  mic(1200);
  p.state.muted = true;
  mic(2400);
  assert.equal(ws.messages.at(-1).audio, pcm100);
  mic(2400, 9);
  ws.event(rateError);
  mic(2400);
  assert.equal(ws.messages.length, 2);
  p.tick(500);
  mic(2400);
  assert.equal(ws.messages.length, 3);
  ws.event(rateError);
  p.tick(500);
  p.sockets[1].onopen();
  p.sockets[1].event({ type: 'session.started' });
  mic(2400);
  assert.equal(ws.messages.length, 3);
  assert.equal(p.sockets[1].messages.length, 1);
});

test('late microphone permission cannot start a second sender after hangup and restart', async (t) => {
  const p = page(t);
  const media = p.context.navigator.mediaDevices;
  const available = media.getUserMedia;
  let release!: (value: unknown) => void;
  let stopped = false;
  media.getUserMedia = () => new Promise((resolve) => { release = resolve; });
  const old = p.startCall();
  p.stopCall();
  media.getUserMedia = available;
  await p.startCall();
  release({ getTracks: () => [{ stop() { stopped = true; } }] });
  await old;
  assert.equal(stopped, true);
  assert.equal(p.sockets.length, 1);
  assert.equal(p.state.active, true);
});

test('stale offline results and disabled voice announcements stay text-only after recovery', async (t) => {
  const p = page(t);
  await p.startCall();
  p.sockets[0].close();
  p.result('too-old');
  p.tick(121000);
  p.el('auto-announce-toggle').checked = false;
  p.result('text-only');
  p.el('auto-announce-toggle').checked = true;
  p.sockets[1].event({ type: 'session.started' });
  assert.equal(p.sockets[1].notices().length, 0);
  assert.equal(p.el('transcript').children.length, 2);
});
