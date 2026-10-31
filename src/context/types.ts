// 统一上下文模型：把各 harness 的会话记录归一成同一种结构。

export type ContextRole = 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'system' | 'summary';

export interface ContextRecord {
  harness: string; // claude-code / codex / dsh ...
  sessionId: string;
  seq: number; // 会话内顺序（文件内行号）
  ts?: string;
  role: ContextRole;
  text: string; // 已脱敏、已截断的正文
  toolName?: string;
  isError?: boolean;
  cwd?: string;
  meta?: Record<string, unknown>; // 如 gitBranch、model、cliVersion
}

export interface SessionInfo {
  harness: string;
  sessionId: string;
  cwd?: string;
  title?: string; // 首条用户消息或 harness 提供的摘要
  startedAt?: string;
  lastAt?: string;
  records: number;
  source: string; // 来源文件路径
}

/** 交给 Worker 或回供给其他 harness 的上下文包。 */
export interface ContextBundle {
  session: SessionInfo;
  recentTurns: ContextRecord[];
  errors: ContextRecord[];
}
