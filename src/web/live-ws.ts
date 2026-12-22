// 零外部依赖的 RFC 6455 本地 WebSocket 服务端升级器：专用于 /api/live/gemini-ws，
// 让浏览器通过 PA 后端纯 TCP 代理（127.0.0.1:7890）直连 Google Gemini Live Interactions WS，免 UDP/TUN。
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

export interface LocalWsConnection {
  sendText(text: string): void;
  close(code?: number, reason?: string): void;
  onMessage(fn: (text: string) => void): void;
  onClose(fn: (code: number, reason: string) => void): void;
}

function buildFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* ignore */ }
  socket.destroy();
}

export function acceptLocalWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer): LocalWsConnection | undefined {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !key.trim()) {
    rejectUpgrade(socket, 400, 'Bad Request');
    return undefined;
  }
  const accept = createHash('sha1').update(key.trim() + WS_MAGIC).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;
  let fragChunks: Buffer[] = [];
  const msgListeners: Array<(text: string) => void> = [];
  const closeListeners: Array<(code: number, reason: string) => void> = [];

  const finishClose = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) {
      try { fn(code, reason); } catch { /* ignore */ }
    }
  };

  const sendRaw = (opcode: number, payload: Buffer) => {
    if (closed || socket.destroyed) return;
    try {
      socket.write(buildFrame(opcode, payload));
    } catch {
      finishClose(1006, 'write_error');
    }
  };

  const close = (code = 1000, reason = '') => {
    if (closed) return;
    const reasonBuf = Buffer.from(reason.slice(0, 120), 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    sendRaw(0x8, payload);
    finishClose(code, reason);
    try { socket.end(); } catch { /* ignore */ }
  };

  const parseLoop = () => {
    while (!closed && buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          close(1009, 'message too large');
          return;
        }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_FRAME_BYTES) {
        close(1009, 'message too large');
        return;
      }
      if (!masked) {
        close(1002, 'client frames must be masked');
        return;
      }
      const need = offset + 4 + len;
      if (buf.length < need) return;

      const mask = buf.subarray(offset, offset + 4);
      const raw = Buffer.from(buf.subarray(offset + 4, need));
      buf = buf.subarray(need);

      for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i & 3];

      if (opcode === 0x8) {
        const code = raw.length >= 2 ? raw.readUInt16BE(0) : 1000;
        const reason = raw.length > 2 ? raw.subarray(2).toString('utf8') : '';
        close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        sendRaw(0xa, raw); // Pong
        continue;
      }
      if (opcode === 0xa) continue; // Pong

      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        fragChunks.push(raw);
        if (fin) {
          const full = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
          fragChunks = [];
          const text = full.toString('utf8');
          for (const fn of msgListeners) {
            try { fn(text); } catch { /* ignore */ }
          }
        }
      }
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    parseLoop();
  });
  socket.on('close', () => finishClose(1006, 'socket_closed'));
  socket.on('error', () => finishClose(1006, 'socket_error'));

  if (buf.length) parseLoop();

  return {
    sendText(text: string) {
      sendRaw(0x1, Buffer.from(text, 'utf8'));
    },
    close,
    onMessage(fn) { msgListeners.push(fn); },
    onClose(fn) { closeListeners.push(fn); },
  };
}
