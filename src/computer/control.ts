// 桌面控制权：任何时刻只有一个输入控制者——云端接管（Agent）或手动接管（我）。
// 每次切换版本号加一；Agent 的动作带着它读页面时的版本号来执行，版本变了就拒绝，
// 所以用户接管之后，之前排着的旧动作不会落到新页面上。
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { ControlMode, ControlState } from './types.ts';

export class ControlError extends Error {}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface ControlOptions {
  file?: string;
  setInput: (enabled: boolean) => Promise<void>;
  now?: () => Date;
  /** 启动时设置桌面输入的重试次数和间隔（桌面侧助手可能比常驻服务晚就绪） */
  initRetries?: number;
  initRetryMs?: number;
  /** 接管时先给 Agent 当前动作多少时间自己结束，之后才打断其中可以打断的部分（终端命令） */
  graceMs?: number;
}

export class Control {
  private opts: ControlOptions;
  private now: () => Date;
  private state: ControlState;
  private busy = false;
  /** 正在执行的动作的打断信号 */
  private current?: AbortController;
  /** 桌面输入的实际开关和保存的模式是否一致还没确认（启动时没设成功） */
  private inputUnknown = false;
  private idleWaiters: (() => void)[] = [];
  private agentWaiters: (() => void)[] = [];
  private listeners = new Set<(s: ControlState) => void>();

  constructor(opts: ControlOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => new Date());
    this.state = { mode: 'agent', version: 1, switching: false, changedAt: this.now().toISOString() };
    if (opts.file && existsSync(opts.file)) {
      try {
        const saved = JSON.parse(readFileSync(opts.file, 'utf8')) as ControlState;
        if ((saved.mode === 'agent' || saved.mode === 'human') && Number.isInteger(saved.version)) {
          // 重启不把控制权交回 Agent：用户接管着就继续由用户接管。版本号加一，重启前发出的动作全部作废。
          this.state = { mode: saved.mode, version: saved.version + 1, switching: false, changedAt: saved.changedAt };
        }
      } catch {
        /* 文件损坏：按默认的 Agent 模式开始 */
      }
    }
  }

  /** 启动时把保存的模式落到桌面上（观看者的鼠标键盘开或关）。失败会重试，仍失败就记下来，下次切换时再设。 */
  async init(): Promise<void> {
    const attempts = this.opts.initRetries ?? 15;
    for (let i = 0; i < attempts; i++) {
      try {
        await this.opts.setInput(this.state.mode === 'human');
        this.inputUnknown = false;
        this.state.lastError = undefined;
        return this.persist();
      } catch (e) {
        this.inputUnknown = true;
        this.state.lastError = `启动时没能设置桌面输入，实际的输入开关可能和显示的模式不一致。再切换一次控制模式可以重设：${(e as Error).message}`;
        if (i < attempts - 1) await sleep(this.opts.initRetryMs ?? 1000);
      }
    }
    this.persist();
  }

  get(): ControlState {
    return { ...this.state };
  }

  onChange(fn: (s: ControlState) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** 保存并通知。写盘或监听器出错都不能打断状态切换本身，否则控制权会卡在半途。 */
  private persist(): void {
    if (this.opts.file) {
      try {
        writeFileSync(`${this.opts.file}.tmp`, JSON.stringify(this.state));
        renameSync(`${this.opts.file}.tmp`, this.opts.file);
      } catch (e) {
        this.state.lastError ??= `控制权状态没能写盘（重启后可能回到上一次保存的模式）：${(e as Error).message}`;
      }
    }
    for (const fn of this.listeners) {
      try {
        fn(this.get());
      } catch {
        /* 监听器出错不影响控制权 */
      }
    }
  }

  /** Agent 现在能不能以这个版本号开始一个动作。检查和占用在同一个同步段里完成。 */
  private tryBegin(version: number): AbortController | undefined {
    if (this.busy || this.state.switching || this.state.mode !== 'agent' || version !== this.state.version) return undefined;
    this.busy = true;
    return (this.current = new AbortController());
  }

  private end(): void {
    this.busy = false;
    this.current = undefined;
    for (const fn of this.idleWaiters.splice(0)) fn();
  }

  /**
   * 在控制版本仍是 version 时执行一个动作。fn 收到的信号在用户请求接管、而动作迟迟不结束时触发，
   * 耗时的终端命令应该据此提前结束。
   */
  async act<T>(version: number, fn: (interrupt: AbortSignal) => Promise<T>): Promise<{ stale: true } | { stale: false; value: T }> {
    const action = this.tryBegin(version);
    if (!action) return { stale: true };
    try {
      return { stale: false, value: await fn(action.signal) };
    } finally {
      this.end();
    }
  }

  /** 等到轮到 Agent（不在接管中，也不在切换中），返回当前版本号。signal 中止时立即返回。 */
  waitForAgent(signal?: AbortSignal): Promise<number> {
    return new Promise((done) => {
      const check = () => {
        if (signal?.aborted || (this.state.mode === 'agent' && !this.state.switching)) {
          signal?.removeEventListener('abort', check);
          done(this.state.version);
        } else this.agentWaiters.push(check);
      };
      signal?.addEventListener('abort', check, { once: true });
      check();
    });
  }

  private wakeAgent(): void {
    for (const fn of this.agentWaiters.splice(0)) fn();
  }

  private waitIdle(timeoutMs: number): Promise<boolean> {
    if (!this.busy) return Promise.resolve(true);
    return new Promise((done) => {
      const finish = () => {
        clearTimeout(timer);
        done(true);
      };
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter((f) => f !== finish);
        done(false);
      }, timeoutMs);
      this.idleWaiters.push(finish);
    });
  }

  /**
   * 切换控制模式。确认对方已经停手、桌面输入已经切过去之后才改模式；
   * 任何一步失败都保持原来的控制者，并把原因记在 lastError 里。
   */
  async setMode(mode: ControlMode, timeoutMs = 20_000): Promise<ControlState> {
    if (this.state.switching) throw new ControlError('正在切换控制权，请稍候。');
    // 模式相同通常什么都不用做；但启动时没设成功的话，借这次请求把桌面输入重设一遍。
    if (this.state.mode === mode && !this.inputUnknown) return this.get();
    this.state.switching = true;
    this.state.lastError = undefined;
    this.persist();
    const fail = (message: string): never => {
      this.state.switching = false;
      this.state.lastError = message;
      this.persist();
      this.wakeAgent();
      throw new ControlError(message);
    };
    if (mode === 'human') {
      // 先让 Agent 停手：switching 已经挡住新动作。正在执行的那一个先等它自己结束；
      // 等不到就打断其中能打断的部分（长时间的终端命令），再等它收尾。
      if (!(await this.waitIdle(this.opts.graceMs ?? 3_000))) {
        this.current?.abort();
        if (!(await this.waitIdle(timeoutMs))) fail(`Agent 当前的动作没有在 ${Math.round(timeoutMs / 1000)} 秒内结束，控制权仍在 Agent。`);
      }
    }
    try {
      await this.opts.setInput(mode === 'human');
    } catch (e) {
      fail(mode === 'human' ? `没能打开桌面输入，控制权仍在 Agent：${(e as Error).message}` : `没能关闭桌面输入，控制权仍在你手里：${(e as Error).message}`);
    }
    this.inputUnknown = false;
    this.state = { mode, version: this.state.version + 1, switching: false, changedAt: this.now().toISOString() };
    this.persist();
    this.wakeAgent();
    return this.get();
  }
}
