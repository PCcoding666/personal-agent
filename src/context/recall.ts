// 跨 harness 召回：把自然语言问题拆成检索词，多词打分排序。
// 英文/代码词整词匹配；中文按连续片段切二字词，去掉常见虚词。
import type { DatabaseSync } from 'node:sqlite';
import type { ContextRecord } from './types.ts';

const STOP = new Set(
  '我的 我们 你的 什么 怎么 怎样 哪个 哪里 哪些 一下 一个 上周 上次 昨天 今天 之前 以前 最近 时候 帮我 请问 是否 有没 没有 可以 那个 这个 就是 然后 还是 问题 讨论 关于 里面 当时 记得 结论 情况 哪次 过的 调过 做过 在哪 我在 的是 了吗 的吗 吗？ 呢？ 提到 找一 查一 看看 测试'.split(
    /\s+/,
  ),
);

const EDGE = new Set([...'的了在是我你他吗呢和与把给让去到有没就还也都很请帮下过着']);

export function queryTerms(q: string): { strong: string[]; weak: string[] } {
  const strong = [...new Set((q.match(/[A-Za-z0-9_./-]{2,}/g) ?? []).map((t) => t.toLowerCase()))];
  const weak: string[] = [];
  for (let run of q.match(/[一-鿿]+/g) ?? []) {
    // 去掉首尾的单字虚词（"的延迟" → "延迟"）
    while (run.length > 2 && EDGE.has(run[0])) run = run.slice(1);
    while (run.length > 2 && EDGE.has(run[run.length - 1])) run = run.slice(0, -1);
    if (run.length <= 3) {
      if (!STOP.has(run) && run.length >= 2) weak.push(run);
      continue;
    }
    for (let i = 0; i + 2 <= run.length; i++) {
      const bi = run.slice(i, i + 2);
      if (!STOP.has(bi)) weak.push(bi);
    }
  }
  return { strong, weak: [...new Set(weak)] };
}

interface ChineseGroup {
  trigrams: string[];
  bigrams: string[];
}

/** 按中文连续片段拆出可走 FTS5 的 3-gram 与回退用的 2-gram，保留词组归属以便混合查询不丢独立短词。 */
function chineseGroups(q: string): ChineseGroup[] {
  const groups: ChineseGroup[] = [];
  for (let run of q.match(/[一-鿿]+/g) ?? []) {
    while (run.length > 2 && EDGE.has(run[0])) run = run.slice(1);
    while (run.length > 2 && EDGE.has(run[run.length - 1])) run = run.slice(0, -1);
    if (run.length < 2) continue;
    if (run.length === 2) {
      if (!STOP.has(run)) groups.push({ trigrams: [], bigrams: [run] });
      continue;
    }
    if (run.length === 3) {
      if (!STOP.has(run)) groups.push({ trigrams: [run], bigrams: [run.slice(0, 2), run.slice(1)].filter((b) => !STOP.has(b)) });
      continue;
    }
    const trigrams: string[] = [];
    const bigrams: string[] = [];
    for (let i = 0; i + 3 <= run.length; i++) {
      const tri = run.slice(i, i + 3);
      if (!STOP.has(tri.slice(0, 2)) && !STOP.has(tri.slice(1))) trigrams.push(tri);
    }
    for (let i = 0; i + 2 <= run.length; i++) {
      const bi = run.slice(i, i + 2);
      if (!STOP.has(bi)) bigrams.push(bi);
    }
    if (trigrams.length || bigrams.length) groups.push({ trigrams: [...new Set(trigrams)], bigrams: [...new Set(bigrams)] });
  }
  return groups;
}

/** 短词（2 字符，无法走 trigram 索引）只在最近窗口内扫描，避免全表扫描卡死主线程。ContextStore.search 的短词回退共用同一窗口。 */
export const SHORT_SCAN_WINDOW = 20_000;
const MAX_FTS_TERMS = 10;
const MAX_SHORT_TERMS = 6;
const escapeLike = (term: string) => term.replace(/[\\%_]/g, '\\$&');

/** 问题里点名的 harness（"我在 dsh 里做过什么"）：该 harness 的记录加分，命中太少时补充其最近记录。 */
const HARNESS_ALIASES: [RegExp, string][] = [
  [/claude[ -]?code|\bclaude\b|\bcc\b/i, 'claude-code'],
  [/\bcodex\b/i, 'codex'],
  [/\bdsh\b|deepseek[ -]?harness/i, 'dsh'],
  [/\bqoder\b/i, 'qoder'],
  [/\bcodebuddy\b/i, 'codebuddy'],
  [/\bworkbuddy\b/i, 'workbuddy-ai'],
  [/\bcursor\b/i, 'cursor'],
  [/\bhermes\b/i, 'hermes'],
  [/\bopencode\b/i, 'opencode'],
  [/\bopenclaw\b/i, 'openclaw'],
];

export function namedHarness(q: string): string | undefined {
  return HARNESS_ALIASES.find(([re]) => re.test(q))?.[1];
}

export interface RecallHit extends ContextRecord {
  score: number;
  title?: string;
}

export function recall(db: DatabaseSync, q: string, opts: { limit?: number; harness?: string } = {}): RecallHit[] {
  const { strong, weak } = queryTerms(q);
  const groups = chineseGroups(q);
  const allTrigrams = [...new Set(groups.flatMap((g) => g.trigrams))];
  if (!strong.length && !weak.length && !allTrigrams.length) return [];
  const scores = new Map<number, { row: any; score: number }>();
  const record = (row: any, weight: number) => {
    const cur = scores.get(row.id) ?? { row, score: 0 };
    cur.score += weight;
    scores.set(row.id, cur);
  };
  const ftsQuery = (term: string, weight: number): number => {
    const match = `"${term.replace(/"/g, '""')}"`;
    try {
      // 按 f.rowid DESC 走 FTS5 原生反向索引，避免高频词触发 USE TEMP B-TREE FOR ORDER BY。
      const rows = db
        .prepare(
          `SELECT r.*, s.title FROM ctx_fts f
           JOIN ctx_records r ON r.id = f.rowid
           LEFT JOIN ctx_sessions s ON s.harness = r.harness AND s.session_id = r.session_id
           WHERE ctx_fts MATCH ? ${opts.harness ? 'AND +r.harness = ?' : ''} AND r.role IN ('user','assistant','summary')
           ORDER BY f.rowid DESC LIMIT 300`,
        )
        .all(match, ...(opts.harness ? [opts.harness] : [])) as any[];
      for (const row of rows) record(row, weight);
      return rows.length;
    } catch {
      return -1;
    }
  };
  const ftsStrong = strong.filter((t) => [...t].length >= 3).slice(0, MAX_FTS_TERMS);
  const shortStrong = strong.filter((t) => [...t].length < 3).slice(0, MAX_SHORT_TERMS);
  const ftsFallbackTerms: { term: string; weight: number }[] = [];
  for (const t of ftsStrong) {
    if (ftsQuery(t, 3) < 0) ftsFallbackTerms.push({ term: t, weight: 3 });
  }
  // 句末常是核心实体，超出上限时优先保留后段 trigram；单条 3-gram 权重与原 weak 一致为 1，避免压过强词。
  const pickedTrigrams = allTrigrams.length > MAX_FTS_TERMS ? allTrigrams.slice(-MAX_FTS_TERMS) : allTrigrams;
  const matchedTrigrams = new Set<string>();
  for (const t of pickedTrigrams) {
    const n = ftsQuery(t, 1);
    if (n > 0) matchedTrigrams.add(t);
    else if (n < 0) ftsFallbackTerms.push({ term: t, weight: 1 });
  }
  // 独立的 2 字中文词（如「美团 一次性内裤」里的「美团」）以及 trigram 未命中的词组，统一合并在单次有界窗口内扫描。
  const shortWeakRaw: string[] = [];
  for (const g of groups) {
    if (!g.trigrams.some((t) => matchedTrigrams.has(t))) shortWeakRaw.push(...g.bigrams);
  }
  const uniqueShortWeak = [...new Set(shortWeakRaw)];
  const shortWeak = uniqueShortWeak.length > MAX_SHORT_TERMS ? uniqueShortWeak.slice(-MAX_SHORT_TERMS) : uniqueShortWeak;
  const shortTerms: { term: string; weight: number }[] = [
    ...ftsFallbackTerms,
    ...shortStrong.map((term) => ({ term, weight: 3 })),
    ...shortWeak.map((term) => ({ term, weight: 1 })),
  ];
  if (shortTerms.length) {
    const maxRow = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM ctx_records').get() as { m: number } | undefined;
    const floorId = Math.max(0, Number(maxRow?.m ?? 0) - SHORT_SCAN_WINDOW);
    const likes = shortTerms.map(() => "r.text LIKE ? ESCAPE '\\'").join(' OR ');
    // +r.harness 防止 SQLite 错选 UNIQUE(harness,session_id,seq) 索引引发全历史扫描与临时排序。
    const rows = db
      .prepare(
        `SELECT r.*, s.title FROM ctx_records r
         LEFT JOIN ctx_sessions s ON s.harness = r.harness AND s.session_id = r.session_id
         WHERE r.id > ? ${opts.harness ? 'AND +r.harness = ?' : ''}
           AND r.role IN ('user','assistant','summary')
           AND (${likes})
         ORDER BY r.id DESC LIMIT 300`,
      )
      .all(floorId, ...(opts.harness ? [opts.harness] : []), ...shortTerms.map((x) => `%${escapeLike(x.term)}%`)) as any[];
    for (const row of rows) {
      const lower = String(row.text ?? '').toLowerCase();
      for (const { term, weight } of shortTerms) {
        if (lower.includes(term.toLowerCase())) record(row, weight);
      }
    }
  }
  const weakUnitCount = allTrigrams.length + shortWeak.length;
  const minScore = strong.length ? 3 : Math.min(2, Math.max(1, weakUnitCount));
  const named = opts.harness ?? namedHarness(q);
  // 近期记录略微加分：同样相关时优先给最近的；点名的 harness 再加分
  const nowMs = Date.now();
  for (const x of scores.values()) {
    const age = x.row.ts ? (nowMs - new Date(x.row.ts).getTime()) / 86_400_000 : Infinity;
    if (age < 3) x.score += 1;
    else if (age < 14) x.score += 0.5;
    if (named && x.row.harness === named) x.score += 2;
  }
  // 点名了 harness 但该 harness 的命中很少：补充它最近的对话记录（问"我在 X 里做过什么"时记录正文未必含 X）
  if (named && !opts.harness && [...scores.values()].filter((x) => x.row.harness === named && x.score >= minScore).length < 3) {
    const rows = db
      .prepare(
        `SELECT r.*, s.title FROM ctx_records r LEFT JOIN ctx_sessions s ON s.harness = r.harness AND s.session_id = r.session_id
         WHERE r.harness = ? AND r.role IN ('user','assistant') ORDER BY r.ts DESC LIMIT ?`,
      )
      .all(named, opts.limit ?? 8) as any[];
    for (const row of rows) if (!scores.has(row.id)) scores.set(row.id, { row, score: minScore + 1.5 });
  }
  const top = [...scores.values()]
    .filter((x) => x.score >= minScore)
    .sort((a, b) => b.score - a.score || String(b.row.ts ?? '').localeCompare(String(a.row.ts ?? '')))
    .slice(0, opts.limit ?? 8);
  // 命中的是用户提问时，把紧随其后的助手回答也带上（问题的"结论"通常在回答里）
  const seen = new Set(top.map((x) => x.row.id));
  const withAnswers: typeof top = [];
  for (const x of top) {
    withAnswers.push(x);
    if (x.row.role !== 'user') continue;
    const ans = db
      .prepare(
        `SELECT r.*, s.title FROM ctx_records r LEFT JOIN ctx_sessions s ON s.harness = r.harness AND s.session_id = r.session_id
         WHERE r.harness = ? AND r.session_id = ? AND r.seq > ? AND r.role = 'assistant' ORDER BY r.seq LIMIT 1`,
      )
      .get(x.row.harness, x.row.session_id, x.row.seq) as any;
    if (ans && !seen.has(ans.id)) {
      seen.add(ans.id);
      withAnswers.push({ row: ans, score: x.score - 0.5 });
    }
  }
  return withAnswers
    .slice(0, opts.limit ?? 8)
    .map(({ row, score }) => ({
      harness: row.harness,
      sessionId: row.session_id,
      seq: row.seq,
      ts: row.ts ?? undefined,
      role: row.role,
      text: row.text,
      title: row.title ?? undefined,
      score,
    }));
}
