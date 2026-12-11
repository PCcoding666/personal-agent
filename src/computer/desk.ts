// 桌面侧能力：shell、文件、VNC 输入开关。
// 云端分两个进程：常驻服务（持有模型密钥）经 Unix 套接字把请求交给以桌面用户运行的助手，
// 这样 Agent 的 shell 和它读写的文件都在桌面用户的权限里，读不到密钥。
import { spawn, spawnSync } from 'node:child_process';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { appendFile, mkdir, open, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { Desk, ExecResult } from './types.ts';

const OUTPUT_CAP = 200_000;
/** 桌面侧助手一次答复的上限：它在不可信的一侧，不能让一个超长答复撑爆常驻服务 */
const REPLY_CAP = 4_000_000;

/** 交给 shell 的环境变量里去掉令牌、密钥一类的值（本机开发时常驻服务和 shell 是同一个进程身份）。 */
export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!/TOKEN|SECRET|PASSWORD|API_?KEY|CREDENTIAL/i.test(k)) out[k] = v;
  return out;
}

/** 输出过长时保留开头和结尾。 */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.3);
  return `${text.slice(0, head)}\n…（中间省略 ${text.length - max} 字）…\n${text.slice(text.length - (max - head))}`;
}

export interface LocalDeskOptions {
  workDir: string;
  /** VNC 所在的 X 显示，例如 ":1"；不设置时输入开关是空操作（本机开发用） */
  vncDisplay?: string;
  /** 测试时替换成假的命令 */
  xinput?: string;
  vncconfig?: string;
}

/** 在当前进程的身份下直接执行。云端由桌面侧助手使用，本机开发和测试也用它。 */
export class LocalDesk implements Desk {
  private opts: LocalDeskOptions;
  /** 登录环境快照：undefined 表示还没取过；取失败也缓存（login: true），之后一直退回 -lc，正确性优先。 */
  private loginEnvCache: { env: NodeJS.ProcessEnv; login: boolean } | undefined;
  constructor(opts: LocalDeskOptions) {
    this.opts = opts;
  }

  /**
   * 首次 exec 时懒取一次登录 shell 环境：bash -lc 每次启动都要跑一遍 profile（本机 ~1s），
   * 每条命令都付一遍太贵。取到后改用 bash -c + 快照环境，登录时设置的 PATH 等仍然生效。
   * 采集本身也带 scrubEnv(process.env)：登录 profile 和第三方钩子（nvm/conda/direnv 等）
   * 在捕获期同样看不到密钥，与原来每条 -lc 命令的脱敏边界一致。
   * 快照失败（报错、超时、输出解析不出 PATH）时退回原来的 -lc 行为。
   * 边界：快照冻结在首次 exec 时刻，此后父进程新增/修改的环境变量不会进入 shell；
   * 快照只还原「导出的环境变量」，profile 的非环境副作用（umask、ulimit、shell 函数、
   * shopt、未导出变量）相对 -lc 会丢失。密钥在捕获前与缓存时各过滤一次，之后父进程新增的密钥也进不来。
   */
  private loginEnv(): { env: NodeJS.ProcessEnv; login: boolean } {
    if (this.loginEnvCache) return this.loginEnvCache;
    let state = { env: scrubEnv(process.env), login: true };
    try {
      if (!existsSync(this.opts.workDir)) mkdirSync(this.opts.workDir, { recursive: true });
      const r = spawnSync('bash', ['-lc', 'env'], { cwd: this.opts.workDir, encoding: 'utf8', timeout: 10_000, env: scrubEnv(process.env) });
      if (!r.error && r.status === 0 && r.stdout) {
        const captured: NodeJS.ProcessEnv = {};
        let lastKey: string | undefined;
        for (const line of r.stdout.split('\n')) {
          const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
          if (m) {
            captured[m[1]] = m[2];
            lastKey = m[1];
          } else if (lastKey !== undefined && line) {
            // 多行值：env 输出里的续行没有键名，拼回上一个键。
            captured[lastKey] += `\n${line}`;
          }
        }
        if (captured.PATH) state = { env: scrubEnv(captured), login: false };
      }
    } catch {
      /* 快照失败就用 -lc */
    }
    this.loginEnvCache = state;
    return state;
  }

  private path(p: string): string {
    return isAbsolute(p) ? p : resolve(this.opts.workDir, p);
  }

  exec(command: string, opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    return new Promise((done) => {
      const cwd = opts.cwd ? this.path(opts.cwd) : this.opts.workDir;
      if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });
      const { env, login } = this.loginEnv();
      // 独立进程组：超时或停止时连同它启动的子进程一起结束。
      const child = spawn('bash', [login ? '-lc' : '-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
      let stdout = '', stderr = '', timedOut = false, finished = false;
      const kill = () => {
        if (finished || !child.pid) return;
        const group = -child.pid;
        try { process.kill(group, 'SIGTERM'); } catch { /* 已经退出 */ }
        // 2 秒后不管 shell 退没退都再强杀一次整个进程组：shell 可能已经退出，
        // 但它起的后台进程忽略了 SIGTERM 还活着，不能让被停掉的任务留下还在跑的进程。
        setTimeout(() => {
          try { process.kill(group, 'SIGKILL'); } catch { /* 组里已经没有进程 */ }
        }, 2_000).unref();
      };
      const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs ?? 60_000);
      const onAbort = () => kill();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (opts.signal?.aborted) kill();
      child.stdout.on('data', (d: Buffer) => { if (stdout.length < OUTPUT_CAP) stdout += d.toString('utf8'); });
      child.stderr.on('data', (d: Buffer) => { if (stderr.length < OUTPUT_CAP) stderr += d.toString('utf8'); });
      const finish = (code: number | null, extra = '') => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        done({ code, stdout: clip(stdout, OUTPUT_CAP), stderr: clip(stderr + extra, OUTPUT_CAP), timedOut });
      };
      child.on('error', (e) => finish(null, `\n无法启动命令：${e.message}`));
      child.on('close', (code) => finish(code));
    });
  }

  async readFile(p: string, maxBytes = 100_000): Promise<{ path: string; content: string; size: number; truncated: boolean }> {
    const path = this.path(p);
    const size = statSync(path).size;
    const handle = await open(path, 'r');
    try {
      const buf = Buffer.alloc(Math.min(size, maxBytes));
      await handle.read(buf, 0, buf.length, 0);
      if (buf.subarray(0, 4000).includes(0)) return { path, content: `（二进制文件，${size} 字节，不显示内容）`, size, truncated: false };
      return { path, content: buf.toString('utf8'), size, truncated: size > buf.length };
    } finally {
      await handle.close();
    }
  }

  async writeFile(p: string, content: string, append = false): Promise<{ path: string; bytes: number }> {
    const path = this.path(p);
    await mkdir(dirname(path), { recursive: true });
    await (append ? appendFile(path, content) : writeFile(path, content));
    return { path, bytes: Buffer.byteLength(content) };
  }

  /**
   * 开关观看者的鼠标键盘。都在服务端生效，不依赖网页端自觉；Agent 的操作走浏览器调试协议，不受影响。
   * 鼠标：TigerVNC 的 AcceptPointerEvents，可以在运行时修改。
   * 键盘：AcceptKeyEvents 运行时改不了，改为启停 X 里的「TigerVNC keyboard」设备。
   * vncconfig 设置失败时退出码也是 0，所以两项都回读确认。
   */
  async setVncInput(enabled: boolean): Promise<void> {
    if (!this.opts.vncDisplay) return;
    try {
      await this.applyVncInput(enabled);
    } catch (error) {
      // 只切了一半（比如鼠标开了、键盘没开）：退回切换前的状态，不能留下两边都能操作的局面。
      await this.applyVncInput(!enabled).catch(() => {});
      throw error;
    }
  }

  private async applyVncInput(enabled: boolean): Promise<void> {
    const display = this.opts.vncDisplay!;
    const xinput = `DISPLAY=${display} ${this.opts.xinput ?? 'xinput'}`;
    const vncconfig = `DISPLAY=${display} ${this.opts.vncconfig ?? 'vncconfig'} -display ${display}`;
    const v = enabled ? 1 : 0;
    const set = await this.exec(
      [
        `${vncconfig} -set AcceptPointerEvents=${v}`,
        `${xinput} ${enabled ? 'enable' : 'disable'} "TigerVNC keyboard"`,
        // 剪贴板跟着输入一起开关，失败不影响控制权。
        `(${vncconfig} -set AcceptCutText=${v} -set SendCutText=${v} || true)`,
      ].join(' && '),
      { timeoutMs: 10_000 },
    );
    if (set.code !== 0) throw new Error(`切换桌面输入失败：${(set.stderr || set.stdout).trim().slice(0, 200)}`);
    const pointer = (await this.exec(`${vncconfig} -get AcceptPointerEvents`, { timeoutMs: 10_000 })).stdout.trim();
    if (pointer !== String(v)) throw new Error(`桌面的鼠标输入没有切到${enabled ? '打开' : '关闭'}（当前 ${pointer || '未知'}）`);
    const props = await this.exec(`${xinput} list-props "TigerVNC keyboard"`, { timeoutMs: 10_000 });
    const keyboard = props.stdout.match(/Device Enabled[^:]*:\s*(\d)/)?.[1];
    if (keyboard !== String(v)) throw new Error(`桌面的键盘输入没有切到${enabled ? '打开' : '关闭'}（当前 ${keyboard ?? '未知'}）`);
  }
}

type DeskRequest =
  | { op: 'exec'; command: string; cwd?: string; timeoutMs?: number }
  | { op: 'readFile'; path: string; maxBytes?: number }
  | { op: 'writeFile'; path: string; content: string; append?: boolean }
  | { op: 'setVncInput'; enabled: boolean }
  | { op: 'ping' };

/** 桌面侧助手：每个连接一个请求（一行 JSON），答复一行 JSON。连接提前断开时结束正在跑的命令。 */
export function startDeskHelper(socketPath: string, desk: Desk): Promise<Server> {
  if (existsSync(socketPath)) rmSync(socketPath);
  const server = createServer((socket: Socket) => {
    let buffer = '';
    let started = false;
    const abort = new AbortController();
    socket.on('close', () => abort.abort());
    socket.on('error', () => abort.abort());
    socket.on('data', (chunk) => {
      if (started) return;
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      started = true;
      void handle(buffer.slice(0, nl)).then((reply) => socket.end(`${JSON.stringify(reply)}\n`));
    });
    const handle = async (line: string): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> => {
      try {
        const req = JSON.parse(line) as DeskRequest;
        switch (req.op) {
          case 'ping': return { ok: true, value: 'pong' };
          case 'exec': return { ok: true, value: await desk.exec(req.command, { cwd: req.cwd, timeoutMs: req.timeoutMs, signal: abort.signal }) };
          case 'readFile': return { ok: true, value: await desk.readFile(req.path, req.maxBytes) };
          case 'writeFile': return { ok: true, value: await desk.writeFile(req.path, req.content, req.append) };
          case 'setVncInput': await desk.setVncInput(req.enabled); return { ok: true, value: null };
          default: return { ok: false, error: '不支持的操作' };
        }
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    };
  });
  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => done(server));
  });
}

/** 常驻服务用的客户端：把请求转给桌面侧助手。 */
export class SocketDesk implements Desk {
  private socketPath: string;
  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  private call<T>(req: DeskRequest, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((done, reject) => {
      const socket = createConnection(this.socketPath);
      let buffer = '', settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        socket.destroy();
        fn();
      };
      const timer = setTimeout(() => finish(() => reject(new Error('桌面侧助手没有响应'))), timeoutMs);
      const onAbort = () => finish(() => reject(new Error('已停止')));
      signal?.addEventListener('abort', onAbort, { once: true });
      socket.on('connect', () => socket.write(`${JSON.stringify(req)}\n`));
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.length > REPLY_CAP) finish(() => reject(new Error('桌面侧助手的答复过长，已断开')));
      });
      socket.on('error', (e) => finish(() => reject(new Error(`连不上桌面侧助手：${e.message}`))));
      socket.on('end', () => finish(() => {
        try {
          const reply = JSON.parse(buffer) as { ok: boolean; value?: T; error?: string };
          if (reply.ok) done(reply.value as T);
          else reject(new Error(reply.error ?? '桌面侧助手报错'));
        } catch {
          reject(new Error('桌面侧助手的答复不完整'));
        }
      }));
    });
  }

  exec(command: string, opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    return this.call({ op: 'exec', command, cwd: opts.cwd, timeoutMs }, timeoutMs + 10_000, opts.signal);
  }
  readFile(path: string, maxBytes?: number) {
    return this.call<{ path: string; content: string; size: number; truncated: boolean }>({ op: 'readFile', path, maxBytes }, 15_000);
  }
  writeFile(path: string, content: string, append?: boolean) {
    return this.call<{ path: string; bytes: number }>({ op: 'writeFile', path, content, append }, 15_000);
  }
  async setVncInput(enabled: boolean): Promise<void> {
    await this.call({ op: 'setVncInput', enabled }, 15_000);
  }
  async ping(): Promise<boolean> {
    return this.call<string>({ op: 'ping' }, 3_000).then(() => true, () => false);
  }
}
