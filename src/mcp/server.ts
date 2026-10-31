// MCP 服务（stdio）：让 Claude Code、Codex、DSH 等 harness 反查统一上下文库。
// 只读，数据由 npm start 常驻的采集器写入。
//   claude mcp add personal-context -- node --no-warnings <仓库路径>/src/mcp/server.ts
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../core/config.ts';
import { ContextStore, renderBundle } from '../context/store.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cfgPath = join(ROOT, 'config', 'config.json');
const config = loadConfig(existsSync(cfgPath) ? cfgPath : undefined);
const dbPath = resolve(ROOT, config.dbPath);
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 3000;');
const ctx = new ContextStore(db);

const TOOLS = [
  {
    name: 'context_search',
    description: '在本机所有 agent harness（Claude Code、Codex、DSH 等）的历史会话里检索相关内容。适合回答"我之前在哪做过/讨论过 X"。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '自然语言问题或关键词' },
        harness: { type: 'string', description: '可选：只查某个 harness，如 claude-code / codex / dsh' },
        limit: { type: 'number', description: '返回条数，默认 10' },
      },
      required: ['query'],
    },
  },
  {
    name: 'context_recent_sessions',
    description: '列出最近的 harness 会话（跨 harness），可按工作目录过滤。',
    inputSchema: {
      type: 'object',
      properties: { harness: { type: 'string' }, cwd: { type: 'string', description: '工作目录前缀' }, limit: { type: 'number' } },
    },
  },
  {
    name: 'context_session',
    description: '读取某个 harness 会话的最近记录与未解决错误，渲染成可接续的上下文说明。不给 session_id 时取该 harness 最近一个会话。',
    inputSchema: {
      type: 'object',
      properties: { harness: { type: 'string' }, session_id: { type: 'string' }, cwd: { type: 'string' }, tail: { type: 'number' } },
      required: ['harness'],
    },
  },
];

function call(name: string, a: any): string {
  switch (name) {
    case 'context_search': {
      const hits = ctx.recall(String(a.query ?? ''), { harness: a.harness, limit: a.limit ?? 10 });
      if (!hits.length) return '没有找到相关记录。';
      return hits
        .map((h) => `- [${h.harness}｜${h.title?.slice(0, 50) ?? h.sessionId}｜${h.ts ?? '?'}｜${h.role}｜session=${h.sessionId}]\n  ${h.text.replace(/\s+/g, ' ').slice(0, 400)}`)
        .join('\n');
    }
    case 'context_recent_sessions': {
      const ss = ctx.recentSessions({ harness: a.harness, cwd: a.cwd, limit: a.limit ?? 15 });
      return ss.map((s) => `- ${s.harness}｜${s.sessionId}｜${s.lastAt ?? ''}｜${s.cwd ?? ''}｜${s.title ?? ''}`).join('\n') || '（无）';
    }
    case 'context_session': {
      const sid = a.session_id ?? ctx.recentSessions({ harness: a.harness, cwd: a.cwd, limit: 1 })[0]?.sessionId;
      const b = sid ? ctx.bundle(a.harness, sid, a.tail ?? 30) : undefined;
      return b ? renderBundle(b) : '没有找到该会话。';
    }
  }
  throw new Error(`未知工具：${name}`);
}

const send = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let req: any;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.id === undefined) return; // 通知，无需回复
  const ok = (result: unknown) => send({ jsonrpc: '2.0', id: req.id, result });
  try {
    switch (req.method) {
      case 'initialize':
        return ok({
          protocolVersion: req.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'personal-context', version: '0.1.0' },
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: TOOLS });
      case 'tools/call':
        try {
          return ok({ content: [{ type: 'text', text: call(req.params?.name, req.params?.arguments ?? {}) }] });
        } catch (err) {
          return ok({ content: [{ type: 'text', text: (err as Error).message }], isError: true });
        }
      default:
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `不支持的方法：${req.method}` } });
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: (err as Error).message } });
  }
});
