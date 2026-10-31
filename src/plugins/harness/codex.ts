// Codex CLI 会话接入（兜底）：~/.codex/sessions/YYYY/MM/DD/rollout-<时间>-<uuid>.jsonl[.zst]
// 首选是 codex-sqlite.ts 读 thread_history_*.sqlite；找不到 SQLite 时才用本连接器。
// 新格式每行 { timestamp, type, payload }：
//   session_meta  → payload.id / cwd / cli_version
//   turn_context  → payload.cwd / model
//   response_item → payload.type = message(role user/assistant) / function_call / custom_tool_call / function_call_output / reasoning
//   event_msg     → 与 response_item 重复的事件流，忽略
// 旧格式：首行为 { id, timestamp, instructions }，之后每行直接是 response item。
import { basename, join } from 'node:path';
import type { HarnessConnector, FileState, ParsedRecord } from '../../context/connector.ts';
import { homeDir, isZstd, listFiles, safeJson, textOf } from '../../context/connector.ts';

const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
// Codex 注入的环境说明，不是用户输入
const INJECTED = /^\s*<(environment_context|user_instructions|permissions|INSTRUCTIONS)/;

export class CodexConnector implements HarnessConnector {
  name = 'codex';
  private root: string;
  constructor(root = join(homeDir(), '.codex', 'sessions')) {
    this.root = root;
  }

  discover(): string[] {
    return listFiles(this.root, (n) => n.startsWith('rollout-') && /\.jsonl(\.zst)?$/.test(n), 4);
  }

  /** zstd 压缩的归档 rollout 不能按偏移增量读：整文件解压。 */
  wholeFile(path: string): boolean {
    return isZstd(path);
  }

  init(file: FileState): void {
    file.sessionId ??= basename(file.path).match(UUID)?.[1] ?? basename(file.path).replace(/\.jsonl(\.zst)?$/, '');
  }

  parseLine(line: string, file: FileState): ParsedRecord[] {
    const o = safeJson(line);
    if (!o || typeof o !== 'object') return [];
    const ts: string | undefined = o.timestamp;

    if (o.type === 'session_meta') {
      if (o.payload?.id) file.sessionId = o.payload.id;
      if (o.payload?.cwd) file.cwd = o.payload.cwd;
      return [];
    }
    if (o.type === 'turn_context') {
      if (o.payload?.cwd) file.cwd = o.payload.cwd;
      return [];
    }
    if (o.type === 'event_msg' || o.type === 'compacted') return [];

    // 旧格式首行
    if (!o.type && o.id && 'instructions' in o) {
      file.sessionId = o.id;
      return [];
    }
    const item = o.type === 'response_item' ? o.payload : o;
    return this.item(item, ts, file);
  }

  private item(p: any, ts: string | undefined, file: FileState): ParsedRecord[] {
    if (!p) return [];
    const base = { ts, cwd: file.cwd };
    switch (p.type) {
      case 'message': {
        if (p.role !== 'user' && p.role !== 'assistant') return [];
        const text = textOf(p.content);
        if (!text || (p.role === 'user' && INJECTED.test(text))) return [];
        return [{ ...base, role: p.role, text }];
      }
      case 'function_call':
      case 'custom_tool_call':
      case 'local_shell_call':
        return [{ ...base, role: 'tool_call', toolName: p.name ?? p.type, text: String(p.arguments ?? p.input ?? JSON.stringify(p.action ?? {})) }];
      case 'function_call_output':
      case 'custom_tool_call_output': {
        const raw = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '');
        const parsed = safeJson(raw);
        const exit = parsed?.metadata?.exit_code;
        const text = typeof parsed?.output === 'string' ? parsed.output : raw;
        return [{ ...base, role: 'tool_result', text, isError: typeof exit === 'number' && exit !== 0 }];
      }
      default:
        return [];
    }
  }
}
