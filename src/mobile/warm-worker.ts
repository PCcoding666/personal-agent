import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

/** Warm standby process must finish importing within 10s, else it is killed and rebuilt. */
export const WARM_READY_TIMEOUT_MS = 10_000;
/** Fast liveness probe before claiming a ready standby (hard-capped by WARM_READY_TIMEOUT_MS). */
export const WARM_PING_TIMEOUT_MS = 1_500;
/** Max wait when a task arrives while a standby is already mid-warmup; beyond this, fall back to clean cold spawn. */
export const WARM_CLAIM_WAIT_MS = 2_000;
/** Recycle idle standbys periodically so memory and caches stay fresh. */
export const WARM_IDLE_TTL_MS = 15 * 60_000;
/** Cooldown after consecutive warmup failures so a broken Python binary never fork-bombs. */
export const WARM_REBUILD_COOLDOWN_MS = 30_000;
const MAX_CONSECUTIVE_FAILURES = 3;

export interface WarmStandbySpec {
  python: string;
  scriptPath?: string;
  apiKeyEnv?: string;
  env?: NodeJS.ProcessEnv;
}

export interface WarmEligibilityInput {
  warmWorker?: boolean;
  privateFormOnly?: true;
  mode: 'preview' | 'doctor' | 'take_ticket' | 'commit_action';
}

export interface WarmEligibilityResult {
  eligible: boolean;
  reason?: string;
}

export interface WarmClaimResult {
  child?: ChildProcess;
  importMs?: number;
  waitMs?: number;
  fallbackReason?: string;
  usedWarm: boolean;
}

export interface WarmHealthResult {
  ok: boolean;
  reason?: string;
  latencyMs?: number;
}

export interface WarmSlotSnapshot {
  state: 'idle' | 'warming' | 'ready';
  pid?: number;
  importMs?: number;
  lastFailureReason?: string;
  consecutiveFailures: number;
  rebuildCount: number;
}

export interface WarmPoolOptions {
  readyTimeoutMs?: number;
  pingTimeoutMs?: number;
  claimWaitMs?: number;
  idleTtlMs?: number;
  rebuildCooldownMs?: number;
  defaultScriptPath?: string;
}

interface PendingPing {
  id: string;
  resolve: (res: WarmHealthResult) => void;
  timer: ReturnType<typeof setTimeout>;
  startedAt: number;
}

interface StandbySlot {
  key: string;
  python: string;
  scriptPath: string;
  envHash: string;
  apiKeyDigests: Map<string, string>;
  state: 'idle' | 'warming' | 'ready';
  child?: ChildProcess;
  pid?: number;
  importMs?: number;
  createdAt?: number;
  readyAt?: number;
  readyPromise?: Promise<boolean>;
  resolveReady?: (ok: boolean) => void;
  readyTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
  pendingPing?: PendingPing;
  stdoutBuf: string;
  stderrBuf: string;
  stdoutDecoder?: StringDecoder;
  stderrDecoder?: StringDecoder;
  onStdout?: (chunk: Buffer | string) => void;
  onStderr?: (chunk: Buffer | string) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  onError?: (err: Error) => void;
  lastFailureReason?: string;
  lastFailureAt?: number;
  consecutiveFailures: number;
  rebuildCount: number;
  autoReplenish: boolean;
}

export function isWarmStandbyEligible(req: WarmEligibilityInput): WarmEligibilityResult {
  if (req.warmWorker === false) {
    return { eligible: false, reason: '已显式关闭预热进程（warmWorker=false）' };
  }
  if (req.privateFormOnly === true) {
    return { eligible: false, reason: '私密表单填写强制使用全新单次进程，不复用预热池' };
  }
  if (req.mode === 'commit_action' || req.mode === 'take_ticket') {
    return { eligible: false, reason: '高风险写操作与取号强制使用全新单次进程，不复用预热池' };
  }
  return { eligible: true };
}

const EMPTY_DIGEST = createHash('sha256').update('').digest('hex').slice(0, 16);

function digestValue(value: string | undefined): string {
  if (!value) return EMPTY_DIGEST;
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function captureApiKeyDigests(env: NodeJS.ProcessEnv, apiKeyEnv?: string): Map<string, string> {
  const digests = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (v && /(?:KEY|TOKEN|SECRET)/i.test(k)) {
      digests.set(k, digestValue(v));
    }
  }
  if (apiKeyEnv) {
    digests.set(apiKeyEnv, digestValue(env[apiKeyEnv]));
  }
  return digests;
}

function computeEnvFingerprint(env: NodeJS.ProcessEnv): string {
  const keys = [
    'PATH',
    'VIRTUAL_ENV',
    'PYTHONPATH',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'PA_MOBILE_PUBLIC_RESULT_OCR',
  ];
  const hash = createHash('sha256');
  for (const k of keys) {
    hash.update(k).update('=').update(env[k] ?? '').update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

function slotEnvMatches(
  slot: Pick<StandbySlot, 'envHash' | 'apiKeyDigests'>,
  env: NodeJS.ProcessEnv,
  envHash: string,
  apiKeyEnv?: string,
): boolean {
  if (slot.envHash !== envHash) return false;
  if (apiKeyEnv) {
    const expected = slot.apiKeyDigests.get(apiKeyEnv) ?? EMPTY_DIGEST;
    if (expected !== digestValue(env[apiKeyEnv])) return false;
  }
  return true;
}

export function killProcessGroup(child: ChildProcess | undefined, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (!child || child.pid === undefined) return;
  const processGroup = process.platform !== 'win32';
  try {
    if (processGroup) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      try {
        child.kill(signal);
      } catch {
        /* ignore */
      }
    }
  }
}

export class WarmMobileWorkerPool {
  private readonly slots = new Map<string, StandbySlot>();
  private readonly readyTimeoutMs: number;
  private readonly pingTimeoutMs: number;
  private readonly claimWaitMs: number;
  private readonly idleTtlMs: number;
  private readonly rebuildCooldownMs: number;
  private readonly defaultScriptPath: string;
  private disposed = false;

  constructor(opts: WarmPoolOptions = {}) {
    this.readyTimeoutMs = Math.max(100, opts.readyTimeoutMs ?? WARM_READY_TIMEOUT_MS);
    this.pingTimeoutMs = Math.min(this.readyTimeoutMs, Math.max(100, opts.pingTimeoutMs ?? WARM_PING_TIMEOUT_MS));
    this.claimWaitMs = Math.max(50, opts.claimWaitMs ?? WARM_CLAIM_WAIT_MS);
    this.idleTtlMs = Math.max(1_000, opts.idleTtlMs ?? WARM_IDLE_TTL_MS);
    this.rebuildCooldownMs = Math.max(100, opts.rebuildCooldownMs ?? WARM_REBUILD_COOLDOWN_MS);
    this.defaultScriptPath = resolve(opts.defaultScriptPath ?? 'scripts/mobile/run.py');
  }

  private resolveSpec(spec: WarmStandbySpec) {
    const python = resolve(spec.python);
    const scriptPath = resolve(spec.scriptPath ?? this.defaultScriptPath);
    const env = spec.env ?? process.env;
    const envHash = computeEnvFingerprint(env);
    const key = `${python}\0${scriptPath}`;
    return { key, python, scriptPath, env, envHash, apiKeyEnv: spec.apiKeyEnv };
  }

  hasSlot(spec: WarmStandbySpec): boolean {
    const { key } = this.resolveSpec(spec);
    return this.slots.has(key);
  }

  status(spec: WarmStandbySpec): WarmSlotSnapshot {
    const { key } = this.resolveSpec(spec);
    const slot = this.slots.get(key);
    if (!slot) {
      return { state: 'idle', consecutiveFailures: 0, rebuildCount: 0 };
    }
    return {
      state: slot.state,
      pid: slot.pid,
      importMs: slot.importMs,
      lastFailureReason: slot.lastFailureReason,
      consecutiveFailures: slot.consecutiveFailures,
      rebuildCount: slot.rebuildCount,
    };
  }

  /** Start prewarming one clean single-use standby in the background (idempotent if already warming/ready). */
  prewarm(spec: WarmStandbySpec, opts: { autoReplenish?: boolean; force?: boolean } = {}): boolean {
    if (this.disposed) return false;
    const resolved = this.resolveSpec(spec);
    if (!existsSync(resolved.python) || !existsSync(resolved.scriptPath)) return false;

    let slot = this.slots.get(resolved.key);
    if (!slot) {
      slot = {
        key: resolved.key,
        python: resolved.python,
        scriptPath: resolved.scriptPath,
        envHash: resolved.envHash,
        apiKeyDigests: captureApiKeyDigests(resolved.env, resolved.apiKeyEnv),
        state: 'idle',
        stdoutBuf: '',
        stderrBuf: '',
        consecutiveFailures: 0,
        rebuildCount: 0,
        autoReplenish: opts.autoReplenish ?? true,
      };
      this.slots.set(resolved.key, slot);
    } else if (opts.autoReplenish !== undefined) {
      slot.autoReplenish = opts.autoReplenish;
    }

    if (!opts.force && (slot.state === 'warming' || slot.state === 'ready')) {
      if (
        slotEnvMatches(slot, resolved.env, resolved.envHash, resolved.apiKeyEnv) &&
        slot.child &&
        slot.child.exitCode === null &&
        !slot.child.killed
      ) {
        return true;
      }
      this.terminateSlotChild(slot, '环境变量或脚本状态变化，已重建预热子进程');
    }

    if (
      !opts.force &&
      slot.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES &&
      slot.lastFailureAt !== undefined &&
      Date.now() - slot.lastFailureAt < this.rebuildCooldownMs
    ) {
      return false;
    }

    this.spawnStandby(slot, resolved.env, resolved.envHash, resolved.apiKeyEnv);
    return true;
  }

  private spawnStandby(slot: StandbySlot, env: NodeJS.ProcessEnv, envHash: string, apiKeyEnv?: string): void {
    this.terminateSlotChild(slot);
    if (this.disposed) return;

    slot.envHash = envHash;
    slot.apiKeyDigests = captureApiKeyDigests(env, apiKeyEnv);
    slot.state = 'warming';
    slot.createdAt = Date.now();
    slot.readyAt = undefined;
    slot.importMs = undefined;
    slot.stdoutBuf = '';
    slot.stderrBuf = '';
    slot.stdoutDecoder = new StringDecoder('utf8');
    slot.stderrDecoder = new StringDecoder('utf8');

    const processGroup = process.platform !== 'win32';
    const child = spawn(slot.python, [slot.scriptPath, '--warm-standby'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: processGroup,
      env: { ...env, PYTHONUNBUFFERED: '1' },
    });
    // Idle standby must never hold the Node event loop open on CLI/test exit.
    child.unref();
    slot.child = child;
    slot.pid = child.pid;

    slot.readyPromise = new Promise<boolean>((resolveReady) => {
      slot.resolveReady = resolveReady;
    });

    const handleFailure = (reason: string, scheduleRebuild: boolean) => {
      if (slot.child !== child) return;
      slot.lastFailureReason = reason;
      slot.lastFailureAt = Date.now();
      slot.consecutiveFailures += 1;
      const wasReadyOrWarming = slot.state === 'warming' || slot.state === 'ready';
      this.terminateSlotChild(slot);
      if (wasReadyOrWarming && scheduleRebuild && slot.autoReplenish && !this.disposed) {
        if (slot.consecutiveFailures < MAX_CONSECUTIVE_FAILURES) {
          slot.rebuildCount += 1;
          this.spawnStandby(slot, env, envHash, apiKeyEnv);
        }
      }
    };

    slot.readyTimer = setTimeout(() => {
      if (slot.child !== child || slot.state !== 'warming') return;
      handleFailure(`预热子进程超过 ${Math.round(this.readyTimeoutMs / 1000)} 秒未就绪，已强制终止并重建`, true);
    }, this.readyTimeoutMs);
    slot.readyTimer.unref();

    const onStdout = (chunk: Buffer | string) => {
      if (slot.child !== child) return;
      const text = typeof chunk === 'string' ? chunk : slot.stdoutDecoder!.write(chunk);
      slot.stdoutBuf = (slot.stdoutBuf + text).slice(-65_536);
      const lines = slot.stdoutBuf.split('\n');
      slot.stdoutBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('PA_WARM_READY ')) {
          if (slot.state !== 'warming') continue;
          if (slot.readyTimer) {
            clearTimeout(slot.readyTimer);
            slot.readyTimer = undefined;
          }
          try {
            const meta = JSON.parse(line.slice('PA_WARM_READY '.length));
            if (typeof meta?.importMs === 'number' && Number.isFinite(meta.importMs)) {
              slot.importMs = meta.importMs;
            }
          } catch {
            /* ignore malformed metadata */
          }
          slot.state = 'ready';
          slot.readyAt = Date.now();
          slot.consecutiveFailures = 0;
          slot.lastFailureReason = undefined;
          slot.resolveReady?.(true);
          slot.resolveReady = undefined;
          slot.idleTimer = setTimeout(() => {
            if (slot.child !== child || slot.state !== 'ready') return;
            this.terminateSlotChild(slot, '预热子进程空闲超时已自动回收');
          }, this.idleTtlMs);
          slot.idleTimer.unref();
        } else if (line.startsWith('PA_WARM_PONG ')) {
          const pending = slot.pendingPing;
          if (!pending) continue;
          let id = '';
          try {
            const meta = JSON.parse(line.slice('PA_WARM_PONG '.length));
            if (typeof meta?.id === 'string') id = meta.id;
          } catch {
            /* ignore */
          }
          if (!id || id === pending.id) {
            clearTimeout(pending.timer);
            slot.pendingPing = undefined;
            pending.resolve({ ok: true, latencyMs: Date.now() - pending.startedAt });
          }
        } else if (line.startsWith('PA_WARM_ERROR ')) {
          handleFailure('预热子进程协议异常，已终止并回退干净单次启动', false);
        }
      }
    };

    const onStderr = (chunk: Buffer | string) => {
      if (slot.child !== child) return;
      const text = typeof chunk === 'string' ? chunk : slot.stderrDecoder!.write(chunk);
      slot.stderrBuf = (slot.stderrBuf + text).slice(-16_384);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (slot.child !== child) return;
      const detail = signal ? `信号 ${signal}` : `退出码 ${code ?? '未知'}`;
      handleFailure(`预热子进程意外退出（${detail}），已自动回退单次启动`, false);
    };

    const onError = (err: Error) => {
      if (slot.child !== child) return;
      handleFailure(`预热子进程启动失败（${err.message}），已自动回退单次启动`, false);
    };

    slot.onStdout = onStdout;
    slot.onStderr = onStderr;
    slot.onExit = onExit;
    slot.onError = onError;

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.stdin?.on('error', () => {});
    child.once('exit', onExit);
    child.once('error', onError);
  }

  private detachListeners(slot: StandbySlot, child: ChildProcess): void {
    if (slot.onStdout) child.stdout?.off('data', slot.onStdout);
    if (slot.onStderr) child.stderr?.off('data', slot.onStderr);
    if (slot.onExit) child.off('exit', slot.onExit);
    if (slot.onError) child.off('error', slot.onError);
    slot.onStdout = undefined;
    slot.onStderr = undefined;
    slot.onExit = undefined;
    slot.onError = undefined;
  }

  private terminateSlotChild(slot: StandbySlot, reason?: string): void {
    if (slot.readyTimer) {
      clearTimeout(slot.readyTimer);
      slot.readyTimer = undefined;
    }
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = undefined;
    }
    if (slot.pendingPing) {
      clearTimeout(slot.pendingPing.timer);
      const pending = slot.pendingPing;
      slot.pendingPing = undefined;
      pending.resolve({ ok: false, reason: reason ?? '预热子进程已终止' });
    }
    const child = slot.child;
    slot.child = undefined;
    slot.pid = undefined;
    slot.state = 'idle';
    slot.readyAt = undefined;
    slot.resolveReady?.(false);
    slot.resolveReady = undefined;
    slot.readyPromise = undefined;
    if (reason) slot.lastFailureReason = reason;
    if (child) {
      this.detachListeners(slot, child);
      killProcessGroup(child, 'SIGKILL');
    }
  }

  /** Actively probe a ready standby with ping -> PA_WARM_PONG; kills and rebuilds if hung/unresponsive. */
  async healthCheck(spec: WarmStandbySpec, timeoutMs = this.pingTimeoutMs): Promise<WarmHealthResult> {
    const resolved = this.resolveSpec(spec);
    const slot = this.slots.get(resolved.key);
    if (!slot || slot.state !== 'ready' || !slot.child || slot.child.exitCode !== null || slot.child.killed || !slot.child.stdin?.writable) {
      return { ok: false, reason: slot?.lastFailureReason ?? '当前没有就绪的预热子进程' };
    }
    if (!slotEnvMatches(slot, resolved.env, resolved.envHash, resolved.apiKeyEnv)) {
      this.terminateSlotChild(slot, '环境变量已变更，旧预热子进程已清理');
      if (slot.autoReplenish && !this.disposed) {
        slot.rebuildCount += 1;
        this.spawnStandby(slot, resolved.env, resolved.envHash, resolved.apiKeyEnv);
      }
      return { ok: false, reason: '环境变量已变更，旧预热子进程已回收' };
    }

    const child = slot.child;
    const id = randomUUID().slice(0, 8);
    const boundedTimeout = Math.min(this.readyTimeoutMs, Math.max(50, timeoutMs));
    const startedAt = Date.now();

    return new Promise<WarmHealthResult>((resolveHealth) => {
      const timer = setTimeout(() => {
        if (slot.pendingPing?.id !== id) return;
        slot.pendingPing = undefined;
        const reason = `预热子进程心跳超时（>${boundedTimeout}ms），已强制终止并重建`;
        slot.lastFailureReason = reason;
        slot.lastFailureAt = Date.now();
        slot.consecutiveFailures += 1;
        this.terminateSlotChild(slot, reason);
        if (slot.autoReplenish && !this.disposed && slot.consecutiveFailures < MAX_CONSECUTIVE_FAILURES) {
          slot.rebuildCount += 1;
          this.spawnStandby(slot, resolved.env, resolved.envHash, resolved.apiKeyEnv);
        }
        resolveHealth({ ok: false, reason });
      }, boundedTimeout);
      timer.unref();

      slot.pendingPing = { id, resolve: resolveHealth, timer, startedAt };
      try {
        child.stdin!.write(`${JSON.stringify({ type: 'ping', id })}\n`);
      } catch (err) {
        clearTimeout(timer);
        slot.pendingPing = undefined;
        const reason = `预热子进程通信中断（${(err as Error).message}），已强制终止并重建`;
        this.terminateSlotChild(slot, reason);
        if (slot.autoReplenish && !this.disposed && slot.consecutiveFailures < MAX_CONSECUTIVE_FAILURES) {
          slot.rebuildCount += 1;
          this.spawnStandby(slot, resolved.env, resolved.envHash, resolved.apiKeyEnv);
        }
        resolveHealth({ ok: false, reason });
      }
    });
  }

  /**
   * Claim at most one healthy, single-use standby process after verifying live health.
   * Always re-evaluates current state (never reuses a dead/dirty handle).
   * Returns `{ usedWarm: false, fallbackReason }` when callers must fall back once to a clean cold spawn.
   */
  async claim(
    spec: WarmStandbySpec,
    opts: { autoReplenish?: boolean; waitMs?: number; pingTimeoutMs?: number } = {},
  ): Promise<WarmClaimResult> {
    if (this.disposed) {
      return { usedWarm: false, fallbackReason: '预热池已关闭，使用干净单次启动。' };
    }
    const resolved = this.resolveSpec(spec);
    const slot = this.slots.get(resolved.key);
    const autoReplenish = opts.autoReplenish ?? slot?.autoReplenish ?? false;
    const t0 = Date.now();

    if (!slot) {
      if (autoReplenish) this.prewarm(spec, { autoReplenish: true });
      return { usedWarm: false };
    }
    slot.autoReplenish = autoReplenish;

    if (slot.state === 'idle') {
      const reason = slot.lastFailureReason
        ? `${slot.lastFailureReason}；已自动回退为干净单次启动。`
        : '预热子进程当前未就绪，已自动回退为干净单次启动。';
      if (autoReplenish) this.prewarm(spec, { autoReplenish: true });
      return { usedWarm: false, fallbackReason: reason };
    }

    if (!slotEnvMatches(slot, resolved.env, resolved.envHash, resolved.apiKeyEnv)) {
      this.terminateSlotChild(slot, '环境变量已变更');
      if (autoReplenish) this.prewarm(spec, { autoReplenish: true, force: true });
      return { usedWarm: false, fallbackReason: '运行环境变量已变更，已自动回退为干净单次启动并重建预热进程。' };
    }

    if (slot.state === 'warming' && slot.readyPromise) {
      const budget = Math.max(50, opts.waitMs ?? this.claimWaitMs);
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        slot.readyPromise.then((ok) => (ok ? 'ready' : 'failed')),
        new Promise<'timeout'>((r) => {
          waitTimer = setTimeout(() => r('timeout'), budget);
          waitTimer.unref();
        }),
      ]);
      if (waitTimer) clearTimeout(waitTimer);
      if (outcome !== 'ready') {
        const reason =
          outcome === 'failed'
            ? `${slot.lastFailureReason ?? '预热子进程启动异常'}；已自动回退为干净单次启动。`
            : '预热子进程仍在初始化尚未就绪，已自动回退为干净单次启动。';
        return { usedWarm: false, fallbackReason: reason };
      }
    }

    if (slot.state !== 'ready' || !slot.child) {
      const reason = `${slot.lastFailureReason ?? '预热子进程不可用'}；已自动回退为干净单次启动。`;
      if (autoReplenish) this.prewarm(spec, { autoReplenish: true });
      return { usedWarm: false, fallbackReason: reason };
    }

    const health = await this.healthCheck(spec, opts.pingTimeoutMs ?? this.pingTimeoutMs);
    if (!health.ok || slot.state !== 'ready' || !slot.child) {
      const reason = `${health.reason ?? '预热子进程健康检查未通过'}；已自动回退为干净单次启动。`;
      return { usedWarm: false, fallbackReason: reason };
    }

    // Atomically detach this single-use child from the slot before returning it.
    const child = slot.child;
    const importMs = slot.importMs;
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = undefined;
    }
    this.detachListeners(slot, child);
    slot.child = undefined;
    slot.pid = undefined;
    slot.state = 'idle';
    slot.readyAt = undefined;
    slot.readyPromise = undefined;
    slot.resolveReady = undefined;
    slot.stdoutBuf = '';
    slot.stderrBuf = '';

    // Active task now owns the process lifetime.
    child.ref();

    // Replenish a brand-new clean standby in the background for the next step/task.
    if (autoReplenish && !this.disposed) {
      this.spawnStandby(slot, resolved.env, resolved.envHash, resolved.apiKeyEnv);
    }

    return {
      usedWarm: true,
      child,
      importMs,
      waitMs: Date.now() - t0,
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const slot of this.slots.values()) {
      slot.autoReplenish = false;
      this.terminateSlotChild(slot);
    }
    this.slots.clear();
  }
}

let defaultPool: WarmMobileWorkerPool | undefined;
let exitHookRegistered = false;

export function getMobileWarmPool(): WarmMobileWorkerPool {
  if (!defaultPool) {
    defaultPool = new WarmMobileWorkerPool();
  }
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', () => {
      defaultPool?.dispose();
    });
  }
  return defaultPool;
}

export function prewarmMobileWorker(
  opts: { enabled?: boolean; python?: string; apiKeyEnv?: string; warmWorker?: boolean; run?: unknown } | undefined,
  extra: { autoReplenish?: boolean } = {},
): boolean {
  if (!opts || opts.enabled === false || opts.warmWorker === false || !opts.python || opts.run) {
    return false;
  }
  return getMobileWarmPool().prewarm(
    { python: opts.python, apiKeyEnv: opts.apiKeyEnv },
    { autoReplenish: extra.autoReplenish ?? true },
  );
}

export function shutdownMobileWarmPool(): void {
  if (!defaultPool) return;
  defaultPool.dispose();
  defaultPool = undefined;
}
