// Android 单 APK 通话网关客户端（Portal 0.7.28-pa5）：
// 通过无代理本地直连（node:http / node:net，绕过 HTTP_PROXY/Clash）对接
// Portal 的 `/pa/call/status`、`/pa/call/*` HTTP 与 `/pa/call/ws` 双向 16 kHz PCM WebSocket。
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export const PORTAL_AUDIO_SAMPLE_RATE = 16_000;
export const PORTAL_AUDIO_CHANNELS = 1;
export const PORTAL_AUDIO_BITS_PER_SAMPLE = 16;
export const PORTAL_AUDIO_FRAME_MS = 20;
export const PORTAL_AUDIO_FRAME_BYTES = 640; // 16000 * 2 * 20 / 1000

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 2 * 1024 * 1024;

export interface PortalCallSnapshot {
  callId: string;
  state: 'dialing' | 'ringing' | 'active' | 'holding' | 'ended' | string;
  to: string;
  direction?: string;
  silent?: boolean;
  backgroundAudioActive?: boolean;
  createdAtMs?: number;
  updatedAtMs?: number;
  endedAtMs?: number | null;
}

export interface PortalCallStatus {
  defaultDialer: boolean;
  shellRunning: boolean;
  callAudioReady: boolean;
  activeCall: PortalCallSnapshot | null;
}

export interface PortalCallWsEvent {
  type: string;
  [key: string]: unknown;
}

export class PortalCallError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = 'PortalCallError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function resolvePortalToken(opts: {
  portalToken?: string;
  portalTokenFile?: string;
  portalTokenEnv?: string;
}): string {
  const direct = opts.portalToken?.trim();
  if (direct) return direct;
  const envName = opts.portalTokenEnv?.trim() || 'MOBILERUN_DEVICE_TOKEN';
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv;
  if (opts.portalTokenFile) {
    try {
      const fromFile = readFileSync(opts.portalTokenFile, 'utf8').trim();
      if (fromFile) return fromFile;
    } catch {
      // Fall through to empty string so caller reports missing token clearly.
    }
  }
  return '';
}

/**
 * 线性插值重采样（16-bit signed LE 单声道 PCM）。
 * 用于在 Portal 原生 16 kHz PCM 与实时语音模型采样率（如 24 kHz / 8 kHz）之间无损帧长对齐转换。
 */
export function resamplePcm16Mono(pcm: Buffer, fromRate: number, toRate: number): Buffer {
  if (!Number.isInteger(fromRate) || !Number.isInteger(toRate) || fromRate <= 0 || toRate <= 0) {
    throw new RangeError(`无效的 PCM 采样率：${fromRate} -> ${toRate}`);
  }
  const usableBytes = pcm.length - (pcm.length % 2);
  if (usableBytes === 0) return Buffer.alloc(0);
  if (fromRate === toRate) return Buffer.from(pcm.subarray(0, usableBytes));

  const inSamples = usableBytes / 2;
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = Buffer.allocUnsafe(outSamples * 2);
  const ratio = fromRate / toRate;

  for (let i = 0; i < outSamples; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.min(inSamples - 1, Math.floor(srcPos));
    const idx1 = Math.min(inSamples - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = pcm.readInt16LE(idx0 * 2);
    const s1 = pcm.readInt16LE(idx1 * 2);
    const interpolated = Math.round(s0 + (s1 - s0) * frac);
    const clamped = Math.max(-32768, Math.min(32767, interpolated));
    out.writeInt16LE(clamped, i * 2);
  }
  return out;
}

/**
 * 连续帧分片器：把任意长度的 16 kHz PCM 字节流平滑切分为固定 20 ms（640 字节）帧，
 * 保留末尾不足一帧的残余字节并拼接到下次写入，保证音频连续不断层。
 */
export class Pcm16Framer {
  private readonly frameBytes: number;
  private remainder: Buffer = Buffer.alloc(0);

  constructor(frameBytes = PORTAL_AUDIO_FRAME_BYTES) {
    if (!Number.isInteger(frameBytes) || frameBytes <= 0 || frameBytes % 2 !== 0) {
      throw new RangeError(`无效的 PCM 帧字节数：${frameBytes}`);
    }
    this.frameBytes = frameBytes;
  }

  push(chunk: Buffer): Buffer[] {
    if (!chunk.length) return [];
    const combined = this.remainder.length ? Buffer.concat([this.remainder, chunk]) : Buffer.from(chunk);
    const frames: Buffer[] = [];
    let offset = 0;
    while (offset + this.frameBytes <= combined.length) {
      frames.push(Buffer.from(combined.subarray(offset, offset + this.frameBytes)));
      offset += this.frameBytes;
    }
    this.remainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    return frames;
  }

  flush(padZero = false): Buffer[] {
    if (!this.remainder.length) return [];
    const tail = this.remainder;
    this.remainder = Buffer.alloc(0);
    if (!padZero) return [tail];
    const padded = Buffer.alloc(this.frameBytes);
    tail.copy(padded, 0, 0, Math.min(tail.length, this.frameBytes));
    return [padded];
  }

  clear(): void {
    this.remainder = Buffer.alloc(0);
  }
}

export interface DirectHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}

/**
 * 绕过环境变量 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY 的直连 HTTP 请求（专用于本机/局域网 Portal）。
 */
export function directHttpRequest(
  urlStr: string,
  opts: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
): Promise<DirectHttpResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const payload = opts.body !== undefined ? Buffer.from(opts.body, 'utf8') : undefined;
    const headers: Record<string, string> = {
      ...(opts.headers ?? {}),
    };
    if (payload !== undefined) {
      headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
      headers['Content-Length'] = String(payload.length);
    }

    const timeoutMs = opts.timeoutMs ?? 10_000;
    let settled = false;
    let resRef: http.IncomingMessage | undefined;
    const finishResolve = (value: DirectHttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      resolve(value);
    };
    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      reject(err);
    };

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: opts.method,
        headers,
        agent: false, // 禁用共享代理池，保证纯直连无代理
      },
      (res) => {
        resRef = res;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
        res.on('aborted', () => finishReject(new Error('Portal HTTP response aborted before completion')));
        res.on('error', (err) => finishReject(err));
        res.on('close', () => {
          if (!settled && !res.complete) {
            finishReject(new Error('Portal HTTP response closed prematurely'));
          }
        });
        res.on('end', () => {
          if (!res.complete) {
            finishReject(new Error('Portal HTTP response incomplete'));
            return;
          }
          finishResolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    const deadlineTimer = setTimeout(() => {
      const err = new Error(`Portal HTTP timeout after ${timeoutMs}ms`);
      finishReject(err);
      try { resRef?.destroy(err); } catch { /* ignore */ }
      try { req.destroy(err); } catch { /* ignore */ }
    }, timeoutMs);
    deadlineTimer.unref?.();

    req.setTimeout(timeoutMs, () => {
      const err = new Error(`Portal HTTP timeout after ${timeoutMs}ms`);
      finishReject(err);
      req.destroy(err);
    });
    req.on('error', (err) => finishReject(err));
    req.on('close', () => {
      if (!settled && !resRef) {
        finishReject(new Error('Portal HTTP connection closed prematurely'));
      }
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export class PortalCallHttpClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(opts: { baseUrl: string; token: string; timeoutMs?: number }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token.trim();
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  private async requestJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.token) {
      throw new PortalCallError('missing_token', 401, 'Portal 缺少 Bearer Token（请配置 phone.portalToken / portalTokenFile 或 MOBILERUN_DEVICE_TOKEN）');
    }
    const resp = await directHttpRequest(`${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}` },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      timeoutMs: timeoutMs ?? this.timeoutMs,
    });
    let parsed: Record<string, unknown> | undefined;
    if (resp.bodyText.trim()) {
      try {
        const raw = JSON.parse(resp.bodyText);
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        }
      } catch {
        parsed = undefined;
      }
    }
    if (resp.status === 401) {
      throw new PortalCallError('unauthorized', 401, 'Portal 鉴权失败（401 Unauthorized），请核对 Bearer Token');
    }
    if (resp.status < 200 || resp.status >= 300 || parsed?.status === 'error') {
      const code = typeof parsed?.error === 'string' && parsed.error ? parsed.error : `http_${resp.status}`;
      const message = typeof parsed?.message === 'string' && parsed.message ? parsed.message : `Portal 请求失败 (${resp.status}: ${code})`;
      throw new PortalCallError(code, resp.status, message);
    }
    if (!parsed) {
      throw new PortalCallError('invalid_response', resp.status, 'Portal 返回非合法 JSON 响应');
    }
    if ('status' in parsed && parsed.status !== 'success') {
      throw new PortalCallError('invalid_response', resp.status, `Portal 返回异常状态（${String(parsed.status)}）`);
    }
    const result = 'result' in parsed ? parsed.result : parsed;
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new PortalCallError('invalid_response', resp.status, 'Portal 返回的 result 不是有效对象');
    }
    return result as T;
  }

  async getStatus(timeoutMs?: number): Promise<PortalCallStatus> {
    const data = await this.requestJson<Record<string, unknown>>('GET', '/pa/call/status', undefined, timeoutMs);
    const active = data.activeCall;
    const activeObj = active && typeof active === 'object' && !Array.isArray(active)
      ? (active as Record<string, unknown>)
      : null;
    const normalizedActiveId = activeObj ? normalizeCallId(activeObj.callId) : undefined;
    const normalizedActiveState = activeObj && typeof activeObj.state === 'string' ? activeObj.state.trim() : '';
    const validActive = active === null || (Boolean(normalizedActiveId) && Boolean(normalizedActiveState));
    if (
      typeof data.defaultDialer !== 'boolean'
      || typeof data.shellRunning !== 'boolean'
      || typeof data.callAudioReady !== 'boolean'
      || !('activeCall' in data)
      || !validActive
    ) {
      throw new PortalCallError('invalid_response', 502, 'Portal 通话状态回执缺少必要字段');
    }
    if (activeObj && normalizedActiveId) {
      return {
        ...(data as unknown as PortalCallStatus),
        activeCall: {
          ...(activeObj as unknown as PortalCallSnapshot),
          callId: normalizedActiveId,
          state: normalizedActiveState,
        },
      };
    }
    return data as unknown as PortalCallStatus;
  }

  async place(to: string, silent = true): Promise<PortalCallSnapshot> {
    return this.requestJson<PortalCallSnapshot>('POST', '/pa/call/place', { to, silent });
  }

  async answer(callId?: string): Promise<PortalCallSnapshot> {
    return this.requestJson<PortalCallSnapshot>('POST', '/pa/call/answer', callId ? { callId } : {});
  }

  async hangup(callId?: string, timeoutMs?: number): Promise<PortalCallSnapshot> {
    const normalizedReqId = callId ? normalizeCallId(callId) : undefined;
    const data = await this.requestJson<Record<string, unknown>>(
      'POST',
      '/pa/call/hangup',
      normalizedReqId ? { callId: normalizedReqId } : {},
      timeoutMs,
    );
    const returnedId = normalizeCallId(data.callId);
    const returnedState = typeof data.state === 'string' ? data.state.trim() : '';
    if (!returnedId || !returnedState) {
      throw new PortalCallError('invalid_response', 502, 'Portal 挂断回执缺少 callId 或 state 字段');
    }
    return { ...(data as unknown as PortalCallSnapshot), callId: returnedId, state: returnedState };
  }

  async dtmf(digits: string, callId?: string): Promise<{ callId: string; digits: string; sent: boolean }> {
    const body: Record<string, unknown> = { digits };
    if (callId) body.callId = callId;
    return this.requestJson('POST', '/pa/call/dtmf', body);
  }
}

/** 规范化并校验通话 callId：去除首尾空白，拒绝空串与非字符串。 */
export function normalizeCallId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export interface PortalHangupReceipt {
  confirmed: boolean;
  reason?: string;
}

/** 向手机端 Portal 发起带超时的挂断并透传真实确认结果（绝不静默吞错误报已挂断）。 */
export async function confirmPortalHangup(
  client: PortalCallHttpClient,
  callId: string,
  timeoutMs = 5_000,
): Promise<PortalHangupReceipt> {
  const expectedId = normalizeCallId(callId);
  if (!expectedId) {
    return { confirmed: false, reason: '缺少目标通话 callId' };
  }
  try {
    const snap = await client.hangup(expectedId, timeoutMs);
    const returnedId = normalizeCallId(snap.callId);
    if (!returnedId || returnedId !== expectedId) {
      return { confirmed: false, reason: `Portal 挂断回执 callId 不匹配（请求 ${expectedId}，返回 ${String(snap.callId ?? '')}）` };
    }
    if ((typeof snap.state === 'string' ? snap.state.trim() : '') !== 'ended') {
      return { confirmed: false, reason: `Portal 挂断回执状态未结束（state=${snap.state}）` };
    }
    return { confirmed: true };
  } catch (err) {
    if (err instanceof PortalCallError) {
      if (err.code === 'no_active_call') {
        return { confirmed: true };
      }
      return { confirmed: false, reason: err.message };
    }
    const msg = (err as Error)?.message || '未知网络错误';
    return { confirmed: false, reason: `无法连接手机 Portal（${msg}）` };
  }
}

function buildMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

export interface PortalCallWsOptions {
  baseUrl: string;
  token: string;
  connectTimeoutMs?: number;
  /** 实时语音模型侧采样率（默认 16000；若模型用 24000，客户端自动完成双向重采样与 20 ms 帧对齐） */
  modelSampleRate?: number;
}

/**
 * 直连无代理 RFC 6455 WebSocket 客户端，对接 Portal `GET /pa/call/ws`。
 * 支持文本控制指令（call.place / call.answer / call.hangup / call.dtmf / audio.clear / ping）
 * 与双向 16 kHz / 16-bit LE 单声道 PCM（20 ms = 640 字节/帧）二进制流，并可选自动重采样。
 */
export class PortalCallWsClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly connectTimeoutMs: number;
  private readonly modelSampleRate: number;

  private socket: net.Socket | tls.TLSSocket | null = null;
  private pendingSocket: net.Socket | tls.TLSSocket | null = null;
  private abortPendingConnect: ((reason?: string) => void) | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private fragOpcode: number | null = null;
  private fragChunks: Buffer[] = [];
  private closed = true;
  private readonly uplinkFramer = new Pcm16Framer(PORTAL_AUDIO_FRAME_BYTES);

  private readonly eventListeners = new Set<(event: PortalCallWsEvent) => void>();
  private readonly pcmListeners = new Set<(pcm: Buffer) => void>();
  private readonly closeListeners = new Set<(code: number, reason: string) => void>();

  constructor(opts: PortalCallWsOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token.trim();
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 10_000;
    this.modelSampleRate = opts.modelSampleRate ?? PORTAL_AUDIO_SAMPLE_RATE;
  }

  get isConnected(): boolean {
    return !this.closed && this.socket !== null && !this.socket.destroyed;
  }

  onEvent(fn: (event: PortalCallWsEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onDownlinkPcm(fn: (pcm: Buffer) => void): () => void {
    this.pcmListeners.add(fn);
    return () => this.pcmListeners.delete(fn);
  }

  onClose(fn: (code: number, reason: string) => void): () => void {
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  async connect(): Promise<void> {
    if (!this.token) {
      throw new PortalCallError('missing_token', 401, 'Portal WebSocket 缺少 Bearer Token');
    }
    this.abortPendingConnect?.('被新的连接请求替代');
    this.cleanupSocketOnly();

    const parsed = new URL(this.baseUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:'));
    const isTls = parsed.protocol === 'https:';
    const host = parsed.hostname;
    const port = parsed.port ? Number(parsed.port) : (isTls ? 443 : 80);
    const wsPath = '/pa/call/ws';
    const wsKey = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(wsKey + WS_MAGIC).digest('base64');

    return new Promise((resolve, reject) => {
      let settled = false;
      const sock: net.Socket | tls.TLSSocket = isTls
        ? tls.connect({ host, port, servername: host })
        : net.connect({ host, port });
      sock.setNoDelay(true);
      this.pendingSocket = sock;

      let timer: ReturnType<typeof setTimeout> | undefined;
      const detachHandshake = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        sock.removeListener(isTls ? 'secureConnect' : 'connect', onConnect);
        sock.removeListener('data', onHandshakeData);
        sock.removeListener('error', onHandshakeError);
        sock.removeListener('close', onHandshakeClose);
        if (this.pendingSocket === sock) this.pendingSocket = null;
        if (this.abortPendingConnect === abortAttempt) this.abortPendingConnect = null;
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        detachHandshake();
        sock.on('error', () => {
          /* intentional: 握手失败销毁套接字期间忽略二次网络错误 */
        });
        try {
          sock.destroy();
        } catch {
          /* intentional: 清理未完成握手的套接字时忽略重复销毁异常 */
        }
        this.cleanupSocketOnly();
        reject(err);
      };

      const abortAttempt = (reason = '连接在 WebSocket 握手前关闭') => {
        fail(new PortalCallError('ws_closed_before_upgrade', 0, reason));
      };
      this.abortPendingConnect = abortAttempt;

      timer = setTimeout(() => {
        fail(new PortalCallError('ws_connect_timeout', 0, `连接 Portal /pa/call/ws 超时 (${this.connectTimeoutMs}ms)`));
      }, this.connectTimeoutMs);

      let handshakeBuf: Buffer = Buffer.alloc(0);
      const onConnect = () => {
        if (settled || this.pendingSocket !== sock) return;
        const req = [
          `GET ${wsPath} HTTP/1.1`,
          `Host: ${host}:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Authorization: Bearer ${this.token}`,
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n');
        sock.write(req);
      };

      const onHandshakeData = (chunk: Buffer) => {
        if (settled || this.pendingSocket !== sock) return;
        handshakeBuf = Buffer.concat([handshakeBuf, Buffer.from(chunk)]);
        const sep = handshakeBuf.indexOf('\r\n\r\n');
        if (sep < 0) {
          if (handshakeBuf.length > 16_384) {
            fail(new PortalCallError('ws_handshake_invalid', 400, 'WebSocket 握手响应头过大'));
          }
          return;
        }
        const headerText = handshakeBuf.subarray(0, sep).toString('ascii');
        const leftover = handshakeBuf.subarray(sep + 4);
        const lines = headerText.split('\r\n');
        const statusCode = Number(lines[0]?.split(' ')[1] ?? 0);
        const headers: Record<string, string> = {};
        for (const line of lines.slice(1)) {
          const idx = line.indexOf(':');
          if (idx > 0) {
            headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
          }
        }
        if (statusCode === 401) {
          fail(new PortalCallError('unauthorized', 401, 'Portal WebSocket 鉴权失败（401 Unauthorized）'));
          return;
        }
        if (statusCode !== 101 || headers['sec-websocket-accept'] !== expectedAccept) {
          fail(new PortalCallError('ws_upgrade_failed', statusCode || 502, `Portal WebSocket 握手失败 (HTTP ${statusCode})`));
          return;
        }

        settled = true;
        detachHandshake();
        this.socket = sock;
        this.closed = false;
        this.rxBuf = leftover.length ? Buffer.from(leftover) : Buffer.alloc(0);
        this.fragOpcode = null;
        this.fragChunks = [];

        sock.on('data', (data: Buffer) => {
          this.rxBuf = this.rxBuf.length ? Buffer.concat([this.rxBuf, data]) : Buffer.from(data);
          this.parseFrames();
        });
        sock.on('close', () => this.finishClose(1006, 'socket_closed'));
        sock.on('error', () => this.finishClose(1006, 'socket_error'));

        resolve();
        if (this.rxBuf.length) this.parseFrames();
      };

      const onHandshakeError = (err: Error) => {
        fail(new PortalCallError('ws_connect_failed', 0, err.message));
      };

      const onHandshakeClose = () => {
        if (!settled) fail(new PortalCallError('ws_closed_before_upgrade', 0, '连接在 WebSocket 握手前关闭'));
      };

      sock.once(isTls ? 'secureConnect' : 'connect', onConnect);
      sock.on('data', onHandshakeData);
      sock.once('error', onHandshakeError);
      sock.once('close', onHandshakeClose);
    });
  }

  async reconnect(): Promise<void> {
    this.close();
    await this.connect();
  }

  sendCommand(payload: Record<string, unknown>): void {
    this.sendRaw(0x1, Buffer.from(JSON.stringify(payload), 'utf8'));
  }

  place(to: string, silent = true): void {
    this.sendCommand({ type: 'call.place', to, silent });
  }

  answer(callId?: string): void {
    this.sendCommand(callId ? { type: 'call.answer', callId } : { type: 'call.answer' });
  }

  hangup(callId?: string): void {
    this.sendCommand(callId ? { type: 'call.hangup', callId } : { type: 'call.hangup' });
  }

  dtmf(digits: string, callId?: string): void {
    const msg: Record<string, unknown> = { type: 'call.dtmf', digits };
    if (callId) msg.callId = callId;
    this.sendCommand(msg);
  }

  clearAudio(): void {
    this.uplinkFramer.clear();
    this.sendCommand({ type: 'audio.clear' });
  }

  ping(ts = Date.now()): void {
    this.sendCommand({ type: 'ping', ts });
  }

  /** 直接发送已对齐的 16 kHz PCM 二进制帧（供实时语音桥 20 ms 匀速队列使用）。 */
  sendPcmFrame(frame: Buffer): void {
    if (!frame.length) return;
    this.sendRaw(0x2, frame);
  }

  /**
   * 发送上行 AI 语音 PCM：若 sourceSampleRate 与 16 kHz 不同则先重采样，再按 20 ms（640 字节）切帧发送。
   * 返回本次实际发出的 640 字节帧数量。
   */
  sendPcm(pcm: Buffer, sourceSampleRate = this.modelSampleRate): number {
    const pcm16k = sourceSampleRate === PORTAL_AUDIO_SAMPLE_RATE
      ? pcm
      : resamplePcm16Mono(pcm, sourceSampleRate, PORTAL_AUDIO_SAMPLE_RATE);
    const frames = this.uplinkFramer.push(pcm16k);
    for (const frame of frames) {
      this.sendRaw(0x2, frame);
    }
    return frames.length;
  }

  /** 将残余不足 20 ms 的尾帧（可选补零至 640 字节）刷出发送。 */
  flushPcm(padZero = true): number {
    const frames = this.uplinkFramer.flush(padZero);
    for (const frame of frames) {
      this.sendRaw(0x2, frame);
    }
    return frames.length;
  }

  close(code = 1000, reason = ''): void {
    this.abortPendingConnect?.('连接在 WebSocket 握手前被主动关闭');
    if (this.closed) {
      this.cleanupSocketOnly();
      return;
    }
    const reasonBuf = Buffer.from(reason.slice(0, 120), 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.sendRaw(0x8, payload);
    this.finishClose(code, reason);
  }

  private sendRaw(opcode: number, payload: Buffer): void {
    if (this.closed || !this.socket || this.socket.destroyed) {
      throw new PortalCallError('ws_not_connected', 0, 'Portal WebSocket 未连接');
    }
    this.socket.write(buildMaskedClientFrame(opcode, payload));
  }

  private parseFrames(): void {
    while (!this.closed && this.rxBuf.length >= 2) {
      const b0 = this.rxBuf[0];
      const b1 = this.rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (this.rxBuf.length < 4) return;
        len = this.rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.rxBuf.length < 10) return;
        const big = this.rxBuf.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_FRAME_BYTES)) {
          this.close(1009, 'frame too large');
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_WS_FRAME_BYTES) {
        this.close(1009, 'frame too large');
        return;
      }
      const maskLen = masked ? 4 : 0;
      const need = offset + maskLen + len;
      if (this.rxBuf.length < need) return;

      const mask = masked ? this.rxBuf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(this.rxBuf.subarray(offset + maskLen, need));
      this.rxBuf = this.rxBuf.subarray(need);

      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        this.finishClose(code, reason);
        return;
      }
      if (opcode === 0x9) {
        try { this.sendRaw(0xa, payload); } catch { /* ignore */ }
        continue;
      }
      if (opcode === 0xa) continue;

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin && this.fragOpcode === null) {
          this.dispatchMessage(opcode, payload);
        } else {
          this.fragOpcode = opcode;
          this.fragChunks = [payload];
        }
      } else if (opcode === 0x0 && this.fragOpcode !== null) {
        this.fragChunks.push(payload);
        if (fin) {
          const full = this.fragChunks.length === 1 ? this.fragChunks[0] : Buffer.concat(this.fragChunks);
          const msgOp = this.fragOpcode;
          this.fragOpcode = null;
          this.fragChunks = [];
          this.dispatchMessage(msgOp, full);
        }
      }
    }
  }

  private dispatchMessage(opcode: number, payload: Buffer): void {
    if (opcode === 0x1) {
      let parsed: PortalCallWsEvent;
      try {
        parsed = JSON.parse(payload.toString('utf8')) as PortalCallWsEvent;
      } catch {
        return;
      }
      for (const fn of this.eventListeners) {
        try { fn(parsed); } catch { /* ignore listener errors */ }
      }
      return;
    }
    if (opcode === 0x2) {
      const delivered = this.modelSampleRate === PORTAL_AUDIO_SAMPLE_RATE
        ? payload
        : resamplePcm16Mono(payload, PORTAL_AUDIO_SAMPLE_RATE, this.modelSampleRate);
      for (const fn of this.pcmListeners) {
        try { fn(delivered); } catch { /* ignore listener errors */ }
      }
    }
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.uplinkFramer.clear();
    this.cleanupSocketOnly();
    for (const fn of this.closeListeners) {
      try { fn(code, reason); } catch { /* ignore */ }
    }
  }

  private cleanupSocketOnly(): void {
    if (this.pendingSocket) {
      const ps = this.pendingSocket;
      this.pendingSocket = null;
      ps.on('error', () => {
        /* intentional: 清理未完成握手的套接字期间忽略二次网络错误 */
      });
      try { ps.destroy(); } catch { /* intentional: 清理底层套接字时忽略重复销毁异常 */ }
    }
    if (this.socket) {
      const s = this.socket;
      this.socket = null;
      s.on('error', () => {
        /* intentional: 清理已建立套接字期间忽略二次网络错误 */
      });
      try { s.destroy(); } catch { /* intentional: 清理底层套接字时忽略重复销毁异常 */ }
    }
    this.rxBuf = Buffer.alloc(0);
    this.fragOpcode = null;
    this.fragChunks = [];
  }
}
