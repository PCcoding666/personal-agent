// harness 上下文接入插件的接口，以及会话文件 / SQLite 的通用工具。
// 两类连接器：
//   HarnessConnector —— 基于文件（JSONL，或 zstd 压缩的 JSONL），按行解析，支持按字节偏移增量读取
//   BatchConnector   —— 基于数据库（SQLite 等），按游标分批拉取
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import type { ContextRecord } from './types.ts';

/** 采集器为每个会话文件维护的解析状态。连接器可在解析过程中补充 sessionId / cwd / title。 */
export interface FileState {
  path: string;
  sessionId?: string;
  cwd?: string;
  title?: string;
  mtimeMs?: number;
}

export type ParsedRecord = Omit<ContextRecord, 'seq' | 'harness' | 'sessionId'> & { sessionId?: string };

export interface HarnessConnector {
  kind?: 'file';
  name: string; // claude-code / codex / dsh ...
  /** 列出所有会话文件的绝对路径。 */
  discover(): string[];
  /** 首次打开文件时调用：从文件名推断会话 ID 等。 */
  init(file: FileState): void;
  /** 解析一行，返回 0..n 条记录。 */
  parseLine(line: string, file: FileState): ParsedRecord[];
  /** 整文件模式（压缩文件等不能按偏移增量读）：文件变化时整体重读，记录按序号去重。 */
  wholeFile?(path: string): boolean;
  /** 整文件模式下把文件内容解码成文本。 */
  decode?(buf: Buffer, path: string): string;
}

export interface BatchRecord extends ParsedRecord {
  sessionId: string;
  seq: number; // 会话内唯一且单调（通常用源表 rowid）
}

export interface BatchSessionMeta {
  sessionId: string;
  cwd?: string;
  title?: string;
  startedAt?: string;
  lastAt?: string;
}

export interface BatchResult {
  records: BatchRecord[];
  sessions?: BatchSessionMeta[];
  cursor: string; // 下次从这里继续
  more: boolean; // 还有没拉完的
}

export interface BatchConnector {
  kind: 'batch';
  name: string;
  /** 数据源是否存在（不存在则跳过）。 */
  available(): boolean;
  /** 从游标处拉取最多 limit 条。 */
  poll(cursor: string | undefined, limit: number): BatchResult;
  /** 来源描述（用于 ctx_sessions.source）。 */
  source(): string;
}

export type AnyConnector = HarnessConnector | BatchConnector;

export function isBatch(c: AnyConnector): c is BatchConnector {
  return (c as BatchConnector).kind === 'batch';
}

/** 递归列出目录下匹配的文件；目录不存在时返回空。 */
export function listFiles(root: string, match: (name: string, path: string) => boolean, maxDepth = 6): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const p = join(dir, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < maxDepth) walk(p, depth + 1);
      } else if (match(name, p)) out.push(p);
    }
  };
  walk(root, 0);
  return out.sort();
}

/** 把 content（字符串或块数组）里的文本拼起来。 */
export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : typeof c?.content === 'string' ? c.content : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function safeJson(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? '.';
}

export function isoFromMs(ms: unknown): string | undefined {
  const n = typeof ms === 'string' ? Number(ms) : ms;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined;
  // 秒级时间戳（< 1e11）转毫秒
  return new Date(n < 1e11 ? n * 1000 : n).toISOString();
}

export function isZstd(path: string): boolean {
  return /\.zstd?$/i.test(path);
}

export function decodeMaybeZstd(buf: Buffer, path: string): string {
  if (isZstd(path) || (buf.length >= 4 && buf.readUInt32LE(0) === 0xfd2fb528)) {
    try {
      return zstdDecompressSync(buf).toString('utf8');
    } catch {
      return '';
    }
  }
  return buf.toString('utf8');
}

/** 把 Claude Code 风格的工作目录编码还原成路径（不可逆，只做尽力推断）。 */
export function slugToPath(slug: string): string | undefined {
  if (!slug.startsWith('-')) return undefined;
  return slug.replace(/^-/, '/').replace(/-/g, '/');
}

/** 只读打开别的程序正在写的 SQLite。打不开（被锁、文件不存在）返回 undefined。 */
export function openReadOnly(path: string): DatabaseSync | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const db = new DatabaseSync(`file:${encodeURI(path)}?mode=ro`, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 1500;');
    return db;
  } catch {
    return undefined;
  }
}

export function tableExists(db: DatabaseSync, name: string): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name);
  } catch {
    return false;
  }
}

export function columns(db: DatabaseSync, table: string): Set<string> {
  try {
    return new Set((db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as any[]).map((r) => r.name));
  } catch {
    return new Set();
  }
}
