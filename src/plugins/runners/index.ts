// 本地 harness 执行器：以非交互方式调用各 harness 的命令行，在指定目录完成一段任务。
//   claude-code：claude -p <指令> --output-format json --allowedTools Bash,… [--resume <会话>]
//   codex：      codex exec --skip-git-repo-check --full-auto <指令>
//   dsh：        dsh --profile headless <指令>（跑一个全新持久化会话，打印最终回答并退出）
// 命令不在 PATH 上时，到各 App 内置的位置找（Claude Desktop、Codex Desktop、~/.npm-global 等）。
// 都找不到时，由 qwen.ts 的内置小型执行器兜底（需要 DASHSCOPE_API_KEY）。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessRunner, HarnessRunRequest, HarnessRunResult, Plugin } from '../../core/plugin.ts';
import { homeDir } from '../../context/connector.ts';

export interface RunnerConfig {
  command: string; // 可执行文件（名字或绝对路径）
  args: string[]; // 支持占位符 {prompt} {cwd} {session}
  resumeArgs?: string[]; // 续接会话时追加
  parse?: 'claude-json' | 'text';
  timeoutMs?: number;
  /** 命令不在 PATH 上时额外查找的位置（支持 * 通配一层目录） */
  searchPaths?: string[];
}

const HOME = homeDir();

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

export class CliRunner implements HarnessRunner {
  name: string;
  private cfg: RunnerConfig;
  readonly bin: string;
  constructor(name: string, cfg: RunnerConfig, bin: string) {
    this.name = name;
    this.cfg = cfg;
    this.bin = bin;
  }

  run(req: HarnessRunRequest): Promise<HarnessRunResult> {
    const fill = (a: string) => a.replace('{prompt}', req.prompt).replace('{cwd}', req.cwd).replace('{session}', req.resumeSessionId ?? '');
    const args = [...this.cfg.args.map(fill), ...(req.resumeSessionId && this.cfg.resumeArgs ? this.cfg.resumeArgs.map(fill) : [])];
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(this.bin, args, { cwd: req.cwd, env: { ...process.env, PATH: `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin:${join(HOME, '.npm-global', 'bin')}` }, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        return resolve({ ok: false, output: '', error: (e as Error).message });
      }
      let out = '';
      let err = '';
      const cap = (s: string, add: string) => (s.length > 200_000 ? s : s + add);
      child.stdout.on('data', (d) => (out = cap(out, d.toString())));
      child.stderr.on('data', (d) => (err = cap(err, d.toString())));
      const timer = setTimeout(() => child.kill('SIGTERM'), req.timeoutMs ?? this.cfg.timeoutMs ?? 15 * 60_000);
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ ok: false, output: out, error: e.message });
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
        const merged = { ...(DEFAULT_RUNNERS[name] ?? {}), ...cfg } as RunnerConfig;
        const bin = locate(merged);
        if (bin) ctx.runners.set(name, new CliRunner(name, merged, bin));
      }
    },
  };
}
