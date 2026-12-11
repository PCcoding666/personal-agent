// Shared deterministic dataset for Issue #62 probes 2 & 3.
// ~100-char Chinese texts, mixed roles, unique (harness, session, seq).
// Texts deliberately contain neither 「量子」 nor 「纠缠」 (zero-hit search probes).
export const TOPICS = ['网关限流改造', '回调地址配置', '上下文检索优化', '移动端截屏收敛', '会话接续打包', '全文索引重建', '桌面输入开关', '采集游标推进'];
const BODY = '这是一段用于性能基准测试的中文会话记录，讨论实现细节、回归验证与后续安排，并记录结论与待办。';
export const text = (i) => `${TOPICS[i % TOPICS.length]}：${BODY}${BODY}编号${i}。`.slice(0, 100);
export const ROLES = ['user', 'assistant', 'tool_call', 'tool_result'];

/** Fill ctx with n records spread over `sessions` sessions; returns nothing. */
export function fill(ctx, n, sessions) {
  const base = Date.UTC(2026, 0, 1);
  ctx.transaction(() => {
    for (let i = 0; i < n; i++) {
      const s = i % sessions;
      ctx.add({
        harness: s % 2 ? 'codex' : 'claude-code',
        sessionId: `s${s}`,
        seq: Math.floor(i / sessions) + 1,
        ts: new Date(base + i * 1000).toISOString(),
        role: ROLES[i % ROLES.length],
        text: text(i),
      }, 'bench');
    }
  });
}
