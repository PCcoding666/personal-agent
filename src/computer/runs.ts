// 任务（run）的持久化：每个 run 一个目录，run.json 是当前状态，events.jsonl 是只追加的轨迹，shots/ 是每步截图。
// 调用方断线后可以按 runId 回查；服务重启时还没结束的 run 标为中断，不自动重放。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { FINAL_STATUSES, type Run, type RunEvent, type SubmitRequest } from './types.ts';

const KEEP_RUNS = 200;
const KEEP_CANCELLED_KEYS = 500;

export class RunStore {
  private dir: string;
  private now: () => Date;
  private runs = new Map<string, Run>();
  private byKey = new Map<string, string>();
  private events = new Map<string, RunEvent[]>();
  private waiters = new Map<string, Set<() => void>>();
  /** 在提交到达之前就被取消的幂等键：之后带这个键的提交不再执行 */
  private cancelled: string[] = [];

  constructor(dir: string, now: () => Date = () => new Date()) {
    this.dir = dir;
    this.now = now;
    mkdirSync(dir, { recursive: true });
    try {
      const saved = JSON.parse(readFileSync(join(dir, 'cancelled-keys.json'), 'utf8'));
      if (Array.isArray(saved)) this.cancelled = saved.filter((k) => typeof k === 'string');
    } catch {
      /* 还没有这个文件 */
    }
    for (const id of readdirSync(dir)) {
      try {
        const run = JSON.parse(readFileSync(join(dir, id, 'run.json'), 'utf8')) as Run;
        this.runs.set(run.id, run);
        if (run.idempotencyKey) this.byKey.set(run.idempotencyKey, run.id);
      } catch {
        /* 不是 run 目录或文件损坏，跳过 */
      }
    }
    // 上次进程退出时还没结束的任务：结果不明，交给调用方决定，不重跑。
    for (const run of [...this.runs.values()]) {
      if (FINAL_STATUSES.includes(run.status)) continue;
      const error = run.status === 'queued' ? '云电脑服务重启，任务还没开始就中断了。' : '云电脑服务重启，任务中断，已做的操作不会自动重做。';
      this.append(run.id, { type: 'error', text: error });
      this.update(run.id, { status: 'interrupted', error, endedAt: this.now().toISOString() });
    }
    this.prune();
  }

  private prune(): void {
    const old = [...this.runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(KEEP_RUNS);
    for (const run of old) {
      if (!FINAL_STATUSES.includes(run.status)) continue;
      this.runs.delete(run.id);
      if (run.idempotencyKey) this.byKey.delete(run.idempotencyKey);
      this.events.delete(run.id);
      rmSync(join(this.dir, run.id), { recursive: true, force: true });
    }
  }

  private persist(run: Run): void {
    const file = join(this.dir, run.id, 'run.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(run, null, 2));
    renameSync(`${file}.tmp`, file);
  }

  byIdempotencyKey(key: string): Run | undefined {
    const id = this.byKey.get(key);
    return id ? this.runs.get(id) : undefined;
  }

  /** 记下一个被取消的幂等键（对应的提交还没到）。 */
  cancelKey(key: string): void {
    if (this.cancelled.includes(key)) return;
    this.cancelled = [...this.cancelled, key].slice(-KEEP_CANCELLED_KEYS);
    writeFileSync(join(this.dir, 'cancelled-keys.json'), JSON.stringify(this.cancelled));
  }

  isCancelledKey(key: string): boolean {
    return this.cancelled.includes(key);
  }

  /** 新建任务；同一个幂等键重复提交时返回已有的那个。 */
  create(req: SubmitRequest, defaults: { model: string; maxSteps: number; timeoutSec: number }): { run: Run; created: boolean } {
    const existing = req.idempotencyKey ? this.byKey.get(req.idempotencyKey) : undefined;
    if (existing) return { run: this.runs.get(existing)!, created: false };
    const at = this.now().toISOString();
    const run: Run = {
      id: `run_${randomBytes(6).toString('hex')}`,
      goal: req.goal,
      status: 'queued',
      createdAt: at,
      updatedAt: at,
      idempotencyKey: req.idempotencyKey,
      model: defaults.model,
      maxSteps: defaults.maxSteps,
      timeoutSec: defaults.timeoutSec,
      steps: 0,
      eventCount: 0,
      usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0 },
    };
    mkdirSync(join(this.dir, run.id, 'shots'), { recursive: true });
    this.runs.set(run.id, run);
    if (run.idempotencyKey) this.byKey.set(run.idempotencyKey, run.id);
    this.events.set(run.id, []);
    this.persist(run);
    if (this.runs.size > KEEP_RUNS + 20) this.prune();
    return { run, created: true };
  }

  get(id: string): Run | undefined {
    return this.runs.get(id);
  }

  list(limit = 20): Run[] {
    return [...this.runs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }

  queued(): Run[] {
    return [...this.runs.values()].filter((r) => r.status === 'queued').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  update(id: string, patch: Partial<Run>): Run {
    const run = this.runs.get(id);
    if (!run) throw new Error(`没有这个任务：${id}`);
    Object.assign(run, patch, { updatedAt: this.now().toISOString() });
    this.persist(run);
    this.wake(id);
    return run;
  }

  private load(id: string): RunEvent[] {
    let list = this.events.get(id);
    if (list) return list;
    list = [];
    const file = join(this.dir, id, 'events.jsonl');
    if (existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          list.push(JSON.parse(line) as RunEvent);
        } catch {
          /* 写到一半的行，忽略 */
        }
      }
    }
    this.events.set(id, list);
    return list;
  }

  append(id: string, event: Omit<RunEvent, 'seq' | 'at'>): RunEvent {
    const run = this.runs.get(id);
    if (!run) throw new Error(`没有这个任务：${id}`);
    const list = this.load(id);
    const full: RunEvent = { seq: list.length + 1, at: this.now().toISOString(), ...event };
    list.push(full);
    appendFileSync(join(this.dir, id, 'events.jsonl'), `${JSON.stringify(full)}\n`);
    run.eventCount = list.length;
    this.wake(id);
    return full;
  }

  eventsAfter(id: string, after = 0): RunEvent[] {
    if (!this.runs.has(id)) throw new Error(`没有这个任务：${id}`);
    return this.load(id).filter((e) => e.seq > after);
  }

  private wake(id: string): void {
    const set = this.waiters.get(id);
    if (!set) return;
    this.waiters.delete(id);
    for (const fn of set) fn();
  }

  /** 长轮询：有新事件、状态变化或超时就返回。 */
  waitForChange(id: string, timeoutMs: number): Promise<void> {
    return new Promise((done) => {
      let set = this.waiters.get(id);
      if (!set) this.waiters.set(id, (set = new Set()));
      const finish = () => {
        clearTimeout(timer);
        done();
      };
      const timer = setTimeout(() => {
        set.delete(finish);
        done();
      }, timeoutMs);
      set.add(finish);
    });
  }

  saveShot(id: string, image: Buffer): string | undefined {
    const dir = join(this.dir, id, 'shots');
    if (!existsSync(dir)) return undefined;
    const name = `${String(readdirSync(dir).length + 1).padStart(4, '0')}.jpg`;
    writeFileSync(join(dir, name), image);
    return name;
  }

  shotPath(id: string, name: string): string | undefined {
    if (!this.runs.has(id) || !/^\d{4}\.jpg$/.test(name)) return undefined;
    const file = join(this.dir, id, 'shots', name);
    return existsSync(file) ? file : undefined;
  }
}
