// 桌面控制权：任何时刻只有一个输入控制者——云端接管（Agent）或手动接管（我）。
// 每次切换版本号加一；Agent 的动作带着它读页面时的版本号来执行，版本变了就拒绝，
// 所以用户接管之后，之前排着的旧动作不会落到新页面上。
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { ControlMode, ControlState } from './types.ts';

export class ControlError extends Error {}

export class Control {
  private file?: string;
  private setInput: (enabled: boolean) => Promise<void>;
  private now: () => Date;
  private state: ControlState;
  private busy = false;
  private idleWaiters: (() => void)[] = [];
  private agentWaiters: (() => void)[] = [];
  private listeners = new Set<(s: ControlState) => void>();

  constructor(opts: { file?: string; setInput: (enabled: boolean) => Promise<void>; now?: () => Date }) {
    this.file = opts.file;
    this.setInput = opts.setInput;
    this.now = opts.now ?? (() => new Date());
    this.state = { mode: 'agent', version: 1, switching: false, changedAt: this.now().toISOString() };
    if (this.file && existsSync(this.file)) {
      try {
        const saved = JSON.parse(readFileSync(this.file, 'utf8')) as ControlState;
        if ((saved.mode === 'agent' || saved.mode === 'human') && Number.isInteger(saved.version)) {
          // 重启不把控制权交回 Agent：用户接管着就继续由用户接管。版本号加一，重启前发出的动作全部作废。
          this.state = { mode: saved.mode, version: saved.version + 1, switching: false, changedAt: saved.changedAt };
        }
      } catch {
        /* 文件损坏：按默认的 Agent 模式开始 */
      }
    }
  }

  /** 启动时把保存的模式落到桌面上（VNC 输入开或关）。 */
  async init(): Promise<void> {
    try {
      await this.setInput(this.state.mode === 'human');
      this.state.lastError = undefined;
    } catch (e) {
      this.state.lastError = `启动时没能设置桌面输入：${(e as Error).message}`;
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

  private persist(): void {
    if (this.file) {
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.state));
      renameSync(`${this.file}.tmp`, this.file);
    }
    for (const fn of this.listeners) fn(this.get());
  }

  /** Agent 现在能不能以这个版本号开始一个动作。检查和占用在同一个同步段里完成。 */
  private tryBegin(version: number): boolean {
    if (this.busy || this.state.switching || this.state.mode !== 'agent' || version !== this.state.version) return false;
    this.busy = true;
    return true;
  }

  private end(): void {
    this.busy = false;
    for (const fn of this.idleWaiters.splice(0)) fn();
  }

  async act<T>(version: number, fn: () => Promise<T>): Promise<{ stale: true } | { stale: false; value: T }> {
    if (!this.tryBegin(version)) return { stale: true };
    try {
      return { stale: false, value: await fn() };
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
    if (this.state.mode === mode) return this.get();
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
      // 先让 Agent 停手：switching 已经挡住新动作，这里等正在执行的那一个结束。
      if (!(await this.waitIdle(timeoutMs))) fail(`Agent 当前的动作没有在 ${Math.round(timeoutMs / 1000)} 秒内结束，控制权仍在 Agent。`);
      try {
        await this.setInput(true);
      } catch (e) {
        fail(`没能打开桌面输入，控制权仍在 Agent：${(e as Error).message}`);
      }
    } else {
      try {
        await this.setInput(false);
      } catch (e) {
        fail(`没能关闭桌面输入，控制权仍在你手里：${(e as Error).message}`);
      }
    }
    this.state = { mode, version: this.state.version + 1, switching: false, changedAt: this.now().toISOString() };
    this.persist();
    this.wakeAgent();
    return this.get();
  }
}
