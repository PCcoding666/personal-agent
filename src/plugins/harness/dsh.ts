// DeepSeek Harness（dsh）会话接入：~/.dsh/sessions/<cwd-slug>/session-<uuid>/session[.v4].jsonl.zstd
// zstd 压缩的 JSONL 事件流，每行 { type, seq, time(ms), data }：
//   session            → data/顶层: id, cwd, createdAt
//   user/message       → data.content[].text
//   assistant/message  → data.message.content[].text（流式 chunk 事件忽略）
//   tool/call          → data.name, data.arguments
//   tool/result        → data.message.content[].content, isError
//   session/title      → data.title
import { basename, dirname, join } from 'node:path';
import type { HarnessConnector, FileState, ParsedRecord } from '../../context/connector.ts';
import { homeDir, isoFromMs, listFiles, safeJson, textOf } from '../../context/connector.ts';

export class DshConnector implements HarnessConnector {
  name = 'dsh';
  private root: string;
  constructor(root = join(homeDir(), '.dsh', 'sessions')) {
    this.root = root;
  }

  discover(): string[] {
    const all = listFiles(this.root, (n) => /^session(\.v\d+)?\.jsonl(\.zstd?)?$/.test(n), 3);
    // 同一会话目录下同时有 session.jsonl 和 session.v4.jsonl 时，取版本最高的那个
    const byDir = new Map<string, string>();
    for (const p of all) {
      const d = dirname(p);
      const cur = byDir.get(d);
      if (!cur || version(p) > version(cur)) byDir.set(d, p);
    }
    return [...byDir.values()].sort();
  }

  wholeFile(): boolean {
    return true;
  }

  init(file: FileState): void {
    file.sessionId ??= basename(dirname(file.path)).replace(/^session-/, '');
  }

  parseLine(line: string, file: FileState): ParsedRecord[] {
    const o = safeJson(line);
    if (!o || typeof o !== 'object') return [];
    const d = o.data ?? {};
    const ts = isoFromMs(o.time ?? o.time0 ?? d.time);
    switch (o.type) {
      case 'session': {
        const s = { ...o, ...d };
        if (typeof s.cwd === 'string') file.cwd = s.cwd;
        return [];
      }
      case 'session/title':
        if (typeof d.title === 'string') file.title = d.title;
        return [];
      case 'user/message': {
        if (d.source?.kind && d.source.kind !== 'user') return [];
        const text = textOf(d.content ?? d.message?.content);
        return text ? [{ ts, cwd: file.cwd, role: 'user', text }] : [];
      }
      case 'assistant/message': {
        const text = textOf(d.message?.content ?? d.content);
        const model = d.message?.source?.model;
        return text ? [{ ts, cwd: file.cwd, role: 'assistant', text, meta: model ? { model } : undefined }] : [];
      }
      case 'tool/call':
        return [{ ts, cwd: file.cwd, role: 'tool_call', toolName: d.name, text: typeof d.arguments === 'string' ? d.arguments : JSON.stringify(d.arguments ?? {}) }];
      case 'tool/result': {
        const parts = Array.isArray(d.message?.content) ? d.message.content : [];
        const text = parts.map((p: any) => textOf(p.content ?? p.text)).filter(Boolean).join('\n');
        return text ? [{ ts, cwd: file.cwd, role: 'tool_result', text, isError: parts.some((p: any) => p.isError) }] : [];
      }
      default:
        return [];
    }
  }
}

function version(p: string): number {
  const m = basename(p).match(/\.v(\d+)\./);
  return m ? Number(m[1]) : 0;
}
