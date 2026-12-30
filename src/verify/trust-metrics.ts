import { execFileSync } from 'node:child_process';
import { resolveGitHubRepo } from './guards.ts';
import {
  evaluateVerifierComments, isProductionCodeFile, MAX_PR_PROD_LINES, MAX_PR_PROD_MODULES, topLevelProdModule,
  type VerifierCommentNode,
} from './pr-guards.ts';

export type MergeTier = 'tier1_low_risk' | 'tier2_standard' | 'tier3_high_risk';
export const AUTO_MERGE_POLICY = 'disabled_until_14d_zero_leak' as const;
export interface PrTierClassification {
  tier: MergeTier; autoMergePolicy: typeof AUTO_MERGE_POLICY; reasons: string[];
  highRiskPaths: string[]; prodLinesChanged: number; touchedModules: number;
}
export interface TrustMetricsOptions {
  days?: number; repo?: string; now?: () => Date; execGh?: (args: string[]) => string;
}
export interface UnresolvedThreadLeaksStats {
  leakedPrCount: number; totalUnresolvedThreads: number;
  preMergeLeakPrCount: number; preMergeUnresolvedThreads: number;
  currentUnresolvedPrCount: number; currentUnresolvedThreads: number; postMergeUnresolvedThreads: number;
  methodologyNote: string;
  leakedPrs: Array<{ number: number; title: string; unresolvedThreads: number; currentUnresolvedThreads: number }>;
}
export interface TrustMetricsResult {
  name: 'trust-metrics'; ok: boolean; repo: string; generatedAt: string;
  windowDays: number; windowStart: string; windowEnd: string;
  mergedPrCount: number | null; rework48hRate: number | null; rework48hCount: number | null;
  rework48hPrs: Array<{ number: number; title: string; mergedAt: string; priorPrs: number[]; overlapFiles: string[] }> | null;
  fixOrCleanupCount: number | null; fixOrCleanupRate: number | null;
  unresolvedThreadLeaks: UnresolvedThreadLeaksStats | null;
  prSizeStats: { medianProdLines: number; p90ProdLines: number; oversizedCount: number; oversizedRate: number; oversizedPrs: Array<{ number: number; title: string; prodLines: number }> } | null;
  verifierCoverageRate: number | null; verifierCoveredCount: number | null;
  verifierUncoveredPrs: Array<{ number: number; title: string; reason: string }> | null;
  tierDistribution: Record<MergeTier, number> | null;
  tier1AutoMergeReadiness: {
    ready: boolean; policy: typeof AUTO_MERGE_POLICY;
    criteria: { minWindowDays: 14; minMergedPrs: 5; maxUnresolvedThreadLeaks: 0; minVerifierCoverageRate: 1; maxRework48hRate: 0.1 };
    gaps: string[]; summary: string;
  } | null;
  summary: string; error?: string;
}

const HIGH_RISK_ALWAYS_RE = /^(?:\.github\/workflows\/|docs\/ACCEPTANCE_CONSTITUTION\.md$)/;
const HIGH_RISK_CODE_RE = /^(?:src\/control\/|src\/plugins\/workers\/phone(?:$|[/.\\-_]))|(?:^|\/)[^/]*(?:portal-realtime|portal-call|weixin|private)[^/]*(?:\/|$)|(?:^|[/_.-])(?:auth|redact|policy|wechat)(?:[/_.-]|$)/i;
const NON_CODE_DOC_TEST_RE = /^(?:docs|test)\/|(?:^|\/)(?:package-lock\.json|test_[^/]+\.py|tests?|fixtures?|__snapshots__|snapshots?)(?:\/|$)|\.(?:md|html|snap|test\.[cm]?[jt]s|spec\.[cm]?[jt]s)$/i;
const REWORK_TITLE_RE = /^(?:fix|revert)(?:\([^)]*\))?!?(?:[:\s]|$)|^(?:回滚|返工|补锅|修复)|\b(?:revert|hotfix|rollback)\b|回滚|补锅/i;
const CLEANUP_TITLE_RE = /\b(?:cleanup|clean-up)\b|清理/i;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const DAY_MS = 24 * 3600 * 1000, REWORK_WINDOW_MS = 48 * 3600 * 1000, MAX_PAGES = 20;
const CRITERIA = { minWindowDays: 14, minMergedPrs: 5, maxUnresolvedThreadLeaks: 0, minVerifierCoverageRate: 1, maxRework48hRate: 0.1 } as const;
const THREAD_METHOD_NOTE = '仅把 createdAt<=mergedAt 且当前未解决的线程计入合前漏合（剔除合入后才发布的线程），另诚实披露当前存量未解决数；合入后才解决的线程无法仅凭当前状态还原，因此准入同时要求 100% 合前独立非作者签章以保证合并当刻已由门禁确认 0 未解决线程。';
const MERGED_PRS_GQL = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){pullRequests(states:MERGED,first:50,orderBy:{field:UPDATED_AT,direction:DESC},after:$after){pageInfo{hasNextPage endCursor}nodes{number title url mergedAt updatedAt headRefOid author{login} files(first:100){totalCount pageInfo{hasNextPage endCursor}nodes{path additions deletions}} reviewThreads(first:100){totalCount pageInfo{hasNextPage endCursor}nodes{isResolved comments(first:1){nodes{createdAt}}}} comments(first:100){totalCount pageInfo{hasNextPage endCursor}nodes{id url body createdAt lastEditedAt author{login} authorAssociation}}}}}}`;
const PR_EXTRA_GQL = `query($owner:String!,$name:String!,$number:Int!,$filesAfter:String,$threadsAfter:String,$commentsAfter:String){repository(owner:$owner,name:$name){pullRequest(number:$number){files(first:100,after:$filesAfter){totalCount pageInfo{hasNextPage endCursor}nodes{path additions deletions}} reviewThreads(first:100,after:$threadsAfter){totalCount pageInfo{hasNextPage endCursor}nodes{isResolved comments(first:1){nodes{createdAt}}}} comments(first:100,after:$commentsAfter){totalCount pageInfo{hasNextPage endCursor}nodes{id url body createdAt lastEditedAt author{login} authorAssociation}}}}}`;

const toPosix = (p: string): string => p.split('\\').join('/').replace(/^\.\//, '');
const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const pct = (r: number): string => `${(Math.round(r * 1000) / 10).toFixed(1)}%`;

/** 三级 PR 合并分级判定（确定性纯函数）：高危强制深审、中危标准人工确认、低危为未来自动合并候选。 */
export function classifyPrTier(changedFiles: string[], prodLinesChanged: number, touchedModules: number | string[]): PrTierClassification {
  const modCount = Array.isArray(touchedModules) ? touchedModules.length : touchedModules;
  const highRiskPaths = [...new Set(changedFiles.map(toPosix).filter(p => HIGH_RISK_ALWAYS_RE.test(p) || (!NON_CODE_DOC_TEST_RE.test(p) && HIGH_RISK_CODE_RE.test(p))))].sort();
  if (!Number.isFinite(prodLinesChanged) || prodLinesChanged < 0 || !Number.isFinite(modCount) || modCount < 0) {
    return { tier: 'tier3_high_risk', autoMergePolicy: AUTO_MERGE_POLICY, reasons: ['生产代码行数或模块数非法，按安全保守原则归入高危档'], highRiskPaths, prodLinesChanged: 0, touchedModules: 0 };
  }
  const reasons: string[] = [];
  if (highRiskPaths.length) reasons.push(`触及高危核心路径：${highRiskPaths.slice(0, 4).join(', ')}${highRiskPaths.length > 4 ? ' 等' : ''}`);
  if (prodLinesChanged > MAX_PR_PROD_LINES) reasons.push(`生产代码改动 ${prodLinesChanged} 行超过 ${MAX_PR_PROD_LINES} 行上限`);
  if (modCount > MAX_PR_PROD_MODULES) reasons.push(`涉及 ${modCount} 个顶层模块超过 ${MAX_PR_PROD_MODULES} 个上限`);
  if (reasons.length) return { tier: 'tier3_high_risk', autoMergePolicy: AUTO_MERGE_POLICY, reasons, highRiskPaths, prodLinesChanged, touchedModules: modCount };
  if (prodLinesChanged === 0 && modCount === 0) return { tier: 'tier1_low_risk', autoMergePolicy: AUTO_MERGE_POLICY, reasons: ['纯文档/纯测试/纯报告且未触及高危路径'], highRiskPaths: [], prodLinesChanged, touchedModules: modCount };
  if (prodLinesChanged < 200 && modCount <= 1) return { tier: 'tier1_low_risk', autoMergePolicy: AUTO_MERGE_POLICY, reasons: [`未触及高危路径，生产代码 ${prodLinesChanged} 行（<200）且仅涉及 ${modCount} 个模块`], highRiskPaths: [], prodLinesChanged, touchedModules: modCount };
  return { tier: 'tier2_standard', autoMergePolicy: AUTO_MERGE_POLICY, reasons: [`常规改动（${prodLinesChanged} 行生产代码，${modCount} 个顶层模块），需独立验收与探活后由主人确认合并`], highRiskPaths: [], prodLinesChanged, touchedModules: modCount };
}

function classifyUpstreamError(diag: string): 'gh_auth_required' | 'gh_rate_limited' | 'gh_network_error' | 'gh_command_failed' {
  if (/(?:rate[\s_-]?limit|secondary rate|429|abuse)/i.test(diag)) return 'gh_rate_limited';
  if (/(?:not logged|auth(?:entication|orization)?\s*(?:fail|requir|error)|login|unauth|401|403|bad credentials)/i.test(diag)) return 'gh_auth_required';
  if (/(?:enotfound|econnrefused|econnreset|etimedout|network|dns|tls|certificate|dial tcp)/i.test(diag)) return 'gh_network_error';
  return 'gh_command_failed';
}

function invokeGhGraphql(root: string, args: string[], execGh?: (a: string[]) => string): any {
  const run = execGh ?? ((a: string[]) => execFileSync('gh', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 25_000 }));
  const hint = '请在本机运行 "gh auth status" 排查详情（已屏蔽上游原文以防凭据回显）';
  let raw: string;
  try { raw = run(args); }
  catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer; status?: number | null; killed?: boolean };
    if (e?.code === 'ENOENT') throw new Error(`未找到 gh CLI [gh_not_installed]；${hint}`);
    if (e?.code === 'ETIMEDOUT' || e?.killed) throw new Error(`调用 gh api graphql 超时 [gh_timeout]；${hint}`);
    const stderr = typeof e?.stderr === 'string' ? e.stderr : Buffer.isBuffer(e?.stderr) ? e.stderr.toString('utf8') : '';
    const code = classifyUpstreamError(`${stderr}\n${e?.message ?? ''}`);
    const exitPart = typeof e?.status === 'number' && Number.isInteger(e.status) ? ` (exit=${e.status})` : '';
    throw new Error(`调用 gh api graphql 采集信任指标失败 [${code}${exitPart}]；${hint}`);
  }
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`gh api graphql 返回非合法 JSON [gh_graphql_error]，拒绝输出不完整指标；${hint}`); }
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    const diag = parsed.errors.map((x: any) => `${x?.type ?? ''} ${x?.message ?? ''}`).join('\n');
    const cls = classifyUpstreamError(diag);
    const code = cls === 'gh_command_failed' ? 'gh_graphql_error' : cls;
    throw new Error(`GitHub GraphQL 返回错误 [${code}]（共 ${parsed.errors.length} 条）；${hint}`);
  }
  return parsed?.data?.repository;
}

interface TimedCommentNode extends VerifierCommentNode { createdAt?: string; lastEditedAt?: string | null }
interface ParsedPr {
  number: number; title: string; mergedAt: string; mergedAtMs: number; headRefOid: string; author: string | null;
  allFiles: string[]; prodFiles: string[]; prodModules: string[]; prodLines: number;
  preMergeUnresolved: number; postMergeUnresolved: number; currentUnresolved: number;
  preMergeComments: VerifierCommentNode[]; postMergeComments: VerifierCommentNode[];
}

function assertValidConn(prNum: number, field: string, conn: any): void {
  if (!conn || !Array.isArray(conn.nodes) || typeof conn.pageInfo?.hasNextPage !== 'boolean' || !Number.isInteger(conn.totalCount) || conn.totalCount < 0) {
    throw new Error(`PR #${prNum} 缺少完整的 ${field} 分页与 totalCount 结构，拒绝估算`);
  }
}

function hydratePr(root: string, repo: { owner: string; name: string }, node: any, needMeta: boolean, execGh?: (a: string[]) => string): ParsedPr {
  if (!node || typeof node.number !== 'number' || typeof node.title !== 'string' || typeof node.mergedAt !== 'string' || typeof node.headRefOid !== 'string' || !SHA_RE.test(node.headRefOid)) {
    throw new Error('PR GraphQL 节点缺少必要合法字段（number/title/mergedAt/headRefOid），拒绝估算');
  }
  const mergedAtMs = Date.parse(node.mergedAt);
  if (!Number.isFinite(mergedAtMs)) throw new Error(`PR #${node.number} mergedAt 时间戳非法`);
  const filesConn = node.files, threadsConn = node.reviewThreads, commentsConn = node.comments;
  assertValidConn(node.number, 'files', filesConn);
  if (needMeta) { assertValidConn(node.number, 'reviewThreads', threadsConn); assertValidConn(node.number, 'comments', commentsConn); }

  const files: any[] = [...filesConn.nodes], threads: any[] = needMeta ? [...threadsConn.nodes] : [], comments: TimedCommentNode[] = needMeta ? [...commentsConn.nodes] : [];
  const paginate = (field: 'files' | 'reviewThreads' | 'comments', cursorArg: string, conn0: any, target: any[]) => {
    if (target.some(x => !x || typeof x !== 'object')) throw new Error(`PR #${node.number} ${field} 包含空节点，拒绝输出不完整指标`);
    if (conn0.pageInfo.hasNextPage) {
      let cur = conn0.pageInfo.endCursor as string | null | undefined;
      if (!cur) throw new Error(`PR #${node.number} ${field} 分页游标缺失`);
      for (let p = 0; cur && p < MAX_PAGES; p++) {
        const rep = invokeGhGraphql(root, ['api', 'graphql', '-F', `owner=${repo.owner}`, '-F', `name=${repo.name}`, '-F', `number=${node.number}`, '-F', `${cursorArg}=${cur}`, '-f', `query=${PR_EXTRA_GQL}`], execGh);
        const c = rep?.pullRequest?.[field];
        assertValidConn(node.number, `${field}(续页)`, c);
        if (c.totalCount !== conn0.totalCount) throw new Error(`PR #${node.number} ${field} 分页期间 totalCount 漂移`);
        if (c.nodes.some((x: any) => !x || typeof x !== 'object')) throw new Error(`PR #${node.number} ${field} 续页包含空节点`);
        target.push(...c.nodes);
        cur = c.pageInfo.hasNextPage ? c.pageInfo.endCursor : undefined;
        if (c.pageInfo.hasNextPage && !cur) throw new Error(`PR #${node.number} ${field} 分页游标缺失`);
      }
      if (cur) throw new Error(`PR #${node.number} ${field} 翻页超过上限，拒绝截断`);
    }
    if (target.length !== conn0.totalCount) {
      throw new Error(`PR #${node.number} ${field} 总数（${conn0.totalCount}）与实收条数（${target.length}）不一致，拒绝输出不完整指标`);
    }
  };
  paginate('files', 'filesAfter', filesConn, files);
  if (needMeta) {
    paginate('reviewThreads', 'threadsAfter', threadsConn, threads);
    paginate('comments', 'commentsAfter', commentsConn, comments);
  }

  const allFiles: string[] = [], prodFileSet = new Set<string>();
  let prodLines = 0;
  for (const f of files) {
    if (typeof f.path !== 'string' || !Number.isInteger(f.additions) || f.additions < 0 || !Number.isInteger(f.deletions) || f.deletions < 0) {
      throw new Error(`PR #${node.number} files 条目字段非法`);
    }
    const p = toPosix(f.path);
    allFiles.push(p);
    if (isProductionCodeFile(p)) { prodFileSet.add(p); prodLines += f.additions + f.deletions; }
  }

  let preMergeUnresolved = 0, postMergeUnresolved = 0;
  const preTimed: Array<{ idx: number; ms: number; node: TimedCommentNode }> = [], postMergeComments: VerifierCommentNode[] = [];
  if (needMeta) {
    for (const t of threads) {
      if (t.isResolved === true) continue;
      const firstTs = t.comments?.nodes?.[0]?.createdAt;
      const tMs = typeof firstTs === 'string' ? Date.parse(firstTs) : NaN;
      if (!Number.isFinite(tMs)) throw new Error(`PR #${node.number} 未解决 reviewThreads 条目缺少合法首条评论 createdAt，拒绝估算合前/合后归属`);
      if (tMs <= mergedAtMs) preMergeUnresolved++; else postMergeUnresolved++;
    }
    for (let i = 0; i < comments.length; i++) {
      const c = comments[i], cMs = typeof c?.createdAt === 'string' ? Date.parse(c.createdAt) : NaN;
      if (!Number.isFinite(cMs)) throw new Error(`PR #${node.number} comments 条目缺少合法 createdAt 时间戳`);
      const eMs = c.lastEditedAt != null ? (typeof c.lastEditedAt === 'string' ? Date.parse(c.lastEditedAt) : NaN) : null;
      if (eMs !== null && !Number.isFinite(eMs)) throw new Error(`PR #${node.number} comments 条目 lastEditedAt 时间戳非法`);
      if (cMs <= mergedAtMs && (eMs === null || eMs <= mergedAtMs)) preTimed.push({ idx: i, ms: cMs, node: c });
      else postMergeComments.push(c);
    }
    preTimed.sort((a, b) => a.ms - b.ms || a.idx - b.idx);
  }
  const prodFiles = [...prodFileSet].sort();
  return {
    number: node.number, title: node.title, mergedAt: node.mergedAt, mergedAtMs, headRefOid: node.headRefOid,
    author: typeof node.author?.login === 'string' ? node.author.login : null,
    allFiles, prodFiles, prodModules: [...new Set(prodFiles.map(topLevelProdModule))].sort(), prodLines,
    preMergeUnresolved, postMergeUnresolved, currentUnresolved: preMergeUnresolved + postMergeUnresolved,
    preMergeComments: preTimed.map(x => x.node), postMergeComments,
  };
}

/** 自动化信任指标周报（只读 fail-closed）：计算 4 项信任指标并给出两周零漏网低危自动合并准入评估。 */
export function runTrustMetrics(root: string, opts: TrustMetricsOptions = {}): TrustMetricsResult {
  const days = opts.days ?? 30, nowDate = (opts.now ?? (() => new Date()))(), nowMs = nowDate.getTime();
  const windowStartMs = nowMs - days * DAY_MS, lookbackMs = windowStartMs - REWORK_WINDOW_MS;
  const repoObj = resolveGitHubRepo(root, opts.repo), repoLabel = repoObj ? `${repoObj.owner}/${repoObj.name}` : 'unknown';
  const fail = (error: string): TrustMetricsResult => ({
    name: 'trust-metrics', ok: false, repo: repoLabel, generatedAt: nowDate.toISOString(),
    windowDays: days, windowStart: new Date(windowStartMs).toISOString(), windowEnd: nowDate.toISOString(),
    mergedPrCount: null, rework48hRate: null, rework48hCount: null, rework48hPrs: null,
    fixOrCleanupCount: null, fixOrCleanupRate: null, unresolvedThreadLeaks: null, prSizeStats: null,
    verifierCoverageRate: null, verifierCoveredCount: null, verifierUncoveredPrs: null,
    tierDistribution: null, tier1AutoMergeReadiness: null, summary: `信任指标采集失败：${error}`, error,
  });

  if (!Number.isInteger(days) || days < 1 || days > 365) return fail('--days 必须为 1–365 之间的正整数');
  if (!repoObj) return fail('无法识别 GitHub 仓库（可用 --repo owner/name 显式指定）');

  const rawByNum = new Map<number, any>();
  let pool: ParsedPr[];
  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const rep = invokeGhGraphql(root, ['api', 'graphql', '-F', `owner=${repoObj.owner}`, '-F', `name=${repoObj.name}`, ...(cursor ? ['-F', `after=${cursor}`] : []), '-f', `query=${MERGED_PRS_GQL}`], opts.execGh);
      const conn = rep?.pullRequests;
      if (!conn || !Array.isArray(conn.nodes) || typeof conn.pageInfo?.hasNextPage !== 'boolean') throw new Error('GitHub GraphQL 缺少 pullRequests 分页数据');
      let allOlder = conn.nodes.length > 0;
      for (const n of conn.nodes) {
        if (!n || typeof n !== 'object' || !Number.isInteger(n.number) || n.number <= 0) throw new Error('pullRequests 分页包含空节点或非法 PR 编号，拒绝输出不完整指标');
        const mMs = typeof n.mergedAt === 'string' ? Date.parse(n.mergedAt) : NaN;
        if (!Number.isFinite(mMs)) throw new Error(`PR #${n.number} 缺少合法 mergedAt 时间戳，拒绝跳过估算`);
        const updMs = typeof (n.updatedAt ?? n.mergedAt) === 'string' ? Date.parse(String(n.updatedAt ?? n.mergedAt)) : NaN;
        if (!Number.isFinite(updMs)) throw new Error(`PR #${n.number} updatedAt 时间戳非法`);
        rawByNum.set(n.number, n);
        if (updMs >= lookbackMs) allOlder = false;
      }
      if (!conn.pageInfo.hasNextPage || allOlder) { cursor = undefined; break; }
      if (!conn.pageInfo.endCursor) throw new Error('pullRequests 分页游标缺失');
      cursor = conn.pageInfo.endCursor;
    }
    if (cursor) throw new Error(`已合入 PR 分页超过 ${MAX_PAGES} 页上限，无法完整统计近 ${days} 天指标`);
    pool = [];
    for (const n of rawByNum.values()) {
      const mMs = Date.parse(n.mergedAt);
      if (mMs < lookbackMs || mMs > nowMs) continue;
      pool.push(hydratePr(root, repoObj, n, mMs >= windowStartMs, opts.execGh));
    }
  } catch (e) { return fail((e as Error).message); }

  const windowPrs = pool.filter(p => p.mergedAtMs >= windowStartMs).sort((a, b) => a.mergedAtMs - b.mergedAtMs || a.number - b.number);
  const total = windowPrs.length, rework48hPrs: NonNullable<TrustMetricsResult['rework48hPrs']> = [], leakedPrs: UnresolvedThreadLeaksStats['leakedPrs'] = [];
  const oversizedPrs: NonNullable<TrustMetricsResult['prSizeStats']>['oversizedPrs'] = [], verifierUncoveredPrs: NonNullable<TrustMetricsResult['verifierUncoveredPrs']> = [];
  const tierDistribution: Record<MergeTier, number> = { tier1_low_risk: 0, tier2_standard: 0, tier3_high_risk: 0 };
  let fixOrCleanupCount = 0, preMergeUnresolvedThreads = 0, postMergeUnresolvedThreads = 0, currentUnresolvedPrCount = 0, verifierCoveredCount = 0;

  for (const p of windowPrs) {
    const isRework = REWORK_TITLE_RE.test(p.title.trim());
    if (isRework || CLEANUP_TITLE_RE.test(p.title)) fixOrCleanupCount++;
    if (isRework && p.prodFiles.length > 0) {
      const pSet = new Set(p.prodFiles), priorPrs: number[] = [], overlap = new Set<string>();
      for (const prev of pool) {
        const dt = p.mergedAtMs - prev.mergedAtMs;
        if (prev.number === p.number || dt < 0 || dt > REWORK_WINDOW_MS || (dt === 0 && prev.number >= p.number)) continue;
        const shared = prev.prodFiles.filter(f => pSet.has(f));
        if (shared.length) { priorPrs.push(prev.number); shared.forEach(f => overlap.add(f)); }
      }
      if (priorPrs.length) rework48hPrs.push({ number: p.number, title: p.title, mergedAt: p.mergedAt, priorPrs: priorPrs.sort((a, b) => a - b), overlapFiles: [...overlap].sort() });
    }
    if (p.currentUnresolved > 0) currentUnresolvedPrCount++;
    postMergeUnresolvedThreads += p.postMergeUnresolved;
    if (p.preMergeUnresolved > 0) {
      preMergeUnresolvedThreads += p.preMergeUnresolved;
      leakedPrs.push({ number: p.number, title: p.title, unresolvedThreads: p.preMergeUnresolved, currentUnresolvedThreads: p.currentUnresolved });
    }
    if (p.prodLines > MAX_PR_PROD_LINES) oversizedPrs.push({ number: p.number, title: p.title, prodLines: p.prodLines });
    const v = evaluateVerifierComments(p.preMergeComments, p.headRefOid, { prAuthor: p.author });
    if (v.verdict === 'PASS' || v.verdict === 'PASS+NOTES') verifierCoveredCount++;
    else {
      const postV = p.postMergeComments.length ? evaluateVerifierComments(p.postMergeComments, p.headRefOid, { prAuthor: p.author }) : null;
      const reason = v.invalidReason ?? (postV && (postV.verdict === 'PASS' || postV.verdict === 'PASS+NOTES') ? '仅存在合入后补发或编辑的签章（合入前未通过独立验收）' : v.hasStaleOnly ? '仅旧 SHA 签章' : '缺独立非作者验收签章');
      verifierUncoveredPrs.push({ number: p.number, title: p.title, reason });
    }
    tierDistribution[classifyPrTier(p.allFiles, p.prodLines, p.prodModules).tier]++;
  }

  const sizes = windowPrs.map(p => p.prodLines).sort((a, b) => a - b);
  const medianProdLines = sizes.length === 0 ? 0 : sizes.length % 2 === 1 ? sizes[(sizes.length - 1) >> 1] : (sizes[sizes.length / 2 - 1] + sizes[sizes.length / 2]) / 2;
  const p90ProdLines = sizes.length === 0 ? 0 : sizes[Math.min(sizes.length - 1, Math.ceil(0.9 * sizes.length) - 1)];
  const rework48hCount = rework48hPrs.length, rework48hRate = total > 0 ? round4(rework48hCount / total) : 0;
  const fixOrCleanupRate = total > 0 ? round4(fixOrCleanupCount / total) : 0, oversizedRate = total > 0 ? round4(oversizedPrs.length / total) : 0;
  const verifierCoverageRate = total > 0 ? round4(verifierCoveredCount / total) : 0;
  const currentUnresolvedThreads = preMergeUnresolvedThreads + postMergeUnresolvedThreads;

  const gaps: string[] = [];
  if (days < 14) gaps.push(`统计窗口仅 ${days} 天，需 >= 14 天`);
  if (total < 5) gaps.push(`窗口内仅合入 ${total} 个 PR，需 >= 5 个`);
  if (leakedPrs.length > 0 || preMergeUnresolvedThreads > 0) gaps.push(`存在 ${leakedPrs.length} 个 PR 共 ${preMergeUnresolvedThreads} 条合前未解决审查线程漏合，要求严格为 0`);
  if (total === 0 || verifierCoveredCount !== total) gaps.push(`独立非作者验收覆盖率为 ${pct(verifierCoverageRate)}（${verifierCoveredCount}/${total}），要求 100%`);
  if (total > 0 && rework48hCount * 10 > total) gaps.push(`合并后 48 小时返工率为 ${pct(rework48hRate)}（${rework48hCount}/${total}），需 <= 10%`);
  const ready = gaps.length === 0;
  const readinessSummary = ready
    ? '只读评估通过：已满足两周零漏网门槛（含 100% 合前独立验收签章），可由主人人工评审后考虑开启低危档（tier1_low_risk）自动合并；本命令绝不自动修改仓库 allow_auto_merge 设置。'
    : `暂不满足低危自动合并准入（缺口 ${gaps.length} 项），继续保持 allow_auto_merge 禁用（仅只读评估，不修改仓库设置）。`;

  return {
    name: 'trust-metrics', ok: true, repo: repoLabel, generatedAt: nowDate.toISOString(),
    windowDays: days, windowStart: new Date(windowStartMs).toISOString(), windowEnd: nowDate.toISOString(),
    mergedPrCount: total, rework48hRate, rework48hCount, rework48hPrs, fixOrCleanupCount, fixOrCleanupRate,
    unresolvedThreadLeaks: {
      leakedPrCount: leakedPrs.length, totalUnresolvedThreads: preMergeUnresolvedThreads,
      preMergeLeakPrCount: leakedPrs.length, preMergeUnresolvedThreads,
      currentUnresolvedPrCount, currentUnresolvedThreads, postMergeUnresolvedThreads,
      methodologyNote: THREAD_METHOD_NOTE, leakedPrs,
    },
    prSizeStats: { medianProdLines, p90ProdLines, oversizedCount: oversizedPrs.length, oversizedRate, oversizedPrs },
    verifierCoverageRate, verifierCoveredCount, verifierUncoveredPrs, tierDistribution,
    tier1AutoMergeReadiness: { ready, policy: AUTO_MERGE_POLICY, criteria: CRITERIA, gaps, summary: readinessSummary },
    summary: `${repoLabel} 近 ${days} 天合入 ${total} 个 PR：48h 返工率 ${pct(rework48hRate)}（fix/清理 ${pct(fixOrCleanupRate)}），合前未解决线程漏合 ${leakedPrs.length} PR/${preMergeUnresolvedThreads} 线程（当前存量 ${currentUnresolvedPrCount} PR/${currentUnresolvedThreads} 线程），中位/P90 生产行数 ${medianProdLines}/${p90ProdLines}（>600 行 ${oversizedPrs.length}），合前独立验收覆盖 ${pct(verifierCoverageRate)}，Tier1 自动合并准入：${ready ? 'READY' : 'NOT READY'}。`,
  };
}

export function formatTrustMetricsMarkdown(r: TrustMetricsResult): string {
  if (!r.ok || !r.unresolvedThreadLeaks || !r.prSizeStats || !r.tierDistribution || !r.tier1AutoMergeReadiness || r.mergedPrCount === null) {
    return `# 信任指标周报采集失败\n\n- 仓库：\`${r.repo}\`\n- 原因：${r.error ?? r.summary}\n`;
  }
  const u = r.unresolvedThreadLeaks;
  return [
    `# 自动化信任指标周报（${r.repo} · 近 ${r.windowDays} 天）`,
    `> 统计区间：\`${r.windowStart}\` ~ \`${r.windowEnd}\` · 已合入 PR：**${r.mergedPrCount}**`,
    '', '| 指标 | 数值 | 说明 |', '| --- | --- | --- |',
    `| 合并后 48 小时返工/回滚率 | **${pct(r.rework48hRate!)}** (${r.rework48hCount}/${r.mergedPrCount}) | 整体 fix/清理 PR 占比：${pct(r.fixOrCleanupRate!)} (${r.fixOrCleanupCount}/${r.mergedPrCount}) |`,
    `| 审查真缺陷漏合（合前未解决审查线程） | **${u.preMergeLeakPrCount} PR / ${u.preMergeUnresolvedThreads} 线程** | 目标严格为 0；当前存量（含合后发布）${u.currentUnresolvedPrCount} PR / ${u.currentUnresolvedThreads} 线程 |`,
    `| PR 纯生产代码体积分布 | 中位数 **${r.prSizeStats.medianProdLines}** · P90 **${r.prSizeStats.p90ProdLines}** | >600 行超大 PR：${r.prSizeStats.oversizedCount} (${pct(r.prSizeStats.oversizedRate)}) |`,
    `| 独立非作者验收覆盖率 | **${pct(r.verifierCoverageRate!)}** (${r.verifierCoveredCount}/${r.mergedPrCount}) | 核验合入前针对最终 HEAD SHA 的合法 PASS/PASS+NOTES 签章 |`,
    `| 三级合并分布 | T1=${r.tierDistribution.tier1_low_risk} · T2=${r.tierDistribution.tier2_standard} · T3=${r.tierDistribution.tier3_high_risk} | 策略：\`${r.tier1AutoMergeReadiness.policy}\` |`,
    '', `> 口径说明：${u.methodologyNote}`,
    '', `## 两周零漏网 → 低危自动合并准入评估：${r.tier1AutoMergeReadiness.ready ? 'READY（只读建议）' : 'NOT READY'}`,
    r.tier1AutoMergeReadiness.summary, ...r.tier1AutoMergeReadiness.gaps.map(g => `- 差距项：${g}`),
  ].join('\n');
}

export function formatTrustMetricsText(r: TrustMetricsResult): string {
  if (!r.ok || !r.unresolvedThreadLeaks || !r.prSizeStats || !r.tier1AutoMergeReadiness || r.mergedPrCount === null) {
    return `✖ [trust-metrics] ${r.error ?? r.summary}`;
  }
  const u = r.unresolvedThreadLeaks;
  return [
    `✓ [trust-metrics] ${r.summary}`,
    `  48h 返工率: ${pct(r.rework48hRate!)} (${r.rework48hCount}/${r.mergedPrCount}) | 整体 fix/清理: ${pct(r.fixOrCleanupRate!)} (${r.fixOrCleanupCount}/${r.mergedPrCount})`,
    `  合前未解决审查线程漏合: ${u.preMergeLeakPrCount} PR / ${u.preMergeUnresolvedThreads} 线程（当前存量含合后: ${u.currentUnresolvedPrCount} PR / ${u.currentUnresolvedThreads} 线程）`,
    `  生产代码体积: 中位数 ${r.prSizeStats.medianProdLines} 行, P90 ${r.prSizeStats.p90ProdLines} 行, >600 行 ${r.prSizeStats.oversizedCount} (${pct(r.prSizeStats.oversizedRate)})`,
    `  独立非作者验收覆盖率: ${pct(r.verifierCoverageRate!)} (${r.verifierCoveredCount}/${r.mergedPrCount})`,
    `  Tier1 自动合并准入: ${r.tier1AutoMergeReadiness.ready ? 'READY' : 'NOT READY'} — ${r.tier1AutoMergeReadiness.gaps.join('；') || '全部达标（仅只读建议）'}`,
  ].join('\n');
}
