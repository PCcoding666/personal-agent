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
    querySelector(sel:string) { return sel === '.body' ? {textContent:''} : null; }, querySelectorAll() { return []; },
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
  const api = runInNewContext(script + '\nstate.activeSessionId="session"; connectSse(); ({ startCall, stopCall, state, buildInstructions, showPrivateResult, refreshDeliveryTimes, updateTasksUI, geminiEvidence, latencyText })', context);
  const live = (item: any) => callbacks.get('live')!({ data: JSON.stringify({ sessionId: 'session', announce: true,
    kind: 'pa_message', taskId: 'task_1', title: '任务状态', ...item }) });
  return { ...api, sockets, result, tick, urls, el, context, live };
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

async function geminiPage(t: TestContext) {
  const p = page(t);
  p.el('provider-select').value = 'gemini-live';
  const speech: any[] = [];
  p.context.window.speechSynthesis = {
    getVoices: () => [{lang:'zh-CN', localService:false}, {lang:'zh-CN', localService:true}],
    speak: (line:any) => speech.push(line),
    cancel() {},
  };
  p.context.window.SpeechSynthesisUtterance = class {
    text: string;
    constructor(text:string) { this.text = text; }
  };
  await p.startCall();
  const ws = p.sockets[0];
  ws.onopen();
  ws.event({event_type:'interaction.created'});
  const say = (source:string, text:string) => {
    for (const phase of ['start', 'delta', 'stop']) {
      ws.event({event_type: 'output.transcript.' + phase, transcript_id:source, source, text});
    }
  };
  return { ...p, ws, speech, say };
}

test('Gemini Duplex forwards only task identifiers, distinguishes forwarding from speech and suppresses invented progress', async t => {
  const p = await geminiPage(t);
  const { ws, speech } = p;
  const item = { id:'wait', kind:'task_wait', taskState:'waiting_user', detail:'请确认群名称。', localOnly:true,
    images:[{url:'/api/live/evidence/hidden.png'}] };
  p.live(item);
  p.live(item);
  assert.deepEqual(ws.messages.slice(1), [{type:'pa.sync_tasks', sessionId:'session', eventId:'wait',taskId:'task_1'}]);
  assert.equal(speech.length,1);
  assert.equal(speech[0].voice.localService,true);
  assert.match(speech[0].text,/已暂停.*群名称/);
  const row = p.state.deliveries.get('wait');
  const forwarded = {event_type:'pa.tasks.forwarded',sessionId:'session',eventId:'wait',taskId:'task_1'};
  ws.event({...forwarded,sessionId:'other'});
  ws.event({...forwarded,taskId:'task_other'});
  assert.equal(row.sync,'pending');
  ws.event(forwarded);
  assert.equal(row.sync,'forwarded');
  assert.equal(row.ack,undefined);
  assert.equal(row.spoken,undefined);
  speech[0].onstart();
  p.tick(6500);
  p.refreshDeliveryTimes();
  assert.match(p.latencyText(row,6500),/无模型回执.*本机起播/);
  assert.equal(row.warning,undefined);
  speech[0].onend();
  p.say('model','已经查到，马上就好。');
  ws.event({event_type:'output.audio.append',data:pcm100});
  assert.equal(p.state.pcmPlayCtx,null);
  assert.equal(p.el('transcript').children.length,1);
  assert.equal(p.state.messages.length,1);
  assert.ok(!p.urls.includes('/api/live/evidence/hidden.png'));
  p.say('user','我们聊聊音乐吧');
  p.say('model','你喜欢哪种音乐？');
  assert.equal(p.state.messages.at(-1).text,'你喜欢哪种音乐？');
  p.stopCall();
});

test('Gemini task transfer timeout, missing local voice, rejection and disabled announcements remain text-first', async t => {
  const p = await geminiPage(t);
  const {ws} = p;
  p.context.window.speechSynthesis.getVoices = () => [{lang:'zh-CN', localService:false}];
  p.live({id:'lost',taskState:'done',detail:'文本结果'});
  assert.equal(p.speech.length,0);
  assert.equal(p.el('voice-notice').children.at(-1).textContent,'文本结果');
  p.tick(5001);
  p.refreshDeliveryTimes();
  assert.equal(p.state.deliveries.get('lost').sync,'failed');
  p.el('auto-announce-toggle').checked = false;
  p.live({id:'bad',detail:'等待回答',taskState:'waiting_user'});
  ws.event({event_type:'pa.tasks.failed',sessionId:'session',eventId:'bad',taskId:'task_1'});
  assert.equal(p.state.deliveries.get('bad').sync,'failed');
  assert.equal(p.el('voice-notice').children.at(-1).textContent,'等待回答');
  p.live({id:'later',detail:'已完成',taskState:'done'});
  const old = p.state.deliveries.get('later');
  p.stopCall();
  ws.event({event_type:'pa.tasks.synced',eventId:'later',sessionId:'session',taskId:'task_1'});
  assert.equal(old.ack,undefined);
  assert.equal(p.speech.length,0);
});

test('Gemini user speech delays local notices and the latest state supersedes older states for the same task',async t => {
  const p = await geminiPage(t);
  p.ws.event({event_type:'output.transcript.start',transcript_id:'a',source:'user'});
  p.live({id:'queued',taskState:'queued',detail:'正在排队'});
  p.live({id:'waiting',taskState:'waiting_user',detail:'请打开群聊'});
  assert.equal(p.speech.length,0);
  p.ws.event({event_type:'output.transcript.stop',transcript_id:'a',source:'user'});
  assert.equal(p.speech.length,1);
  assert.match(p.speech[0].text,/请打开群聊/);
  assert.equal(p.state.deliveries.get('queued').sync,'superseded');
  p.stopCall();
  p.tick(30000);
  assert.equal(p.speech.length,1);
});

test('Gemini selects relevant public evidence and never sends WeChat or old task snapshots on initial connect', async t => {
  const p = page(t);
  p.el('provider-select').value = 'gemini-live';
  const images = ['001-before-tap-point.png','002-before-button.png','003-before-tap-point.png','final.png']
    .map(file=>({file,url:'/api/live/evidence/2026-12-20T16-01-57-089Z-e6f5e226/'+file}));
  const item={taskId:'t',images,detail:'等待核对',taskState:'waiting_user'};
  const task = {id:'t',kind:'mobile_task',goal:'美团：附近餐厅',images};
  assert.equal(p.geminiEvidence(item,task).file,'002-before-button.png');
  assert.equal(p.geminiEvidence({...item,taskState:'done'},task).file,'final.png');
  assert.equal(p.geminiEvidence(item,{...task,goal:'微信：消息'}),undefined);
  assert.equal(p.geminiEvidence(item,{...task,localOnly:true}),undefined);
  assert.equal(p.geminiEvidence(item,{...task,id:'other'}),undefined);
  p.state.tasks=[{...task,localOnly:true,result:'PRIVATE_RESULT',state:'done'}];
  p.state.messages=[{localOnly:true,role:'system',text:'PRIVATE_DIALOG'}];
  await p.startCall();
  p.sockets[0].onopen();
  p.sockets[0].event({event_type:'interaction.created'});
  p.updateTasksUI();
  assert.doesNotMatch(p.buildInstructions(),/PRIVATE/);
  assert.match(p.el('tasks-list').innerHTML,/仅在本机查看消息/);
  assert.ok(!p.urls.some((s:string)=>s.includes('evidence') || s.includes('private-result')));
  p.stopCall();
});

test('local-only result requires a dedicated click and is erased on close, never fetched during screen sharing', async t => {
  const p = page(t);
  const task = {id:'task_1',kind:'mobile_task',goal:'微信：消息',localOnly:true,state:'done'};
  p.state.tasks=[task];
  p.state.localScreenStream={};
  await p.showPrivateResult(task.id);
  assert.ok(!p.urls.some((s:string)=>s.includes('private-result')));
  p.state.localScreenStream=null;
  let close: () => void;
  const dialog:any = {
    append(...children:unknown[]) { this.children = children; },
    addEventListener(type:string,cb:()=>void) { if (type === 'close') close = cb; },
    showModal() { this.open = true; },
    close() { this.open = false; close(); },
    remove() {},
  };
  const create = p.context.document.createElement;
  p.context.document.createElement = (tag:string) => tag === 'dialog' ? dialog : create();
  p.context.document.body.append = () => {};
  p.context.fetch = async (url:string, opts:any) => {
    assert.equal(url,'/api/live/tasks/task_1/private-result?sessionId=session');
    assert.equal(opts.cache,'no-store');
    return {ok:true, json:async()=>({text:'<img onerror=PRIVATE>'})};
  };
  await p.showPrivateResult(task.id);
  const result = dialog.children[1];
  assert.equal(result.textContent,'<img onerror=PRIVATE>');
  assert.equal(result.innerHTML,undefined);
  assert.doesNotMatch(p.buildInstructions(),/PRIVATE/);
  dialog.close();
  assert.equal(p.state.privateDialog,null);
  assert.equal(result.textContent,'');
});

test('Gemini follow-up protection works on both transcription protocols and releases fresh topics', async t => {
  const p = await geminiPage(t);
  p.live({id:'paused',kind:'task_wait',taskState:'waiting_user',detail:'请确认群名'});
  for (const text of ['现在是什么情况？','查完了吗','好了没有','重新查询','好了','遇到什么问题','恢复任务','取消','重试一下']) {
    p.say('user',text);
    assert.equal(p.state.geminiTaskTurn,true,text);
    p.ws.event({inputTranscription:{text}});
    assert.equal(p.state.geminiTaskTurn,true,text);
  }
  p.ws.event({inputTranscription:{text:'继续聊音乐吧'}});
  assert.equal(p.state.geminiTaskTurn,false);
  p.stopCall();
});

test('Gemini direct status success and failure replace missing sidecar SSE without a false timeout', async t => {
  const p = await geminiPage(t);
  p.live({id:'paused',kind:'task_wait',taskState:'waiting_user',detail:'请确认群名'});
  for (const [id,result] of [['one',{ok:true,note:'已暂停，需要验证'}],['two',{ok:false,error:'未找到任务'}]] as const) {
    p.say('user','进度怎么样');
    p.context.fetch = async () => ({ok:true,json: async () => ({result})});
    p.ws.event({event_type:'function_call',name:'get_task_status',call_id:id,arguments:{}});
    await new Promise(resolve=>setImmediate(resolve));
    p.tick(5001);
    assert.equal(p.speech.at(-1).text,result.ok ? result.note : result.error);
  }
  p.stopCall();
});

test('Gemini status received before the user caption closes cancels the fallback too', async t => {
  const p = await geminiPage(t);
  const part = {source:'user',transcript_id:'u'};
  p.ws.event({...part,event_type:'output.transcript.start'});
  p.ws.event({...part,event_type:'output.transcript.delta',text:'现在是什么情况'});
  p.live({id:'progress',taskState:'waiting_user',detail:'请确认群名'});
  p.ws.event({...part,event_type:'output.transcript.stop'});
  p.speech[0].onstart();
  p.speech[0].onend();
  p.tick(5001);
  assert.equal(p.speech.length,1);
  assert.match(p.speech[0].text,/请确认群名/);
  p.stopCall();
});

test('WS reconnect skips ephemeral task_progress heartbeats while restoring waiting_approval with anti-hallucination tag', async (t) => {
  const p = page(t);
  await p.startCall();
  const first = p.sockets[0];
  first.onopen();
  first.event({ type: 'session.started' });
  first.event({ type: 'pa.ws.closed', code: 1006 });
  first.close();
  // While disconnected, a progress heartbeat and an approval wait arrive over SSE
  p.live({ id: 'hb_1', kind: 'task_progress', taskState: 'running', taskId: 'task_run', title: '后台任务阶段进展', detail: '仍在执行中（已用 30 秒）' });
  p.live({ id: 'apr_1', kind: 'task_wait', taskState: 'waiting_approval', taskId: 'task_apr', title: 'PA 需要高风险写入审批', detail: '确认取号' });
  p.tick(500);
  const restored = p.sockets[1];
  restored.onopen();
  restored.event({ type: 'session.started' });
  const contents = restored.notices().map((e: any) => e.content);
  assert.equal(contents.length, 1, 'ephemeral task_progress must not replay after reconnect');
  assert.match(contents[0], /待高风险审批，尚未执行，不可口头放行/);
  assert.match(contents[0], /确认取号/);
  p.stopCall();
});
