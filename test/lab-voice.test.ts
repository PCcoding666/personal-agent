import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setup } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { OpenAICompatibleModel } from '../src/plugins/models/index.ts';
import { cleanSpokenText, polishTranscript } from '../src/web/lab-voice-polish.ts';

type VoiceHelpers = {
  formatVoiceDuration(ms: number): string;
  pickRecorderMime(isTypeSupported: (mime: string) => boolean): string;
  needsWavTranscode(mimeType: string): boolean;
  cleanSpokenTextLocal(raw: string): string;
  mergeTranscript(existing: string, transcript: string, start?: number, end?: number): {
    value: string;
    cursor: number;
    rangeStart: number;
    rangeEnd: number;
  };
  encodeMonoWav(samples: Float32Array, sampleRate?: number): ArrayBuffer;
};

const voiceHelpers = await import(new URL('../src/web/lab-voice.js', import.meta.url).href) as VoiceHelpers;

test('Typeless 二遍润色：规则清理去口水词与口吃重复，保留单字重叠与核心意图', () => {
  assert.equal(cleanSpokenText('诶，你帮我那个打开我的微信'), '你帮我打开我的微信');
  assert.equal(cleanSpokenText('呃，那个，帮我帮我查一下，嗯，附近的粤菜'), '帮我查一下，附近的粤菜');
  assert.equal(cleanSpokenText('看看试试刚刚好'), '看看试试刚刚好');
  assert.equal(cleanSpokenText('嗯嗯呃那个'), '');
  assert.equal(voiceHelpers.cleanSpokenTextLocal('诶，帮我那个打开微信'), '帮我打开微信');
});

test('Typeless 二遍润色：LLM 纠错改口生效、防越权回答、含私密信息不外发 LLM', async () => {
  const calls: { model: string; prompt: string }[] = [];
  const fakeModel = {
    name: 'dashscope',
    async chat(model: string, messages: { role: string; content: string }[]) {
      calls.push({ model, prompt: messages[1]?.content ?? '' });
      if (messages[1]?.content.includes('越权测试')) {
        return JSON.stringify({ text: '好的，我这就帮你查询明天深圳的天气预报并整理详细清单发给你看！' });
      }
      return JSON.stringify({ text: '帮我查后天去杭州的机票。' });
    },
  };

  const r1 = await polishTranscript('诶，你帮我那个查明天，不对，后天去杭州的机票', {
    model: fakeModel,
    modelName: 'qwen-flash',
    fallbackModelName: 'qwen-plus',
  });
  assert.equal(r1.text, '帮我查后天去杭州的机票。');
  assert.equal(r1.rawText, '诶，你帮我那个查明天，不对，后天去杭州的机票');
  assert.equal(r1.polished, true);
  assert.equal(r1.polishEngine, 'llm');
  assert.equal(calls[0]?.model, 'qwen-flash');

  // 防止模型越权回答：输出显著变长或像助手答复时回退规则清理。
  const r2 = await polishTranscript('呃，越权测试', { model: fakeModel, modelName: 'qwen-flash' });
  assert.equal(r2.polishEngine, 'rules');
  assert.equal(r2.text, '越权测试');

  // 含手机号等私密身份信息时不得调用外发 LLM，只走本地规则清理。
  const beforeCalls = calls.length;
  const r3 = await polishTranscript('呃，手机号 13900001234', { model: fakeModel, modelName: 'qwen-flash' });
  assert.equal(calls.length, beforeCalls);
  assert.equal(r3.polishEngine, 'rules');
  assert.equal(r3.text, '手机号 13900001234');
});

test('前端语音辅助函数：时长格式化、光标合并、MIME 选择与 16-bit WAV 编码', () => {
  assert.equal(voiceHelpers.formatVoiceDuration(0), '0:00');
  assert.equal(voiceHelpers.formatVoiceDuration(65_400), '1:05');

  assert.equal(voiceHelpers.pickRecorderMime(m => m === 'audio/ogg;codecs=opus'), 'audio/ogg;codecs=opus');
  assert.equal(voiceHelpers.pickRecorderMime(() => false), '');
  assert.equal(voiceHelpers.needsWavTranscode('audio/webm;codecs=opus'), false);
  assert.equal(voiceHelpers.needsWavTranscode('audio/mp4'), true);
  assert.equal(voiceHelpers.needsWavTranscode(''), true);

  assert.deepEqual(voiceHelpers.mergeTranscript('', '帮我查附近粤菜', 0, 0), {
    value: '帮我查附近粤菜', cursor: 7, rangeStart: 0, rangeEnd: 7,
  });
  assert.deepEqual(voiceHelpers.mergeTranscript('帮我查', '附近粤菜', 3, 3), {
    value: '帮我查附近粤菜', cursor: 7, rangeStart: 3, rangeEnd: 7,
  });
  assert.deepEqual(voiceHelpers.mergeTranscript('open', 'wechat', 4, 4), {
    value: 'open wechat', cursor: 11, rangeStart: 5, rangeEnd: 11,
  });

  const wav = new Uint8Array(voiceHelpers.encodeMonoWav(new Float32Array([0, 0.5, -0.5, 1]), 16000));
  assert.equal(wav.byteLength, 44 + 8);
  assert.equal(Buffer.from(wav.subarray(0, 4)).toString('ascii'), 'RIFF');
  assert.equal(Buffer.from(wav.subarray(8, 12)).toString('ascii'), 'WAVE');
  assert.equal(Buffer.from(wav.subarray(36, 40)).toString('ascii'), 'data');
});

test('OpenAICompatibleModel.transcribe 按 qwen3-asr-flash OpenAI 兼容协议提交 Base64 Data URI 并脱敏错误', async t => {
  const seen: { url?: string; auth?: string; body?: any } = {};
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seen.url = req.url;
      seen.auth = req.headers.authorization;
      seen.body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (seen.body.model === 'fail-key-leak') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'Internal', message: 'bad key test-secret-token-xyz' } }));
        return;
      }
      if (req.url === '/api/v1/services/aigc/multimodal-generation/generation') {
        if (seen.body.input?.messages?.[0]?.content?.[0]?.input_audio?.data?.includes('c2lsZW50')) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ output: { text: '  Token Plan 识别结果  ' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '  帮我订明天机票  ' } }] }));
    });
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const port = (upstream.address() as { port: number }).port;

  const model = new OpenAICompatibleModel('dashscope', `http://127.0.0.1:${port}/compatible-mode/v1`, 'test-secret-token-xyz');
  const audio = Buffer.from('fake-webm-audio');
  const text = await model.transcribe(audio, 'audio/webm;codecs=opus');
  assert.equal(text, '帮我订明天机票');
  assert.equal(seen.url, '/compatible-mode/v1/chat/completions');
  assert.equal(seen.auth, 'Bearer test-secret-token-xyz');
  assert.equal(seen.body.model, 'qwen3-asr-flash');
  assert.equal(seen.body.stream, false);
  assert.equal(seen.body.asr_options?.enable_itn, true);
  assert.equal(
    seen.body.messages?.[0]?.content?.[0]?.input_audio?.data,
    `data:audio/webm;base64,${audio.toString('base64')}`,
  );

  // qwen-audio-3.0-asr-flash 走 DashScope 原生 multimodal-generation 协议（Token Plan 使用该路径）
  const nativeText = await model.transcribe(audio, 'audio/webm;codecs=opus', { model: 'qwen-audio-3.0-asr-flash' });
  assert.equal(nativeText, 'Token Plan 识别结果');
  assert.equal(seen.url, '/api/v1/services/aigc/multimodal-generation/generation');
  assert.equal(seen.body.model, 'qwen-audio-3.0-asr-flash');
  assert.equal(seen.body.parameters?.format, 'webm');
  assert.equal(await model.transcribe(Buffer.from('silent'), 'audio/wav', { model: 'qwen-audio-3.0-asr-flash' }), '');

  await assert.rejects(
    () => model.transcribe(audio, 'audio/wav', { model: 'fail-key-leak' }),
    (err: Error) => {
      assert.doesNotMatch(err.message, /test-secret-token-xyz/);
      assert.match(err.message, /HTTP 500/);
      return true;
    },
  );
});

test('/api/lab/transcribe 与 /api/lab/polish 校验格式、大小、访客权限并返回二遍润色结果', async (t: TestContext) => {
  const app = await setup();
  app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
  const received: { size: number; mime: string }[] = [];
  const server = await startWeb(app, 0, {
    deviceBusy: () => false,
    captureScreen: async () => { throw new Error('No test device'); },
    transcribe: async (audio, mime) => {
      received.push({ size: audio.length, mime });
      return '诶，你帮我那个查一下，呃，明天的，不对，后天的天气';
    },
    polish: async () => '帮我查一下后天的天气。',
  });
  t.after(async () => { server.close(); await app.control.idle(); await app.close(); });

  const sessionRes = await fetch(server.url + '/api/lab/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  const sessionId = (await sessionRes.json() as { id: string }).id;
  const snap = await (await fetch(`${server.url}/api/lab/sessions/${sessionId}`)).json() as any;
  assert.equal(snap.capabilities.voiceAsr, true);

  // 正常识别 + 二遍润色
  const ok = await fetch(server.url + '/api/lab/transcribe', {
    method: 'POST',
    headers: { 'content-type': 'audio/webm;codecs=opus' },
    body: Buffer.from([1, 2, 3, 4]),
  });
  assert.equal(ok.status, 200);
  const body = await ok.json() as any;
  assert.equal(body.engine, 'dashscope');
  assert.equal(body.rawText, '诶，你帮我那个查一下，呃，明天的，不对，后天的天气');
  assert.equal(body.text, '帮我查一下后天的天气。');
  assert.equal(body.polished, true);
  assert.deepEqual(received, [{ size: 4, mime: 'audio/webm' }]);

  // 浏览器兜底二遍润色接口
  const polished = await fetch(server.url + '/api/lab/polish', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '呃，那个，帮我打开微信' }),
  });
  assert.equal(polished.status, 200);
  assert.equal((await polished.json() as any).text, '帮我查一下后天的天气。');

  // 非法方法 / 非法 MIME / 空音频 / 超大音频 / 跨源请求
  assert.equal((await fetch(server.url + '/api/lab/transcribe')).status, 405);
  assert.equal((await fetch(server.url + '/api/lab/transcribe', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).status, 400);
  assert.equal((await fetch(server.url + '/api/lab/transcribe', {
    method: 'POST', headers: { 'content-type': 'audio/wav' }, body: Buffer.alloc(0),
  })).status, 400);
  assert.equal((await fetch(server.url + '/api/lab/transcribe', {
    method: 'POST', headers: { 'content-type': 'audio/wav' }, body: Buffer.alloc(1_800_001),
  })).status, 413);
  assert.equal((await fetch(server.url + '/api/lab/transcribe', {
    method: 'POST', headers: { 'content-type': 'audio/wav', origin: 'https://evil.example' }, body: Buffer.from([1]),
  })).status, 403);

  // 未配置 ASR 时返回 503 并提示浏览器兜底
  const noAsrApp = await setup();
  noAsrApp.config.mobile.artifactsDir = join(noAsrApp.fx.root, 'mobile', 'runs');
  const noAsrServer = await startWeb(noAsrApp, 0, {
    deviceBusy: () => false,
    captureScreen: async () => { throw new Error('No test device'); },
  });
  t.after(async () => { noAsrServer.close(); await noAsrApp.control.idle(); await noAsrApp.close(); });
  const noAsrSess = (await (await fetch(noAsrServer.url + '/api/lab/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).json() as { id: string }).id;
  const noAsrSnap = await (await fetch(`${noAsrServer.url}/api/lab/sessions/${noAsrSess}`)).json() as any;
  assert.equal(noAsrSnap.capabilities.voiceAsr, false);
  const fallbackRes = await fetch(noAsrServer.url + '/api/lab/transcribe', {
    method: 'POST', headers: { 'content-type': 'audio/webm' }, body: Buffer.from([1, 2]),
  });
  assert.equal(fallbackRes.status, 503);
  assert.equal((await fallbackRes.json() as any).fallback, 'browser');

  // 访客权限边界：无任务权限的访客禁止语音转写/润色；有任务权限的访客可用且上游错误不泄露内部细节。
  const callRemote = async (path: string, opts: { cookie?: string; contentType?: string; body?: Uint8Array<ArrayBuffer> | string; origin?: string } = {}) => {
    const r = await fetch(server.url + path, {
      method: 'POST',
      headers: {
        'x-forwarded-for': '203.0.113.9',
        'x-forwarded-proto': 'https',
        ...(opts.contentType ? { 'content-type': opts.contentType } : {}),
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
        ...(opts.origin ? { origin: opts.origin } : {}),
      },
      body: opts.body,
    });
    return { status: r.status, body: await r.json() as any };
  };
  const loginGuest = async (label: string, perms: { task?: boolean }) => {
    const inv = app.control.access.createInvite({ label, perms });
    const r = await fetch(server.url + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ code: inv.code }),
    });
    assert.equal(r.status, 200);
    return r.headers.get('set-cookie')!.split(';')[0];
  };
  const readonlyCookie = await loginGuest('只读访客', { task: false });
  const taskCookie = await loginGuest('可发任务访客', { task: true });
  assert.equal((await callRemote('/api/lab/transcribe', { cookie: readonlyCookie, contentType: 'audio/webm', body: new Uint8Array([1]) })).status, 403);
  assert.equal((await callRemote('/api/lab/polish', { cookie: readonlyCookie, contentType: 'application/json', body: JSON.stringify({ text: '测试' }) })).status, 403);
  const guestOk = await callRemote('/api/lab/transcribe', { cookie: taskCookie, contentType: 'audio/webm', body: new Uint8Array([1, 2]) });
  assert.equal(guestOk.status, 200);
  assert.equal(guestOk.body.text, '帮我查一下后天的天气。');

  // 静态资源 /lab/voice.js 可正常提供
  const voiceAsset = await fetch(server.url + '/lab/voice.js');
  assert.equal(voiceAsset.status, 200);
  assert.match(voiceAsset.headers.get('content-type') ?? '', /^text\/javascript/);
  await voiceAsset.arrayBuffer();
});
