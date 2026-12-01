// 云电脑的任务调度：一台桌面同一时间只跑一个任务，其余排队。
// 负责把 Agent 循环和任务存储、控制权、提问/回答、停止连起来。
import { runAgent, type AgentHooks } from './agent.ts';
import type { Control } from './control.ts';
import type { AgentModel } from './model.ts';
import type { RunStore } from './runs.ts';
import { FINAL_STATUSES, type BrowserLike, type ControlMode, type ControlState, type DaemonConfig, type Desk, type Run, type ScriptStep, type SubmitRequest } from './types.ts';

export class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ServiceDeps {
  config: DaemonConfig;
  store: RunStore;
  control: Control;
  desk: Desk;
  connectBrowser: () => Promise<BrowserLike & { connected?: boolean }>;
  /** 为一次任务准备模型；没配密钥时抛出说明原因的错误 */
  makeModel: (script?: ScriptStep[]) => AgentModel;
  extraPrompt?: string;
  now?: () => Date;
}

interface Active {
  id: string;
  abort: AbortController;
  done: Promise<void>;
  answer?: (text: string) => void;
}

export class ComputerService {
  private deps: ServiceDeps;
  private active?: Active;
  private scripts = new Map<string, ScriptStep[]>();
  private browser?: BrowserLike & { connected?: boolean };
  private closing = false;

  constructor(deps: ServiceDeps) {
    this.deps = deps;
    // 控制权切换时，把正在跑的任务标成暂停或继续，并在它的轨迹里留一条记录。
    deps.control.onChange((s) => this.onControl(s));
  }

  get activeRun(): Run | undefined {
    return this.active ? this.deps.store.get(this.active.id) : undefined;
  }

  async getBrowser(): Promise<BrowserLike> {
    if (!this.browser || this.browser.connected === false) this.browser = await this.deps.connectBrowser();
    return this.browser;
  }

  submit(req: SubmitRequest): { run: Run; created: boolean } {
    const goal = typeof req.goal === 'string' ? req.goal.trim() : '';
    if (!goal) throw new RequestError(400, '缺少任务目标');
    if (goal.length > 4000) throw new RequestError(400, '任务目标太长（上限 4000 字）');
    const { agent, model } = this.deps.config;
    if (req.script !== undefined) {
      if (!agent.allowScript) throw new RequestError(403, '这台云电脑没有开启脚本模式（agent.allowScript）');
      if (!Array.isArray(req.script) || req.script.some((s) => !s || typeof s.tool !== 'string')) throw new RequestError(400, '脚本格式不对');
    }
    const clamp = (v: unknown, fallback: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback);
    const created = this.deps.store.create(
      { goal, idempotencyKey: typeof req.idempotencyKey === 'string' && req.idempotencyKey ? req.idempotencyKey.slice(0, 120) : undefined },
      { model: req.script || model.provider === 'script' ? 'script' : model.model, maxSteps: clamp(req.maxSteps, agent.maxSteps, 1, 100), timeoutSec: clamp(req.timeoutSec, agent.timeoutSec, 30, 7200) },
    );
    if (created.created) {
      if (req.script) this.scripts.set(created.run.id, req.script);
      const ahead = this.deps.store.queued().length - 1 + (this.active ? 1 : 0);
      this.deps.store.append(created.run.id, { type: 'status', text: ahead > 0 ? `已排队，前面还有 ${ahead} 个任务。` : '已接收。' });
      this.pump();
    }
    return created;
  }

  private pump(): void {
    if (this.active) return;
    const next = this.deps.store.queued()[0];
    if (!next) return;
    const abort = new AbortController();
    const active: Active = { id: next.id, abort, done: Promise.resolve() };
    this.active = active;
    active.done = this.execute(next, active).finally(() => {
      if (this.active === active) this.active = undefined;
      this.scripts.delete(next.id);
      this.pump();
    });
  }

  private onControl(s: ControlState): void {
    const run = this.activeRun;
    if (!run || s.switching || FINAL_STATUSES.includes(run.status)) return;
    if (s.mode === 'human' && run.status === 'running') {
      this.deps.store.append(run.id, { type: 'control', text: '你已手动接管桌面，Agent 暂停。' });
      this.deps.store.update(run.id, { status: 'paused' });
    } else if (s.mode === 'agent' && run.status === 'paused') {
      this.deps.store.append(run.id, { type: 'control', text: '你已交还桌面，Agent 继续。' });
      this.deps.store.update(run.id, { status: 'running' });
    }
  }

  private async execute(run: Run, active: Active): Promise<void> {
    const { store, control, desk, config } = this.deps;
    const now = this.deps.now ?? (() => new Date());
    const finish = (patch: Partial<Run>, event: { type: 'result' | 'error' | 'status'; text: string }) => {
      store.append(run.id, event);
      store.update(run.id, { ...patch, question: undefined, takeover: undefined, endedAt: now().toISOString() });
    };
    let model: AgentModel;
    let browser: BrowserLike;
    try {
      model = this.deps.makeModel(this.scripts.get(run.id));
    } catch (e) {
      return finish({ status: 'failed', error: (e as Error).message }, { type: 'error', text: (e as Error).message });
    }
    try {
      browser = await this.getBrowser();
    } catch (e) {
      const error = `连不上云电脑里的浏览器：${(e as Error).message}`;
      return finish({ status: 'failed', error }, { type: 'error', text: error });
    }
    store.update(run.id, { status: control.get().mode === 'human' ? 'paused' : 'running', startedAt: now().toISOString() });
    store.append(run.id, { type: 'status', text: control.get().mode === 'human' ? '桌面正由你手动接管，等你交还后开始。' : '开始执行。' });

    const hooks: AgentHooks = {
      emit: (event) => {
        store.append(run.id, event);
        const patch: Partial<Run> = {};
        if (event.url) Object.assign(patch, { url: event.url, title: event.title });
        if (event.type === 'step' && event.step) patch.steps = event.step;
        store.update(run.id, patch);
      },
      saveShot: (image) => store.saveShot(run.id, image),
      gate: () => control.waitForAgent(active.abort.signal),
      act: (version, fn) => control.act(version, fn),
      ask: (question, takeover) =>
        new Promise<string>((resolve) => {
          const onAbort = () => resolve('');
          active.abort.signal.addEventListener('abort', onAbort, { once: true });
          active.answer = (text) => {
            active.answer = undefined;
            active.abort.signal.removeEventListener('abort', onAbort);
            store.append(run.id, { type: 'answer', text });
            store.update(run.id, { status: control.get().mode === 'human' ? 'paused' : 'running', question: undefined, takeover: undefined });
            resolve(text);
          };
          store.append(run.id, { type: 'question', text: question });
          store.update(run.id, { status: 'waiting_user', question, takeover });
        }),
    };

    const r = await runAgent({
      goal: run.goal, model, browser, desk, hooks, now,
      maxSteps: run.maxSteps, timeoutSec: run.timeoutSec, signal: active.abort.signal, extraPrompt: this.deps.extraPrompt,
    });
    const common = { steps: r.steps, usage: r.usage };
    if (r.status === 'done') finish({ ...common, status: 'done', result: r.result, sources: r.sources, success: r.success }, { type: 'result', text: r.result ?? '' });
    else if (r.status === 'stopped' && this.closing) {
      // 不是用户停的，是服务在退出：和被杀掉时一样记为中断，调用方据此知道结果不明。
      const error = '云电脑服务重启，任务中断，已做的操作不会自动重做。';
      finish({ ...common, status: 'interrupted', error }, { type: 'error', text: error });
    } else if (r.status === 'stopped') finish({ ...common, status: 'stopped' }, { type: 'status', text: '已停止。' });
    else finish({ ...common, status: 'failed', error: r.error, result: r.result }, { type: 'error', text: r.error ?? '任务失败' });
  }

  /** 停止任务。运行中的任务等 Agent 循环真的退出才算确认停止。 */
  async stop(id: string, waitMs = 10_000): Promise<{ run: Run; confirmed: boolean }> {
    const { store } = this.deps;
    const run = store.get(id);
    if (!run) throw new RequestError(404, '没有这个任务');
    if (FINAL_STATUSES.includes(run.status)) return { run, confirmed: true };
    if (run.status === 'queued' && this.active?.id !== id) {
      store.append(id, { type: 'status', text: '已停止（还没开始执行）。' });
      return { run: store.update(id, { status: 'stopped', endedAt: (this.deps.now ?? (() => new Date()))().toISOString() }), confirmed: true };
    }
    const active = this.active;
    if (!active || active.id !== id) return { run, confirmed: false };
    store.update(id, { status: 'stopping' });
    active.abort.abort();
    return { run: store.get(id)!, confirmed: await settled(active.done, waitMs) };
  }

  answer(id: string, text: string): Run {
    const run = this.deps.store.get(id);
    if (!run) throw new RequestError(404, '没有这个任务');
    if (!text.trim()) throw new RequestError(400, '回答不能为空');
    if (run.status !== 'waiting_user' || this.active?.id !== id || !this.active.answer) throw new RequestError(409, '这个任务现在没有在等回答');
    this.active.answer(text.trim().slice(0, 2000));
    return this.deps.store.get(id)!;
  }

  setControl(mode: ControlMode): Promise<ControlState> {
    if (mode !== 'agent' && mode !== 'human') throw new RequestError(400, 'mode 只能是 agent 或 human');
    return this.deps.control.setMode(mode);
  }

  /** 关闭服务：停掉正在跑的任务并断开浏览器连接。 */
  async close(): Promise<void> {
    this.closing = true;
    if (this.active) {
      this.active.abort.abort();
      await settled(this.active.done, 5_000);
    }
    await this.browser?.close().catch(() => {});
  }
}

/** 在限定时间内等一个 Promise 结束；返回它是否按时结束。 */
function settled(done: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    void done.finally(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
