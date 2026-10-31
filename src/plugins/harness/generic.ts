// 通用 JSONL 会话接入：用于尚未确认格式的 harness（DeepSeek Harness 等）。
// 按常见字段宽松解析：role / type、content / text / message。
// 确认具体格式后应替换为专用连接器。
import { basename } from 'node:path';
import type { HarnessConnector, FileState, ParsedRecord } from '../../context/connector.ts';
import { listFiles, safeJson, textOf } from '../../context/connector.ts';

export interface GenericJsonlOptions {
  name: string;
  root: string;
  suffix?: string; // 默认 .jsonl
  maxDepth?: number;
}

export class GenericJsonlConnector implements HarnessConnector {
  name: string;
  private opts: GenericJsonlOptions;
  constructor(opts: GenericJsonlOptions) {
    this.name = opts.name;
    this.opts = opts;
  }

  discover(): string[] {
    const suffix = this.opts.suffix ?? '.jsonl';
    return listFiles(this.opts.root, (n) => n.endsWith(suffix), this.opts.maxDepth ?? 4);
  }

  init(file: FileState): void {
    file.sessionId ??= basename(file.path).replace(/\.[^.]+$/, '');
  }

  parseLine(line: string, file: FileState): ParsedRecord[] {
    const o = safeJson(line);
    if (!o || typeof o !== 'object') return [];
    const sid = o.sessionId ?? o.session_id;
    if (typeof sid === 'string') file.sessionId = sid;
    if (typeof o.cwd === 'string') file.cwd = o.cwd;
    const msg = o.message ?? o.payload ?? o;
    const role = msg.role ?? o.role ?? o.type;
    const text = textOf(msg.content ?? msg.text ?? o.content ?? o.text);
    const ts = o.timestamp ?? o.ts ?? o.time;
    if (!text) return [];
    if (role === 'user' || role === 'assistant') return [{ ts, cwd: file.cwd, role, text }];
    if (role === 'tool' || role === 'tool_result') return [{ ts, cwd: file.cwd, role: 'tool_result', text, isError: !!(o.is_error ?? o.isError) }];
    return [];
  }
}
