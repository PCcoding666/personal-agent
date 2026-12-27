import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { setup, dm } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { resolvePhoneBackend } from '../src/plugins/workers/phone.ts';
import {
  Pcm16Framer,
  PORTAL_AUDIO_FRAME_BYTES,
  PortalCallError,
  PortalCallHttpClient,
  PortalCallWsClient,
  resamplePcm16Mono,
} from '../src/plugins/workers/portal-call.ts';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildServerWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

interface MockPortalCallServer {
  baseUrl: string;
  token: string;
  state: {
    defaultDialer: boolean;
    shellRunning: boolean;
    callAudioReady: boolean;
    activeCall: { callId: string; state: string; to: string; silent: boolean } | null;
    failNextPlaceWithStatus?: number;
    failNextPlaceWithCode?: string;
    dropNextPlaceSocket?: boolean;
  };
  recordedPlaces: Array<{ to: string; silent: boolean }>;
  recordedDtmf: string[];
  recordedClears: number;
  receivedUplinkPcm: Buffer[];
  wsConnections: number;
  sendDownlinkPcm(pcm: Buffer): void;
  forceDisconnectWs(): void;
  close(): Promise<void>;
}

async function startMockPortalCallServer(token = 'portal-test-token-pa5'): Promise<MockPortalCallServer> {
  const state: MockPortalCallServer['state'] = {
    defaultDialer: true,
    shellRunning: true,
    callAudioReady: true,
    activeCall: null,
  };
  const recordedPlaces: Array<{ to: string; silent: boolean }> = [];
  const recordedDtmf: string[] = [];
  const receivedUplinkPcm: Buffer[] = [];
  let recordedClears = 0;
  let callCounter = 0;
  let wsConnections = 0;
  const activeWsSockets = new Set<Duplex>();

  const checkAuth = (req: http.IncomingMessage): boolean => {
    const raw = req.headers.authorization;
    return typeof raw === 'string' && raw === `Bearer ${token}`;
  };

  const sendJson = (res: http.ServerResponse, status: number, body: Record<string, unknown>) => {
    const raw = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) });
    res.end(raw);
  };

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (!checkAuth(req)) {
      sendJson(res, 401, { status: 'error', error: 'Unauthorized' });
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, any>) : {};

      if (req.method === 'GET' && path === '/pa/call/status') {
        sendJson(res, 200, {
          status: 'success',
          result: {
            defaultDialer: state.defaultDialer,
            shellRunning: state.shellRunning,
            callAudioReady: state.callAudioReady,
            activeCall: state.activeCall,
          },
        });
        return;
      }

      if (req.method === 'POST' && path === '/pa/call/place') {
        if (state.dropNextPlaceSocket) {
          state.dropNextPlaceSocket = false;
          req.socket.destroy();
          return;
        }
        if (state.failNextPlaceWithStatus) {
          const st = state.failNextPlaceWithStatus;
          const code = state.failNextPlaceWithCode ?? 'call_failed';
          state.failNextPlaceWithStatus = undefined;
          state.failNextPlaceWithCode = undefined;
          sendJson(res, st, { status: 'error', error: code, message: code });
          return;
        }
        if (!state.defaultDialer) {
          sendJson(res, 409, { status: 'error', error: 'default_dialer_required', message: 'ROLE_DIALER required' });
          return;
        }
        const callId = `call-${++callCounter}`;
        const silent = body.silent !== false;
        recordedPlaces.push({ to: String(body.to), silent });
        state.activeCall = { callId, state: 'dialing', to: String(body.to), silent };
        sendJson(res, 200, { status: 'success', result: state.activeCall });
        return;
      }

      if (req.method === 'POST' && path === '/pa/call/hangup') {
        if (!state.defaultDialer) {
          sendJson(res, 409, { status: 'error', error: 'default_dialer_required', message: 'ROLE_DIALER required' });
          return;
        }
        const prev = state.activeCall;
        state.activeCall = null;
        sendJson(res, 200, {
          status: 'success',
          result: { callId: prev?.callId ?? 'call-0', state: 'ended', to: prev?.to ?? '', silent: prev?.silent ?? true },
        });
        return;
      }

      sendJson(res, 404, { status: 'error', error: 'unknown_endpoint' });
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/pa/call/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!checkAuth(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || !key.trim()) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(key.trim() + WS_MAGIC).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    wsConnections++;
    activeWsSockets.add(socket);

    const sendEvent = (obj: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(buildServerWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    };

    sendEvent({
      type: 'hello',
      version: '0.7.28-pa5',
      capabilities: ['core', 'virtual_display', 'call_audio'],
      defaultDialer: state.defaultDialer,
      shellUid: 2000,
    });

    let buf = head.length ? Buffer.from(head) : Buffer.alloc(0);
    const parse = () => {
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const maskLen = masked ? 4 : 0;
        const need = off + maskLen + len;
        if (buf.length < need) return;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        const payload = Buffer.from(buf.subarray(off + maskLen, need));
        buf = buf.subarray(need);
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }

        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x2) {
          receivedUplinkPcm.push(payload);
          continue;
        }
        if (opcode === 0x1) {
          const msg = JSON.parse(payload.toString('utf8')) as Record<string, any>;
          if (msg.type === 'ping') {
            sendEvent({ type: 'pong', ts: msg.ts });
          } else if (msg.type === 'call.place') {
            if (!state.defaultDialer) {
              sendEvent({ type: 'error', code: 'default_dialer_required', message: 'ROLE_DIALER required' });
              continue;
            }
            const callId = `call-${++callCounter}`;
            const silent = msg.silent !== false;
            recordedPlaces.push({ to: String(msg.to), silent });
            state.activeCall = { callId, state: 'dialing', to: String(msg.to), silent };
            sendEvent({ type: 'call.state', ...state.activeCall });
            state.activeCall = { ...state.activeCall, state: 'active' };
            sendEvent({ type: 'call.state', ...state.activeCall });
          } else if (msg.type === 'call.dtmf') {
            recordedDtmf.push(String(msg.digits));
          } else if (msg.type === 'audio.clear') {
            recordedClears++;
            sendEvent({ type: 'audio.cleared', count: recordedClears });
          } else if (msg.type === 'call.hangup') {
            const ended = state.activeCall
              ? { ...state.activeCall, state: 'ended' }
              : { callId: 'call-0', state: 'ended', to: '', silent: true };
            state.activeCall = null;
            sendEvent({ type: 'call.state', ...ended });
          }
        }
      }
    };

    socket.on('data', (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      parse();
    });
    socket.on('close', () => activeWsSockets.delete(socket));
    if (buf.length) parse();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    token,
    state,
    recordedPlaces,
    recordedDtmf,
    get recordedClears() { return recordedClears; },
    receivedUplinkPcm,
    get wsConnections() { return wsConnections; },
    sendDownlinkPcm(pcm: Buffer) {
      const frame = buildServerWsFrame(0x2, pcm);
      for (const s of activeWsSockets) {
        if (!s.destroyed) s.write(frame);
      }
    },
    forceDisconnectWs() {
      for (const s of activeWsSockets) s.destroy();
      activeWsSockets.clear();
    },
    close() {
      for (const s of activeWsSockets) s.destroy();
      activeWsSockets.clear();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('portal-call：与 ai-caller/voice-bot 共存解析 + 即使 approval.auto=true 仍强制人工审批 + 完整拨号与轮询', async () => {
  assert.equal(resolvePhoneBackend({}), 'voice-bot');
  assert.equal(resolvePhoneBackend({ deviceType: 'iphone' }), 'ai-caller');
  assert.equal(resolvePhoneBackend({ deviceType: 'android', portalUrl: 'http://127.0.0.1:8080' }), 'portal-call');
  assert.equal(resolvePhoneBackend({ backend: 'ai-caller', deviceType: 'android', portalUrl: 'http://127.0.0.1:8080' }), 'ai-caller');

  const mock = await startMockPortalCallServer();
  // 注入失效 HTTP_PROXY，验证直连彻底绕过本机 Clash/代理
  const prevProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = 'http://127.0.0.1:1';
  try {
    const phoneOpts = {
      baseUrl: 'http://127.0.0.1:8765',
      backend: 'portal-call' as const,
      portalUrl: mock.baseUrl,
      portalToken: mock.token,
      pollSec: 10,
      maxMinutes: 10,
    };
    const app = await setup({ approval: { auto: true }, phone: phoneOpts }, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);

    await app.control.ingest(dm('帮我给测试粤菜馆打电话问今晚六点两位有没有位子，电话 020-1234-5678'));
    await app.control.idle();
    const task = app.store.activeTasks('me')[0];
    assert.equal(task.kind, 'phone_call');
    assert.equal(task.state, 'waiting_user');
    const card = app.last()!;
    assert.equal(card.type, 'approval_card');
    assert.equal(mock.recordedPlaces.length, 0);

    // 批准后发起 Portal 静默拨号
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'pc1' });
    await app.control.idle();
    assert.equal(mock.recordedPlaces.length, 1);
    assert.deepEqual(mock.recordedPlaces[0], { to: '02012345678', silent: true });
    assert.match(app.channel.sent.map((s) => s.msg.text).join('\n'), /Portal 单 APK/);
    assert.equal(app.store.getTask(task.id)!.state, 'waiting_event');

    // 通话进行中：唤醒轮询且绝不重拨
    mock.state.activeCall = { ...mock.state.activeCall!, state: 'active' };
    app.advance(1);
    app.control.wakeDue();
    await app.control.idle();
    assert.equal(app.store.getTask(task.id)!.state, 'waiting_event');
    assert.equal(mock.recordedPlaces.length, 1);

    // 通话结束：回报完成
    mock.state.activeCall = null;
    app.advance(1);
    app.control.wakeDue();
    await app.control.idle();
    assert.equal(app.store.getTask(task.id)!.state, 'done');
    assert.match(app.last()!.text, /Portal 通话已结束/);
    await app.close();
  } finally {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
    await mock.close();
  }
});

test('portal-call：401 鉴权失败、409 未设默认电话应用、409 占线重试与网络中断 unknown 防重拨', async () => {
  const mock = await startMockPortalCallServer('valid-token');
  try {
    // 1) 401 鉴权失败（HTTP 客户端 + 任务预检清晰失败，不进 unknown）
    const badClient = new PortalCallHttpClient({ baseUrl: mock.baseUrl, token: 'wrong-token' });
    await assert.rejects(() => badClient.getStatus(), (err: unknown) =>
      err instanceof PortalCallError && err.statusCode === 401 && err.code === 'unauthorized');

    // 2) 409 default_dialer_required（未开默认拨号器：预检直接清晰拒绝，不产生 unknown）
    mock.state.defaultDialer = false;
    const phoneOpts1 = {
      baseUrl: mock.baseUrl,
      backend: 'portal-call' as const,
      portalToken: mock.token,
      pollSec: 5,
      maxMinutes: 5,
    };
    const app1 = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts1 }),
    ]);
    await app1.control.ingest(dm('给广州酒家打电话问今晚六点两位有位吗，电话 020-8888-8888'));
    await app1.control.idle();
    const card1 = app1.last()!;
    const task1 = app1.store.activeTasks('me')[0];
    await app1.control.command('me', { type: 'approval', approvalId: card1.approvalId!, approve: true, cmdId: 'pc2' });
    await app1.control.idle();
    assert.equal(app1.store.getTask(task1.id)!.state, 'failed');
    assert.notEqual(app1.store.getTask(task1.id)!.outcome, 'unknown');
    assert.match(app1.last()!.text, /默认电话应用/);
    assert.equal(mock.recordedPlaces.length, 0);
    await app1.close();

    // 3) 409 call_already_active → waiting_event 稍后重试；网络断连 → outcome=unknown 绝不重拨
    mock.state.defaultDialer = true;
    mock.state.failNextPlaceWithStatus = 409;
    mock.state.failNextPlaceWithCode = 'call_already_active';
    const app2 = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts1 }),
    ]);
    await app2.control.ingest(dm('给广州酒家打电话问今晚六点两位有位吗，电话 020-8888-8888'));
    await app2.control.idle();
    const card2 = app2.last()!;
    const task2 = app2.store.activeTasks('me')[0];
    await app2.control.command('me', { type: 'approval', approvalId: card2.approvalId!, approve: true, cmdId: 'pc3' });
    await app2.control.idle();
    assert.equal(app2.store.getTask(task2.id)!.state, 'waiting_event');

    // 下次唤醒时模拟拔网线 -> outcome=unknown 且不重拨
    mock.state.dropNextPlaceSocket = true;
    app2.advance(1);
    app2.control.wakeDue();
    await app2.control.idle();
    assert.equal(app2.store.getTask(task2.id)!.outcome, 'unknown');
    assert.match(app2.last()!.text, /不会再次拨打/);
    await app2.close();
  } finally {
    await mock.close();
  }
});

test('portal-call WebSocket：401 鉴权、双向 16 kHz/24 kHz PCM 帧收发、audio.clear 打断与断线重连清理', async () => {
  const mock = await startMockPortalCallServer('ws-secret-token');
  try {
    // 1) WS 401 鉴权拦截
    const badWs = new PortalCallWsClient({ baseUrl: mock.baseUrl, token: 'wrong-token' });
    await assert.rejects(() => badWs.connect(), (err: unknown) =>
      err instanceof PortalCallError && err.statusCode === 401 && err.code === 'unauthorized');

    // 2) WS 正常连接（模拟 24 kHz 实时语音模型侧自动双向重采样至 Portal 16 kHz / 640B 帧）
    const ws = new PortalCallWsClient({
      baseUrl: mock.baseUrl,
      token: mock.token,
      modelSampleRate: 24_000,
    });
    const events: Array<{ type: string; [key: string]: unknown }> = [];
    const downlinkChunks: Buffer[] = [];
    let closeCount = 0;

    ws.onEvent((ev) => events.push(ev));
    ws.onDownlinkPcm((pcm) => downlinkChunks.push(pcm));
    ws.onClose(() => { closeCount++; });

    await ws.connect();
    assert.equal(ws.isConnected, true);

    const waitFor = async (pred: () => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('waitFor timeout');
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    await waitFor(() => events.some((e) => e.type === 'hello'));
    assert.equal(events[0].shellUid, 2000);

    // 外呼 → dialing → active
    ws.place('10086', true);
    await waitFor(() => events.some((e) => e.type === 'call.state' && e.state === 'active'));

    // 发送 40 ms @ 24 kHz 上行语音（960 样本 = 1920 字节）→ 自动重采样并切分为 2 帧标准 640 字节 16 kHz PCM
    const uplink24k = Buffer.alloc(1920);
    for (let i = 0; i < 960; i++) {
      const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / 24_000) * 12_000);
      uplink24k.writeInt16LE(sample, i * 2);
    }
    const sentFrames = ws.sendPcm(uplink24k);
    assert.equal(sentFrames, 2);
    await waitFor(() => mock.receivedUplinkPcm.length >= 2);
    assert.equal(mock.receivedUplinkPcm[0].length, PORTAL_AUDIO_FRAME_BYTES);
    assert.equal(mock.receivedUplinkPcm[1].length, PORTAL_AUDIO_FRAME_BYTES);

    // 下行 16 kHz 20 ms（640 字节）→ 自动重采样为 24 kHz 20 ms（960 字节）
    const downlink16k = Buffer.alloc(PORTAL_AUDIO_FRAME_BYTES);
    for (let i = 0; i < 320; i++) {
      downlink16k.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 880 * i) / 16_000) * 10_000), i * 2);
    }
    mock.sendDownlinkPcm(downlink16k);
    await waitFor(() => downlinkChunks.length >= 1);
    assert.equal(downlinkChunks[0].length, 960);

    // audio.clear 打断 & DTMF & 挂断
    ws.clearAudio();
    ws.dtmf('12#');
    ws.hangup();
    await waitFor(() => events.some((e) => e.type === 'call.state' && e.state === 'ended'));
    assert.equal(mock.recordedClears, 1);
    assert.deepEqual(mock.recordedDtmf, ['12#']);

    // 模拟服务端断线 → 客户端检测关闭 → reconnect() 恢复并干净关闭
    mock.forceDisconnectWs();
    await waitFor(() => closeCount >= 1);
    assert.equal(ws.isConnected, false);

    await ws.reconnect();
    assert.equal(ws.isConnected, true);
    assert.equal(mock.wsConnections, 2);
    ws.close();
    assert.equal(ws.isConnected, false);
  } finally {
    await mock.close();
  }
});

test('portal-call PCM 重采样与 20 ms 帧分片连续性校验', () => {
  // 16 kHz (320 samples / 640B) <-> 24 kHz (480 samples / 960B)
  const pcm16k = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) {
    pcm16k.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 500 * i) / 16_000) * 15_000), i * 2);
  }
  const up24k = resamplePcm16Mono(pcm16k, 16_000, 24_000);
  assert.equal(up24k.length, 960);
  const back16k = resamplePcm16Mono(up24k, 24_000, 16_000);
  assert.equal(back16k.length, 640);
  // 校验重采样波形连续性（中段样本最大误差远低于量化幅值）
  let maxErr = 0;
  for (let i = 10; i < 310; i++) {
    maxErr = Math.max(maxErr, Math.abs(pcm16k.readInt16LE(i * 2) - back16k.readInt16LE(i * 2)));
  }
  assert.ok(maxErr < 400, `Expected smooth round-trip waveform, got maxErr=${maxErr}`);

  // 任意分片切入 Pcm16Framer 保持 640 字节对齐且总字节数一致
  const framer = new Pcm16Framer(640);
  const f1 = framer.push(Buffer.alloc(300, 1));
  assert.equal(f1.length, 0);
  const f2 = framer.push(Buffer.alloc(1000, 2));
  assert.equal(f2.length, 2);
  assert.equal(f2[0].length, 640);
  assert.equal(f2[1].length, 640);
  const tail = framer.flush(true);
  assert.equal(tail.length, 1);
  assert.equal(tail[0].length, 640);
});
