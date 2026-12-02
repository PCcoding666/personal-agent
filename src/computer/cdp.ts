// Chrome DevTools Protocol 的最小客户端：一条到浏览器的 WebSocket，用扁平会话（sessionId）区分标签页。
// 只用 Node 内置的 WebSocket，不引入 puppeteer / playwright。

type Listener = (params: any, sessionId?: string) => void;

interface Pending {
  resolve(value: any): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class CdpError extends Error {}

export class CdpConnection {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Set<Listener>>();
  private closeListeners = new Set<() => void>();
  closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => this.onMessage(String((event as MessageEvent).data)));
    ws.addEventListener('close', () => this.onClose());
    ws.addEventListener('error', () => this.onClose());
  }

  static connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new CdpError(`连接浏览器超时：${wsUrl}`));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CdpConnection(ws));
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new CdpError(`连接浏览器失败：${wsUrl}`));
      }, { once: true });
    });
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new CdpError('浏览器连接已断开'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`浏览器没有在 ${Math.round(timeoutMs / 1000)} 秒内响应 ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** 订阅事件；返回取消订阅的函数。 */
  on(method: string, fn: Listener): () => void {
    let set = this.listeners.get(method);
    if (!set) this.listeners.set(method, (set = new Set()));
    set.add(fn);
    return () => void set.delete(fn);
  }

  onClosed(fn: () => void): void {
    this.closeListeners.add(fn);
  }

  close(): void {
    if (!this.closed) this.ws.close();
    this.onClose();
  }

  private onMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new CdpError(msg.error.message ?? 'CDP 错误'));
      else p.resolve(msg.result);
      return;
    }
    if (typeof msg.method === 'string') {
      for (const fn of this.listeners.get(msg.method) ?? []) {
        try {
          fn(msg.params, msg.sessionId);
        } catch {
          /* 监听器出错不影响连接 */
        }
      }
    }
  }

  private onClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new CdpError('浏览器连接已断开'));
    }
    this.pending.clear();
    for (const fn of this.closeListeners) fn();
  }
}

/** 由调试地址（http://127.0.0.1:9222）取浏览器级 WebSocket 地址。 */
export async function browserWsUrl(debugUrl: string, timeoutMs = 5_000): Promise<string> {
  const base = new URL(debugUrl);
  const res = await fetch(new URL('/json/version', base), { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new CdpError(`浏览器调试端口返回 HTTP ${res.status}`);
  const info = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!info.webSocketDebuggerUrl) throw new CdpError('浏览器调试端口没有给出 WebSocket 地址');
  // Chrome 报的是它自己看到的主机名；经端口转发访问时换成调用方用的主机和端口。
  const ws = new URL(info.webSocketDebuggerUrl);
  ws.host = base.host;
  return ws.href;
}
