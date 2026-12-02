// 本机这一侧：经 SSH 隧道访问云电脑常驻服务的客户端。
// 云端端口只监听 127.0.0.1，本机用 ssh -L 把它们转到本机的固定端口；令牌存在本机文件里。
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import type { ControlMode, ControlState, Run, RunEvent, SubmitRequest } from './types.ts';

export interface ComputerOptions {
  enabled: boolean;
  /** 给用户看的名字 */
  name: string;
  /** target 例如 "root@203.0.113.10" 或 ~/.ssh/config 里的主机别名；留空表示不建隧道，直接访问本机端口（开发用） */
  ssh: { target: string; args: string[] };
  /** 隧道在云端连到哪里：Unix 套接字路径，或 host:port。服务接口默认是只有服务用户能进的目录里的套接字 */
  apiTarget: string;
  vncTarget: string;
  /** 隧道在本机的端口 */
  localApiPort: number;
  localVncPort: number;
  tokenFile: string;
  maxSteps: number;
  timeoutSec: number;
}

export const DEFAULT_COMPUTER_OPTIONS: ComputerOptions = {
  enabled: false,
  name: '云电脑',
  ssh: { target: '', args: [] },
  apiTarget: '/run/pa-computer-ctl/api.sock',
  vncTarget: '127.0.0.1:6080',
  localApiPort: 18790,
  localVncPort: 16080,
  tokenFile: 'data/computer/token',
  maxSteps: 40,
  timeoutSec: 1800,
};

/** 连不上云电脑（隧道断了、机器关了）。任务可能仍在云端继续，稍后可以回查。 */
export class ComputerUnreachable extends Error {}

export interface Health {
  ok: boolean;
  uptimeSec: number;
  control: ControlState;
  activeRun: Run | null;
  queued: number;
  browser: { ok: boolean; error?: string };
  desk: { ok: boolean };
  model: { name: string; vision: boolean; ready: boolean; error?: string };
  memory?: { totalMb: number; availableMb: number };
}

export class ComputerClient {
  private baseUrl: string;
  private token: string;
  private doFetch: typeof fetch;

  constructor(opts: { baseUrl: string; token: string; fetch?: typeof fetch }) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.token = opts.token;
    this.doFetch = opts.fetch ?? fetch;
  }

  private async request(method: string, path: string, body?: unknown, timeoutMs = 20_000): Promise<Response> {
    let res: Response;
    try {
      res = await this.doFetch(this.baseUrl + path, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new ComputerUnreachable(`连不上云电脑：${(e as Error).message}`);
    }
    if (res.ok) return res;
    const text = await res.text().catch(() => '');
    let message = text.slice(0, 300);
    try {
      message = JSON.parse(text).error ?? message;
    } catch {
      /* 不是 JSON，用原文 */
    }
    throw new Error(res.status === 401 ? '云电脑不认这个访问令牌，请重新运行 deploy/computer/deploy.sh。' : message || `云电脑返回 HTTP ${res.status}`);
  }

  private async json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    return (await (await this.request(method, path, body, timeoutMs)).json()) as T;
  }

  health(): Promise<Health> {
    return this.json('GET', '/health', undefined, 8_000);
  }
  submit(req: SubmitRequest): Promise<{ run: Run; created: boolean }> {
    return this.json('POST', '/runs', req);
  }
  async run(id: string): Promise<Run> {
    return (await this.json<{ run: Run }>('GET', `/runs/${id}`)).run;
  }
  async runs(limit = 20): Promise<Run[]> {
    return (await this.json<{ runs: Run[] }>('GET', `/runs?limit=${limit}`)).runs;
  }
  /** after 之后的轨迹；waitSec 大于 0 时没有新内容会等一会儿再返回。 */
  events(id: string, after = 0, waitSec = 0): Promise<{ run: Run; events: RunEvent[] }> {
    return this.json('GET', `/runs/${id}/events?after=${after}&wait=${waitSec}`, undefined, (waitSec + 15) * 1000);
  }
  stop(id: string): Promise<{ run: Run; confirmed: boolean }> {
    return this.json('POST', `/runs/${id}/stop`, {}, 20_000);
  }
  async answer(id: string, text: string): Promise<Run> {
    return (await this.json<{ run: Run }>('POST', `/runs/${id}/answer`, { text })).run;
  }
  async control(): Promise<ControlState> {
    return (await this.json<{ control: ControlState }>('GET', '/control')).control;
  }
  async setControl(mode: ControlMode): Promise<ControlState> {
    return (await this.json<{ control: ControlState }>('POST', '/control', { mode }, 40_000)).control;
  }
  async shot(id: string, name: string): Promise<Buffer> {
    return Buffer.from(await (await this.request('GET', `/runs/${id}/shots/${name}`)).arrayBuffer());
  }
  /** 按提交时用的幂等键停止：不知道任务 ID（提交的答复丢了，或提交还没到）时用。 */
  stopByKey(idempotencyKey: string): Promise<{ run: Run | null; confirmed: boolean }> {
    return this.json('POST', '/runs/stop-by-key', { idempotencyKey }, 20_000);
  }
  desktop(): Promise<{ password: string }> {
    return this.json('GET', '/desktop');
  }
}

/** Worker、命令行和工作台用到的客户端方法；测试里用假的实现替换。 */
export type ComputerClientLike = Pick<ComputerClient, 'health' | 'submit' | 'run' | 'runs' | 'events' | 'stop' | 'answer' | 'stopByKey' | 'control' | 'setControl' | 'shot' | 'desktop'>;

export interface ComputerLike {
  readonly opts: ComputerOptions;
  client(): Promise<ComputerClientLike>;
  viewerUrl(viewOnly: boolean): Promise<string>;
  close(): void;
}

const expandHome = (arg: string) => arg.replace(/^~(?=\/)/, homedir()).replace(/=~(?=\/)/, `=${homedir()}`);

/** 一台云电脑：按配置建隧道、读令牌、给出客户端和观看地址。进程内共用一个实例。 */
export class Computer implements ComputerLike {
  readonly opts: ComputerOptions;
  private log: (msg: string) => void;
  private child?: ChildProcess;
  private starting?: Promise<void>;
  private stderr = '';

  constructor(opts: ComputerOptions, log: (msg: string) => void = () => {}) {
    this.opts = opts;
    this.log = log;
  }

  get apiUrl(): string {
    return `http://127.0.0.1:${this.opts.localApiPort}`;
  }

  /**
   * noVNC 观看地址。设置和 VNC 密码都放在 # 后面：不会发给任何服务器，也不进访问日志。
   * viewOnly 只影响网页端是否发送输入；能不能操作以云端的控制模式为准。
   * 查询串里的 mode 没有别的作用，只为让两种模式的地址不同：只改 # 后面的内容浏览器不会重新加载页面，
   * noVNC 就会一直沿用加载时的只读设置。
   */
  async viewerUrl(viewOnly: boolean): Promise<string> {
    const { password } = await (await this.client()).desktop();
    return `http://127.0.0.1:${this.opts.localVncPort}/vnc.html?mode=${viewOnly ? 'view' : 'control'}#autoconnect=true&resize=scale&reconnect=true&view_only=${viewOnly}${password ? `&password=${encodeURIComponent(password)}` : ''}`;
  }

  private token(): string {
    if (!existsSync(this.opts.tokenFile)) throw new Error(`没有云电脑的访问令牌（${this.opts.tokenFile}）。先运行 deploy/computer/deploy.sh 部署。`);
    return readFileSync(this.opts.tokenFile, 'utf8').trim();
  }

  private direct(): ComputerClient {
    return new ComputerClient({ baseUrl: this.apiUrl, token: this.token() });
  }

  private async answering(): Promise<boolean> {
    try {
      await this.direct().health();
      return true;
    } catch (e) {
      if (e instanceof ComputerUnreachable) return false;
      throw e;
    }
  }

  /** 确保隧道可用并返回客户端。隧道已经由别的进程建好时直接复用。 */
  async client(): Promise<ComputerClient> {
    if (!this.opts.enabled) throw new Error('云电脑没有启用。在 config/config.json 里配置 computer.enabled 和 computer.ssh.target。');
    if (!(await this.answering())) {
      if (!this.opts.ssh.target) throw new ComputerUnreachable(`连不上云电脑（${this.apiUrl}），也没有配置 computer.ssh.target。`);
      await (this.starting ??= this.open().finally(() => (this.starting = undefined)));
    }
    return this.direct();
  }

  private async open(): Promise<void> {
    this.child?.kill();
    const { ssh, apiTarget, vncTarget, localApiPort, localVncPort } = this.opts;
    this.stderr = '';
    const child = spawn('ssh', [
      '-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
      ...ssh.args.map(expandHome),
      '-L', `127.0.0.1:${localApiPort}:${apiTarget}`,
      '-L', `127.0.0.1:${localVncPort}:${vncTarget}`,
      ssh.target,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    this.child = child;
    child.stderr!.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString('utf8')).slice(-600)));
    child.once('exit', () => {
      if (this.child === child) this.child = undefined;
    });
    this.log(`云电脑：正在建立 SSH 隧道（${ssh.target}）`);
    // 跨境线路上 SSH 登录偶尔要十几秒，等得宽一些。
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (await this.answering()) return void this.log('云电脑：隧道已就绪');
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    child.kill();
    throw new ComputerUnreachable(`SSH 隧道没有建起来：${this.stderr.trim().split('\n').at(-1) || '等了 45 秒 SSH 还没有连上'}`);
  }

  close(): void {
    this.child?.kill();
    this.child = undefined;
  }
}
