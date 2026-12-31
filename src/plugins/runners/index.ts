// 本地 harness 执行器：以非交互方式调用各 harness 的命令行，在指定目录完成一段任务。
//   claude-code：claude -p <指令> --output-format json --allowedTools Bash,… [--resume <会话>]
//   codex：      codex exec --skip-git-repo-check --full-auto <指令>
//   dsh：        dsh --profile headless <指令>（跑一个全新持久化会话，打印最终回答并退出）
//                没有 DEEPSEEK_API_KEY 但有 DASHSCOPE_API_KEY 时，加 --patch config/dsh-dashscope.cordis.yml
//                让 dsh 改用 DashScope 的千问模型（不改 ~/.dsh 任何文件）
// 命令不在 PATH 上时，到各 App 内置的位置找（Claude Desktop、Codex Desktop、~/.npm-global 等）。
// 都找不到时，由 qwen.ts 的内置小型执行器兜底（需要 DASHSCOPE_API_KEY）。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessProcessInfo, HarnessRunner, HarnessRunRequest, HarnessRunResult, Plugin } from '../../core/plugin.ts';
import { homeDir } from '../../context/connector.ts';

export interface RunnerConfig {
  command: string; // 可执行文件（名字或绝对路径）
  args: string[]; // 支持占位符 {prompt} {cwd} {session}
  resumeArgs?: string[]; // 续接会话时追加
  parse?: 'claude-json' | 'text';
  timeoutMs?: number;
  /** 命令不在 PATH 上时额外查找的位置（支持 * 通配一层目录） */
  searchPaths?: string[];
  /** 额外环境变量 */
  env?: Record<string, string>;
  /** dsh 专用：走 DashScope 时用的千问模型（默认 qwen-plus）；设为 false 禁用 DashScope 兜底 */
  model?: string;
  dashscope?: boolean;
}

const HOME = homeDir();
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const DSH_DASHSCOPE_PATCH = join(ROOT, 'config', 'dsh-dashscope.cordis.yml');

/** dsh 是否应改用 DashScope 千问：没有 DeepSeek 密钥、有 DashScope 密钥、且未禁用。 */
export function dshUsesDashscope(cfg: RunnerConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  return cfg.dashscope !== false && !env.DEEPSEEK_API_KEY && !!env.DASHSCOPE_API_KEY;
}

/** 按当前环境得到 dsh 执行器的最终配置（DashScope 模式下加 --patch 与模型环境变量）。 */
export function resolveDsh(cfg: RunnerConfig, env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  if (!dshUsesDashscope(cfg, env)) return cfg;
  const model = cfg.model ?? 'qwen-plus';
  return { ...cfg, args: ['--profile', 'headless', '--patch', DSH_DASHSCOPE_PATCH, '{prompt}'], env: { ...cfg.env, PA_DSH_MODEL: model } };
}

export const DEFAULT_RUNNERS: Record<string, RunnerConfig> = {
  'claude-code': {
    command: 'claude',
    // 任务已经过本人审批，放行文件编辑与命令执行（Bash）；仍受 claude 自身的危险命令拦截
    args: ['-p', '{prompt}', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash,Edit,Write,Read,Glob,Grep'],
    resumeArgs: ['--resume', '{session}'],
    parse: 'claude-json',
    timeoutMs: 15 * 60_000,
    searchPaths: [
      join(HOME, '.claude', 'local', 'claude'),
      join(HOME, '.npm-global', 'bin', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      // Claude Desktop 内置：claude-code/<版本>/<hash>/claude.app/Contents/MacOS/claude
      join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code', '*', '*', 'claude.app', 'Contents', 'MacOS', 'claude'),
      join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code', '*', 'claude'),
      join(HOME, 'Library', 'Application Support', 'Claude', 'claude-code', 'claude'),
    ],
  },
  codex: {
    command: 'codex',
    args: ['exec', '--skip-git-repo-check', '--full-auto', '{prompt}'],
    parse: 'text',
    timeoutMs: 15 * 60_000,
    searchPaths: [
      join(HOME, '.npm-global', 'bin', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      join(HOME, '.codex', 'bin', 'codex'),
      '/Applications/Codex.app/Contents/Resources/codex',
      '/Applications/Codex.app/Contents/Resources/bin/codex',
      '/Applications/Codex.app/Contents/Resources/*/codex',
    ],
  },
  dsh: {
    command: 'dsh',
    args: ['--profile', 'headless', '{prompt}'],
    parse: 'text',
    timeoutMs: 15 * 60_000,
    searchPaths: [join(HOME, '.npm-global', 'bin', 'dsh'), '/opt/homebrew/bin/dsh', '/usr/local/bin/dsh'],
  },
};

export function which(cmd: string): string | undefined {
  if (cmd.includes('/')) return existsSync(cmd) ? cmd : undefined;
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim().split('\n')[0] : undefined;
}

/** 在 PATH 与候选位置里找可执行文件。候选位置的路径段支持 * 通配（可多层），多个命中取最新修改的那个。 */
export function locate(cfg: RunnerConfig): string | undefined {
  const onPath = which(cfg.command);
  if (onPath) return onPath;
  for (const p of cfg.searchPaths ?? []) {
    const hits = expandGlob(p).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (hits.length) return hits[0];
  }
  return undefined;
}

export function expandGlob(pattern: string): string[] {
  const segs = pattern.split('/');
  let paths = [segs[0] === '' ? '/' : segs[0]];
  for (const seg of segs.slice(1)) {
    const next: string[] = [];
    for (const base of paths) {
      if (seg === '*') {
        try {
          for (const n of readdirSync(base)) next.push(join(base, n));
        } catch {
          /* 不是目录 */
        }
      } else {
        const p = join(base, seg);
        if (existsSync(p)) next.push(p);
      }
    }
    paths = next;
    if (!paths.length) break;
  }
  return paths.filter((p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

export type RunnerProcessState = 'alive' | 'dead' | 'indeterminate';
export interface RunnerProbeOptions {
  psCommand?: string;
}

function isPidPresent(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function isProcessGroupPresent(pgid: number): boolean {
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function probeProcessStart(
  pid: number,
  psCmd = 'ps',
): { status: 'ok'; lstart: string } | { status: 'exited' } | { status: 'unavailable' } {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return { status: 'unavailable' };
  const r = spawnSync(psCmd, ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 2000 });
  if (r.error || r.signal) return { status: 'unavailable' };
  const out = r.status === 0 ? (r.stdout ?? '').trim() : '';
  if (out) return { status: 'ok', lstart: out };
  return isPidPresent(pid) ? { status: 'unavailable' } : { status: 'exited' };
}

function probeProcessGroupStart(
  pgid: number,
  psCmd = 'ps',
): { status: 'ok'; lstarts: string[] } | { status: 'exited' } | { status: 'unavailable' } {
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 0) return { status: 'unavailable' };
  const r = spawnSync(psCmd, ['-o', 'lstart=', '-g', String(pgid)], { encoding: 'utf8', timeout: 2000 });
  if (r.error || r.signal) return { status: 'unavailable' };
  const lstarts = r.status === 0 ? (r.stdout ?? '').split('\n').map((s) => s.trim()).filter(Boolean) : [];
  if (lstarts.length) return { status: 'ok', lstarts };
  return isProcessGroupPresent(pgid) ? { status: 'unavailable' } : { status: 'exited' };
}

/** 读取 POSIX 进程启动时间字符串，用于防 PID 复用误判或误杀无关进程。 */
export function readProcessStart(pid: number, opts: RunnerProbeOptions = {}): string | undefined {
  const probed = probeProcessStart(pid, opts.psCommand);
  return probed.status === 'ok' ? probed.lstart : undefined;
}

/** 核验 runner 及其进程组状态，区分 alive / dead / indeterminate（ps 不可用绝不误判为 dead）。 */
export function inspectRunnerProcess(proc: HarnessProcessInfo, opts: RunnerProbeOptions = {}): RunnerProcessState {
  if (!Number.isInteger(proc.pid) || proc.pid <= 0) return 'dead';
  if (isPidPresent(proc.pid)) {
    if (!proc.lstart) return 'alive';
    const probed = probeProcessStart(proc.pid, opts.psCommand);
    if (probed.status === 'unavailable') return 'indeterminate';
    if (probed.status === 'ok') return probed.lstart === proc.lstart ? 'alive' : 'dead';
  }
  if (process.platform === 'win32' || !proc.pgid || proc.pgid <= 0 || !isProcessGroupPresent(proc.pgid)) {
    return 'dead';
  }
  if (!proc.lstart) return 'alive';
  const group = probeProcessGroupStart(proc.pgid, opts.psCommand);
  if (group.status === 'exited') return 'dead';
  if (group.status === 'unavailable') return 'indeterminate';
  const origMs = Date.parse(proc.lstart);
  if (Number.isNaN(origMs)) return 'alive';
  return group.lstarts.some((ls) => {
    const ms = Date.parse(ls);
    return Number.isNaN(ms) || ms >= origMs - 2000;
  }) ? 'alive' : 'dead';
}

/** 校验记录的 harness 子进程（或进程组）是否仍可能存活（indeterminate 按存活处理，fail-closed）。 */
export function isRunnerProcessAlive(proc: HarnessProcessInfo, opts: RunnerProbeOptions = {}): boolean {
  return inspectRunnerProcess(proc, opts) !== 'dead';
}

function signalRunner(proc: HarnessProcessInfo, verifiedPgid: number | undefined, signal: NodeJS.Signals): void {
  if (verifiedPgid) {
    try {
      process.kill(-verifiedPgid, signal);
      return;
    } catch {
      /* intentional: 进程组可能已退出或权限受限，回退到单进程发信号 */
    }
  }
  if (!isPidPresent(proc.pid)) return;
  try {
    process.kill(proc.pid, signal);
  } catch {
    /* intentional: 目标进程可能已在检查间隙退出，后续存活校验会确认结果 */
  }
}

async function waitRunnerExit(check: () => RunnerProcessState, timeoutMs: number): Promise<RunnerProcessState> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let state = check();
  while (state === 'alive') {
    if (Date.now() >= deadline) return state;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    state = check();
  }
  return state;
}

/** 尝试终止遗留的 harness 进程组（先 TERM 再升级 KILL），仅确认整组彻底退出后返回 true。 */
export async function terminateRunnerProcess(
  proc: HarnessProcessInfo,
  opts: { graceMs?: number; killWaitMs?: number; psCommand?: string } = {},
): Promise<boolean> {
  const initial = inspectRunnerProcess(proc, opts);
  if (initial === 'dead') return true;
  if (initial === 'indeterminate') return false;
  const verifiedPgid = process.platform !== 'win32' && proc.pgid && proc.pgid > 0 ? proc.pgid : undefined;
  const isStillRunning = (): RunnerProcessState => {
    const state = inspectRunnerProcess(proc, opts);
    if (state !== 'dead') return state;
    return verifiedPgid && isProcessGroupPresent(verifiedPgid) ? 'alive' : 'dead';
  };
  signalRunner(proc, verifiedPgid, 'SIGTERM');
  const afterTerm = await waitRunnerExit(isStillRunning, opts.graceMs ?? 500);
  if (afterTerm === 'dead') return true;
  if (afterTerm === 'indeterminate') return false;
  const beforeKill = isStillRunning();
  if (beforeKill === 'dead') return true;
  if (beforeKill === 'indeterminate') return false;
  signalRunner(proc, verifiedPgid, 'SIGKILL');
  return (await waitRunnerExit(isStillRunning, opts.killWaitMs ?? 500)) === 'dead';
}

export class CliRunner implements HarnessRunner {
  name: string;
  private cfg: RunnerConfig;
  readonly bin: string;
  constructor(name: string, cfg: RunnerConfig, bin: string) {
    this.name = name;
    this.cfg = cfg;
    this.bin = bin;
  }

  /** 给状态行看的说明，例如 dsh 用了哪家模型。 */
  get note(): string | undefined {
    if (this.name === 'dsh' && this.cfg.args.includes('--patch')) return `DashScope ${this.cfg.env?.PA_DSH_MODEL ?? 'qwen-plus'}`;
    return undefined;
  }

  run(req: HarnessRunRequest): Promise<HarnessRunResult> {
    const fill = (a: string) => a.replace('{prompt}', req.prompt).replace('{cwd}', req.cwd).replace('{session}', req.resumeSessionId ?? '');
    const args = [...this.cfg.args.map(fill), ...(req.resumeSessionId && this.cfg.resumeArgs ? this.cfg.resumeArgs.map(fill) : [])];
    return new Promise((resolve) => {
      const detached = process.platform !== 'win32';
      let child;
      try {
        // 工作目录不存在时 spawn 会报一条误导性的 "spawn <bin> ENOENT"；任务的目录由审批卡写明，这里直接建好
        mkdirSync(req.cwd, { recursive: true });
        child = spawn(this.bin, args, {
          cwd: req.cwd,
          detached,
          env: { ...process.env, ...this.cfg.env, PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin:${join(HOME, '.npm-global', 'bin')}` },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        return resolve({ ok: false, output: '', error: (e as Error).message });
      }
      if (child.pid && req.onSpawn) {
        const lstart = readProcessStart(child.pid);
        try {
          req.onSpawn({ pid: child.pid, pgid: detached ? child.pid : undefined, lstart, bin: this.bin });
        } catch {
          /* intentional: 进程信息登记失败不应阻断已拉起的子进程等待与结果回收 */
        }
      }
      let out = '';
      let err = '';
      const cap = (s: string, add: string) => (s.length > 200_000 ? s : s + add);
      child.stdout.on('data', (d) => (out = cap(out, d.toString())));
      child.stderr.on('data', (d) => (err = cap(err, d.toString())));
      const timer = setTimeout(() => {
        if (child.pid && detached) {
          try {
            process.kill(-child.pid, 'SIGTERM');
            return;
          } catch {
            /* intentional: 进程组已退出或不可达时回退单进程终止 */
          }
        }
        child.kill('SIGTERM');
      }, req.timeoutMs ?? this.cfg.timeoutMs ?? 15 * 60_000);
      child.on('error', (e) => {
        clearTimeout(timer);
        const hint = (e as NodeJS.ErrnoException).code === 'ENOENT' ? (existsSync(this.bin) ? `（命令 ${this.bin} 存在，请检查工作目录 ${req.cwd}）` : `（命令 ${this.bin} 不存在）`) : '';
        resolve({ ok: false, output: out, error: e.message + hint });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (this.cfg.parse === 'claude-json') {
          try {
            const j = JSON.parse(out.trim().split('\n').pop() ?? '');
            resolve({ ok: !j.is_error && code === 0, output: String(j.result ?? ''), sessionId: j.session_id, error: j.is_error ? String(j.result ?? err) : undefined });
            return;
          } catch {
            /* 不是 JSON，按文本处理 */
          }
        }
        if (code === 0) resolve({ ok: true, output: out.trim() || err.trim() });
        else resolve({ ok: false, output: out, error: signal ? `被终止（${signal}，可能超时）` : `退出码 ${code}：${err.slice(-800)}` });
      });
    });
  }
}

export function runnersPlugin(config: Record<string, RunnerConfig | false> = {}): Plugin {
  return {
    name: 'runners-cli',
    apply(ctx) {
      const all: Record<string, RunnerConfig | false> = { ...DEFAULT_RUNNERS, ...config };
      for (const [name, cfg] of Object.entries(all)) {
        if (!cfg) continue;
        let merged = { ...(DEFAULT_RUNNERS[name] ?? {}), ...cfg } as RunnerConfig;
        if (name === 'dsh') merged = resolveDsh(merged);
        const bin = locate(merged);
        if (bin) ctx.runners.set(name, new CliRunner(name, merged, bin));
      }
    },
  };
}
