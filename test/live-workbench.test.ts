import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { buildBailianWebRtcUrl, resolveFastMobileApp, resolveFastPublicLookup, type SmartScreenResult, type UpstreamWsLike } from '../src/web/live.ts';
import { LiveSidecarRouter } from '../src/web/live-sidecar.ts';
import { readSafeEvidencePng, selectRunEvidence } from '../src/web/mobile-evidence.ts';

function fakePngBytes(size: number): Buffer {
  const buf = Buffer.alloc(Math.max(16, size), 0x42);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
  return buf;
}

async function startLiveTestServer(opts: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  captureScreen?: () => Promise<Buffer>;
  inspectScreen?: () => Promise<SmartScreenResult>;
  createUpstreamWs?: (url: string, headers: Record<string, string>) => UpstreamWsLike;
  artifactsDir?: string;
  localAdmin?: boolean;
} = {}) {
  const app = await setup({
    web: { port: 0, localAdmin: opts.localAdmin ?? true },
    weixin: { enabled: false, tokenSource: 'own' },
    ...(opts.artifactsDir ? { mobile: { artifactsDir: opts.artifactsDir } as any } : {}),
  });
  const server = await startWeb(app, 0, {
    captureScreen: opts.captureScreen,
    live: {
      env: opts.env ?? {
        DASHSCOPE_API_KEY: 'sk-test-secret-key-should-never-leak',
        DASHSCOPE_WORKSPACE_ID: 'ws-test1234567890',
        DASHSCOPE_REGION: 'cn-beijing',
      },
      fetchImpl: opts.fetchImpl,
      inspectScreen: opts.inspectScreen,
      createUpstreamWs: opts.createUpstreamWs,
    },
  });
  return { app, server };
}

test('buildBailianWebRtcUrl enforces workspace, region, and model allowlists', () => {
  assert.equal(
    buildBailianWebRtcUrl('llm-h10b0iuvb45tvh77', 'cn-beijing', 'qwen3.8-omni-flash-realtime'),
    'https://llm-h10b0iuvb45tvh77.cn-beijing.maas.aliyuncs.com/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime',
  );
  assert.throws(() => buildBailianWebRtcUrl('bad.host/evil', 'cn-beijing', 'qwen3.8-omni-flash-realtime'));
  assert.throws(() => buildBailianWebRtcUrl('ws-valid1234', 'cn-beijing', 'unknown-model'));
});

test('/lab/live serves Debug Mode UI without mock controls and never exposes raw API keys', async () => {
  const { app, server } = await startLiveTestServer();
  try {
    const htmlRes = await fetch(`${server.url}/lab/live`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    const html = await htmlRes.text();
    assert.match(html, /Debug Mode/);
    assert.ok(!html.includes('Mock 沙盒模式'), 'mock toggle must be removed');
    assert.ok(!html.includes('事件注入器'), 'fake injector must be removed');

    const jsRes = await fetch(`${server.url}/lab/live.js`);
    assert.equal(jsRes.status, 200);
    assert.match(html, /id="voice-notice"/);
    const voice = await fetch(`${server.url}/lab/live-voice.js`);
    assert.equal(voice.status, 200);
    assert.match(await voice.text(), /export class LiveVoiceMonitor/);
    const cssRes = await fetch(`${server.url}/lab/live.css`);
    assert.equal(cssRes.status, 200);

    const cfgRes = await fetch(`${server.url}/api/live/config`);
    assert.equal(cfgRes.status, 200);
    const rawText = await cfgRes.text();
    assert.ok(!rawText.includes('sk-test-secret-key-should-never-leak'), 'API key must never appear in config response');
    const cfg = JSON.parse(rawText);
    assert.equal(cfg.defaultProvider, 'openai-live');
    assert.equal(cfg.providers[0].id, 'openai-live');
    const bailian = cfg.providers.find((p: any) => p.id === 'bailian-webrtc');
    assert.equal(bailian.ready, true);
    assert.equal(bailian.workspaceMasked, 'ws-tes...7890');
    assert.equal(cfg.tools.length, 6);
    assert.ok(cfg.tools.some((t: any) => t.function?.name === 'resume_task'));
    assert.ok(cfg.runtime && typeof cfg.runtime.mobile?.enabled === 'boolean');
  } finally {
    server.close();
    await app.close();
  }
});

test('/api/live/sdp forwards valid Offer SDP and records SDP audit in /api/live/debug', async () => {
  let capturedUrl = '';
  let capturedAuth = '';
  let capturedBody = '';
  const fakeFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    const headers = new Headers(init?.headers);
    capturedAuth = headers.get('authorization') ?? '';
    capturedBody = String(init?.body ?? '');
    return new Response('v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n', {
      status: 200,
      headers: { 'content-type': 'application/sdp' },
    });
  };
  const { app, server } = await startLiveTestServer({ fetchImpl: fakeFetch });
  try {
    const badSdp = await fetch(`${server.url}/api/live/sdp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'bailian-webrtc', model: 'qwen3.8-omni-flash-realtime', sdp: 'not-sdp' }),
    });
    assert.equal(badSdp.status, 400);

    const okRes = await fetch(`${server.url}/api/live/sdp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'bailian-webrtc',
        model: 'qwen3.8-omni-flash-realtime',
        sdp: 'v=0\r\ns=pa-live\r\n',
      }),
    });
    assert.equal(okRes.status, 200);
    const payload = (await okRes.json()) as { sdp: string };
    assert.ok(payload.sdp.startsWith('v=0'));
    assert.equal(capturedUrl, 'https://ws-test1234567890.cn-beijing.maas.aliyuncs.com/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime');
    assert.equal(capturedAuth, 'Bearer sk-test-secret-key-should-never-leak');
    assert.equal(capturedBody, 'v=0\r\ns=pa-live\r\n');

    const dbgRes = await fetch(`${server.url}/api/live/debug`);
    assert.equal(dbgRes.status, 200);
    const dbgText = await dbgRes.text();
    assert.ok(!dbgText.includes('sk-test-secret-key-should-never-leak'));
    const dbg = JSON.parse(dbgText);
    assert.equal(dbg.sdpHistory.length, 2);
    assert.equal(dbg.sdpHistory[0].ok, true);
    assert.equal(dbg.sdpHistory[1].ok, false);
  } finally {
    server.close();
    await app.close();
  }
});

test('/api/live/tool dispatches real PA tasks, deduplicates rapid duplicates, guards private input, and logs audit', async () => {
  const { app, server } = await startLiveTestServer();
  try {
    // 1. Real dispatch returns immediately (non-blocking)
    const dispatchRes = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        callId: 'call_real_1',
        name: 'dispatch_task',
        arguments: JSON.stringify({ goal: '帮我查一下当前项目状态', target: 'auto' }),
      }),
    });
    assert.equal(dispatchRes.status, 200);
    const dispatched = (await dispatchRes.json()) as any;
    assert.equal(dispatched.result.ok, true);
    assert.equal(dispatched.result.status, 'dispatched');
    assert.ok(typeof dispatched.result.requestId === 'string');

    // 2. Immediate duplicate dispatch within 8s is blocked unless replaceActive=true
    const dupRes = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        callId: 'call_real_2',
        name: 'dispatch_task',
        arguments: { goal: '帮我查一下附近粤菜餐厅' },
      }),
    });
    const dup = (await dupRes.json()) as any;
    assert.equal(dup.result.ok, false);
    assert.equal(dup.result.deduped, true);

    await app.control.idle();

    // 3. Query status returns real task snapshot
    const statusRes = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'get_task_status', arguments: {} }),
    });
    const statusData = (await statusRes.json()) as any;
    assert.equal(statusData.result.ok, true);
    assert.ok(Array.isArray(statusData.result.tasks));

    // 4. Recall context executes cleanly
    const recallRes = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'recall_context', arguments: { query: 'personal-agent', limit: 3 } }),
    });
    const recallData = (await recallRes.json()) as any;
    assert.equal(recallData.result.ok, true);
    assert.ok(Array.isArray(recallData.result.hits));

    // 5. Private identity string is blocked
    const privRes = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'dispatch_task',
        arguments: { goal: '帮我填身份证号 440101199901011234 到表里', replaceActive: true },
      }),
    });
    const privData = (await privRes.json()) as any;
    assert.equal(privData.result.ok, false);
    assert.match(privData.result.error, /私密|身份/);

    // 6. Malformed JSON arguments return explicit parse error and preserve rawArguments in audit
    const badJsonRes = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        callId: 'call_bad_json',
        name: 'dispatch_task',
        arguments: '{"goal": "未闭合的字符串',
      }),
    });
    const badJsonData = (await badJsonRes.json()) as any;
    assert.equal(badJsonData.result.ok, false);
    assert.match(badJsonData.result.error, /JSON 解析失败/);
    assert.match(badJsonData.result.rawArguments, /未闭合/);

    // 7. Debug endpoint captures tool history including rawArguments
    const dbg = (await (await fetch(`${server.url}/api/live/debug`)).json()) as any;
    assert.ok(dbg.toolHistory.length >= 6);
    assert.equal(dbg.toolHistory[0].name, 'dispatch_task');
    assert.equal(dbg.toolHistory[0].ok, false);
    assert.match(dbg.toolHistory[0].rawArguments, /未闭合/);
  } finally {
    server.close();
    await app.close();
  }
});

test('get_phone_screen captures PNG via injected captureScreen and serves /api/live/screen/:id', async () => {
  const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
  const { app, server } = await startLiveTestServer({ captureScreen: async () => fakePng });
  try {
    const res = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callId: 'call_shot', name: 'get_phone_screen', arguments: '{}' }),
    });
    const data = (await res.json()) as any;
    assert.equal(data.result.ok, true);
    assert.match(data.result.imageUrl, /^\/api\/live\/screen\/scr_/);

    const imgRes = await fetch(`${server.url}${data.result.imageUrl}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    const buf = Buffer.from(await imgRes.arrayBuffer());
    assert.deepEqual(buf, fakePng);

    // Screenshot-only dispatch_task is routed deterministically to get_phone_screen
    const reroutedRes = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        callId: 'call_shot_dispatch',
        name: 'dispatch_task',
        arguments: JSON.stringify({ goal: '截取手机当前主屏幕的截图', target: 'mobile' }),
      }),
    });
    const rerouted = (await reroutedRes.json()) as any;
    assert.equal(rerouted.result.ok, true);
    assert.match(rerouted.result.imageUrl, /^\/api\/live\/screen\/scr_/);
  } finally {
    server.close();
    await app.close();
  }
});

test('/api/live/events SSE streams real PA outbound messages', async () => {
  const { app, server } = await startLiveTestServer();
  const ac = new AbortController();
  try {
    const sseRes = await fetch(`${server.url}/api/live/events`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    await app.control.ingest({
      source: 'live',
      externalId: 'ext-sse-1',
      ownerId: app.config.owner.id,
      kind: 'dm',
      senderId: app.config.owner.id,
      text: '总结一下当前待办',
    });
    await app.control.idle();

    let buffer = '';
    for (let i = 0; i < 8 && !buffer.includes('event: live'); i++) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(buffer, /event: tasks/);
    assert.match(buffer, /event: live/);
  } finally {
    ac.abort();
    server.close();
    await app.close();
  }
});

test('guests are denied access to /lab/live, /api/live/config, and /api/live/debug', async () => {
  const { app, server } = await startLiveTestServer({ localAdmin: false });
  try {
    const inv = app.control.access.createInvite({ label: '测试访客', days: 1, perms: { context: true } });
    const loginRes = await fetch(`${server.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: inv.code }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.ok(cookie.length > 0);

    const pageRes = await fetch(`${server.url}/lab/live`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(pageRes.status, 403);

    const cfgRes = await fetch(`${server.url}/api/live/config`, { headers: { cookie } });
    assert.equal(cfgRes.status, 403);

    const dbgRes = await fetch(`${server.url}/api/live/debug`, { headers: { cookie } });
    assert.equal(dbgRes.status, 403);

    const traceLookupRes = await fetch(`${server.url}/api/live/trace/sess_12345678`, { headers: { cookie } });
    assert.equal(traceLookupRes.status, 403);

    const tracePostRes = await fetch(`${server.url}/api/live/sessions/12345678-1234-1234-1234-1234567890ab/trace`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'model_error', summary: 'x' }),
    });
    assert.equal(tracePostRes.status, 403);
  } finally {
    server.close();
    await app.close();
  }
});

test('selectRunEvidence curates dish/review/final frames, skips blank frames, and blocks private-evidence runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-live-ev-'));
  try {
    const runId = '2026-12-18T10-00-00-000Z-1234abcd';
    const dir = join(root, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '001-boot.png'), fakePngBytes(18_000)); // 疑似纯黑过渡帧
    writeFileSync(join(dir, '002-menu.png'), fakePngBytes(85_000));
    writeFileSync(join(dir, '002-ui.json'), JSON.stringify({ text: '招牌白切鸡 推荐菜 加入购物车' }));
    writeFileSync(join(dir, '003-step.png'), fakePngBytes(60_000));
    writeFileSync(join(dir, '004-reviews.png'), fakePngBytes(92_000));
    writeFileSync(join(dir, '004-ui.json'), JSON.stringify({ text: '网友推荐 真实用户评价 口碑 4.8分' }));
    writeFileSync(join(dir, 'final.png'), fakePngBytes(110_000));

    const picked = selectRunEvidence(root, runId, { maxItems: 3, urlPrefix: '/api/live/evidence' });
    assert.equal(picked.length, 3);
    assert.deepEqual(picked.map((p) => p.file), ['002-menu.png', '004-reviews.png', 'final.png']);
    assert.deepEqual(picked.map((p) => p.label), ['菜品与菜单页', '用户评价页', '最终页面']);

    // Private-evidence marker must block both curation and direct PNG reads
    writeFileSync(join(dir, 'private-evidence'), '');
    assert.deepEqual(selectRunEvidence(root, runId), []);
    assert.throws(() => readSafeEvidencePng(root, runId, 'final.png'), /私密/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('get_phone_screen avoids blank PNG on screen_off and attaches recent valid evidence instead', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-live-screenoff-'));
  const runId = '2026-12-18T10-05-00-000Z-aabbccdd';
  const dir = join(root, runId);
  mkdirSync(dir, { recursive: true });
  const goodPng = fakePngBytes(96_000);
  writeFileSync(join(dir, 'final.png'), goodPng);
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ summary: '找到上膳第一鸡 4.8 分' }));

  const { app, server } = await startLiveTestServer({
    artifactsDir: root,
    inspectScreen: async () => ({ screenState: 'screen_off', source: 'none' }),
  });
  try {
    const res = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callId: 'call_off', name: 'get_phone_screen', arguments: '{}' }),
    });
    const data = (await res.json()) as any;
    assert.equal(data.result.ok, true);
    assert.equal(data.result.screenState, 'screen_off');
    assert.equal(data.result.imageUrl, undefined);
    assert.equal(data.result.recentEvidence.runId, runId);
    assert.equal(data.result.recentEvidence.items.length, 1);

    const imgRes = await fetch(`${server.url}${data.result.recentEvidence.items[0].url}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), goodPng);
  } finally {
    server.close();
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('/api/live/utterance sidecar deterministically routes screenshots and deduplicates recent model tool calls', async () => {
  const goodPng = fakePngBytes(88_000);
  const { app, server } = await startLiveTestServer({
    inspectScreen: async () => ({ screenState: 'virtual_active', source: 'virtual_display', png: goodPng }),
  });
  try {
    // 1. Voice model says nothing, but user utterance triggers deterministic screenshot via sidecar
    const res1 = await fetch(`${server.url}/api/live/utterance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '你截个图，你这么废话干嘛' }),
    });
    const d1 = (await res1.json()) as any;
    assert.equal(d1.ok, true);
    assert.equal(d1.decision.action, 'screenshot');
    assert.equal(d1.decision.source, 'fast_rule');
    assert.equal(d1.executedTool, 'get_phone_screen');
    assert.match(d1.toolResult.imageUrl, /^\/api\/live\/screen\/scr_/);

    // 2. If voice model just called get_phone_screen directly, sidecar deduplicates within 3.5s
    await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ callId: 'model_shot_1', name: 'get_phone_screen', arguments: '{}' }),
    });
    const res2 = await fetch(`${server.url}/api/live/utterance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '帮我抓一眼手机画面' }),
    });
    const d2 = (await res2.json()) as any;
    assert.equal(d2.decision.action, 'screenshot');
    assert.equal(d2.dedupedByModel, true);
    assert.equal(d2.toolResult, undefined);

    // 3. Filler noise is ignored without invoking LLM
    const res3 = await fetch(`${server.url}/api/live/utterance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '嗯嗯好的' }),
    });
    const d3 = (await res3.json()) as any;
    assert.equal(d3.decision.action, 'none');
    assert.equal(d3.decision.source, 'ignored');
  } finally {
    server.close();
    await app.close();
  }
});

test('/api/live/sdp supports Google Gemini Live Duplex 1 3-step WebRTC handshake and rejects missing key', async () => {
  // 1. Missing GEMINI_API_KEY returns 503
  {
    const { app, server } = await startLiveTestServer();
    try {
      const res = await fetch(`${server.url}/api/live/sdp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'gemini-live', model: 'gemini-live-duplex-1', sdp: 'v=0\r\n' }),
      });
      assert.equal(res.status, 503);
    } finally {
      server.close();
      await app.close();
    }
  }

  // 2. With GEMINI_API_KEY, performs interactions.create -> :webrtc (offer_sdp / answer_sdp)
  const calls: Array<{ url: string; key?: string; body?: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const h = new Headers(init?.headers);
    calls.push({ url, key: h.get('x-goog-api-key') ?? undefined, body: String(init?.body ?? '') });
    if (url.endsWith('/v1beta/interactions')) {
      return new Response(JSON.stringify({ id: 'inter_duplex_42' }), { status: 200 });
    }
    if (url.endsWith('/v1beta/interactions/inter_duplex_42:webrtc')) {
      return new Response(JSON.stringify({ answer_sdp: 'v=0\r\ns=gemini-duplex\r\n' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };
  const { app, server } = await startLiveTestServer({
    env: {
      DASHSCOPE_API_KEY: 'sk-test-secret-key-should-never-leak',
      DASHSCOPE_WORKSPACE_ID: 'ws-test1234567890',
      GEMINI_API_KEY: 'AIzaTestGeminiKeyNeverLeak',
    },
    fetchImpl: fakeFetch,
  });
  try {
    const cfgRaw = await (await fetch(`${server.url}/api/live/config`)).text();
    assert.ok(!cfgRaw.includes('AIzaTestGeminiKeyNeverLeak'));
    const cfg = JSON.parse(cfgRaw);
    const gem = cfg.providers.find((p: any) => p.id === 'gemini-live');
    assert.equal(gem.ready, true);

    const res = await fetch(`${server.url}/api/live/sdp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'gemini-live',
        model: 'gemini-live-duplex-1',
        voice: 'Fola',
        instructions: '测试指令',
        sdp: 'v=0\r\ns=browser-offer\r\n',
      }),
    });
    assert.equal(res.status, 200);
    const out = (await res.json()) as any;
    assert.equal(out.interactionId, 'inter_duplex_42');
    assert.match(out.sdp, /gemini-duplex/);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].key, 'AIzaTestGeminiKeyNeverLeak');
    assert.equal(calls[1].key, 'AIzaTestGeminiKeyNeverLeak');
    assert.match(calls[1].body || '', /"offer_sdp"/);
  } finally {
    server.close();
    await app.close();
  }
});

test('/api/live/gemini-ws upgrades RFC6455 WebSocket, relays Gemini Live events, and blocks cross-origin', async () => {
  const upstreamSent: string[] = [];
  let upstreamUrl = '';
  let upstreamHeaders: Record<string, string> = {};
  const listeners: Record<string, Array<(ev: any) => void>> = { open: [], message: [], error: [], close: [] };
  const fakeUpstream: UpstreamWsLike = {
    readyState: 1,
    send(data: string) {
      upstreamSent.push(data);
      const parsed = JSON.parse(data);
      if (parsed.event_type === 'interaction.create') {
        for (const fn of listeners.message) {
          fn({ data: JSON.stringify({ event_type: 'interaction.created', interaction_id: 'inter_ws_001' }) });
        }
      }
    },
    close() {
      for (const fn of listeners.close) fn({ code: 1000, reason: '' });
    },
    addEventListener(type, listener) {
      listeners[type].push(listener);
      if (type === 'open') setTimeout(() => listener({}), 5);
    },
  };

  const { app, server } = await startLiveTestServer({
    env: {
      DASHSCOPE_API_KEY: 'sk-test-secret',
      DASHSCOPE_WORKSPACE_ID: 'ws-test1234567890',
      GEMINI_API_KEY: 'AIzaWsTestKeyNeverLeak',
    },
    createUpstreamWs(url, headers) {
      upstreamUrl = url;
      upstreamHeaders = headers;
      return fakeUpstream;
    },
  });

  try {
    const wsUrl = server.url.replace(/^http:/, 'ws:') + '/api/live/gemini-ws';
    const received: any[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => reject(new Error('ws test timeout')), 5000);
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'pa.start', model: 'gemini-live-duplex-1', voice: 'Puck', instructions: '短回复' }));
        ws.send(JSON.stringify({ event_type: 'input.audio.append', data: 'AAAA' }));
      });
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        received.push(msg);
        if (msg.event_type === 'interaction.created') {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws error')); });
    });

    assert.equal(upstreamUrl, 'wss://generativelanguage.googleapis.com/v1beta/interactions/live');
    assert.equal(upstreamHeaders['x-goog-api-key'], 'AIzaWsTestKeyNeverLeak');
    assert.ok(received.some((m) => m.event_type === 'pa.ws.open'));
    assert.ok(received.some((m) => m.event_type === 'interaction.created' && m.interaction_id === 'inter_ws_001'));
    const createdFrame = JSON.parse(upstreamSent[0]);
    assert.equal(createdFrame.event_type, 'interaction.create');
    assert.equal(createdFrame.model, 'gemini-live-duplex-1');
    assert.equal(createdFrame.store, false);
    assert.equal(JSON.parse(upstreamSent[1]).event_type, 'input.audio.append');

    // Cross-origin WebSocket upgrade must be rejected
    const crossRejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example' } } as any);
      ws.addEventListener('error', () => resolve(true));
      ws.addEventListener('open', () => { ws.close(); resolve(false); });
    });
    assert.equal(crossRejected, true);
  } finally {
    server.close();
    await app.close();
  }
});

test('/api/live/openai-ws upgrades RFC6455 WebSocket for GPT-Live-1.2, translates pa.start -> session.start with client delegation, and blocks missing key / cross-origin', async () => {
  // 1. Missing OPENAI_API_KEY rejects WS upgrade and marks provider ready=false
  {
    const { app, server } = await startLiveTestServer();
    try {
      const cfg = (await (await fetch(`${server.url}/api/live/config`)).json()) as any;
      const oai = cfg.providers.find((p: any) => p.id === 'openai-live');
      assert.equal(oai.ready, false);
      assert.deepEqual(oai.models, ['gpt-live-1.2', 'gpt-live-1.2-quip']);

      const wsUrl = server.url.replace(/^http:/, 'ws:') + '/api/live/openai-ws';
      const rejected = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(wsUrl);
        ws.addEventListener('error', () => resolve(true));
        ws.addEventListener('open', () => { ws.close(); resolve(false); });
      });
      assert.equal(rejected, true);
    } finally {
      server.close();
      await app.close();
    }
  }

  // 2. With OPENAI_API_KEY, upgrades WS, relays session.start/audio/commentary, never leaks key
  const upstreamSent: string[] = [];
  let upstreamUrl = '';
  let upstreamHeaders: Record<string, string> = {};
  const listeners: Record<string, Array<(ev: any) => void>> = { open: [], message: [], error: [], close: [] };
  const fakeUpstream: UpstreamWsLike = {
    readyState: 1,
    send(data: string) {
      upstreamSent.push(data);
      const parsed = JSON.parse(data);
      if (parsed.type === 'session.start') {
        for (const fn of listeners.message) {
          fn({ data: JSON.stringify({ type: 'session.started', session: { id: 'sess_oai_12', status: 'active' } }) });
        }
      }
    },
    close() {
      for (const fn of listeners.close) fn({ code: 1000, reason: '' });
    },
    addEventListener(type, listener) {
      listeners[type].push(listener);
      if (type === 'open') setTimeout(() => listener({}), 5);
    },
  };

  const { app, server } = await startLiveTestServer({
    env: {
      DASHSCOPE_API_KEY: 'sk-test-secret',
      DASHSCOPE_WORKSPACE_ID: 'ws-test1234567890',
      OPENAI_API_KEY: 'sk-proj-OpenAiTestKeyNeverLeak',
    },
    createUpstreamWs(url, headers) {
      upstreamUrl = url;
      upstreamHeaders = headers;
      return fakeUpstream;
    },
  });

  try {
    const cfgRaw = await (await fetch(`${server.url}/api/live/config`)).text();
    assert.ok(!cfgRaw.includes('sk-proj-OpenAiTestKeyNeverLeak'));
    const cfg = JSON.parse(cfgRaw);
    const oai = cfg.providers.find((p: any) => p.id === 'openai-live');
    assert.equal(oai.ready, true);
    assert.equal(oai.keySource, 'OPENAI_API_KEY');

    const wsUrl = server.url.replace(/^http:/, 'ws:') + '/api/live/openai-ws';
    const received: any[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => reject(new Error('openai ws test timeout')), 5000);
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'pa.start', model: 'gpt-live-1.2', voice: 'marin', instructions: '中文简短回复' }));
        ws.send(JSON.stringify({ type: 'session.input_audio.append', audio: 'AAAA' }));
        ws.send(JSON.stringify({ type: 'session.commentary.append', delegation_id: null, content: '任务已完成' }));
      });
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        received.push(msg);
        if (msg.type === 'session.started') {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('openai ws error')); });
    });

    assert.equal(upstreamUrl, 'wss://api.openai.com/v1/live/sessions');
    assert.equal(upstreamHeaders.Authorization, 'Bearer sk-proj-OpenAiTestKeyNeverLeak');
    assert.ok(received.some((m) => m.type === 'pa.ws.open'));
    assert.ok(received.some((m) => m.type === 'session.started' && m.session?.id === 'sess_oai_12'));

    const startFrame = JSON.parse(upstreamSent[0]);
    assert.equal(startFrame.type, 'session.start');
    assert.equal(startFrame.session.model, 'gpt-live-1.2');
    assert.equal(startFrame.session.audio.format.rate, 24000);
    assert.equal(startFrame.session.audio.output.voice, 'marin');
    assert.deepEqual(startFrame.session.delegation, { type: 'client' });
    assert.equal(JSON.parse(upstreamSent[1]).type, 'session.input_audio.append');
    assert.equal(JSON.parse(upstreamSent[2]).type, 'session.commentary.append');

    const dbgRaw = await (await fetch(`${server.url}/api/live/debug`)).text();
    assert.ok(!dbgRaw.includes('sk-proj-OpenAiTestKeyNeverLeak'));
    const dbg = JSON.parse(dbgRaw);
    assert.equal(dbg.credentials.openaiReady, true);
    assert.ok(dbg.sdpHistory.some((h: any) => h.provider === 'openai-live' && h.ok === true));

    // Cross-origin WebSocket upgrade must be rejected
    const crossRejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example' } } as any);
      ws.addEventListener('error', () => resolve(true));
      ws.addEventListener('open', () => { ws.close(); resolve(false); });
    });
    assert.equal(crossRejected, true);
  } finally {
    server.close();
    await app.close();
  }
});

test('/api/live/sessions isolates dialogue, tasks, and drafts per event session and shares lab_sessions with /lab', async () => {
  const { app, server } = await startLiveTestServer();
  try {
    // 1. Initial config auto-creates session A
    const cfg0 = (await (await fetch(`${server.url}/api/live/config`)).json()) as any;
    assert.ok(cfg0.activeSessionId);
    const sidA = cfg0.activeSessionId as string;

    // 2. Persist user/assistant turns in session A (auto-titles session A) and dispatch a task into session A
    const msgRes = await fetch(`${server.url}/api/live/sessions/${sidA}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'user', label: '你', text: '帮我查一下附近粤菜餐厅', provider: 'bailian-webrtc' }),
    });
    assert.equal(msgRes.status, 200);
    const msgData = (await msgRes.json()) as any;
    assert.equal(msgData.sessions.find((s: any) => s.id === sidA)?.title, '帮我查一下附近粤菜餐厅');

    const dispA = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sidA,
        callId: 'call_sess_a',
        name: 'dispatch_task',
        arguments: { goal: '总结一下当前待办', target: 'auto' },
      }),
    });
    assert.equal(dispA.status, 200);
    await app.control.idle();

    // 3. Create brand-new session B — must be strictly isolated from session A messages and tasks
    const createB = await fetch(`${server.url}/api/live/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '新事件B' }),
    });
    assert.equal(createB.status, 201);
    const sidB = ((await createB.json()) as any).session.id as string;
    assert.notEqual(sidA, sidB);

    const viewA = (await (await fetch(`${server.url}/api/live/sessions/${sidA}`)).json()) as any;
    const viewB = (await (await fetch(`${server.url}/api/live/sessions/${sidB}`)).json()) as any;
    assert.ok(viewA.messages.some((m: any) => m.text.includes('附近粤菜餐厅')));
    assert.equal(viewB.messages.length, 0);
    assert.equal(viewB.tasks.length, 0);

    // 4. Rename and delete session B, confirm session A survives and /api/lab/sessions sees it
    const ren = await fetch(`${server.url}/api/live/sessions/${sidB}/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '已改名事件B' }),
    });
    assert.equal(ren.status, 200);
    assert.equal(((await ren.json()) as any).title, '已改名事件B');

    const del = await fetch(`${server.url}/api/live/sessions/${sidB}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    const delData = (await del.json()) as any;
    assert.equal(delData.activeSessionId, sidA);

    const labSessions = (await (await fetch(`${server.url}/api/lab/sessions`)).json()) as any;
    assert.ok(labSessions.sessions.some((s: any) => s.id === sidA), 'live session must be visible in /lab');

    // 5. Frontend bundle parses Gemini output.transcript.start/delta/stop, GPT-Live input/output_transcript.delta, and preserves full task results (>120 chars)
    const js = await (await fetch(`${server.url}/lab/live.js`)).text();
    assert.match(js, /output\.transcript\.start/);
    assert.match(js, /output\.transcript\.delta/);
    assert.match(js, /output\.transcript\.stop/);
    assert.match(js, /session\.input_transcript\.delta/);
    assert.match(js, /session\.output_transcript\.delta/);
    assert.match(js, /t\.result\.slice\(0, 1200\)/);
  } finally {
    server.close();
    await app.close();
  }
});

test('Proposal A: resolveFastMobileApp and live fast-path skip slow Router for safe read-only mobile queries', async () => {
  assert.deepEqual(resolveFastMobileApp('在美团查附近评分最高的粤菜餐厅', 'mobile'), { name: '美团', pkg: 'com.sankuai.meituan' });
  assert.deepEqual(resolveFastMobileApp('帮我查去珠江新城的最短交通路线', 'auto'), { name: '高德地图', pkg: 'com.autonavi.minimap' });
  assert.equal(resolveFastMobileApp('帮我把白切鸡加购物车下单付款', 'mobile'), undefined);
  assert.equal(resolveFastMobileApp('同时在美团和大众点评比价', 'mobile'), undefined);
  assert.equal(resolveFastMobileApp('帮我订座明天晚上7点', 'mobile'), undefined);

  let routerCalled = 0;
  let mobileRanReq: any = null;
  const app = await setup({
    web: { port: 0, localAdmin: true },
    weixin: { enabled: false, tokenSource: 'own' },
    approval: { auto: ['mobile_task'] } as any,
    mobile: {
      enabled: true,
      device: '74061835',
      python: 'python3',
      model: 'deepseek-v4.1-flash-1214',
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKeyEnv: 'DASHSCOPE_API_KEY',
      maxSteps: 80,
      timeoutSec: 600,
      artifactsDir: join(tmpdir(), 'pa-live-fast-test'),
      vision: true,
      run: async (req: any) => {
        mobileRanReq = req;
        return {
          status: 'preview_ready',
          summary: '已通过直通通道查到高德路线：地铁3号线20分钟。',
          artifactDir: req.artifactsDir,
          steps: 4,
          device: req.device,
          model: req.model,
          submitted: false,
        };
      },
    } as any,
  });
  const origDecide = app.ctx.router!.decide.bind(app.ctx.router!);
  app.ctx.router!.decide = async (...args) => {
    routerCalled += 1;
    return origDecide(...args);
  };
  const server = await startWeb(app, 0, {
    live: {
      env: {
        DASHSCOPE_API_KEY: 'sk-test-secret',
        DASHSCOPE_WORKSPACE_ID: 'ws-test1234567890',
      },
    },
  });
  try {
    const cfg = (await (await fetch(`${server.url}/api/live/config`)).json()) as any;
    const sid = cfg.activeSessionId as string;
    const res = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        callId: 'call_fast_1',
        name: 'dispatch_task',
        arguments: { goal: '帮我查从当前位置到珠江新城的最短交通路线', target: 'mobile' },
      }),
    });
    const data = (await res.json()) as any;
    assert.equal(data.result.ok, true);
    assert.equal(data.result.fastPath, true);
    assert.equal(data.result.appName, '高德地图');

    await app.control.idle();
    assert.equal(routerCalled, 0, 'fast-path must completely bypass slow LLM Router.decide()');
    assert.ok(mobileRanReq, 'mobile runner must execute');
    assert.equal(mobileRanReq.expectedPackage, 'com.autonavi.minimap');
    assert.equal(mobileRanReq.visionMode, 'on_demand');
    assert.equal(mobileRanReq.maxSteps, 80);
  } finally {
    server.close();
    await app.close();
  }
});

test('/api/live/trace/:id resolves no-task utterances, client delegations, sessions, requests, and tasks', async () => {
  const { app, server } = await startLiveTestServer();
  try {
    const cfg = (await (await fetch(`${server.url}/api/live/config`)).json()) as any;
    const sid = cfg.activeSessionId as string;
    const session = cfg.sessions.find((s: any) => s.id === sid);
    assert.ok(session);
    assert.equal(session.shortCode, `sess_${sid.slice(0, 8)}`);

    // 1. Utterance that triggers NO task (ignored filler) still persists a traceable turnId
    const uttRes = await fetch(`${server.url}/api/live/utterance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, turnId: 'trn_notask01', text: '嗯嗯好的', enableSidecar: true }),
    });
    assert.equal(uttRes.status, 200);
    const utt = (await uttRes.json()) as any;
    assert.equal(utt.turnId, 'trn_notask01');
    assert.equal(utt.decision.action, 'none');

    // 2. Client-side delegation beacon (e.g., empty_prompt GPT-Live failure without any PA task)
    const beaconRes = await fetch(`${server.url}/api/live/sessions/${sid}/trace`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        turnId: 'trn_del00002',
        kind: 'delegation',
        provider: 'openai-live',
        status: 'empty_prompt',
        summary: 'GPT-Live 委派缺少 prompt 字段',
        payload: { delegationId: 'del_empty_1' },
      }),
    });
    assert.equal(beaconRes.status, 200);
    const beacon = (await beaconRes.json()) as any;
    assert.equal(beacon.trace.turnId, 'trn_del00002');

    // 3. Lookup by turnId (no task created!) returns full bundle with session + trace
    const byTurn = (await (await fetch(`${server.url}/api/live/trace/trn_notask01`)).json()) as any;
    assert.equal(byTurn.matchedBy, 'turn');
    assert.equal(byTurn.session.shortCode, session.shortCode);
    assert.equal(byTurn.summary.taskCount, 0);
    assert.equal(byTurn.traces.length, 1);
    assert.equal(byTurn.traces[0].kind, 'sidecar');
    assert.equal(byTurn.traces[0].status, 'no_task');

    const byDelTurn = (await (await fetch(`${server.url}/api/live/trace/trn_del00002`)).json()) as any;
    assert.equal(byDelTurn.matchedBy, 'turn');
    assert.equal(byDelTurn.traces[0].kind, 'delegation');
    assert.equal(byDelTurn.traces[0].status, 'empty_prompt');

    // 4. Lookup by sess_<first8> returns all session traces even when zero tasks exist
    const bySess = (await (await fetch(`${server.url}/api/live/trace/${session.shortCode}`)).json()) as any;
    assert.equal(bySess.matchedBy, 'session');
    assert.equal(bySess.session.id, sid);
    assert.ok(bySess.traces.some((t: any) => t.turnId === 'trn_notask01'));
    assert.ok(bySess.traces.some((t: any) => t.turnId === 'trn_del00002'));

    // 5. Real dispatch_task links turnId -> requestId -> taskId and is queryable by req_ and trn_
    const dispRes = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        turnId: 'trn_task0003',
        callId: 'call_trace_1',
        name: 'dispatch_task',
        arguments: { goal: '总结一下当前待办', target: 'auto' },
      }),
    });
    const disp = (await dispRes.json()) as any;
    assert.equal(disp.turnId, 'trn_task0003');
    const reqId = disp.result.requestId as string;
    assert.match(reqId, /^req_/);
    await app.control.idle();

    const byReq = (await (await fetch(`${server.url}/api/live/trace/${reqId}`)).json()) as any;
    assert.equal(byReq.matchedBy, 'request');
    assert.equal(byReq.session.id, sid);
    assert.ok(byReq.traces.some((t: any) => t.turnId === 'trn_task0003'));

    const byTaskTurn = (await (await fetch(`${server.url}/api/live/trace/trn_task0003`)).json()) as any;
    assert.equal(byTaskTurn.matchedBy, 'turn');
    assert.ok(byTaskTurn.traces.some((t: any) => t.kind === 'tool' && t.requestId === reqId));

    // 6. Unknown ID returns 404
    const miss = await fetch(`${server.url}/api/live/trace/trn_nonexist`);
    assert.equal(miss.status, 404);

    // 7. HTML/JS ship copyable session & turn trace controls
    const html = await (await fetch(`${server.url}/lab/live`)).text();
    assert.match(html, /btn-copy-session-trace/);
    assert.match(html, /btn-copy-diag/);
  } finally {
    server.close();
    await app.close();
  }
});

test('LiveSidecarRouter clears utterances after dispatch, splits multi-task utterances, and resumes waiting_user at 0ms', async () => {
  const seenPrompts: Array<Record<string, unknown>> = [];
  const fakeModel = {
    name: 'fake',
    async chat(_model: string, messages: Array<{ role: string; content: string }>) {
      const userJson = JSON.parse(messages[1].content) as Record<string, unknown>;
      seenPrompts.push(userJson);
      const latest = String(userJson.latestUtterance || '');
      if (latest.includes('顺德菜')) {
        return JSON.stringify({ action: 'dispatch', goal: '在美团搜索附近评分4.5以上顺德菜', target: 'mobile' });
      }
      if (latest.includes('天气') && latest.includes('高德')) {
        return JSON.stringify({
          action: 'dispatch',
          tasks: [
            { goal: '查询明天广州逐小时天气', target: 'auto' },
            { goal: '高德地图查询去中山三院地铁和打车耗时费用', target: 'mobile' },
          ],
        });
      }
      return JSON.stringify({ action: 'dispatch', goal: latest, target: 'auto' });
    },
  };

  const router = new LiveSidecarRouter();
  const d1 = await router.classify('帮我在美团搜附近评分4.5以上顺德菜', {
    hasActiveTask: false,
    activeTaskSummary: '',
    model: fakeModel as any,
    modelName: 'qwen3.8-flash',
  });
  assert.equal(d1.action, 'dispatch');

  // Next utterance MUST NOT contain the already-dispatched Meituan utterance in recentUtterances
  const d2 = await router.classify('顺便查一下明天广州逐小时天气，再在高德查去中山三院', {
    hasActiveTask: true,
    activeTaskSummary: 'task_1: 美团顺德菜 [running]',
    model: fakeModel as any,
    modelName: 'qwen3.8-flash',
  });
  assert.equal(d2.action, 'dispatch');
  assert.equal(d2.tasks?.length, 2);
  assert.deepEqual(seenPrompts[1].recentUtterances, ['顺便查一下明天广州逐小时天气，再在高德查去中山三院']);

  // Spoken captcha-done reply while waitingTask exists hits 0ms deterministic resume without calling LLM
  const beforeCalls = seenPrompts.length;
  const d3 = await router.classify('好，我的美团已经解锁好了', {
    hasActiveTask: true,
    activeTaskSummary: 'task_1: 美团顺德菜 [waiting_user/question]',
    waitingTask: { id: 'task_1', goal: '美团顺德菜', waitingFor: 'question' },
    model: fakeModel as any,
    modelName: 'qwen3.8-flash',
  });
  assert.equal(d3.action, 'resume');
  assert.equal(d3.source, 'fast_rule');
  assert.equal(d3.taskId, 'task_1');
  assert.equal(seenPrompts.length, beforeCalls, 'fast resume must not call LLM');
});

test('waiting_user humanVerification resumes via utterance/resume_task, while inserted weather + Amap tasks stay decoupled', async () => {
  assert.deepEqual(resolveFastPublicLookup('查询明天广州逐小时天气', 'auto'), {
    query: '查询明天广州逐小时天气',
    title: '查询明天广州逐小时天气',
  });
  assert.equal(resolveFastPublicLookup('美团搜索附近顺德菜', 'auto'), undefined);

  let meituanAttempts = 0;
  let amapRan = 0;
  let publicLookupRan = 0;
  let routerCalls = 0;

  const app = await setup({
    web: { port: 0, localAdmin: true },
    weixin: { enabled: false, tokenSource: 'own' },
    approval: { auto: ['mobile_task'] } as any,
    mobile: {
      enabled: true,
      device: '74061835',
      python: 'python3',
      model: 'deepseek-v4.1-flash-1214',
      apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKeyEnv: 'DASHSCOPE_API_KEY',
      maxSteps: 80,
      timeoutSec: 600,
      artifactsDir: join(tmpdir(), 'pa-live-decoupled-test'),
      vision: true,
      run: async (req: any) => {
        if (req.appName === '美团') {
          meituanAttempts += 1;
          if (meituanAttempts === 1) {
            return {
              status: 'waiting_user',
              waitReason: 'human_verification',
              summary: '「美团」触发了「安全验证」，请在手机上完成后回复“好了”。',
              artifactDir: req.artifactsDir,
              steps: 3,
              device: req.device,
              model: req.model,
              submitted: false,
            };
          }
          return {
            status: 'preview_ready',
            summary: '美团顺德菜结果：顺德鱼生馆 4.8 分，人均 98 元。',
            artifactDir: req.artifactsDir,
            steps: 5,
            device: req.device,
            model: req.model,
            submitted: false,
          };
        }
        amapRan += 1;
        return {
          status: 'preview_ready',
          summary: '高德路线：地铁 3 号线 22 分钟 4 元，打车 18 分钟约 26 元。',
          artifactDir: req.artifactsDir,
          steps: 4,
          device: req.device,
          model: req.model,
          submitted: false,
        };
      },
    } as any,
  });

  const origBuiltin = app.ctx.workers.get('builtin')!;
  app.ctx.workers.set('builtin', {
    ...origBuiltin,
    async run(task: any, events: any, tools: any) {
      if (task.kind === 'public_lookup') {
        publicLookupRan += 1;
        return { status: 'done', summary: `广州明天多云 18-24°C（${task.title}）` };
      }
      return origBuiltin.run(task, events, tools);
    },
  });

  const origDecide = app.ctx.router!.decide.bind(app.ctx.router!);
  app.ctx.router!.decide = async (...args) => {
    routerCalls += 1;
    return origDecide(...args);
  };

  const server = await startWeb(app, 0, {
    live: {
      env: {
        DASHSCOPE_API_KEY: 'sk-test-secret',
        DASHSCOPE_WORKSPACE_ID: 'ws-test1234567890',
      },
    },
  });

  try {
    const cfg = (await (await fetch(`${server.url}/api/live/config`)).json()) as any;
    const sid = cfg.activeSessionId as string;

    // 1. Task 1: Meituan Shunde hits captcha -> waiting_user (canResume=true)
    const r1 = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        callId: 'call_mt_1',
        name: 'dispatch_task',
        arguments: { goal: '在美团搜索附近评分4.5以上顺德菜', target: 'mobile' },
      }),
    });
    assert.equal(((await r1.json()) as any).result.appName, '美团');
    await app.control.idle();

    const snap1 = (await (await fetch(`${server.url}/api/live/sessions/${sid}`)).json()) as any;
    const meituanTask = snap1.tasks.find((t: any) => t.goal.includes('美团'));
    assert.ok(meituanTask);
    assert.equal(meituanTask.state, 'waiting_user');
    assert.equal(meituanTask.canResume, true);

    // 2. Task 2: Insert weather query while Meituan is waiting_user -> runs IMMEDIATELY in parallel via public_lookup!
    const r2 = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        callId: 'call_wx_2',
        name: 'dispatch_task',
        arguments: { goal: '查一下明天广州的天气，精确到小时', target: 'auto', allowParallel: true },
      }),
    });
    const d2 = (await r2.json()) as any;
    assert.equal(d2.result.ok, true);
    assert.equal(d2.result.fastKind, 'public_lookup');
    await app.control.idle();
    assert.equal(publicLookupRan, 1, 'weather public_lookup must execute immediately without waiting for phone captcha');

    // 3. Task 3: Insert Amap route while Meituan is waiting_user -> independent queued mobile_task (NOT merged into orchestrate!)
    const r3 = await fetch(`${server.url}/api/live/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        callId: 'call_amap_3',
        name: 'dispatch_task',
        arguments: { goal: '在高德查从当前位置去中山三院地铁和打车对比', target: 'mobile', allowParallel: true },
      }),
    });
    const d3 = (await r3.json()) as any;
    assert.equal(d3.result.ok, true);
    assert.equal(d3.result.appName, '高德地图');
    await app.control.idle();

    const snap2 = (await (await fetch(`${server.url}/api/live/sessions/${sid}`)).json()) as any;
    assert.equal(snap2.tasks.length, 3, 'all 3 tasks must be independent');
    assert.equal(snap2.tasks.filter((t: any) => t.kind === 'orchestrate').length, 0, 'must not snowball into orchestrate');
    const weatherTask = snap2.tasks.find((t: any) => t.kind === 'public_lookup');
    const amapTask = snap2.tasks.find((t: any) => t.goal.includes('高德地图'));
    assert.equal(weatherTask.state, 'done');
    assert.equal(amapTask.state, 'queued');
    assert.equal(amapTask.waitingFor, 'mobile_user_wait');
    assert.equal(routerCalls, 0, 'all 3 independent read-only tasks must bypass slow Router');

    for (const text of ['', '还没好', '验证好了吗？', '没解锁好了']) {
      const denied = await fetch(server.url + '/api/live/tool', {method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({sessionId:sid,name:'resume_task',arguments:{taskId:meituanTask.id,text}})});
      assert.equal((await denied.json() as any).result.ok,false);
    }
    assert.equal(meituanAttempts,1);
    // 4. User speaks spoken completion after unlocking captcha -> /api/live/utterance deterministically resumes Meituan!
    // Once Meituan finishes, queued Amap auto-runs right after!
    const uttRes = await fetch(`${server.url}/api/live/utterance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: sid, text: '好，我的美团已经解锁好了', enableSidecar: true }),
    });
    const utt = (await uttRes.json()) as any;
    assert.equal(utt.decision.action, 'resume');
    assert.equal(utt.decision.source, 'fast_rule');
    assert.equal(utt.executedTool, 'resume_task');
    assert.equal(utt.toolResult.ok, true);
    assert.equal(utt.toolResult.taskId, meituanTask.id);

    await app.control.idle();
    assert.equal(meituanAttempts, 2, 'Meituan must resume and finish');
    assert.equal(amapRan, 1, 'Queued Amap must auto-dequeue and finish after Meituan completes');

    const snap3 = (await (await fetch(`${server.url}/api/live/sessions/${sid}`)).json()) as any;
    assert.equal(snap3.tasks.length, 3, 'resuming must NOT create a 4th duplicate task');
    assert.ok(snap3.tasks.every((t: any) => t.state === 'done'), 'all 3 independent tasks must complete cleanly');
  } finally {
    server.close();
    await app.close();
  }
});

test('sidecar blocks hallucinated resume without waitingTask, holds trailing-connector clauses as draft, and infers implicit mobile target', async () => {
  // 1. Implicit mobile app detection even when user omits explicit app names
  assert.deepEqual(
    resolveFastMobileApp('从现在的位置去中山三院，地铁和打车分别要多久大概多少钱', 'auto'),
    { name: '高德地图', pkg: 'com.autonavi.minimap' },
  );
  assert.deepEqual(
    resolveFastMobileApp('附近评分4.5分以上人均100左右的顺德菜，看招牌菜和两条差评', 'auto'),
    { name: '美团', pkg: 'com.sankuai.meituan' },
  );

  // 2. Sidecar guards: hallucinated resume (no waitingTask) -> draft; trailing "然后" -> draft; implicit route target="auto" -> "mobile"
  const fakeModel = {
    name: 'fake',
    async chat(_model: string, messages: Array<{ role: string; content: string }>) {
      const userJson = JSON.parse(messages[1].content) as Record<string, unknown>;
      const latest = String(userJson.latestUtterance || '');
      if (latest.includes('挑高分')) {
        return JSON.stringify({
          action: 'resume',
          taskId: 'existingDraft',
          goal: '美团找顺德菜挑高分店',
          target: 'auto',
        });
      }
      if (latest.endsWith('然后')) {
        return JSON.stringify({
          action: 'dispatch',
          goal: '美团找顺德菜',
          target: 'auto',
        });
      }
      return JSON.stringify({
        action: 'dispatch',
        goal: '从当前位置去中山三院，对比地铁和打车耗时和费用',
        target: 'auto',
      });
    },
  };

  const sidecar = new LiveSidecarRouter();
  const dResumeBlocked = await sidecar.classify('挑高分一点的那家店', {
    hasActiveTask: false,
    activeTaskSummary: '',
    model: fakeModel as any,
    modelName: 'qwen3.8-flash',
  });
  assert.equal(dResumeBlocked.action, 'draft', 'must block resume when waitingTask is absent');
  assert.equal(dResumeBlocked.target, 'mobile', 'must infer mobile target for dining query');

  const dHeld = await sidecar.classify('帮我在美团找附近顺德菜然后', {
    hasActiveTask: false,
    activeTaskSummary: '',
    model: fakeModel as any,
    modelName: 'qwen3.8-flash',
  });
  assert.equal(dHeld.action, 'draft', 'trailing connector must hold as draft instead of prematurely dispatching');

  const dImplicitRoute = await sidecar.classify('从现在位置去中山三院地铁和打车哪个方便', {
    hasActiveTask: false,
    activeTaskSummary: '',
    model: fakeModel as any,
    modelName: 'qwen3.8-flash',
  });
  assert.equal(dImplicitRoute.action, 'dispatch');
  assert.equal(dImplicitRoute.target, 'mobile', 'implicit route query must upgrade target to mobile');

  // 3. Stale sessionId from pre-restart tab falls back cleanly to active session & exposes bootId
  const { app, server } = await startLiveTestServer();
  try {
    const cfg = (await (await fetch(`${server.url}/api/live/config`)).json()) as any;
    assert.match(cfg.bootId, /^boot_/);
    const activeSid = cfg.activeSessionId as string;

    const uttRes = await fetch(`${server.url}/api/live/utterance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: '00000000-0000-0000-0000-000000000000', turnId: 'trn_stale001', text: '嗯嗯好的', enableSidecar: true }),
    });
    assert.equal(uttRes.status, 200);
    const trace = (await (await fetch(`${server.url}/api/live/trace/trn_stale001`)).json()) as any;
    assert.equal(trace.session.id, activeSid, 'stale sessionId must fall back to current active session');
  } finally {
    server.close();
    await app.close();
  }
});

test('live lookup asks for a choice without holding mobile and answers status locally', async () => {
  const calls:string[]=[];
  const root=mkdtempSync(join(tmpdir(),'lookup-109-'));
  const app=await setup({
    web:{port:0,localAdmin:true},weixin:{enabled:false,tokenSource:'own'},
    approval:{auto:['mobile_task']} as any,
    mobile:{enabled:true,device:'test-phone',python:'python3',model:'fake',apiBase:'https://invalid.example',
      apiKeyEnv:'MOCK',maxSteps:80,timeoutSec:600,artifactsDir:root,vision:true,
      run:async (req:any)=>{
        calls.push(req.goal);
        const base={artifactDir:root,submitted:false,steps:3,device:req.device,model:req.model};
        if(req.appName==='高德地图') return {...base,status:'incomplete',summary:'路线未齐，缺少车费'};
        if(req.goal.includes('用户补充的筛选条件')) return {...base,status:'preview_ready',summary:'已按补充条件核对。'};
        return {...base,status:'waiting_user',waitReason:'call_user',partialResult:'已有候选甲店。',summary:'请指定要查哪一家。'};
      }} as any,
  });
  app.ctx.router!.decide=async()=>{throw new Error('unexpected slow router');};
  const server=await startWeb(app,0);
  try {
    const base=server.url+'/api/live/';
    const get=async(path:string)=>await (await fetch(base+path)).json() as any;
    const sid=(await get('config')).activeSessionId;
    const tasks=async()=> (await get('sessions/'+sid)).tasks as any[];
    const post=async(path:string,data:any)=> (await (await fetch(base+path,{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({sessionId:sid,...data})})).json()) as any;
    const tool=async(name:string,args:any)=>(await post('tool',{name,arguments:args})).result;
    const dispatch=async(goal:string)=>tool('dispatch_task',{goal,target:'auto',allowParallel:true});
    await dispatch('在美团看看附近三家餐厅的招牌菜');
    await app.control.idle();
    const first=(await tasks())[0];
    assert.equal(first.state,'waiting_user');
    assert.equal(first.needsChoice,true);
    assert.match(first.progress,/候选甲店/);
    assert.equal((await tool('resume_task',{taskId:first.id,text:'好了'})).ok,false);
    await dispatch('高德地图去广州南站地铁和打车分别多少钱');
    await app.control.idle();
    const route=(await tasks()).find(t=>t.goal.includes('高德'));
    assert.equal(route.state,'failed');
    const a=await dispatch('前面的那个美团的任务看起来好像有最初的结果，然后fail掉了');
    assert.equal(a.statusOnly,true);
    assert.equal(a.taskId,first.id);
    const b=await dispatch('看起来广州南站的那个任务还在跑，对吗');
    assert.equal(b.taskId,route.id);
    assert.match(b.note,/缺少车费/);
    assert.equal((await dispatch('你可以帮我')).ok,false);
    assert.equal((await tool('recall_context',{query:'看一下他的fail的原因啥吗'})).taskId,route.id);
    assert.equal((await tasks()).length,2);
    const resume=await dispatch('我选甲店');
    assert.equal(resume.lookupReply,true);
    await app.control.idle();
    assert.equal(calls.length,3);
    assert.match(calls[2],/已有候选甲店.*\n用户补充的筛选条件：我选甲店/);
    assert.equal((await tasks()).find(t=>t.id===first.id).state,'done');
    await dispatch('淘宝查一下办公鼠标榜');
    await app.control.idle();
    const tb=(await tasks()).find(t=>t.goal.includes('淘宝'));
    assert.equal(tb.needsChoice,true);
    const accepted=await tool('resume_task',{taskId:tb.id,text:'仅看已有结果'});
    assert.equal(accepted.ok,true);
    await app.control.idle();
    assert.equal(calls.length,4);
    assert.match((await tasks()).find(t=>t.id===tb.id).result,/仅返回部分结果/);
    assert.equal((await tasks()).length,3);
  } finally {server.close();await app.close();rmSync(root,{recursive:true,force:true});}
});

test('status fragments and choice answers bypass the sidecar LLM even after completion',async()=>{
  const sidecar=new LiveSidecarRouter();
  const opts={hasActiveTask:false,activeTaskSummary:''};
  for(const q of ['美团的任务好像fail掉了','看一下他的fail的原因啥吗','那个任务还在跑，对吗','高德任务进度怎么样']){
    assert.equal((await sidecar.classify(q,opts)).action,'status',q);
  }
  const choice=await sidecar.classify('仅看已有结果',{...opts,waitingTask:{id:'task_demo',goal:'查店',needsChoice:true}});
  assert.equal(choice.action,'resume');
  assert.equal(choice.taskId,'task_demo');
  assert.notEqual((await sidecar.classify('在美团帮我查一下附近可排队的粤菜店',opts)).action,'status');
});

test('lookup shows adjacent evidence frames and ignores untrusted frame paths',()=>{
  const root=mkdtempSync(join(tmpdir(),'lookup-frames-'));
  const id='2026-12-20T10-00-00-000Z-aabbccdd';
  const dir=join(root,id);
  try {
    mkdirSync(dir);
    const files=['001-before-click.png','002-before-click.png','003-before-click.png','004-before-click.png'];
    for(const [idx,file] of files.entries()) writeFileSync(join(dir,file),fakePngBytes(40000-idx*500));
    writeFileSync(join(dir,'result.json'),JSON.stringify({evidenceFrames:[files[1],files[2],'../bad.png']}));
    assert.deepEqual(selectRunEvidence(root,id).map(f=>f.file),files.slice(1));
    writeFileSync(join(dir,'private-evidence'),'');
    assert.deepEqual(selectRunEvidence(root,id),[]);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('bailian-webrtc rejects Token Plan sk-sp- keys and accepts explicit PA_REALTIME_API_KEY override', async () => {
  let upstreamCalled = 0;
  const { app: app1, server: server1 } = await startLiveTestServer({
    env: {
      DASHSCOPE_API_KEY: 'sk-sp-test-token-plan-dummy',
      DASHSCOPE_WORKSPACE_ID: 'ws-test1234567890',
    },
    fetchImpl: async () => {
      upstreamCalled++;
      return new Response('', { status: 200 });
    },
  });
  try {
    const cfg = await (await fetch(`${server1.url}/api/live/config`)).json() as any;
    const bailian = cfg.providers.find((p: any) => p.id === 'bailian-webrtc');
    assert.equal(bailian.ready, false);
    assert.match(bailian.missingHint, /Token Plan.*PA_REALTIME_API_KEY/);

    const sdpRes = await fetch(`${server1.url}/api/live/sdp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'bailian-webrtc', model: 'qwen3.8-omni-flash-realtime', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' }),
    });
    assert.equal(sdpRes.status, 503);
    const body = await sdpRes.json() as any;
    assert.match(body.error, /Token Plan.*PA_REALTIME_API_KEY/);
    assert.equal(upstreamCalled, 0, 'must reject sk-sp- before calling upstream WebRTC');
  } finally { server1.close(); await app1.close(); }

  const { app: app2, server: server2 } = await startLiveTestServer({
    env: {
      DASHSCOPE_API_KEY: 'sk-sp-test-token-plan-dummy',
      PA_REALTIME_API_KEY: 'sk-ws-test-realtime-dummy',
      PA_REALTIME_WORKSPACE_ID: 'ws-test1234567890',
    },
  });
  try {
    const cfg = await (await fetch(`${server2.url}/api/live/config`)).json() as any;
    const bailian = cfg.providers.find((p: any) => p.id === 'bailian-webrtc');
    assert.equal(bailian.ready, true);
    assert.equal(bailian.keySource, 'PA_REALTIME_API_KEY');
    assert.equal(bailian.missingHint, null);
  } finally { server2.close(); await app2.close(); }

  const { app: app3, server: server3 } = await startLiveTestServer({
    env: {
      PA_REALTIME_API_KEY: 'sk-sp-explicit-dummy',
      PA_REALTIME_WORKSPACE_ID: 'ws-test1234567890',
    },
  });
  try {
    const cfg = await (await fetch(`${server3.url}/api/live/config`)).json() as any;
    const bailian = cfg.providers.find((p: any) => p.id === 'bailian-webrtc');
    assert.equal(bailian.ready, false);
    assert.match(bailian.missingHint, /PA_REALTIME_API_KEY.*Token Plan/);
  } finally { server3.close(); await app3.close(); }
});
