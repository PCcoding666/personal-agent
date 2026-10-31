// 按配置注册 harness 上下文接入插件。
// enabled 为 "auto" 时：本机存在对应目录 / 数据库才接入。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from '../../core/plugin.ts';
import type { AppConfig, HarnessConfig } from '../../core/config.ts';
import { homeDir, type AnyConnector } from '../../context/connector.ts';
import { ClaudeCodeConnector } from './claude-code.ts';
import { CodexConnector } from './codex.ts';
import { CodexSqliteConnector } from './codex-sqlite.ts';
import { DshConnector } from './dsh.ts';
import { ResponsesJsonlConnector } from './responses.ts';
import { CursorConnector } from './cursor.ts';
import { GenericJsonlConnector } from './generic.ts';
import { HermesConnector, OpencodeConnector, OpenClawConnector } from './sqlite-generic.ts';

export interface HarnessSpec {
  /** 默认数据位置（相对 HOME） */
  defaultRoot: string;
  /** 说明 */
  note: string;
  make(root: string, cfg: HarnessConfig): AnyConnector | AnyConnector[];
}

export const HARNESS_SPECS: Record<string, HarnessSpec> = {
  'claude-code': {
    defaultRoot: '.claude/projects',
    note: 'Claude Code（CLI / Claude Desktop Code 标签）的会话 JSONL',
    make: (root, cfg) => new ClaudeCodeConnector('claude-code', root, !!cfg.includeSubagents),
  },
  codex: {
    defaultRoot: '.codex',
    note: 'Codex（CLI / VS Code / Desktop）：优先读 thread_history_*.sqlite，否则读 sessions/ 下的 rollout JSONL（含 zstd）',
    make: (root, cfg) => {
      if (cfg.source !== 'jsonl' && CodexSqliteConnector.historyPath(root)) return new CodexSqliteConnector(root);
      return new CodexConnector(join(root, 'sessions'));
    },
  },
  dsh: { defaultRoot: '.dsh/sessions', note: 'DeepSeek Harness：zstd 压缩的事件流', make: (root) => new DshConnector(root) },
  qoder: { defaultRoot: '.qoder/projects', note: 'Qoder CLI：与 Claude Code 同构的 JSONL', make: (root) => new ClaudeCodeConnector('qoder', root, false) },
  codebuddy: { defaultRoot: '.codebuddy/projects', note: 'CodeBuddy：Responses item JSONL', make: (root) => new ResponsesJsonlConnector('codebuddy', root) },
  'workbuddy-ai': { defaultRoot: '.workbuddy-ai/projects', note: 'WorkBuddy AI：与 CodeBuddy 同构', make: (root) => new ResponsesJsonlConnector('workbuddy-ai', root) },
  cursor: { defaultRoot: '.cursor/projects', note: 'Cursor Agent 的 transcripts（无时间戳，取文件修改时间）', make: (root) => new CursorConnector(root) },
  hermes: { defaultRoot: '.hermes/state.db', note: 'Hermes Agent 的 SQLite', make: (root) => new HermesConnector(root) },
  opencode: { defaultRoot: '.local/share/opencode/opencode.db', note: 'opencode 的 SQLite', make: (root) => new OpencodeConnector(root) },
  openclaw: { defaultRoot: '.openclaw/agents', note: 'OpenClaw 各 agent 的 SQLite 转写（排除系统注入的心跳）', make: (root) => new OpenClawConnector(root) },
};

export function resolveHarnesses(config: AppConfig['context']['harnesses']): { name: string; connector?: AnyConnector; root: string; reason: string }[] {
  const out: { name: string; connector?: AnyConnector; root: string; reason: string }[] = [];
  for (const [name, h] of Object.entries(config)) {
    const spec = HARNESS_SPECS[name];
    const root = h.root ?? (spec ? join(homeDir(), spec.defaultRoot) : join(homeDir(), `.${name}`));
    if (h.enabled === false) {
      out.push({ name, root, reason: '已在配置中关闭' });
      continue;
    }
    const exists = existsSync(root);
    if (h.enabled === 'auto' && !exists) {
      out.push({ name, root, reason: '本机没有该目录' });
      continue;
    }
    const made = spec ? spec.make(root, h) : new GenericJsonlConnector({ name, root });
    for (const c of Array.isArray(made) ? made : [made]) out.push({ name, connector: c, root, reason: exists ? '已接入' : '目录尚不存在，出现后自动接入' });
  }
  return out;
}

export function harnessPlugin(config: AppConfig['context']['harnesses']): Plugin {
  return {
    name: 'harness-connectors',
    apply(ctx) {
      for (const r of resolveHarnesses(config)) if (r.connector) ctx.harnesses.set(r.connector.name === r.name ? r.name : `${r.name}`, r.connector);
    },
  };
}
