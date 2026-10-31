// Cursor Agent 会话接入：~/.cursor/projects/<slug>/agent-transcripts/<uuid>/<uuid>.jsonl
// 极简格式：{ role:"user"|"assistant", message:{ content:[{type:"text",text}|{type:"tool_use",name,input}] } }，
// 以及 { type:"turn_ended" }。没有时间戳、会话 ID、工作目录：会话 ID 取文件名，时间取文件修改时间，
// 目录从 slug 推断（Users-chengpeng-MyProject → /Users/chengpeng/MyProject，不保证准确）。
import { basename, join } from 'node:path';
import type { HarnessConnector, FileState, ParsedRecord } from '../../context/connector.ts';
import { homeDir, listFiles, safeJson } from '../../context/connector.ts';

export class CursorConnector implements HarnessConnector {
  name = 'cursor';
  private root: string;
  constructor(root = join(homeDir(), '.cursor', 'projects')) {
    this.root = root;
  }

  discover(): string[] {
    return listFiles(this.root, (n, p) => n.endsWith('.jsonl') && p.includes('/agent-transcripts/'), 4);
  }

  init(file: FileState): void {
    file.sessionId ??= basename(file.path, '.jsonl');
    const rel = file.path.startsWith(this.root) ? file.path.slice(this.root.length).replace(/^\//, '') : file.path;
    const m = rel.match(/^([^/]+)\/agent-transcripts\//);
    if (m) file.cwd = `/${m[1].replace(/-/g, '/')}`;
  }

  parseLine(line: string, file: FileState): ParsedRecord[] {
    const o = safeJson(line);
    if (!o || typeof o !== 'object' || (o.role !== 'user' && o.role !== 'assistant')) return [];
    const ts = file.mtimeMs ? new Date(file.mtimeMs).toISOString() : undefined;
    const content = o.message?.content;
    const out: ParsedRecord[] = [];
    if (typeof content === 'string') return content ? [{ ts, cwd: file.cwd, role: o.role, text: content }] : [];
    for (const c of Array.isArray(content) ? content : []) {
      if (c?.type === 'text' && c.text) out.push({ ts, cwd: file.cwd, role: o.role, text: c.text });
      else if (c?.type === 'tool_use') out.push({ ts, cwd: file.cwd, role: 'tool_call', toolName: c.name, text: JSON.stringify(c.input ?? {}) });
      else if (c?.type === 'tool_result') out.push({ ts, cwd: file.cwd, role: 'tool_result', text: typeof c.content === 'string' ? c.content : JSON.stringify(c.content ?? '') });
    }
    return out;
  }
}
