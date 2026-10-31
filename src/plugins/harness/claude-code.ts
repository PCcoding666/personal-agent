// Claude Code 会话接入：~/.claude/projects/<编码后的工作目录>/<sessionId>.jsonl
// 每行一条记录：type = user / assistant / summary / custom-title / attachment / api-request ...，
// 带 sessionId、cwd、timestamp、gitBranch。message.content 为字符串或块数组（text / tool_use / tool_result / thinking）。
// Qoder CLI 的会话格式与之同构（多了 ai-title 等记录），复用本连接器。
import { basename, join } from 'node:path';
import type { HarnessConnector, FileState, ParsedRecord } from '../../context/connector.ts';
import { homeDir, listFiles, safeJson, textOf } from '../../context/connector.ts';

// 只解析这些类型的行，其余（api-request、file-history-snapshot 等）直接跳过，不花 JSON.parse 的开销
const WANTED = /"type":\s*"(user|assistant|summary|custom-title|ai-title)"/;

export class ClaudeCodeConnector implements HarnessConnector {
  name: string;
  private root: string;
  private includeSubagents: boolean;
  constructor(name = 'claude-code', root = join(homeDir(), '.claude', 'projects'), includeSubagents = false) {
    this.name = name;
    this.root = root;
    this.includeSubagents = includeSubagents;
  }

  discover(): string[] {
    return listFiles(this.root, (n, p) => n.endsWith('.jsonl') && (this.includeSubagents || !p.includes('/subagents/')), this.includeSubagents ? 4 : 2);
  }

  init(file: FileState): void {
    file.sessionId ??= basename(file.path, '.jsonl');
  }

  parseLine(line: string, file: FileState): ParsedRecord[] {
    if (!WANTED.test(line)) return [];
    const o = safeJson(line);
    if (!o || typeof o !== 'object') return [];
    if (typeof o.sessionId === 'string') file.sessionId = o.sessionId;
    if (typeof o.cwd === 'string') file.cwd = o.cwd;
    const base = { ts: o.timestamp, cwd: o.cwd ?? file.cwd, meta: o.gitBranch ? { gitBranch: o.gitBranch } : undefined };

    if (o.type === 'summary' && typeof o.summary === 'string') return [{ ...base, role: 'summary', text: o.summary }];
    if (o.type === 'custom-title' && typeof o.customTitle === 'string') {
      file.title = o.customTitle;
      return [];
    }
    if (o.type === 'ai-title' && typeof o.aiTitle === 'string') {
      file.title = o.aiTitle;
      return [];
    }
    if (o.isMeta || (o.type !== 'user' && o.type !== 'assistant')) return [];
    if (o.isSidechain && !this.includeSubagents) return [];

    const content = o.message?.content;
    const out: ParsedRecord[] = [];
    if (typeof content === 'string') {
      if (!isNoise(content)) out.push({ ...base, role: o.type, text: content });
      return out;
    }
    if (!Array.isArray(content)) return out;
    for (const c of content) {
      if (c?.type === 'text' && c.text) {
        if (!isNoise(c.text)) out.push({ ...base, role: o.type, text: c.text });
      } else if (c?.type === 'tool_use') out.push({ ...base, role: 'tool_call', toolName: c.name, text: JSON.stringify(c.input ?? {}) });
      else if (c?.type === 'tool_result') out.push({ ...base, role: 'tool_result', isError: !!c.is_error, text: textOf(c.content) });
    }
    if (o.type === 'assistant' && o.message?.model) for (const r of out) r.meta = { ...r.meta, model: o.message.model };
    return out;
  }
}

/** 系统注入的内容（命令提示、系统提醒等），不是用户或助手的真实发言。 */
function isNoise(text: string): boolean {
  const t = text.trimStart();
  return (
    t.startsWith('<command-name>') ||
    t.startsWith('<command-message>') ||
    t.startsWith('<local-command-stdout>') ||
    t.startsWith('<system-reminder>') ||
    t.startsWith('<command-caveat>') ||
    t === '[Request interrupted by user]' ||
    t === '[Request interrupted by user for tool use]'
  );
}
