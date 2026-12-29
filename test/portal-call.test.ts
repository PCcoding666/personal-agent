import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { setup, dm } from './helpers.ts';
import { startWeb } from '../src/web/server.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import { applyAnswers, buildPlan, cancelPhoneCall, checkPhoneStop, describePlan, resolvePhoneBackend, type PhoneCheckpoint, type PhoneOptions } from '../src/plugins/workers/phone.ts';
import { KeywordRouter } from '../src/router/router.ts';
import {
  Pcm16Framer,
  PORTAL_AUDIO_FRAME_BYTES,
  PortalCallError,
  PortalCallHttpClient,
  PortalCallWsClient,
  confirmPortalHangup,
  directHttpRequest,
  resamplePcm16Mono,
} from '../src/plugins/workers/portal-call.ts';
import {
  PortalRealtimeBridge,
  PortalRealtimeRegistry,
  buildPortalCallInstructions,
  encodeStereoPcm16Wav,
  isServiceHotline,
  maskMobilePhones,
  resolveRealtimeVoiceConfig,
  type RealtimeWsLike,
} from '../src/plugins/workers/portal-realtime.ts';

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
    failHangupWithStatus?: number;
    failHangupWithCode?: string;
    failWsUpgradeWithStatus?: number;
    hangupReturnCallId?: string;
    placeReturnCallId?: string;
    statusReturnBlankCallId?: boolean;
    statusCallIdPad?: boolean;
    delayNextStatusMs?: number;
    delayNextPlaceMs?: number;
    onPlaceStart?: () => void;
    ignoreWsHangup?: boolean;
  };
  recordedPlaces: Array<{ to: string; silent: boolean }>;
  recordedDtmf: string[];
  recordedHangups: number;
  recordedClears: number;
  receivedUplinkPcm: Buffer[];
  wsConnections: number;
  emitCallState(state: string): void;
  emitRawWsEvent(obj: Record<string, unknown>): void;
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
  let recordedHangups = 0;
  let recordedClears = 0;
  let callCounter = 0;
  let wsConnections = 0;
  const activeWsSockets = new Set<Duplex>();

  const broadcastEvent = (obj: Record<string, unknown>) => {
    const frame = buildServerWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
    for (const s of activeWsSockets) {
      if (!s.destroyed) s.write(frame);
    }
  };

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
        const respond = () => {
          const active = state.activeCall
            ? state.statusReturnBlankCallId
              ? { ...state.activeCall, callId: '   ' }
              : state.statusCallIdPad
                ? { ...state.activeCall, callId: ` ${state.activeCall.callId} ` }
                : state.activeCall
            : null;
          sendJson(res, 200, {
            status: 'success',
            result: {
              defaultDialer: state.defaultDialer,
              shellRunning: state.shellRunning,
              callAudioReady: state.callAudioReady,
              activeCall: active,
            },
          });
        };
        if (state.delayNextStatusMs && state.delayNextStatusMs > 0) {
          const ms = state.delayNextStatusMs;
          state.delayNextStatusMs = undefined;
          setTimeout(respond, ms);
          return;
        }
        respond();
        return;
      }

      if (req.method === 'POST' && path === '/pa/call/place') {
        const respondPlace = () => {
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
          const callId = state.placeReturnCallId !== undefined ? state.placeReturnCallId : `call-${++callCounter}`;
          const silent = body.silent !== false;
          recordedPlaces.push({ to: String(body.to), silent });
          state.activeCall = { callId, state: 'dialing', to: String(body.to), silent };
          sendJson(res, 200, { status: 'success', result: state.activeCall });
        };
        state.onPlaceStart?.();
        if (state.delayNextPlaceMs && state.delayNextPlaceMs > 0) {
          const ms = state.delayNextPlaceMs;
          state.delayNextPlaceMs = undefined;
          setTimeout(respondPlace, ms);
          return;
        }
        respondPlace();
        return;
      }

      if (req.method === 'POST' && path === '/pa/call/hangup') {
        if (state.failHangupWithStatus) {
          sendJson(res, state.failHangupWithStatus, {
            status: 'error',
            error: state.failHangupWithCode ?? 'hangup_failed',
            message: state.failHangupWithCode ?? 'hangup_failed',
          });
          return;
        }
        if (!state.defaultDialer) {
          sendJson(res, 409, { status: 'error', error: 'default_dialer_required', message: 'ROLE_DIALER required' });
          return;
        }
        recordedHangups++;
        const prev = state.activeCall;
        if (state.hangupReturnCallId !== undefined) {
          sendJson(res, 200, {
            status: 'success',
            result: { callId: state.hangupReturnCallId, state: 'ended', to: prev?.to ?? '', silent: prev?.silent ?? true },
          });
          return;
        }
        state.activeCall = null;
        const echoedCallId = prev?.callId ?? (typeof body.callId === 'string' && body.callId.trim() ? body.callId.trim() : 'call-0');
        sendJson(res, 200, {
          status: 'success',
          result: { callId: echoedCallId, state: 'ended', to: prev?.to ?? '', silent: prev?.silent ?? true },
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
    if (state.failWsUpgradeWithStatus) {
      const code = state.failWsUpgradeWithStatus;
      socket.write(`HTTP/1.1 ${code} Service Unavailable\r\nConnection: close\r\n\r\n`);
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
    socket.on('error', () => { activeWsSockets.delete(socket); });

    const sendEvent = (obj: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(buildServerWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    };

    sendEvent({
      type: 'hello',
      version: '0.7.28-pa5',
      capabilities: ['core', 'virtual_display', 'call_audio'],
      defaultDialer: state.defaultDialer,
      shellUid: 2000,
      activeCall: state.activeCall,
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
            if (state.ignoreWsHangup) continue;
            recordedHangups++;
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
    get recordedHangups() { return recordedHangups; },
    get recordedClears() { return recordedClears; },
    receivedUplinkPcm,
    get wsConnections() { return wsConnections; },
    emitCallState(nextState: string) {
      if (!state.activeCall) return;
      state.activeCall = { ...state.activeCall, state: nextState };
      broadcastEvent({ type: 'call.state', ...state.activeCall });
      if (nextState === 'ended') state.activeCall = null;
    },
    emitRawWsEvent(obj: Record<string, unknown>) {
      broadcastEvent(obj);
    },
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
    const phoneOpts: PhoneOptions = {
      baseUrl: 'http://127.0.0.1:8765',
      backend: 'portal-call',
      portalUrl: mock.baseUrl,
      portalToken: mock.token,
      realtime: { enabled: false },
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
      realtime: { enabled: false },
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


class FakeRealtimeWs implements RealtimeWsLike {
  readyState = 0;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly sent: Array<Record<string, any>> = [];
  private listeners: Record<string, Array<(ev: any) => void>> = {
    open: [],
    message: [],
    error: [],
    close: [],
  };

  constructor(url: string, headers: Record<string, string>, opts: { autoConfirmSession?: boolean } = {}) {
    this.url = url;
    this.headers = headers;
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.emit('open', {});
      this.emitServer({ type: 'session.created', session: { id: 'sess_test' } });
    });
    if (opts.autoConfirmSession !== false) {
      this.autoConfirmSession = true;
    }
  }

  private autoConfirmSession = false;

  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (ev: any) => void): void {
    this.listeners[type].push(listener);
  }

  send(data: string): void {
    const parsed = JSON.parse(data) as Record<string, any>;
    this.sent.push(parsed);
    if (this.autoConfirmSession && parsed.type === 'session.update') {
      queueMicrotask(() => {
        this.emitServer({ type: 'session.updated', session: parsed.session });
      });
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  emitServer(payload: Record<string, unknown>): void {
    if (this.readyState !== 1) return;
    this.emit('message', { data: JSON.stringify(payload) });
  }

  private emit(type: 'open' | 'message' | 'error' | 'close', ev: any): void {
    for (const fn of this.listeners[type]) fn(ev);
  }
}

test('portal-call Realtime 拨号前凭据硬拦截：缺密钥或 Token Plan (sk-sp-) 均不拨号、不进 unknown', async () => {
  assert.throws(
    () => resolveRealtimeVoiceConfig({}, { env: { DASHSCOPE_API_KEY: 'sk-sp-demo-key' } }),
    (err: unknown) => err instanceof PortalCallError && err.code === 'token_plan_key_unsupported',
  );
  assert.throws(
    () => resolveRealtimeVoiceConfig({}, { env: {} }),
    (err: unknown) => err instanceof PortalCallError && err.code === 'ai_provider_not_configured',
  );
  const resolved = resolveRealtimeVoiceConfig(
    { provider: 'qwen', model: 'qwen3.8-omni-flash-realtime' },
    { env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' } },
  );
  assert.equal(resolved.url, 'wss://llm-demo123456.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime');
  assert.equal(resolved.inputSampleRate, 16_000);
  assert.equal(resolved.outputSampleRate, 24_000);

  const mock = await startMockPortalCallServer();
  try {
    const app = await setup({}, [
      builtinWorkerPlugin({
        defaultCwd: '/tmp',
        handoffDir: '/tmp/pa-handoffs',
        phone: {
          baseUrl: mock.baseUrl,
          backend: 'portal-call',
          portalToken: mock.token,
          env: { DASHSCOPE_API_KEY: 'sk-sp-demo-key' },
          pollSec: 5,
          maxMinutes: 5,
        },
      }),
    ]);
    await app.control.ingest(dm('帮我给中国联通 10010 打电话查询降档'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    assert.equal(card.type, 'approval_card');
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'rt-guard-1' });
    await app.control.idle();
    assert.equal(app.store.getTask(task.id)!.state, 'failed');
    assert.notEqual(app.store.getTask(task.id)!.outcome, 'unknown');
    assert.match(app.last()!.text, /Token Plan/);
    assert.equal(mock.recordedPlaces.length, 0);
    await app.close();
  } finally {
    await mock.close();
  }
});

test('portal-call × Qwen Realtime 端到端 10010 通话：预连校验 → 双向音频匀速发送 → DTMF 转人工 → audio.clear 打断 → 录音/转写/摘要落盘', async () => {
  const mock = await startMockPortalCallServer('portal-rt-token');
  const callsDir = mkdtempSync(join(tmpdir(), 'pa-portal-calls-'));
  const registry = new PortalRealtimeRegistry();
  const createdModels: FakeRealtimeWs[] = [];

  const waitFor = async (pred: () => boolean, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('waitFor timeout');
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: 'http://127.0.0.1:8765',
      backend: 'portal-call',
      portalUrl: mock.baseUrl,
      portalToken: mock.token,
      callsDir,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      realtime: {
        provider: 'qwen' as const,
        model: 'qwen3.8-omni-flash-realtime',
        voice: 'longanlingxin',
      },
      createRealtimeWs: (url: string, headers: Record<string, string>) => {
        const ws = new FakeRealtimeWs(url, headers);
        createdModels.push(ws);
        return ws;
      },
      summarizeCall: async (_plan, transcript) => ({
        summary: '联通客服确认当前 69 元融合套餐无违约金，可去宽带降至 39 元纯手机套餐（需机主确认短信验证码）。',
        conditions: '办理需验证机主短信验证码，已按护栏暂停。',
        key_facts: ['无违约金', '新套餐 39 元/月', `共记录 ${transcript.length} 条事件`],
        next_step: '由机主回拨或本人收码确认办理。',
      }),
      pollSec: 5,
      maxMinutes: 10,
    };

    // 使用自定义测试路由直接注入带 authorize 边界的 10010 计划
    const app = await setup({ approval: { auto: true }, phone: phoneOpts }, [
      {
        name: 'router-10010-test',
        apply(ctx) {
          ctx.router = {
            async decide() {
              return {
                action: 'new_task',
                title: '致电联通 10010 协商降档',
                kind: 'phone_call',
                args: {
                  phone: '10010',
                  callee: '中国联通客服',
                  goal: '咨询去掉宽带并从 69 元降档至 39 元及以下纯手机套餐',
                  authorize: '仅限客服明确确认零违约金且新套餐月租 <= 39 元时同意办理',
                },
                ack: '准备致电 10010，打前请你审批。',
              };
            },
          };
        },
      },
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);

    await app.control.ingest(dm('致电 10010 协商去宽带降档'));
    await app.control.idle();
    const task = app.store.activeTasks('me')[0];
    const card = app.last()!;
    assert.equal(card.type, 'approval_card');
    assert.match(card.text, /10010/);
    assert.match(card.text, /授权边界：仅限客服明确确认零违约金且新套餐月租 <= 39 元时同意办理/);
    assert.equal(mock.recordedPlaces.length, 0);

    // 批准 → 先预连 Qwen Realtime → 再拨号 → 接通 Portal /pa/call/ws
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'rt-10010' });
    await app.control.idle();
    assert.equal(createdModels.length, 1);
    assert.equal(mock.recordedPlaces.length, 1);
    assert.deepEqual(mock.recordedPlaces[0], { to: '10010', silent: true });
    assert.equal(mock.wsConnections, 1);

    const model = createdModels[0];
    const sessUpdate = model.sent.find((m) => m.type === 'session.update');
    assert.ok(sessUpdate);
    assert.equal(sessUpdate.session.audio.input.format.sample_rate, 16000);
    assert.equal(sessUpdate.session.audio.output.format.sample_rate, 24000);
    assert.equal(sessUpdate.session.tools.length, 2);
    assert.match(sessUpdate.session.instructions, /零违约金/);
    assert.match(sessUpdate.session.instructions, /短信验证码/);

    // 热线 callee_first=true：振铃与刚接通时不抢话，不主动发开场 response.create
    mock.emitCallState('active');
    await waitFor(() => mock.receivedUplinkPcm.length >= 1); // 静音 kick 帧确保音频桥激活
    assert.equal(model.sent.some((m) => m.type === 'response.create'), false);

    // 1) 10010 下行 16 kHz PCM 流入 Qwen Realtime
    const ivrFrame = Buffer.alloc(PORTAL_AUDIO_FRAME_BYTES);
    for (let i = 0; i < 320; i++) ivrFrame.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 600 * i) / 16000) * 8000), i * 2);
    mock.sendDownlinkPcm(ivrFrame);
    await waitFor(() => model.sent.some((m) => m.type === 'input_audio_buffer.append'));
    model.emitServer({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '您好，欢迎致电中国联通，查话费请按1，人工服务请按0。',
    });

    // 2) Qwen 调用 send_dtmf 按 0 转人工
    model.emitServer({
      type: 'response.output_item.done',
      item: { type: 'function_call', call_id: 'fc_dtmf_1', name: 'send_dtmf', arguments: '{"digits":"0"}' },
    });
    await waitFor(() => mock.recordedDtmf.includes('0'));
    assert.deepEqual(mock.recordedDtmf, ['0']);
    assert.ok(model.sent.some((m) => m.type === 'conversation.item.create' && m.item?.type === 'function_call_output' && m.item?.call_id === 'fc_dtmf_1'));

    // 3) 真人客服接通 + Qwen 突发推送 3 秒 24 kHz 音频（150 帧），校验客户端匀速播放不瞬时挤爆 Portal 100 帧缓冲
    model.emitServer({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '您好，工号 8021 为您服务，请问有什么可以帮您？',
    });
    const baselineUplink = mock.receivedUplinkPcm.length;
    const burst24k = Buffer.alloc(24_000 * 2 * 3); // 3 秒 @ 24 kHz = 144000 bytes -> 150 个 20ms 16kHz 帧
    for (let i = 0; i < burst24k.length / 2; i++) {
      burst24k.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 24_000) * 9000), i * 2);
    }
    model.emitServer({ type: 'response.created' });
    model.emitServer({ type: 'response.audio.delta', delta: burst24k.toString('base64') });
    model.emitServer({ type: 'response.audio_transcript.done', response_id: 'r1', transcript: '您好，我想把 69 元融合套餐里的宽带取消掉，降成 39 元以内的纯手机套餐，请问有违约金吗？' });
    await new Promise((r) => setTimeout(r, 80));
    const deliveredAfter80ms = mock.receivedUplinkPcm.length - baselineUplink;
    assert.ok(deliveredAfter80ms >= 2 && deliveredAfter80ms <= 12, `Expected paced uplink frames (2..12 in 80ms), got ${deliveredAfter80ms}`);

    // 4) 对方插话打断 → 立即发 audio.clear + response.cancel 并丢弃剩余缓冲帧
    model.emitServer({ type: 'input_audio_buffer.speech_started' });
    await waitFor(() => mock.recordedClears >= 1);
    assert.ok(model.sent.some((m) => m.type === 'response.cancel'));
    const countRightAfterClear = mock.receivedUplinkPcm.length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mock.receivedUplinkPcm.length, countRightAfterClear, 'Queued AI frames must stop immediately after barge-in');

    // 5) 客服说明需验证码 → AI 暂停并调用 hangup_call 挂断
    model.emitServer({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: '查到您 13812345678 目前无违约金，可降到 39 元套餐，但办理需要发短信验证码。',
    });
    model.emitServer({
      type: 'response.audio_transcript.done',
      response_id: 'r2',
      transcript: '明白了，涉及验证码需要机主本人处理，我记下方案转告机主，谢谢再见。',
    });
    model.emitServer({
      type: 'response.output_item.done',
      item: { type: 'function_call', call_id: 'fc_hangup_1', name: 'hangup_call', arguments: '{"reason":"需机主验证码确认"}' },
    });
    model.emitServer({ type: 'response.done' });

    await waitFor(() => mock.recordedHangups >= 1, 2500);
    app.advance(1);
    app.control.wakeDue();
    await app.control.idle();

    const finishedTask = app.store.getTask(task.id)!;
    assert.equal(finishedTask.state, 'done');
    const summaryText = app.last()!.text;
    assert.match(summaryText, /无违约金/);
    assert.match(summaryText, /已发送按键：0/);
    assert.match(summaryText, /1\*\*\*\*\*\*5678/); // 手机号已脱敏
    assert.ok(!summaryText.includes('13812345678'));

    // 6) 校验落盘产物：recording.wav（合法 RIFF/WAVE 双声道 16 kHz）、transcript.json、result.json
    const recDir = join(callsDir, 'call-1');
    assert.equal(existsSync(join(recDir, 'recording.wav')), true);
    assert.equal(existsSync(join(recDir, 'transcript.json')), true);
    assert.equal(existsSync(join(recDir, 'result.json')), true);
    const wav = readFileSync(join(recDir, 'recording.wav'));
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(wav.readUInt16LE(22), 2); // stereo
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.ok(wav.length > 44);
    const savedTranscript = JSON.parse(readFileSync(join(recDir, 'transcript.json'), 'utf8')) as Array<{ role: string; text: string }>;
    assert.ok(savedTranscript.some((x) => x.role === 'callee' && x.text.includes('人工服务请按0')));
    assert.ok(savedTranscript.some((x) => x.role === 'ai' && x.text.includes('69 元')));
    await app.close();
  } finally {
    await registry.closeAll();
    rmSync(callsDir, { recursive: true, force: true });
    await mock.close();
  }
});

test('portal-call 任务取消立即挂断手机并关闭实时语音会话', async () => {
  const mock = await startMockPortalCallServer('portal-cancel-token');
  const registry = new PortalRealtimeRegistry();
  try {
    const phoneOpts = {
      baseUrl: mock.baseUrl,
      backend: 'portal-call' as const,
      portalToken: mock.token,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url: string, headers: Record<string, string>) => new FakeRealtimeWs(url, headers),
      pollSec: 10,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'rt-cancel-1' });
    await app.control.idle();
    assert.equal(mock.recordedPlaces.length, 1);

    await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'rt-cancel-2' });
    await app.control.idle();
    assert.ok(mock.recordedHangups >= 1);
    assert.equal(app.store.getTask(task.id)!.state, 'cancelled');
    await app.close();
  } finally {
    await registry.closeAll();
    await mock.close();
  }
});

test('10010 等 5 位客服短号解析、受限授权描述、热线识别与 WAV/脱敏工具校验', async () => {
  const cp: PhoneCheckpoint = { args: { goal: '去宽带降档' } };
  applyAnswers(cp, ['号码是 10010']);
  assert.equal(cp.args?.phone, '10010');

  const built = buildPlan({
    phone: '10010',
    callee: '中国联通客服',
    goal: '去宽带从 69 元降档至 39 元',
    authorize: '仅零违约金且新套餐月租 <= 39 元时同意办理',
  });
  assert.ok(built.plan);
  assert.equal(isServiceHotline(built.plan!), true);
  assert.match(describePlan(built.plan!), /授权边界：仅零违约金且新套餐月租 <= 39 元时同意办理/);
  const prompt = buildPortalCallInstructions(built.plan!);
  assert.match(prompt, /send_dtmf/);
  assert.match(prompt, /hangup_call/);
  assert.match(prompt, /短信验证码/);

  const kw = await new KeywordRouter().decide(dm('帮我给中国联通 10010 打电话去宽带降档'), [], {
    search: () => [],
    recentSessions: () => [],
    runners: () => [],
  });
  assert.equal(kw.action, 'new_task');
  assert.equal((kw as any).kind, 'phone_call');
  assert.equal((kw as any).args.phone, '10010');
  assert.equal((kw as any).args.restaurant, undefined);

  assert.equal(maskMobilePhones('号码 13987654321 拨打 10010'), '号码 1******4321 拨打 10010');
  const wav = encodeStereoPcm16Wav(Buffer.alloc(640), Buffer.alloc(1280), 16_000);
  assert.equal(wav.length, 44 + 2560);
});

test('坑 B：10010 热线拉宽 VAD、完整收集流式 ASR 转写，并拦截语音机器人阶段过早挂断', async () => {
  const mock = await startMockPortalCallServer('portal-hotline-guard');
  const registry = new PortalRealtimeRegistry();
  const createdModels: FakeRealtimeWs[] = [];
  const waitFor = async (pred: () => boolean, timeoutMs = 2500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('waitFor timeout');
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  try {
    const bridge = new PortalRealtimeBridge({
      portalUrl: mock.baseUrl,
      portalToken: mock.token,
      plan: {
        phone: '10010',
        callee: '中国联通客服',
        goal: '去掉宽带并把69元套餐降档到39元以下纯手机套餐',
      },
      realtime: { provider: 'qwen', model: 'qwen3.8-omni-flash-realtime', vadSilenceMs: 600 },
      maxMinutes: 10,
      heartbeatMs: 500,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createModelWs: (url, headers) => {
        const ws = new FakeRealtimeWs(url, headers);
        createdModels.push(ws);
        return ws;
      },
    });
    await bridge.prepareModel();
    const placed = await new PortalCallHttpClient({ baseUrl: mock.baseUrl, token: mock.token }).place('10010', true);
    registry.set(placed.callId, bridge, 'task_hotline_guard');
    await bridge.attachCall(placed.callId);
    mock.emitCallState('active');
    await waitFor(() => bridge.snapshot().state === 'active');

    const model = createdModels[0];
    const sessUpdate = model.sent.find((m) => m.type === 'session.update');
    assert.ok(sessUpdate);
    // 1) 热线自动拉宽 VAD 静音窗口至 >= 1100ms，提示词强约束先转人工、禁早挂
    assert.ok(sessUpdate.session.turn_detection.silence_duration_ms >= 1100);
    assert.ok(sessUpdate.session.turn_detection.prefix_padding_ms >= 500);
    assert.match(sessUpdate.session.instructions, /转人工客服/);
    assert.match(sessUpdate.session.instructions, /严禁听到语音机器人一句“很抱歉”/);

    // 2) 流式 delta / text + 空 completed 兜底完整收集对方语音，不丢字不重复
    model.emitServer({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_ivr_1', delta: '您好，欢迎致电中国联通，' });
    model.emitServer({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_ivr_1', delta: '请说出您要办理的业务。' });
    await waitFor(() => bridge.liveSnapshot().lines.some((l) => l.role === 'callee' && l.text.includes('请说出您要办理的业务')));
    model.emitServer({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_ivr_1', transcript: '' });
    await waitFor(() => bridge.snapshot().transcript.some((l) => l.role === 'callee' && l.text === '您好，欢迎致电中国联通，请说出您要办理的业务。'));

    // text + stash 事件（Qwen Realtime 流式 ASR 格式）
    model.emitServer({ type: 'conversation.item.input_audio_transcription.text', item_id: 'item_ivr_2', text: '很抱歉，', stash: '我没听清您说的业务' });
    model.emitServer({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_ivr_2', transcript: '很抱歉。' });
    await waitFor(() => bridge.snapshot().transcript.some((l) => l.role === 'callee' && l.text.includes('我没听清您说的业务')));

    // 3) 语音机器人说“很抱歉”时 AI 尝试早挂 → 被护栏拦截，不挂断并引导继续转人工
    model.emitServer({
      type: 'response.output_item.done',
      item: { type: 'function_call', call_id: 'fc_early_hangup', name: 'hangup_call', arguments: '{"reason":"客服无法处理，礼貌结束通话"}' },
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mock.recordedHangups, 0, 'Premature IVR hangup must be blocked');
    const blockOut = model.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === 'fc_early_hangup');
    assert.ok(blockOut);
    assert.match(String(blockOut.item.output), /premature_hotline_hangup/);
    assert.ok(model.sent.some((m) => m.type === 'response.create'));

    // 4) 当系统明确播报“人工坐席已下班”时允许礼貌挂断
    model.emitServer({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_after_hours',
      transcript: '您好，当前已过人工服务时间，人工坐席已下班，请明天9点后再拨。',
    });
    model.emitServer({
      type: 'response.output_item.done',
      item: { type: 'function_call', call_id: 'fc_ok_hangup', name: 'hangup_call', arguments: '{"reason":"人工坐席已下班"}' },
    });
    await waitFor(() => mock.recordedHangups >= 1, 2500);
    await bridge.waitUntilFinalized();
  } finally {
    await registry.closeAll();
    await mock.close();
  }
});

test('坑 A：/lab 工作台在 waiting_event 通话期间实时展示计时、进度与脱敏双边滚动字幕，挂断后保留纪要', async () => {
  const mock = await startMockPortalCallServer('portal-live-ui-token');
  const callsDir = mkdtempSync(join(tmpdir(), 'pa-portal-live-ui-'));
  const registry = new PortalRealtimeRegistry();
  const createdModels: FakeRealtimeWs[] = [];
  const waitFor = async (pred: () => boolean, timeoutMs = 2500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('waitFor timeout');
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: 'http://127.0.0.1:8765',
      backend: 'portal-call',
      portalUrl: mock.baseUrl,
      portalToken: mock.token,
      callsDir,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      realtime: { provider: 'qwen', model: 'qwen3.8-omni-flash-realtime' },
      createRealtimeWs: (url, headers) => {
        const ws = new FakeRealtimeWs(url, headers);
        createdModels.push(ws);
        return ws;
      },
      pollSec: 5,
      maxMinutes: 10,
    };
    const app = await setup({ phone: phoneOpts }, [
      {
        name: 'router-live-call-test',
        apply(ctx) {
          ctx.router = {
            async decide() {
              return {
                action: 'new_task',
                title: '致电 10010 查降档',
                kind: 'phone_call',
                args: { phone: '10010', callee: '中国联通客服', goal: '转人工查 39 元套餐' },
              };
            },
          };
        },
      },
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    const web = await startWeb(app, 0, { deviceBusy: () => false, captureScreen: async () => Buffer.from([]) });
    try {
      const sess = await (await fetch(`${web.url}/api/lab/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as { id: string };
      await fetch(`${web.url}/api/lab/sessions/${sess.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '打 10010 查降档', clientId: 'live-call-ui-01' }),
      });
      await app.control.idle();
      const beforeApprove = await (await fetch(`${web.url}/api/lab/sessions/${sess.id}`)).json() as any;
      const approvalId = beforeApprove.approvals[0].id as string;
      await fetch(`${web.url}/api/lab/sessions/${sess.id}/approval`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approvalId, approve: true }),
      });
      await app.control.idle();

      const model = createdModels[0];
      mock.emitCallState('active');
      await waitFor(() => registry.get('call-1')?.snapshot().state === 'active');

      model.emitServer({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'c1', transcript: '您好，工号 8021 为您服务，您手机号 13912345678 请说。' });
      model.emitServer({ type: 'response.audio_transcript.done', response_id: 'r1', transcript: '你好，我是替机主打电话的AI助理，想了解降档至39元纯手机套餐。' });
      model.emitServer({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'fc_d0', name: 'send_dtmf', arguments: '{"digits":"0"}' } });
      await waitFor(() => mock.recordedDtmf.includes('0'));

      // 校验 ?view=workspace 在 waiting_event 通话期间实时投影 liveCall（计时 + 双边字幕 + 脱敏）与 progress
      const ws = await (await fetch(`${web.url}/api/lab/sessions/${sess.id}?view=workspace`)).json() as any;
      const taskEntry = ws.timeline.find((e: any) => e.kind === 'task')?.task;
      assert.ok(taskEntry);
      assert.equal(taskEntry.state, 'waiting_event');
      assert.ok(taskEntry.liveCall, 'expected liveCall projection during active call');
      assert.equal(taskEntry.liveCall.state, 'active');
      assert.match(taskEntry.liveCall.timer, /^\d{2}:\d{2}$/);
      assert.match(taskEntry.liveCall.statusText, /^通话中 \d{2}:\d{2}$/);
      assert.deepEqual(taskEntry.liveCall.dtmfSent, ['0']);
      assert.ok(taskEntry.liveCall.lines.some((l: any) => l.role === 'callee' && l.text.includes('工号 8021') && l.text.includes('1******5678')));
      assert.ok(!JSON.stringify(taskEntry.liveCall).includes('13912345678'));
      assert.ok(taskEntry.liveCall.lines.some((l: any) => l.role === 'ai' && l.text.includes('39元纯手机套餐')));
      assert.ok(taskEntry.progress && taskEntry.progress.includes('通话中'), `expected live progress, got ${taskEntry.progress}`);

      // 挂断后结案，不再显示 liveCall，完整纪要保留在 task.result
      mock.emitCallState('ended');
      await waitFor(() => registry.get('call-1')?.isFinished === true, 2500);
      await registry.get('call-1')?.waitUntilFinalized();
      app.advance(1);
      app.control.wakeDue();
      await app.control.idle();

      const afterEnd = await (await fetch(`${web.url}/api/lab/sessions/${sess.id}?view=workspace`)).json() as any;
      const doneTask = afterEnd.timeline.find((e: any) => e.kind === 'task')?.task;
      assert.equal(doneTask.state, 'done');
      assert.equal(doneTask.liveCall, undefined);
      assert.match(doneTask.result, /39元纯手机套餐/);
    } finally {
      web.close();
      await app.close();
    }
  } finally {
    await registry.closeAll();
    rmSync(callsDir, { recursive: true, force: true });
    await mock.close();
  }
});

test('PR#125-P1-1: 实时语音模型或 Portal 音频 WS 意外断连时主动挂断蜂窝通话且不卡死清理', async () => {
  const waitFor = async (pred: () => boolean, timeoutMs = 2500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('waitFor timeout');
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  // Case 1: 模型 WebSocket 意外关闭 -> 必须主动发挂断（不把蜂窝通话孤立在线上）并完成收尾
  const mock1 = await startMockPortalCallServer('portal-model-drop-token');
  const models1: FakeRealtimeWs[] = [];
  try {
    const bridge = new PortalRealtimeBridge({
      portalUrl: mock1.baseUrl,
      portalToken: mock1.token,
      plan: { phone: '10010', callee: '中国联通客服', goal: '查套餐' },
      realtime: { provider: 'qwen', model: 'qwen3.8-omni-flash-realtime' },
      maxMinutes: 10,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createModelWs: (url, headers) => {
        const ws = new FakeRealtimeWs(url, headers);
        models1.push(ws);
        return ws;
      },
    });
    await bridge.prepareModel();
    const placed = await new PortalCallHttpClient({ baseUrl: mock1.baseUrl, token: mock1.token }).place('10010', true);
    await bridge.attachCall(placed.callId);
    mock1.emitCallState('active');
    await waitFor(() => bridge.snapshot().state === 'active');

    models1[0].close(1006, 'upstream_drop');
    await waitFor(() => mock1.recordedHangups >= 1, 2500);
    await bridge.waitUntilFinalized();
    assert.equal(mock1.state.activeCall, null, '模型 WS 意外断连后必须挂断手机蜂窝通话');
    assert.equal(bridge.isFinished, true);
  } finally {
    await mock1.close();
  }

  // Case 2: Portal 音频 WS 意外断开 -> 必须通过 HTTP 主动发挂断并完成收尾
  const mock2 = await startMockPortalCallServer('portal-ws-drop-token');
  try {
    const bridge = new PortalRealtimeBridge({
      portalUrl: mock2.baseUrl,
      portalToken: mock2.token,
      plan: { phone: '10010', callee: '中国联通客服', goal: '查套餐' },
      realtime: { provider: 'qwen', model: 'qwen3.8-omni-flash-realtime' },
      maxMinutes: 10,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createModelWs: (url, headers) => new FakeRealtimeWs(url, headers),
    });
    await bridge.prepareModel();
    const placed = await new PortalCallHttpClient({ baseUrl: mock2.baseUrl, token: mock2.token }).place('10010', true);
    await bridge.attachCall(placed.callId);
    mock2.emitCallState('active');
    await waitFor(() => bridge.snapshot().state === 'active');

    mock2.forceDisconnectWs();
    await waitFor(() => mock2.recordedHangups >= 1, 2500);
    await bridge.waitUntilFinalized();
    assert.equal(mock2.state.activeCall, null, 'Portal WS 断开后必须通过 HTTP 挂断蜂窝通话');
    assert.equal(bridge.isFinished, true);
  } finally {
    await mock2.close();
  }
});

test('PR#125-P1-2: Portal 挂断 HTTP 失败或不可达时绝不误报已挂断，成功时返回 confirmed=true', async () => {
  // Case 1: Portal /pa/call/hangup 返回 HTTP 500 -> cancelPhoneCall 返回 confirmed=false，ControlService 标记 stop_pending
  const mock = await startMockPortalCallServer('portal-hangup-fail-token');
  const registry = new PortalRealtimeRegistry();
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mock.baseUrl,
      backend: 'portal-call',
      portalToken: mock.token,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 10,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'p1-2-approve' });
    await app.control.idle();
    assert.equal(mock.recordedPlaces.length, 1);

    // 模拟手机端挂断接口报错（HTTP 500）且 WS hangup 丢包
    mock.state.ignoreWsHangup = true;
    mock.state.failHangupWithStatus = 500;
    mock.state.failHangupWithCode = 'telephony_hangup_error';

    await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'p1-2-cancel' });
    await app.control.idle();
    const cancelledTask = app.store.getTask(task.id)!;
    assert.equal(cancelledTask.state, 'cancelled');
    assert.equal(cancelledTask.outcome, 'stop_pending', '挂断未获手机确认时必须记为 stop_pending 而非 stopped');
    assert.ok(cancelledTask.wakeAt, '未确认挂断时必须保留待停复核唤醒');
    assert.match(app.last()!.text, /尚未确认|telephony_hangup_error/);
    assert.doesNotMatch(app.last()!.text, /已挂断 Portal 通话/);

    // 当手机通话实际结束后，checkStop 只读复核才确认 stopped
    mock.state.activeCall = null;
    const rechecked = await app.control.checkStop('me', task.id);
    assert.equal((rechecked as any).state, 'stopped');
    assert.equal(app.store.getTask(task.id)!.outcome, 'stopped');
    await app.close();
  } finally {
    await registry.closeAll();
    await mock.close();
  }

  // Case 2: Portal 完全不可达时（即使 registry 中有 bridge）-> confirmed=false 且带中文原因
  const mockDown = await startMockPortalCallServer('portal-hangup-down-token');
  const registryDown = new PortalRealtimeRegistry();
  try {
    const bridge = new PortalRealtimeBridge({
      portalUrl: mockDown.baseUrl,
      portalToken: mockDown.token,
      plan: { phone: '10010', callee: '联通', goal: '查套餐' },
      realtime: { provider: 'qwen', model: 'qwen3.8-omni-flash-realtime' },
      maxMinutes: 10,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createModelWs: (url, headers) => new FakeRealtimeWs(url, headers),
    });
    await bridge.prepareModel();
    const placed = await new PortalCallHttpClient({ baseUrl: mockDown.baseUrl, token: mockDown.token }).place('10010', true);
    await bridge.attachCall(placed.callId);
    registryDown.set(placed.callId, bridge, 'task-down');

    // 先关闭 Portal 服务，模拟网络断连/Portal 不可达
    await mockDown.close();

    const receipt = await cancelPhoneCall(
      { id: 'task-down' },
      { callId: placed.callId },
      { baseUrl: mockDown.baseUrl, backend: 'portal-call', portalToken: mockDown.token, realtimeRegistry: registryDown, pollSec: 5, maxMinutes: 10 },
    );
    assert.ok(receipt);
    assert.equal(receipt!.confirmed, false, 'Portal 不可达时绝不能返回 confirmed=true');
    assert.match(receipt!.note, /尚未确认/);
    assert.match(receipt!.note, /无法连接|ECONNREFUSED|Portal/);
    assert.doesNotMatch(receipt!.note, /^已挂断/);
  } finally {
    await registryDown.closeAll();
  }

  // Case 3: Portal 正常确认挂断 -> confirmed=true
  const mockOk = await startMockPortalCallServer('portal-hangup-ok-token');
  const registryOk = new PortalRealtimeRegistry();
  try {
    const bridge = new PortalRealtimeBridge({
      portalUrl: mockOk.baseUrl,
      portalToken: mockOk.token,
      plan: { phone: '10010', callee: '联通', goal: '查套餐' },
      realtime: { provider: 'qwen', model: 'qwen3.8-omni-flash-realtime' },
      maxMinutes: 10,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createModelWs: (url, headers) => new FakeRealtimeWs(url, headers),
    });
    await bridge.prepareModel();
    const placed = await new PortalCallHttpClient({ baseUrl: mockOk.baseUrl, token: mockOk.token }).place('10010', true);
    await bridge.attachCall(placed.callId);
    registryOk.set(placed.callId, bridge, 'task-ok');

    const receipt = await cancelPhoneCall(
      { id: 'task-ok' },
      { callId: placed.callId },
      { baseUrl: mockOk.baseUrl, backend: 'portal-call', portalToken: mockOk.token, realtimeRegistry: registryOk, pollSec: 5, maxMinutes: 10 },
    );
    assert.ok(receipt);
    assert.equal(receipt!.confirmed, true);
    assert.match(receipt!.note, /已挂断 Portal 通话/);
    assert.equal(mockOk.state.activeCall, null);
  } finally {
    await registryOk.closeAll();
    await mockOk.close();
  }

  // Case 4: 自动断连首次挂断遇短暂 503 未确认后，Portal 恢复时显式取消必须重新发挂断并确认成功
  const mockRetry = await startMockPortalCallServer('portal-hangup-retry-token');
  const registryRetry = new PortalRealtimeRegistry();
  try {
    const bridge = new PortalRealtimeBridge({
      portalUrl: mockRetry.baseUrl,
      portalToken: mockRetry.token,
      plan: { phone: '10010', callee: '联通', goal: '查套餐' },
      realtime: { provider: 'qwen', model: 'qwen3.8-omni-flash-realtime' },
      maxMinutes: 10,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createModelWs: (url, headers) => new FakeRealtimeWs(url, headers),
    });
    await bridge.prepareModel();
    const placed = await new PortalCallHttpClient({ baseUrl: mockRetry.baseUrl, token: mockRetry.token }).place('10010', true);
    await bridge.attachCall(placed.callId);
    registryRetry.set(placed.callId, bridge, 'task-retry');

    // 首次自动断连时 Portal 短暂返回 503，挂断未确认
    mockRetry.state.failHangupWithStatus = 503;
    mockRetry.state.failHangupWithCode = 'temporary_unavailable';
    mockRetry.forceDisconnectWs();
    await new Promise((r) => setTimeout(r, 80));
    await bridge.waitUntilFinalized();
    assert.equal(mockRetry.recordedHangups, 0);
    assert.ok(mockRetry.state.activeCall, '首次 503 失败后通话仍在手机上活跃');

    // Portal 恢复后用户显式取消 -> 必须发出新的挂断请求，不能复读缓存的旧失败回执
    mockRetry.state.failHangupWithStatus = undefined;
    mockRetry.state.failHangupWithCode = undefined;
    const retryReceipt = await cancelPhoneCall(
      { id: 'task-retry' },
      { callId: placed.callId },
      { baseUrl: mockRetry.baseUrl, backend: 'portal-call', portalToken: mockRetry.token, realtimeRegistry: registryRetry, pollSec: 5, maxMinutes: 10 },
    );
    assert.ok(retryReceipt);
    assert.equal(retryReceipt!.confirmed, true, 'Portal 恢复后显式取消必须重试挂断并拿到确认');
    assert.equal(mockRetry.recordedHangups, 1);
    assert.equal(mockRetry.state.activeCall, null);
  } finally {
    await registryRetry.closeAll();
    await mockRetry.close();
  }
});

test('PR#131-P1-3: 异常 HTTP 回包（HTML / {} / 半截断连 / 慢速流超时）绝不误确认或卡住清理', async () => {
  type Mode = 'html' | 'empty_json' | 'truncated_abort' | 'slow_trickle';
  let mode: Mode = 'html';
  const server = http.createServer((req, res) => {
    if (mode === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>Portal proxy page</body></html>');
      return;
    }
    if (mode === 'empty_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    if (mode === 'truncated_abort') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' });
      res.write('{"status":"succ');
      setTimeout(() => { req.socket.destroy(); }, 40);
      return;
    }
    if (mode === 'slow_trickle') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"status":');
      const iv = setInterval(() => {
        if (res.writableEnded || res.destroyed) { clearInterval(iv); return; }
        res.write(' ');
      }, 40);
      res.on('close', () => clearInterval(iv));
      return;
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const client = new PortalCallHttpClient({ baseUrl, token: 'test-tok', timeoutMs: 800 });
  const phoneOpts: PhoneOptions = {
    baseUrl,
    backend: 'portal-call',
    portalToken: 'test-tok',
    pollSec: 5,
    maxMinutes: 10,
  };
  try {
    // 1. 200 + HTML -> 绝不误报 confirmed=true
    mode = 'html';
    const htmlHangup = await confirmPortalHangup(client, 'call-1', 800);
    assert.equal(htmlHangup.confirmed, false, '200 HTML 挂断回包绝不能误判已挂断');
    const htmlCheck = await checkPhoneStop({ id: 't-html' }, { callId: 'call-1' }, phoneOpts);
    assert.equal(htmlCheck.confirmed, false, '200 HTML 状态回包绝不能误判已停止');

    // 2. 200 + {} -> 绝不误报 confirmed=true
    mode = 'empty_json';
    const emptyHangup = await confirmPortalHangup(client, 'call-1', 800);
    assert.equal(emptyHangup.confirmed, false, '200 空对象 {} 挂断回包绝不能误判已挂断');
    const emptyCheck = await checkPhoneStop({ id: 't-empty' }, { callId: 'call-1' }, phoneOpts);
    assert.equal(emptyCheck.confirmed, false, '200 空对象 {} 状态回包绝不能误判已停止');

    // 3. 声明 200 字节发送半截 JSON 后 40ms 断开 -> 必须快速收敛为 confirmed=false，不卡住
    mode = 'truncated_abort';
    const t0 = Date.now();
    const truncHangup = await confirmPortalHangup(client, 'call-1', 1500);
    assert.equal(truncHangup.confirmed, false);
    assert.ok(Date.now() - t0 < 1200, `半截断连响应耗时过长：${Date.now() - t0}ms`);

    // 4. 持续慢速滴流响应 -> 整体 deadline 必须生效，不因非空闲而永久卡死
    mode = 'slow_trickle';
    const t1 = Date.now();
    await assert.rejects(
      directHttpRequest(`${baseUrl}/pa/call/status`, { method: 'GET', timeoutMs: 250 }),
      /timeout/i,
    );
    assert.ok(Date.now() - t1 < 1200, `整体超时未生效：${Date.now() - t1}ms`);
  } finally {
    server.close();
  }
});

test('PR#131-P1-1: 自动挂断遇 503 失败后严禁通知通话已结束；持续核实并在恢复后真实挂断', async () => {
  const waitFor = async (pred: () => boolean, timeoutMs = 2500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('waitFor timeout');
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  // Subcase A: WS 断开时挂断返回 503，后续 wakeDue 时仍 503 -> 绝不标 done/不通知“已结束”，恢复后用户可取消挂断
  const mock = await startMockPortalCallServer('portal-auto-fail-token');
  const registry = new PortalRealtimeRegistry();
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mock.baseUrl,
      backend: 'portal-call',
      portalToken: mock.token,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 5,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'p1-1-a-approve' });
    await app.control.idle();
    mock.emitCallState('active');
    await waitFor(() => registry.get('call-1')?.snapshot().state === 'active');

    // 挂断 HTTP 返回 503 并断开 Portal 音频 WS
    mock.state.failHangupWithStatus = 503;
    mock.state.failHangupWithCode = 'upstream_503';
    mock.forceDisconnectWs();
    await waitFor(() => registry.get('call-1')?.isFinished === true, 2500);
    await registry.get('call-1')?.waitUntilFinalized();
    assert.equal(mock.recordedHangups, 0);
    assert.equal(mock.state.activeCall?.state, 'active');

    // 推进时钟触发 wakeDue（此时仍 503）：任务绝不能变 done，也不能通知用户“已结束”
    app.advance(6);
    app.control.wakeDue();
    await app.control.idle();
    const afterWake = app.store.getTask(task.id)!;
    assert.equal(afterWake.state, 'waiting_event', '自动挂断未获手机确认时严禁标为 done');
    assert.doesNotMatch(app.last()?.text ?? '', /通话已结束/);
    assert.equal(mock.state.activeCall?.state, 'active');

    // 恢复接口后用户显式取消 -> 真实挂断并收口
    mock.state.failHangupWithStatus = undefined;
    mock.state.failHangupWithCode = undefined;
    await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'p1-1-a-cancel' });
    await app.control.idle();
    assert.equal(mock.recordedHangups, 1);
    assert.equal(mock.state.activeCall, null);
    assert.equal(app.store.getTask(task.id)!.outcome, 'stopped');
    await app.close();
  } finally {
    await registry.closeAll();
    await mock.close();
  }

  // Subcase B: 503 后恢复接口再触发 wakeDue -> 自动重试挂断并在真实挂断后才完成任务（绝不把活跃通话标 done）
  const mockB = await startMockPortalCallServer('portal-auto-recover-token');
  const registryB = new PortalRealtimeRegistry();
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mockB.baseUrl,
      backend: 'portal-call',
      portalToken: mockB.token,
      realtimeRegistry: registryB,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 5,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'p1-1-b-approve' });
    await app.control.idle();
    mockB.emitCallState('active');
    await waitFor(() => registryB.get('call-1')?.snapshot().state === 'active');

    mockB.state.failHangupWithStatus = 503;
    mockB.state.failHangupWithCode = 'upstream_503';
    mockB.forceDisconnectWs();
    await waitFor(() => registryB.get('call-1')?.isFinished === true, 2500);
    await registryB.get('call-1')?.waitUntilFinalized();

    // 恢复接口并触发 wakeDue -> 必须真实挂断手机后才允许结束
    mockB.state.failHangupWithStatus = undefined;
    mockB.state.failHangupWithCode = undefined;
    app.advance(6);
    app.control.wakeDue();
    await app.control.idle();
    assert.equal(mockB.recordedHangups, 1, '恢复后 wakeDue 必须真正挂断手机通话');
    assert.equal(mockB.state.activeCall, null, '任务结束时手机绝不能仍处于 active');
    assert.equal(app.store.getTask(task.id)!.state, 'done');
    await app.close();
  } finally {
    await registryB.closeAll();
    await mockB.close();
  }
});

test('PR#131-P1-2: 首次显式取消遇 503 进入 stop_pending 后，恢复接口允许二次取消重新请求挂断且不重拨', async () => {
  const mock = await startMockPortalCallServer('portal-recancel-token');
  const registry = new PortalRealtimeRegistry();
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mock.baseUrl,
      backend: 'portal-call',
      portalToken: mock.token,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 10,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'p1-2-re-approve' });
    await app.control.idle();
    assert.equal(mock.recordedPlaces.length, 1);

    // 首次取消：WS 忽略挂断 + HTTP 返回 503 -> cancelled + stop_pending
    mock.state.ignoreWsHangup = true;
    mock.state.failHangupWithStatus = 503;
    mock.state.failHangupWithCode = 'temporary_503';
    const firstCancel = await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'p1-2-re-cancel-1' });
    await app.control.idle();
    assert.equal(firstCancel.outcome, 'routed');
    assert.equal(app.store.getTask(task.id)!.state, 'cancelled');
    assert.equal(app.store.getTask(task.id)!.outcome, 'stop_pending');
    assert.equal(mock.recordedHangups, 0);
    assert.ok(mock.state.activeCall);

    // 恢复 HTTP 后二次取消（新 cmdId）-> 控制层不得拒绝，必须重新走 HTTP 挂断同一 callId 且不重拨
    mock.state.failHangupWithStatus = undefined;
    mock.state.failHangupWithCode = undefined;
    const secondCancel = await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'p1-2-re-cancel-2' });
    await app.control.idle();
    assert.equal(secondCancel.outcome, 'routed', `二次取消不应被拒绝：${JSON.stringify(secondCancel)}`);
    assert.equal(mock.recordedPlaces.length, 1, '二次取消绝不能重拨');
    assert.equal(mock.recordedHangups, 1, '二次取消必须重新请求 Portal 挂断');
    assert.equal(mock.state.activeCall, null);
    const finalTask = app.store.getTask(task.id)!;
    assert.equal(finalTask.state, 'cancelled');
    assert.equal(finalTask.outcome, 'stopped');
    assert.equal(finalTask.wakeAt, undefined);
    assert.match(app.last()!.text, /已挂断 Portal 通话/);

    // 已确认 stopped 后再次取消则正常拒绝（幂等收口）
    const thirdCancel = await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'p1-2-re-cancel-3' });
    assert.equal(thirdCancel.outcome, 'error');
    await app.close();
  } finally {
    await registry.closeAll();
    await mock.close();
  }
});

test('PR#131-R2-1: 首次音频 WS 握手 503 + 挂断 503 不误报已自动挂断；未确认挂断归档不写 ended', async () => {
  // 1) 首次音频 WS 握手 503 + 挂断 POST 503 -> 保持 waiting_event，绝不报“已自动挂断”，恢复后可挂断
  const mock1 = await startMockPortalCallServer('portal-r2-ws503');
  const registry1 = new PortalRealtimeRegistry();
  const callsDir1 = mkdtempSync(join(tmpdir(), 'pa-r2-calls-1-'));
  try {
    mock1.state.failWsUpgradeWithStatus = 503;
    mock1.state.failHangupWithStatus = 503;
    mock1.state.failHangupWithCode = 'hangup_503';
    const phoneOpts: PhoneOptions = {
      baseUrl: mock1.baseUrl,
      backend: 'portal-call',
      portalToken: mock1.token,
      callsDir: callsDir1,
      realtimeRegistry: registry1,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 5,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'r2-1-approve' });
    await app.control.idle();

    const afterDial = app.store.getTask(task.id)!;
    assert.equal(afterDial.state, 'waiting_event', 'WS 握手 503 且挂断 503 时必须留在 waiting_event，不得报已自动挂断并终结任务');
    assert.doesNotMatch(app.last()?.text ?? '', /已自动挂断/);
    assert.ok(mock1.state.activeCall);

    // 归档 result.json 在挂断未确认时不得写入 state=ended 或“已结束”
    const persisted = JSON.parse(readFileSync(join(callsDir1, 'call-1', 'result.json'), 'utf8'));
    assert.equal(persisted.state, 'stop_pending', '未确认挂断归档不得写 state=ended');
    assert.doesNotMatch(String(persisted.formatted ?? ''), /通话已结束/);

    // 恢复挂断接口后显式取消 -> 真实挂断
    mock1.state.failHangupWithStatus = undefined;
    mock1.state.failHangupWithCode = undefined;
    const cancelRes = await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r2-1-cancel' });
    await app.control.idle();
    assert.equal(cancelRes.outcome, 'routed');
    assert.equal(mock1.recordedHangups, 1);
    assert.equal(mock1.state.activeCall, null);
    assert.equal(app.store.getTask(task.id)!.outcome, 'stopped');
    await app.close();
  } finally {
    await registry1.closeAll();
    rmSync(callsDir1, { recursive: true, force: true });
    await mock1.close();
  }
});

test('PR#131-R2-2: 工作台 /lab 允许 stop_pending 电话二次取消，且旧查询/并发重试绝不回退已确认 stopped', async () => {
  const mock = await startMockPortalCallServer('portal-r2-lab-recancel');
  const registry = new PortalRealtimeRegistry();
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mock.baseUrl,
      backend: 'portal-call',
      portalToken: mock.token,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 10,
      maxMinutes: 10,
    };
    const app = await setup({ phone: phoneOpts }, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    const web = await startWeb(app, 0, { deviceBusy: () => false, captureScreen: async () => Buffer.from([]) });
    try {
      const sess = await (await fetch(`${web.url}/api/lab/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as { id: string };
      await fetch(`${web.url}/api/lab/sessions/${sess.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '帮我给联通客服 10010 打电话问套餐情况', clientId: 'r2-lab-1' }),
      });
      await app.control.idle();
      const beforeApprove = await (await fetch(`${web.url}/api/lab/sessions/${sess.id}`)).json() as any;
      const taskId = beforeApprove.tasks[0].id as string;
      const approvalId = beforeApprove.approvals[0].id as string;
      await fetch(`${web.url}/api/lab/sessions/${sess.id}/approval`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approvalId, approve: true }),
      });
      await app.control.idle();

      // 首次通过 /lab 取消：WS 忽略挂断 + HTTP 503 -> stop_pending 且 canCancel=true
      mock.state.ignoreWsHangup = true;
      mock.state.failHangupWithStatus = 503;
      mock.state.failHangupWithCode = 'temp_503';
      const firstLabCancel = await fetch(`${web.url}/api/lab/sessions/${sess.id}/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ taskId }),
      });
      assert.equal(firstLabCancel.status, 200);
      await app.control.idle();
      const wsMid = await (await fetch(`${web.url}/api/lab/sessions/${sess.id}?view=workspace`)).json() as any;
      const cardEntry = wsMid.timeline.find((e: any) => e.kind === 'task' && e.task.id === taskId);
      assert.equal(cardEntry.task.state, 'stop_pending');
      assert.equal(cardEntry.canCancel, true, '工作台 stop_pending 电话任务必须允许二次取消');

      // 触发一个延迟返回 active 的旧 checkStop，随后并发发起两次二次取消（恢复 HTTP）
      mock.state.delayNextStatusMs = 150;
      const slowCheck = app.control.checkStop(app.config.owner.id, taskId);
      await new Promise((r) => setTimeout(r, 20));
      mock.state.failHangupWithStatus = undefined;
      mock.state.failHangupWithCode = undefined;

      const [r1, r2] = await Promise.all([
        fetch(`${web.url}/api/lab/sessions/${sess.id}/cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ taskId }),
        }),
        fetch(`${web.url}/api/lab/sessions/${sess.id}/cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ taskId }),
        }),
      ]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      await slowCheck;
      await app.control.idle();

      assert.equal(mock.recordedHangups, 1, '并发二次取消应合并，只发一次挂断 POST');
      const finalTask = app.store.getTask(taskId)!;
      assert.equal(finalTask.outcome, 'stopped', '晚到的旧 checkStop 绝不能把已确认 stopped 退回 stop_pending');
      assert.equal(finalTask.wakeAt, undefined, '已确认 stopped 后不得重新设置唤醒');
    } finally {
      web.close();
      await app.close();
    }
  } finally {
    await registry.closeAll();
    await mock.close();
  }
});

test('PR#131-R2-3: 挂断/状态回执校验 callId 一致性并拒绝空白 callId', async () => {
  const mock = await startMockPortalCallServer('portal-r2-callid');
  try {
    const client = new PortalCallHttpClient({ baseUrl: mock.baseUrl, token: mock.token });
    const placed = await client.place('10010', true);
    assert.equal(placed.callId, 'call-1');

    // 1) 请求挂断 call-1，但回执返回其他通话 call-B 的 ended -> 必须判 confirmed=false
    mock.state.hangupReturnCallId = 'call-B';
    const mismatch = await confirmPortalHangup(client, 'call-1', 2000);
    assert.equal(mismatch.confirmed, false, '其他 callId 的 ended 回执绝不能误确认目标通话已挂断');
    assert.match(mismatch.reason ?? '', /callId|不匹配/);

    // 2) 回执返回空白 callId -> 必须判 confirmed=false
    mock.state.hangupReturnCallId = '   ';
    const blankHangup = await confirmPortalHangup(client, 'call-1', 2000);
    assert.equal(blankHangup.confirmed, false, '空白 callId 挂断回执必须拒绝');
    mock.state.hangupReturnCallId = undefined;

    // 3) 状态查询 activeCall 含空白 callId -> checkPhoneStop 必须判 confirmed=false，不得当作目标通话已结束
    mock.state.statusReturnBlankCallId = true;
    const blankStatus = await checkPhoneStop(
      { id: 't-blank' },
      { callId: 'call-1' },
      { baseUrl: mock.baseUrl, backend: 'portal-call', portalToken: mock.token, pollSec: 5, maxMinutes: 10 },
    );
    assert.equal(blankStatus.confirmed, false, 'activeCall 含空白 callId 时绝不能当作目标通话已结束');
    mock.state.statusReturnBlankCallId = undefined;
  } finally {
    await mock.close();
  }
});

test('PR#131-R3-1: 预检期间取消绝不拨号；拨号在途取消必须接管迟到 callId 挂断并保留重试入口', async () => {
  // 场景 A：批准拨号后，在 GET /pa/call/status 预检尚未回包时取消 -> 绝不发起 POST /pa/call/place
  const mockA = await startMockPortalCallServer('portal-r3-predial-cancel');
  const registryA = new PortalRealtimeRegistry();
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mockA.baseUrl,
      backend: 'portal-call',
      portalToken: mockA.token,
      realtimeRegistry: registryA,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 10,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];

    mockA.state.delayNextStatusMs = 150;
    const approvePromise = app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'r3-1a-approve' });
    await new Promise((r) => setTimeout(r, 30));
    const cancelRes = await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r3-1a-cancel' });
    assert.equal(cancelRes.outcome, 'routed');
    await approvePromise;
    await app.control.idle();

    assert.equal(mockA.recordedPlaces.length, 0, '预检期间取消后绝不能发起真实拨号');
    assert.equal(app.store.getTask(task.id)!.state, 'cancelled');
    await app.close();
  } finally {
    await registryA.closeAll();
    await mockA.close();
  }

  // 场景 B：POST /pa/call/place 已发出在途期间收到取消 + 首次挂断 503 -> 接管迟到 callId 进入 stop_pending，恢复后二次取消成功挂断
  const mockB = await startMockPortalCallServer('portal-r3-inflight-cancel');
  const registryB = new PortalRealtimeRegistry();
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mockB.baseUrl,
      backend: 'portal-call',
      portalToken: mockB.token,
      realtimeRegistry: registryB,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 10,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];

    let cancelInFlight: Promise<unknown> | undefined;
    mockB.state.delayNextPlaceMs = 150;
    mockB.state.failHangupWithStatus = 503;
    mockB.state.failHangupWithCode = 'hangup_503';
    mockB.state.onPlaceStart = () => {
      mockB.state.onPlaceStart = undefined;
      cancelInFlight = app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r3-1b-cancel-1' });
    };
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'r3-1b-approve' });
    await app.control.idle();
    if (cancelInFlight) await cancelInFlight;
    await app.control.idle();

    const afterLate = app.store.getTask(task.id)!;
    assert.equal(afterLate.state, 'cancelled');
    assert.equal(afterLate.outcome, 'stop_pending', '拨号在途取消且挂断 503 时必须保留 stop_pending 恢复入口');
    assert.equal((afterLate.checkpoint as any)?.callId, 'call-1', '必须保留迟到返回的 callId');
    assert.ok(afterLate.wakeAt, '必须设置后续复核唤醒时间');

    // 恢复挂断接口后再次取消 -> 必须成功挂断并收敛为 stopped
    mockB.state.failHangupWithStatus = undefined;
    mockB.state.failHangupWithCode = undefined;
    const retryRes = await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r3-1b-cancel-2' });
    await app.control.idle();
    assert.equal(retryRes.outcome, 'routed');
    assert.equal(mockB.recordedPlaces.length, 1, '绝不能重拨');
    assert.equal(mockB.recordedHangups, 1);
    assert.equal(mockB.state.activeCall, null);
    assert.equal(app.store.getTask(task.id)!.outcome, 'stopped');
    await app.close();
  } finally {
    await registryB.closeAll();
    await mockB.close();
  }
});

test('PR#131-R3-2: 空 callId 的 WS ended 事件不误判结束；首尾带空格 callId 轮询回包与复查口径一致', async () => {
  const mock = await startMockPortalCallServer('portal-r3-callid-norm');
  const registry = new PortalRealtimeRegistry();
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mock.baseUrl,
      backend: 'portal-call',
      portalToken: mock.token,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 5,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'r3-2-approve' });
    await app.control.idle();

    mock.emitCallState('active');
    await new Promise((r) => setTimeout(r, 40));
    const bridge = registry.get('call-1')!;
    assert.ok(bridge);

    // 1) 发送缺 callId / 空串 / 空白 / null 的 WS call.state=ended -> 均不得判定通话已结束
    for (const badEvent of [
      { type: 'call.state', state: 'ended' },
      { type: 'call.state', callId: '', state: 'ended' },
      { type: 'call.state', callId: '   ', state: 'ended' },
      { type: 'call.state', callId: null, state: 'ended' },
    ]) {
      mock.emitRawWsEvent(badEvent);
    }
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(bridge.isFinished, false, '空或缺失 callId 的 WS ended 事件绝不能直接结束通话');
    assert.equal(bridge.isPhoneHangupPending, true, '空或缺失 callId 的 WS ended 绝不能标记 hangupConfirmed=true');

    // 2) 状态接口返回首尾带空格的 " call-1 "（仍 active）-> 轮询和 checkPhoneStop 均必须视为同一活跃通话，不得误判已结束
    mock.state.statusCallIdPad = true;
    app.advance(6);
    app.control.wakeDue();
    await app.control.idle();
    assert.equal(app.store.getTask(task.id)!.state, 'waiting_event', '首尾带空格 callId 的活跃通话轮询绝不能误判已结束');
    const stopCheck = await checkPhoneStop({ id: task.id }, { callId: 'call-1' }, phoneOpts);
    assert.equal(stopCheck.confirmed, false, 'checkPhoneStop 同样必须将带空格 call-1 视为仍在通话中');

    await app.close();
  } finally {
    await registry.closeAll();
    await mock.close();
  }
});

test('PR#131-R3-4: HTTP 二次取消挂断成功后同步更新 callsDir/result.json 为 ended', async () => {
  const mock = await startMockPortalCallServer('portal-r3-archive-sync');
  const registry = new PortalRealtimeRegistry();
  const callsDir = mkdtempSync(join(tmpdir(), 'pa-r3-archive-'));
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mock.baseUrl,
      backend: 'portal-call',
      portalToken: mock.token,
      callsDir,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 10,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'r3-4-approve' });
    await app.control.idle();

    // 首次取消失败（503）-> 归档先落为 stop_pending / phoneHangupConfirmed=false
    mock.state.ignoreWsHangup = true;
    mock.state.failHangupWithStatus = 503;
    mock.state.failHangupWithCode = 'temp_503';
    await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r3-4-cancel-1' });
    await app.control.idle();
    const resultPath = join(callsDir, 'call-1', 'result.json');
    const before = JSON.parse(readFileSync(resultPath, 'utf8'));
    assert.equal(before.state, 'stop_pending');
    assert.equal(before.phoneHangupConfirmed, false);

    // 恢复 HTTP 后二次取消成功（走无 bridge 的 HTTP 分支）-> result.json 同步更新为 ended / true
    mock.state.failHangupWithStatus = undefined;
    mock.state.failHangupWithCode = undefined;
    await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r3-4-cancel-2' });
    await app.control.idle();
    assert.equal(app.store.getTask(task.id)!.outcome, 'stopped');
    const after = JSON.parse(readFileSync(resultPath, 'utf8'));
    assert.equal(after.state, 'ended', 'HTTP 二次取消挂断成功后 result.json 必须同步更新为 ended');
    assert.equal(after.phoneHangupConfirmed, true);
    assert.doesNotMatch(String(after.formatted ?? ''), /尚未确认手机端挂断/);
    await app.close();
  } finally {
    await registry.closeAll();
    rmSync(callsDir, { recursive: true, force: true });
    await mock.close();
  }
});

test('PR#131-R4-1: 多步 orchestrate 取消第 2 通电话绝不误用第 1 通 call-1 确认，必须接管 call-2 进入 stop_pending 并可二次取消挂断', async () => {
  const mock = await startMockPortalCallServer('portal-r4-orch-2calls');
  const registry = new PortalRealtimeRegistry();
  const waitFor = async (pred: () => boolean, timeoutMs = 2500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('waitFor timeout');
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  try {
    const phoneOpts: PhoneOptions = {
      baseUrl: mock.baseUrl,
      backend: 'portal-call',
      portalToken: mock.token,
      realtimeRegistry: registry,
      env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
      createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
      pollSec: 5,
      maxMinutes: 10,
    };
    const app = await setup({}, [
      {
        name: 'router-r4-orch-2calls',
        apply(ctx) {
          ctx.router = {
            async decide() {
              return {
                action: 'new_task',
                title: '依次致电 10010 与 10086',
                kind: 'orchestrate',
                args: {
                  goal: '依次拨打两通客服电话',
                  steps: [
                    { id: 'step_1', title: '致电 10010', tool: 'phone_call', args: { phone: '10010', callee: '联通客服', goal: '查套餐' } },
                    { id: 'step_2', title: '致电 10086', tool: 'phone_call', args: { phone: '10086', callee: '移动客服', goal: '查套餐' } },
                  ],
                },
              };
            },
          };
        },
      },
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);

    await app.control.ingest(dm('帮我依次打 10010 和 10086'));
    await app.control.idle();
    const task = app.store.activeTasks('me')[0];
    const card1 = app.last()!;
    assert.equal(card1.type, 'approval_card');

    // 第 1 通电话：批准 -> 拨通 call-1 -> 正常结束
    await app.control.command('me', { type: 'approval', approvalId: card1.approvalId!, approve: true, cmdId: 'r4-1-approve-1' });
    await app.control.idle();
    assert.equal(mock.recordedPlaces.length, 1);
    mock.emitCallState('active');
    await waitFor(() => registry.get('call-1')?.snapshot().state === 'active');
    mock.emitCallState('ended');
    await waitFor(() => registry.get('call-1')?.isFinished === true);
    await registry.get('call-1')?.waitUntilFinalized();
    app.advance(6);
    app.control.wakeDue();
    await app.control.idle();

    // 应推进到第 2 步并弹出第 2 张审批卡
    const card2 = app.last()!;
    assert.equal(card2.type, 'approval_card');
    assert.match(card2.text, /10086/);

    // 第 2 通电话：批准后在 POST /pa/call/place 在途期间取消，且挂断返回 503
    let cancelInFlight: Promise<unknown> | undefined;
    mock.state.delayNextPlaceMs = 150;
    mock.state.failHangupWithStatus = 503;
    mock.state.failHangupWithCode = 'hangup_503';
    mock.state.onPlaceStart = () => {
      mock.state.onPlaceStart = undefined;
      cancelInFlight = app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r4-1-cancel-1' });
    };
    await app.control.command('me', { type: 'approval', approvalId: card2.approvalId!, approve: true, cmdId: 'r4-1-approve-2' });
    await app.control.idle();
    if (cancelInFlight) await cancelInFlight;
    await app.control.idle();

    assert.equal(mock.recordedPlaces.length, 2);
    const afterCancel = app.store.getTask(task.id)!;
    assert.equal(afterCancel.state, 'cancelled');
    assert.equal(afterCancel.outcome, 'stop_pending', '第 2 通在途取消且挂断 503 必须进入 stop_pending，绝不能用第 1 通 call-1 误判 stopped');
    assert.equal((afterCancel.checkpoint as any)?.subCheckpoint?.callId, 'call-2', '必须保留第 2 通 call-2 而不是第 1 通 call-1');
    assert.ok(afterCancel.wakeAt, '必须设置唤醒复查时间');
    assert.equal(mock.state.activeCall?.callId, 'call-2');

    // 恢复挂断接口后二次取消 -> 挂断 call-2 并收敛为 stopped
    mock.state.failHangupWithStatus = undefined;
    mock.state.failHangupWithCode = undefined;
    const retryRes = await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r4-1-cancel-2' });
    await app.control.idle();
    assert.equal(retryRes.outcome, 'routed');
    assert.equal(mock.recordedPlaces.length, 2, '二次取消绝不能重拨');
    assert.equal(mock.state.activeCall, null, 'call-2 必须被真实挂断');
    assert.equal(app.store.getTask(task.id)!.outcome, 'stopped');
    await app.close();
  } finally {
    await registry.closeAll();
    await mock.close();
  }
});

test('PR#131-R4-2: 拨号在途取消后回执断连或返回全空格 callId，必须保留 unknown 告警并明确提醒用户核对手机', async () => {
  for (const mode of ['drop_socket', 'blank_call_id'] as const) {
    const mock = await startMockPortalCallServer(`portal-r4-unknown-${mode}`);
    const registry = new PortalRealtimeRegistry();
    try {
      const phoneOpts: PhoneOptions = {
        baseUrl: mock.baseUrl,
        backend: 'portal-call',
        portalToken: mock.token,
        realtimeRegistry: registry,
        env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
        createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
        pollSec: 10,
        maxMinutes: 10,
      };
      const app = await setup({}, [
        builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
      ]);
      await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
      await app.control.idle();
      const card = app.last()!;
      const task = app.store.activeTasks('me')[0];

      let cancelInFlight: Promise<unknown> | undefined;
      mock.state.delayNextPlaceMs = 120;
      if (mode === 'drop_socket') {
        mock.state.dropNextPlaceSocket = true;
      } else {
        mock.state.placeReturnCallId = '   ';
      }
      mock.state.onPlaceStart = () => {
        mock.state.onPlaceStart = undefined;
        cancelInFlight = app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: `r4-2-cancel-${mode}` });
      };
      await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: `r4-2-approve-${mode}` });
      await app.control.idle();
      if (cancelInFlight) await cancelInFlight;
      await app.control.idle();

      const finalTask = app.store.getTask(task.id)!;
      assert.equal(finalTask.state, 'cancelled');
      assert.equal(finalTask.outcome, 'unknown', `${mode} 必须保留 unknown 未确认状态，绝不静默收敛或标 stopped`);
      assert.match(finalTask.result ?? '', /未获得有效通话编号|核对手机通话记录/);
      assert.match(app.last()?.text ?? '', /未获得有效通话编号|核对手机通话记录/, `${mode} 必须明确向用户发出核对提醒`);
      await app.close();
    } finally {
      await registry.closeAll();
      await mock.close();
    }
  }
});

test('PR#131-R4-3: 非 Portal 后端（ai-caller / voice-bot）在途取消绝不零复查误报 stopped，须真实查询后端状态并区分文案', async () => {
  // 1) ai-caller 后端
  {
    let convState = 'active';
    let statusQueries = 0;
    let triggerCancel: (() => void) | undefined;
    let cancelPromise: Promise<unknown> | undefined;
    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/console')) {
        return new Response(JSON.stringify({ devices: [{ address: 'AA:BB:CC:DD:EE:FF', name: 'iPhone', paired: true, connected: true, hfp: true }] }), { status: 200 });
      }
      if (url.endsWith('/v1/conversations') && init?.method === 'POST') {
        triggerCancel?.();
        await new Promise((r) => setTimeout(r, 120));
        return new Response(JSON.stringify({ id: 'conv_live_1', state: 'dialing' }), { status: 200 });
      }
      if (url.endsWith('/v1/conversations/conv_live_1')) {
        statusQueries++;
        return new Response(JSON.stringify({ id: 'conv_live_1', state: convState }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const phoneOpts: PhoneOptions = {
      baseUrl: 'http://127.0.0.1:18881',
      backend: 'ai-caller',
      pollSec: 10,
      maxMinutes: 10,
      fetch: fakeFetch,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    triggerCancel = () => {
      triggerCancel = undefined;
      cancelPromise = app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r4-3-ai-cancel' });
    };
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'r4-3-ai-approve' });
    await app.control.idle();
    if (cancelPromise) await cancelPromise;
    await app.control.idle();

    const afterCancel = app.store.getTask(task.id)!;
    assert.equal(afterCancel.state, 'cancelled');
    assert.equal(afterCancel.outcome, 'stop_pending', 'ai-caller 通话仍 active 时绝不能误报 stopped');
    assert.equal((afterCancel.checkpoint as any)?.callId, 'conv_live_1');
    assert.doesNotMatch(app.last()?.text ?? '', /Portal 通话/, 'ai-caller 不得误用 Portal 通话文案');
    assert.match(app.last()?.text ?? '', /ai-caller/);

    // 35s 后 wakeDue 复查仍 active -> 必须真调状态接口且维持 stop_pending
    const beforeWakeQueries = statusQueries;
    app.advance(35);
    app.control.wakeDue();
    await app.control.idle();
    assert.ok(statusQueries > beforeWakeQueries, 'checkPhoneStop 必须真调 ai-caller 状态接口');
    assert.equal(app.store.getTask(task.id)!.outcome, 'stop_pending');

    // 手机端通话结束后复查 -> 收敛为 stopped
    convState = 'ended';
    app.advance(35);
    app.control.wakeDue();
    await app.control.idle();
    assert.equal(app.store.getTask(task.id)!.outcome, 'stopped');
    await app.close();
  }

  // 2) voice-bot 后端
  {
    let vbStatus = 'calling';
    let statusQueries = 0;
    let triggerCancel: (() => void) | undefined;
    let cancelPromise: Promise<unknown> | undefined;
    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/calls') && init?.method === 'POST') {
        triggerCancel?.();
        await new Promise((r) => setTimeout(r, 120));
        return new Response(JSON.stringify({ call_id: 'vb_live_1', dialer: 'redmi' }), { status: 200 });
      }
      if (url.endsWith('/calls/vb_live_1')) {
        statusQueries++;
        return new Response(JSON.stringify({ call_id: 'vb_live_1', status: vbStatus }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const phoneOpts: PhoneOptions = {
      baseUrl: 'http://127.0.0.1:18882',
      backend: 'voice-bot',
      dialer: 'redmi',
      pollSec: 10,
      maxMinutes: 10,
      fetch: fakeFetch,
    };
    const app = await setup({}, [
      builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
    ]);
    await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
    await app.control.idle();
    const card = app.last()!;
    const task = app.store.activeTasks('me')[0];
    triggerCancel = () => {
      triggerCancel = undefined;
      cancelPromise = app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r4-3-vb-cancel' });
    };
    await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'r4-3-vb-approve' });
    await app.control.idle();
    if (cancelPromise) await cancelPromise;
    await app.control.idle();

    const afterCancel = app.store.getTask(task.id)!;
    assert.equal(afterCancel.state, 'cancelled');
    assert.equal(afterCancel.outcome, 'stop_pending', 'voice-bot 通话仍 calling 时绝不能误报 stopped');
    assert.equal((afterCancel.checkpoint as any)?.callId, 'vb_live_1');
    assert.doesNotMatch(app.last()?.text ?? '', /Portal 通话/, 'voice-bot 不得误用 Portal 通话文案');
    assert.match(app.last()?.text ?? '', /voice-bot/);

    const beforeWakeQueries = statusQueries;
    app.advance(35);
    app.control.wakeDue();
    await app.control.idle();
    assert.ok(statusQueries > beforeWakeQueries, 'checkPhoneStop 必须真调 voice-bot 状态接口');
    assert.equal(app.store.getTask(task.id)!.outcome, 'stop_pending');

    vbStatus = 'done';
    app.advance(35);
    app.control.wakeDue();
    await app.control.idle();
    assert.equal(app.store.getTask(task.id)!.outcome, 'stopped');
    await app.close();
  }
});

test('PR#131-R5-1: ai-caller 终态白名单校验（unknown / ACTIVE / connecting 绝不误判为已结束）', async () => {
  for (const state of ['unknown', 'ACTIVE', 'connecting', 'ringing', '   ']) {
    const fakeFetch: typeof fetch = (async () =>
      new Response(JSON.stringify({ id: 'conv_1', state }), { status: 200 })) as typeof fetch;
    const res = await checkPhoneStop(
      { id: 't-r5-1' },
      { callId: 'conv_1' },
      { baseUrl: 'http://127.0.0.1:18883', backend: 'ai-caller', pollSec: 10, maxMinutes: 10, fetch: fakeFetch },
    );
    assert.equal(res.confirmed, false, `ai-caller state=${JSON.stringify(state)} 绝不能判 confirmed=true`);
  }
  const endedFetch: typeof fetch = (async () =>
    new Response(JSON.stringify({ id: 'conv_1', state: ' ENDED ' }), { status: 200 })) as typeof fetch;
  const ok = await checkPhoneStop(
    { id: 't-r5-1-ok' },
    { callId: 'conv_1' },
    { baseUrl: 'http://127.0.0.1:18883', backend: 'ai-caller', pollSec: 10, maxMinutes: 10, fetch: endedFetch },
  );
  assert.equal(ok.confirmed, true, '规范化后的 ended 终态应返回 confirmed=true');
});

test('PR#131-R5-2: ai-caller 与 voice-bot 复查响应必须校验回执 ID 一致并拒绝错配或空白 ID', async () => {
  for (const payload of [
    { id: 'conv_2', state: 'ended' },
    { id: '   ', state: 'ended' },
    { state: 'ended' },
  ]) {
    const fakeFetch: typeof fetch = (async () => new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
    const res = await checkPhoneStop(
      { id: 't-r5-2-ai' },
      { callId: 'conv_1' },
      { baseUrl: 'http://127.0.0.1:18884', backend: 'ai-caller', pollSec: 10, maxMinutes: 10, fetch: fakeFetch },
    );
    assert.equal(res.confirmed, false, `ai-caller payload=${JSON.stringify(payload)} 绝不能确认 conv_1 已结束`);
  }
  for (const payload of [
    { call_id: 'call-2', status: 'done' },
    { call_id: '   ', status: 'done' },
    { status: 'done' },
  ]) {
    const fakeFetch: typeof fetch = (async () => new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch;
    const res = await checkPhoneStop(
      { id: 't-r5-2-vb' },
      { callId: 'call-1' },
      { baseUrl: 'http://127.0.0.1:18885', backend: 'voice-bot', dialer: 'redmi', pollSec: 10, maxMinutes: 10, fetch: fakeFetch },
    );
    assert.equal(res.confirmed, false, `voice-bot payload=${JSON.stringify(payload)} 绝不能确认 call-1 已结束`);
  }
});

test('PR#131-R5-3: 前一步 mobile_commit_action 绝不遮蔽当前电话拨号丢回执或挂断 503 告警', async () => {
  // 场景 A：已提交 mobile_commit_action + 拨号在途取消丢回执 -> 必须同时保留前一步写入提醒与电话未获编号告警
  {
    const mock = await startMockPortalCallServer('portal-r5-write-unknown');
    const registry = new PortalRealtimeRegistry();
    try {
      const phoneOpts: PhoneOptions = {
        baseUrl: mock.baseUrl,
        backend: 'portal-call',
        portalToken: mock.token,
        realtimeRegistry: registry,
        env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
        createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
        pollSec: 10,
        maxMinutes: 10,
      };
      const app = await setup({}, [
        builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
      ]);
      await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
      await app.control.idle();
      const card = app.last()!;
      const task = app.store.activeTasks('me')[0];
      // 模拟同一任务前一步已提交手机写入（mobile_commit_action）
      const writeAct = app.store.prepareAction(task.id, 'mobile_commit_action', 'prev-cart-write', { action: 'add_to_cart' });
      app.store.setActionState(writeAct.id, 'committed', 'ok');

      let cancelInFlight: Promise<unknown> | undefined;
      mock.state.delayNextPlaceMs = 120;
      mock.state.dropNextPlaceSocket = true;
      mock.state.onPlaceStart = () => {
        mock.state.onPlaceStart = undefined;
        cancelInFlight = app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r5-3a-cancel' });
      };
      await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'r5-3a-approve' });
      await app.control.idle();
      if (cancelInFlight) await cancelInFlight;
      await app.control.idle();

      const finalTask = app.store.getTask(task.id)!;
      assert.equal(finalTask.state, 'cancelled');
      assert.equal(finalTask.outcome, 'unknown');
      assert.match(finalTask.result ?? '', /未获得有效通话编号/, '任务详情必须包含电话拨号丢回执告警');
      assert.match(finalTask.result ?? '', /此前操作可能已处理/, '任务详情必须同时保留前一步手机写入提醒');
      const allOutbound = app.channel.sent.map((s) => s.msg.text).join('\n');
      assert.match(allOutbound, /未获得有效通话编号/, '渠道消息绝不能因前一步写入 unknown 而跳过电话告警');
      await app.close();
    } finally {
      await registry.closeAll();
      await mock.close();
    }
  }

  // 场景 B：已提交 mobile_commit_action + 拨号后取消挂断 503 -> 渠道消息与任务详情必须同时保留挂断未确认与前一步写入提醒
  {
    const mock = await startMockPortalCallServer('portal-r5-write-503');
    const registry = new PortalRealtimeRegistry();
    try {
      const phoneOpts: PhoneOptions = {
        baseUrl: mock.baseUrl,
        backend: 'portal-call',
        portalToken: mock.token,
        realtimeRegistry: registry,
        env: { PA_REALTIME_API_KEY: 'test-rt-key', PA_REALTIME_WORKSPACE_ID: 'llm-demo123456' },
        createRealtimeWs: (url, headers) => new FakeRealtimeWs(url, headers),
        pollSec: 10,
        maxMinutes: 10,
      };
      const app = await setup({}, [
        builtinWorkerPlugin({ defaultCwd: '/tmp', handoffDir: '/tmp/pa-handoffs', phone: phoneOpts }),
      ]);
      await app.control.ingest(dm('帮我给联通客服 10010 打电话问套餐情况'));
      await app.control.idle();
      const card = app.last()!;
      const task = app.store.activeTasks('me')[0];
      const writeAct = app.store.prepareAction(task.id, 'mobile_commit_action', 'prev-cart-write-2', { action: 'add_to_cart' });
      app.store.setActionState(writeAct.id, 'committed', 'ok');

      await app.control.command('me', { type: 'approval', approvalId: card.approvalId!, approve: true, cmdId: 'r5-3b-approve' });
      await app.control.idle();
      assert.equal(mock.recordedPlaces.length, 1);

      mock.state.ignoreWsHangup = true;
      mock.state.failHangupWithStatus = 503;
      mock.state.failHangupWithCode = 'hangup_503';
      await app.control.command('me', { type: 'cancel', taskId: task.id, cmdId: 'r5-3b-cancel' });
      await app.control.idle();

      const finalTask = app.store.getTask(task.id)!;
      assert.equal(finalTask.state, 'cancelled');
      assert.equal(finalTask.outcome, 'stop_pending');
      assert.match(finalTask.result ?? '', /尚未确认手机端挂断/, '任务详情必须保留电话挂断未确认提示');
      assert.match(finalTask.result ?? '', /此前操作可能已处理/, '任务详情必须同时保留前一步写入提醒');
      assert.match(app.last()?.text ?? '', /尚未确认手机端挂断/, '渠道消息绝不能被通用 verifyPhone 覆盖掉挂断失败提示');
      assert.match(app.last()?.text ?? '', /此前操作可能已处理/, '渠道消息必须同时包含前一步写入提醒');
      await app.close();
    } finally {
      await registry.closeAll();
      await mock.close();
    }
  }
});
