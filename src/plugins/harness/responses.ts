// CodeBuddy / WorkBuddy AI（腾讯）会话接入：~/.codebuddy/projects/<slug>/<name>.jsonl、~/.workbuddy-ai/projects/<slug>/<uuid>.jsonl
// 类 OpenAI Responses item 的 JSONL：
//   { id, parentId, timestamp(ms), type, sessionId, cwd, providerData{model} }
//   type=message              → role user/assistant，content[].text（input_text / output_text）
//   type=reasoning            → 忽略
//   type=function_call        → callId, name, arguments
//   type=function_call_result → callId, name, status, output.text
//   type=ai-title             → aiTitle
import { basename, join } from 'node:path';
import type { HarnessConnector, FileState, ParsedRecord } from '../../context/connector.ts';
import { homeDir, isoFromMs, listFiles, safeJson, textOf } from '../../context/connector.ts';

export class ResponsesJsonlConnector implements HarnessConnector {
  name: string;
  private root: string;
  constructor(name: string, root = join(homeDir(), `.${name}`, 'projects')) {
    this.name = name;
    this.root = root;
  }

  discover(): string[] {
    return listFiles(this.root, (n) => n.endsWith('.jsonl'), 2);
  }

  init(file: FileState): void {
    file.sessionId ??= basename(file.path, '.jsonl');
  }

  parseLine(line: string, file: FileState): ParsedRecord[] {
    const o = safeJson(line);
    if (!o || typeof o !== 'object') return [];
    if (typeof o.sessionId === 'string') file.sessionId = o.sessionId;
    if (typeof o.cwd === 'string') file.cwd = o.cwd;
    const ts = isoFromMs(o.timestamp) ?? (typeof o.timestamp === 'string' ? o.timestamp : undefined);
    const base = { ts, cwd: file.cwd, meta: o.providerData?.model ? { model: o.providerData.model } : undefined };
    switch (o.type) {
      case 'ai-title':
        if (typeof o.aiTitle === 'string') file.title = o.aiTitle;
        return [];
      case 'message': {
        if (o.role !== 'user' && o.role !== 'assistant') return [];
        const text = textOf(o.content);
        return text ? [{ ...base, role: o.role, text }] : [];
      }
      case 'function_call':
        return [{ ...base, role: 'tool_call', toolName: o.name, text: typeof o.arguments === 'string' ? o.arguments : JSON.stringify(o.arguments ?? {}) }];
      case 'function_call_result': {
        const text = textOf(o.output?.text ?? o.output?.content ?? o.output);
        return text ? [{ ...base, role: 'tool_result', toolName: o.name, text, isError: o.status === 'error' || o.status === 'failed' }] : [];
      }
      default:
        return [];
    }
  }
}
