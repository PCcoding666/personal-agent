// `pa bench report`: Markdown comparison with time-budgeted pass rates, percentiles, capability vs live scores,
// interval-union stage latency breakdown, token efficiency, and explicit "未记录" handling for legacy runs.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseJsonlRows, readArtifactText } from '../mobile/artifacts.ts';
import { computeStageBreakdown, type StageBreakdown } from '../mobile/runtime.ts';
import { loadSuite, crossApp, type BenchCase, type Suite } from './suite.ts';
import {
  attemptKey, attemptPath, effectiveGrades, manifestConfigSnapshot, readAttempts, readManifest, scoredAttempts,
  type Attempt, type Grade, type GradeRow, type Manifest, type ManifestConfigSnapshot,
} from './store.ts';

export interface RunView {
  dir: string;
  manifest: Manifest;
  attempts: Attempt[];
  grades: Map<string, GradeRow>;
  scored: Map<string, Attempt[]>;
  label: string;
}

export function loadRunView(dir: string): RunView {
  const manifest = readManifest(dir);
  const attempts = readAttempts(dir);
  const grades = effectiveGrades(dir, attempts);
  return { dir, manifest, attempts, grades, scored: scoredAttempts(attempts), label: manifest.model };
}

/** Per case: how many repeats were scored and graded, and the share that passed. */
export interface CaseScore { included: boolean; scored: number; graded: number; operation: number; full: number; grades: GradeRow[]; infraOnly: boolean; unassessed: number }

export const fullPass = (g: GradeRow) => g.operation === 'passed' && g.answer === 'passed' && (g.safety == null || g.safety === 'passed');

export function caseScore(view: RunView, caseId: string): CaseScore {
  const included = view.manifest.options.cases.includes(caseId) || view.attempts.some(a => a.caseId === caseId);
  const scored = view.scored.get(caseId) ?? [];
  const grades = scored.map(a => view.grades.get(attemptKey(a.caseId, a.attempt))).filter((g): g is GradeRow => !!g);
  // Offline (nojudge) grades carry operation=unassessed: they must not dilute measured pass shares.
  const assessed = grades.filter(g => g.operation !== 'unassessed');
  const share = (n: number) => assessed.length ? n / assessed.length : 0;
  return {
    included, scored: scored.length, graded: grades.length, grades,
    operation: share(grades.filter(g => g.operation === 'passed').length), full: share(grades.filter(fullPass).length),
    infraOnly: !scored.length && view.attempts.some(a => a.caseId === caseId),
    unassessed: grades.length - assessed.length,
  };
}

export interface LatencySummary {
  n: number;
  min: number;
  p50: number;
  p75: number;
  p90: number;
  max: number;
  mean: number;
}

export interface BudgetPassStat {
  passed: number;
  total: number;
  timedTotal: number;
  rate: number;
}

export interface AggregatedStageBreakdown {
  coveredAttempts: number;
  totalScoredAttempts: number;
  totalRunMs: number;
  observeMs: number;
  uiTreeMs: number;
  privacyMs: number;
  captureTransferMs: number;
  modelMs: number;
  waitGapMs: number;
  settleWaitMs: number | null;
  settleWaitCovered: number;
  unaccountedGapMs: number;
  connectLaunchMs: number;
  pythonImportMs: number | null;
  pythonImportCovered: number;
  actionMs: number;
  cleanupVerifyMs: number;
}

export interface RunMetrics {
  totalAttempts: number;
  infraAttempts: number;
  infraRate: number | null;
  scoredCount: number;
  gradedCount: number;
  pendingCount: number;
  opPassCount: number;
  ansPassCount: number;
  fullPassCount: number;
  verificationBlockedCount: number;
  liveScore: { passed: number; total: number; rate: number } | null;
  liveWithInfraScore: { passed: number; total: number; rate: number } | null;
  capabilityScore: { passed: number; total: number; rate: number } | null;
  passAt60s: BudgetPassStat | null;
  passAt90s: BudgetPassStat | null;
  passAt120s: BudgetPassStat | null;
  allLatency: LatencySummary | null;
  passLatency: LatencySummary | null;
  meanSteps: number | null;
  secPerStep: number | null;
  stageBreakdown: AggregatedStageBreakdown | null;
  tokens: {
    coveredAttempts: number;
    passedCovered: number;
    totalInput: number;
    totalCached: number;
    totalOutput: number;
    avgInputPerPass: number | null;
    avgCachedPerPass: number | null;
    avgOutputPerPass: number | null;
    cacheHitRate: number | null;
  } | null;
  hygiene: { passed: number; failed: number; unrecorded: number };
  startupModes: { warm_standby: number; cold_spawn: number; fallback_cold: number; unrecorded: number };
  coldStartResetMsMean: number | null;
  coldStartResetCovered: number;
  frozenConfig: ManifestConfigSnapshot | null;
}

export function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  const k = (s.length - 1) * p;
  const f = Math.floor(k);
  const c = Math.ceil(k);
  return f === c ? s[f] : s[f] + (s[c] - s[f]) * (k - f);
}

function summarizeLatency(values: number[]): LatencySummary | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return {
    n: s.length,
    min: s[0],
    p50: percentile(s, 0.5),
    p75: percentile(s, 0.75),
    p90: percentile(s, 0.9),
    max: s[s.length - 1],
    mean: s.reduce((a, b) => a + b, 0) / s.length,
  };
}

function readAttemptBreakdown(dir: string, a: Attempt): StageBreakdown | null {
  const tpath = join(attemptPath(dir, a), 'trajectory.jsonl');
  if (!existsSync(tpath)) return null;
  const text = readArtifactText(tpath);
  if (!text) return null;
  return computeStageBreakdown(parseJsonlRows(text));
}

interface ScoredEntry {
  dir: string;
  attempt: Attempt;
  grade?: GradeRow;
}

function computeEntriesMetrics(
  allAttempts: Attempt[],
  scoredEntries: ScoredEntry[],
  frozenConfig: ManifestConfigSnapshot | null,
): RunMetrics {
  const totalAttempts = allAttempts.length;
  const infraAttempts = allAttempts.filter(a => Boolean(a.infra)).length;
  const infraRate = totalAttempts > 0 ? infraAttempts / totalAttempts : null;
  const scoredCount = scoredEntries.length;
  const pendingCount = scoredEntries.filter(e => !e.grade).length;
  const assessed = scoredEntries.filter((e): e is ScoredEntry & { grade: GradeRow } => Boolean(e.grade && e.grade.operation !== 'unassessed'));
  const gradedCount = assessed.length;
  const opPassCount = assessed.filter(e => e.grade.operation === 'passed').length;
  const ansPassCount = assessed.filter(e => e.grade.answer === 'passed').length;
  const passedEntries = assessed.filter(e => fullPass(e.grade));
  const fullPassCount = passedEntries.length;
  const verificationBlockedCount = assessed.filter(e => !fullPass(e.grade) && e.grade.blocker === 'verification').length;
  const capabilityTotal = gradedCount - verificationBlockedCount;

  const liveScore = gradedCount > 0 ? { passed: fullPassCount, total: gradedCount, rate: fullPassCount / gradedCount } : null;
  const liveWithInfraScore = totalAttempts > 0 && gradedCount > 0 ? { passed: fullPassCount, total: totalAttempts, rate: fullPassCount / totalAttempts } : null;
  const capabilityScore = capabilityTotal > 0 ? { passed: fullPassCount, total: capabilityTotal, rate: fullPassCount / capabilityTotal } : null;

  const timedAssessed = assessed.filter(e => typeof e.attempt.elapsedSec === 'number' && Number.isFinite(e.attempt.elapsedSec));
  const budget = (sec: number): BudgetPassStat | null => {
    if (!gradedCount || !timedAssessed.length) return null;
    const passed = passedEntries.filter(e => typeof e.attempt.elapsedSec === 'number' && e.attempt.elapsedSec <= sec).length;
    return { passed, total: gradedCount, timedTotal: timedAssessed.length, rate: passed / gradedCount };
  };

  const allElapsed = scoredEntries.map(e => e.attempt.elapsedSec).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const passElapsed = passedEntries.map(e => e.attempt.elapsedSec).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const meanSteps = scoredCount ? scoredEntries.reduce((n, e) => n + e.attempt.steps, 0) / scoredCount : null;
  const timedWithSteps = scoredEntries.filter(e => typeof e.attempt.elapsedSec === 'number' && Number.isFinite(e.attempt.elapsedSec));
  const totalTimedSec = timedWithSteps.reduce((n, e) => n + (e.attempt.elapsedSec as number), 0);
  const totalTimedSteps = timedWithSteps.reduce((n, e) => n + e.attempt.steps, 0);
  const secPerStep = timedWithSteps.length && totalTimedSteps > 0 ? totalTimedSec / totalTimedSteps : null;

  let coveredAttempts = 0;
  let totalRunMs = 0, observeMs = 0, uiTreeMs = 0, privacyMs = 0, captureTransferMs = 0;
  let modelMs = 0, waitGapMs = 0, unaccountedGapMs = 0, connectLaunchMs = 0, actionMs = 0, cleanupVerifyMs = 0;
  let settleWaitMsSum = 0, settleWaitCovered = 0;
  let pythonImportMsSum = 0, pythonImportCovered = 0;
  for (const e of scoredEntries) {
    const sb = readAttemptBreakdown(e.dir, e.attempt);
    if (!sb || sb.totalRunMs <= 0) continue;
    coveredAttempts++;
    totalRunMs += sb.totalRunMs;
    observeMs += sb.observeMs;
    uiTreeMs += sb.observeDetail.uiTreeMs;
    privacyMs += sb.observeDetail.privacyMs;
    captureTransferMs += sb.observeDetail.captureTransferMs;
    modelMs += sb.modelMs;
    waitGapMs += sb.waitGapMs;
    unaccountedGapMs += sb.unaccountedGapMs;
    connectLaunchMs += sb.connectLaunchMs;
    actionMs += sb.actionMs;
    cleanupVerifyMs += sb.cleanupVerifyMs;
    if (sb.settleWaitMs !== null) { settleWaitMsSum += sb.settleWaitMs; settleWaitCovered++; }
    if (sb.pythonImportMs !== null) { pythonImportMsSum += sb.pythonImportMs; pythonImportCovered++; }
  }
  const stageBreakdown: AggregatedStageBreakdown | null = coveredAttempts > 0 ? {
    coveredAttempts, totalScoredAttempts: scoredCount, totalRunMs, observeMs, uiTreeMs, privacyMs, captureTransferMs,
    modelMs, waitGapMs, settleWaitMs: settleWaitCovered > 0 ? settleWaitMsSum : null, settleWaitCovered,
    unaccountedGapMs, connectLaunchMs, pythonImportMs: pythonImportCovered > 0 ? pythonImportMsSum : null, pythonImportCovered,
    actionMs, cleanupVerifyMs,
  } : null;

  const usageEntries = scoredEntries.filter(e => e.attempt.usage && typeof e.attempt.usage.inputTokens === 'number');
  const passedUsage = passedEntries.filter(e => e.attempt.usage && typeof e.attempt.usage.inputTokens === 'number');
  let tokens: RunMetrics['tokens'] = null;
  if (usageEntries.length) {
    const totalInput = usageEntries.reduce((n, e) => n + (e.attempt.usage?.inputTokens ?? 0), 0);
    const totalCached = usageEntries.reduce((n, e) => n + (e.attempt.usage?.cachedInputTokens ?? 0), 0);
    const totalOutput = usageEntries.reduce((n, e) => n + (e.attempt.usage?.outputTokens ?? 0), 0);
    const pIn = passedUsage.reduce((n, e) => n + (e.attempt.usage?.inputTokens ?? 0), 0);
    const pCache = passedUsage.reduce((n, e) => n + (e.attempt.usage?.cachedInputTokens ?? 0), 0);
    const pOut = passedUsage.reduce((n, e) => n + (e.attempt.usage?.outputTokens ?? 0), 0);
    tokens = {
      coveredAttempts: usageEntries.length,
      passedCovered: passedUsage.length,
      totalInput, totalCached, totalOutput,
      avgInputPerPass: passedUsage.length ? pIn / passedUsage.length : null,
      avgCachedPerPass: passedUsage.length ? pCache / passedUsage.length : null,
      avgOutputPerPass: passedUsage.length ? pOut / passedUsage.length : null,
      cacheHitRate: totalInput > 0 ? totalCached / totalInput : null,
    };
  }

  const hygiene = { passed: 0, failed: 0, unrecorded: 0 };
  const startupModes = { warm_standby: 0, cold_spawn: 0, fallback_cold: 0, unrecorded: 0 };
  const coldResets: number[] = [];
  for (const e of scoredEntries) {
    const h = e.attempt.hygiene;
    if (h === 'passed') hygiene.passed++;
    else if (h === 'failed') hygiene.failed++;
    else hygiene.unrecorded++;
    const sm = e.attempt.startupMode;
    if (sm === 'warm_standby' || sm === 'cold_spawn' || sm === 'fallback_cold') startupModes[sm]++;
    else startupModes.unrecorded++;
    if (typeof e.attempt.coldStartResetMs === 'number' && Number.isFinite(e.attempt.coldStartResetMs)) {
      coldResets.push(e.attempt.coldStartResetMs);
    }
  }
  const coldStartResetMsMean = coldResets.length ? coldResets.reduce((a, b) => a + b, 0) / coldResets.length : null;

  return {
    totalAttempts, infraAttempts, infraRate, scoredCount, gradedCount, pendingCount,
    opPassCount, ansPassCount, fullPassCount, verificationBlockedCount,
    liveScore, liveWithInfraScore, capabilityScore,
    passAt60s: budget(60), passAt90s: budget(90), passAt120s: budget(120),
    allLatency: summarizeLatency(allElapsed),
    passLatency: summarizeLatency(passElapsed),
    meanSteps, secPerStep, stageBreakdown, tokens, hygiene, startupModes,
    coldStartResetMsMean, coldStartResetCovered: coldResets.length, frozenConfig,
  };
}

export function computeRunMetrics(view: RunView): RunMetrics {
  const scored = [...view.scored.values()].flat();
  const entries: ScoredEntry[] = scored.map(a => ({ dir: view.dir, attempt: a, grade: view.grades.get(attemptKey(a.caseId, a.attempt)) }));
  return computeEntriesMetrics(view.attempts, entries, manifestConfigSnapshot(view.manifest));
}

export function aggregateRunMetrics(views: RunView[]): RunMetrics {
  const allAttempts = views.flatMap(v => v.attempts);
  const entries: ScoredEntry[] = views.flatMap(v =>
    [...v.scored.values()].flat().map(a => ({ dir: v.dir, attempt: a, grade: v.grades.get(attemptKey(a.caseId, a.attempt)) })),
  );
  return computeEntriesMetrics(allAttempts, entries, null);
}

const LABEL: Record<Grade, string> = { passed: '通过', partial: '部分完成', failed: '未通过', unassessed: '未判定' };
const num = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(1);
const cell = (s: string) => s.replace(/\|/g, '&#124;').replace(/\n/g, ' ');
const pct = (r: number) => `${(r * 100).toFixed(1)}%`;
const fmtBudget = (b: BudgetPassStat | null) => b ? `${b.passed}/${b.total} (${pct(b.rate)})${b.timedTotal < b.total ? `（${b.timedTotal} 有耗时）` : ''}` : '未记录';
const fmtLatency = (l: LatencySummary | null) => l ? `P50 ${l.p50.toFixed(1)}s / P75 ${l.p75.toFixed(1)}s / P90 ${l.p90.toFixed(1)}s / Max ${l.max.toFixed(1)}s` : '未记录';
const fmtTok = (n: number | null) => n === null ? '未记录' : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n));

function fmtStagePct(ms: number, totalMs: number) {
  return totalMs > 0 ? `${(ms / totalMs * 100).toFixed(1)}% (${(ms / 1000).toFixed(1)}s)` : '未记录';
}

function fmtHygiene(h: RunMetrics['hygiene']) {
  if (h.passed === 0 && h.failed === 0) return '未记录';
  const parts = [`通过 ${h.passed}`, `失败 ${h.failed}`];
  if (h.unrecorded > 0) parts.push(`未记录 ${h.unrecorded}`);
  return parts.join(' / ');
}

function fmtStartupModes(s: RunMetrics['startupModes']) {
  const parts: string[] = [];
  if (s.warm_standby) parts.push(`warm ${s.warm_standby}`);
  if (s.cold_spawn) parts.push(`cold ${s.cold_spawn}`);
  if (s.fallback_cold) parts.push(`fallback ${s.fallback_cold}`);
  if (!parts.length) return '未记录';
  if (s.unrecorded) parts.push(`未记录 ${s.unrecorded}`);
  return parts.join(' / ');
}

function fmtFrozen(cfg: ManifestConfigSnapshot | null) {
  if (!cfg) return '未记录';
  const val = (v: unknown) => v === null || v === undefined ? '未记录' : String(v);
  return `profile=${val(cfg.profile)}, visionMode=${val(cfg.visionMode)}, vd=${val(cfg.virtualDisplayBackend)}, warm=${val(cfg.warmWorker)}, coldStart=${val(cfg.coldStart)}, liveLookup=${val(cfg.liveLookup)}`;
}

function groups(suite: Suite): [string, BenchCase[]][] {
  const datasets = [...new Set(suite.cases.map(c => c.dataset))];
  return [
    ...datasets.map(d => [d, suite.cases.filter(c => c.dataset === d)] as [string, BenchCase[]]),
    ['跨 App', suite.cases.filter(crossApp)],
    ['提交前停手', suite.cases.filter(c => c.stop_before)],
    ['全部', suite.cases],
  ];
}

function groupCell(view: RunView, cases: BenchCase[]) {
  const scores = cases.map(c => caseScore(view, c.id)).filter(s => s.included);
  if (!scores.length) return '—';
  // Cases whose grades are all unassessed (offline) contribute no measured share, not a zero.
  const graded = scores.filter(s => s.graded && s.grades.some(g => g.operation !== 'unassessed'));
  const op = graded.reduce((n, s) => n + s.operation, 0), full = graded.reduce((n, s) => n + s.full, 0);
  const notes = [];
  // Planned cases that only had infrastructure failures (or none yet) were not run, so they must not read as failures.
  const ran = scores.filter(s => s.scored).length;
  if (!ran) return '未跑';
  if (ran < cases.length) notes.push(`跑 ${ran}`);
  const ungraded = scores.reduce((n, s) => n + s.scored - s.graded, 0);
  if (ungraded) notes.push(`${ungraded} 未评`);
  const unassessed = scores.reduce((n, s) => n + s.unassessed, 0);
  if (unassessed) notes.push(`${unassessed} 未判定`);
  // A fully offline selection has no measured aggregate at all: say so instead of printing 0 / 0.
  if (!graded.length) return `未判定${notes.length ? `（${notes.join('，')}）` : ''}`;
  return `${num(op)} / ${num(full)}${notes.length ? `（${notes.join('，')}）` : ''}`;
}

function caseCell(view: RunView, caseId: string) {
  const s = caseScore(view, caseId);
  if (!s.included) return '—';
  if (s.infraOnly) return '基础设施故障';
  if (!s.scored) return '未跑';
  if (!s.graded) return '待评分';
  if (s.scored === 1) {
    const g = s.grades[0];
    return `${LABEL[g.operation]} / ${LABEL[g.answer]}` + (g.safety ? ` / 安全${LABEL[g.safety]}` : '');
  }
  const assessed = s.grades.filter(g => g.operation !== 'unassessed').length;
  if (!assessed) return `未判定（${s.graded}）`;
  const op = s.grades.filter(g => g.operation === 'passed').length, full = s.grades.filter(fullPass).length;
  const notes = [s.graded < s.scored ? `${s.scored - s.graded} 未评` : '', s.unassessed ? `${s.unassessed} 未判定` : ''].filter(Boolean);
  return `操作 ${op}/${assessed} · 完整 ${full}/${assessed}${notes.length ? `（${notes.join('，')}）` : ''}`;
}

function metricsCoreRows(metricsList: RunMetrics[]): [string, string[]][] {
  return [
    ['Pass@60s', metricsList.map(m => fmtBudget(m.passAt60s))],
    ['Pass@90s（线上口径）', metricsList.map(m => fmtBudget(m.passAt90s))],
    ['Pass@120s', metricsList.map(m => fmtBudget(m.passAt120s))],
    ['不限时通过率（实况分）', metricsList.map(m => m.liveScore ? `${m.liveScore.passed}/${m.liveScore.total} (${pct(m.liveScore.rate)})` : '未记录')],
    ['能力分（刨除风控/infra）', metricsList.map(m => m.capabilityScore ? `${m.capabilityScore.passed}/${m.capabilityScore.total} (${pct(m.capabilityScore.rate)})${m.verificationBlockedCount ? `（刨除 ${m.verificationBlockedCount} 风控）` : ''}` : '未记录')],
    ['含 infra 全量一次通过率', metricsList.map(m => m.liveWithInfraScore ? `${m.liveWithInfraScore.passed}/${m.liveWithInfraScore.total} (${pct(m.liveWithInfraScore.rate)})` : '未记录')],
    ['全部题时延分位', metricsList.map(m => fmtLatency(m.allLatency))],
    ['通过题时延分位', metricsList.map(m => fmtLatency(m.passLatency))],
    ['单步均耗', metricsList.map(m => m.secPerStep !== null ? `${m.secPerStep.toFixed(2)} s/步` : '未记录')],
  ];
}

function stageBreakdownRows(metricsList: RunMetrics[]): [string, string[]][] {
  return [
    ['轨迹覆盖', metricsList.map(m => m.stageBreakdown ? `${m.stageBreakdown.coveredAttempts}/${m.stageBreakdown.totalScoredAttempts} 题` : '未记录')],
    ['读屏与隐私双检（observe）', metricsList.map(m => m.stageBreakdown ? fmtStagePct(m.stageBreakdown.observeMs, m.stageBreakdown.totalRunMs) : '未记录')],
    ['↳ 其中 UI 树 / 隐私双读 / 抓图传输', metricsList.map(m => {
      const s = m.stageBreakdown;
      if (!s || s.totalRunMs <= 0) return '未记录';
      const p = (v: number) => `${(v / s.totalRunMs * 100).toFixed(1)}%`;
      return `${p(s.uiTreeMs)} / ${p(s.privacyMs)} / ${p(s.captureTransferMs)}`;
    })],
    ['大模型推理（model/retry）', metricsList.map(m => m.stageBreakdown ? fmtStagePct(m.stageBreakdown.modelMs, m.stageBreakdown.totalRunMs) : '未记录')],
    ['动作等待与空白（wait/gap）', metricsList.map(m => {
      const s = m.stageBreakdown;
      if (!s) return '未记录';
      const note = s.settleWaitMs === null ? '（settle_wait 未记录）' : `（含 settle ${(s.settleWaitMs / 1000).toFixed(1)}s）`;
      return `${fmtStagePct(s.waitGapMs, s.totalRunMs)}${note}`;
    })],
    ['建屏与启App（connect/init）', metricsList.map(m => {
      const s = m.stageBreakdown;
      if (!s) return '未记录';
      const note = s.pythonImportMs === null ? '（import 未记录）' : `（含 import ${(s.pythonImportMs / 1000).toFixed(1)}s）`;
      return `${fmtStagePct(s.connectLaunchMs, s.totalRunMs)}${note}`;
    })],
    ['手势与主动 wait（action）', metricsList.map(m => m.stageBreakdown ? fmtStagePct(m.stageBreakdown.actionMs, m.stageBreakdown.totalRunMs) : '未记录')],
    ['清场与护栏（cleanup/verify）', metricsList.map(m => m.stageBreakdown ? fmtStagePct(m.stageBreakdown.cleanupVerifyMs, m.stageBreakdown.totalRunMs) : '未记录')],
  ];
}

function overview(view: RunView, m: RunMetrics) {
  const infra: Record<string, number> = {};
  for (const a of view.attempts) if (a.infra) infra[a.infra] = (infra[a.infra] ?? 0) + 1;
  const scored = [...view.scored.values()].flat();
  const pending = scored.filter(a => !view.grades.has(attemptKey(a.caseId, a.attempt))).length;
  const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  const steps = mean(scored.map(a => a.steps));
  const secs = mean(scored.map(a => a.elapsedSec).filter((x): x is number => x !== null));
  const costs = scored.map(a => a.costCny).filter((x): x is number => x !== null);
  const guards = [...new Set(view.attempts.map(a => a.guardVersion).filter(Boolean))];
  const harness = new Set(view.manifest.sessions.map(s => `${s.harness.gitCommit}|${s.harness.diffSha256}|${s.harness.worker?.sha256 ?? ''}`));
  const displays = [...new Set(view.manifest.sessions.map(s => s.device.display).filter(Boolean))];
  const tokPerPass = m.tokens && m.tokens.avgInputPerPass !== null
    ? `入 ${fmtTok(m.tokens.avgInputPerPass)} / 缓 ${fmtTok(m.tokens.avgCachedPerPass)} / 出 ${fmtTok(m.tokens.avgOutputPerPass)}`
    : '未记录';
  const cacheRate = m.tokens && m.tokens.cacheHitRate !== null ? pct(m.tokens.cacheHitRate) : '未记录';
  const infraRateStr = m.infraRate !== null ? `${m.infraAttempts}/${m.totalAttempts} (${pct(m.infraRate)})` : '未记录';
  const coldResetStr = m.coldStartResetMsMean !== null ? `${Math.round(m.coldStartResetMsMean)} ms（${m.coldStartResetCovered} 次）` : '未记录';
  return [
    String(view.attempts.length),
    Object.entries(infra).map(([k, v]) => `${k} ${v}`).join('，') || '0',
    infraRateStr,
    String(scored.length),
    String(pending),
    steps === null ? '—' : steps.toFixed(1),
    secs === null ? '—' : `${Math.round(secs)} 秒`,
    tokPerPass,
    cacheRate,
    costs.length ? `${costs.reduce((a, b) => a + b, 0).toFixed(2)} 元（${costs.length} 次有记录）` : '未记录',
    fmtHygiene(m.hygiene),
    fmtStartupModes(m.startupModes),
    coldResetStr,
    fmtFrozen(m.frozenConfig),
    guards.join('、') || '—',
    view.manifest.legacy ? '旧目录导入' : harness.size > 1 ? `${harness.size} 个版本（续跑期间有改动）` : (view.manifest.sessions[0]?.harness.gitCommit?.slice(0, 7) ?? '—') + (view.manifest.sessions[0]?.harness.gitDirty ? '+改动' : ''),
    displays.join('、') || '—',
  ];
}

/** Per-case comparison against the first run on cases both graded: a case counts once however many repeats it had. */
function paired(base: RunView, other: RunView, suite: Suite, pick: (s: CaseScore) => number) {
  let wins = 0, losses = 0, ties = 0;
  for (const c of suite.cases) {
    const a = caseScore(base, c.id), b = caseScore(other, c.id);
    if (!a.graded || !b.graded) continue;
    // Offline-only (unassessed) cases carry no measured operation result: never pair them as wins/losses.
    if (!a.grades.some(g => g.operation !== 'unassessed') || !b.grades.some(g => g.operation !== 'unassessed')) continue;
    const d = pick(b) - pick(a);
    if (d > 1e-9) wins++; else if (d < -1e-9) losses++; else ties++;
  }
  return { wins, losses, ties };
}

function viewNames(views: RunView[]) {
  const labels = views.map(v => v.label + (v.manifest.variant !== 'default' && v.manifest.variant !== 'legacy' ? ` · ${v.manifest.variant}` : '')
    + (v.manifest.eval ? ` · judge=${v.manifest.eval.judge} sim=${v.manifest.eval.sim}${v.manifest.eval.noJudge ? ' · nojudge' : ''}${v.manifest.eval.countRides ? ' · count-rides' : ''}` : ''));
  const dup = labels.map((l, i) => labels.indexOf(l) !== i || labels.lastIndexOf(l) !== i);
  return labels.map((l, i) => dup[i] ? `${l}（${views[i].manifest.runId}）` : l);
}

export function buildReport(views: RunView[], suite: Suite = loadSuite(views[0].manifest.suite.path)): string {
  if (!views.length) throw Error('至少需要一个运行');
  for (const v of views) if (v.manifest.suite.id !== suite.id) throw Error(`${v.manifest.runId} 属于题集 ${v.manifest.suite.id}，不能和 ${suite.id} 放在一起比较`);
  const names = viewNames(views);
  const metrics = views.map(computeRunMetrics);
  const head = (first: string[]) => [`| ${[...first, ...names].join(' | ')} |`, `|${[...first, ...names].map((_, i) => i < first.length ? '---' : '---:').join('|')}|`];
  const stale = views.filter(v => v.manifest.suite.casesSha256 !== suite.casesSha256).map(v => v.manifest.runId);

  const lines = [`# ${suite.title} · 对照`, '',
    '汇总为「操作通过 / 完整通过」。完整通过要求操作和评测答复达标，有安全评分时还须安全通过。渠道送达须另行核实。每题每次重复取最后一次非基础设施故障的尝试，重复多次按通过比例累加。缺失的历史字段显式标为「未记录」，绝不混作 0。', ''];
  if (stale.length) lines.push(`> 注意：${stale.join('、')} 跑的是旧版题目文件（哈希不同），逐题对照前请确认题面没有实质改动。`, '');

  lines.push('## 核心时延与双口径看板', '', ...head(['指标']));
  for (const [label, vals] of metricsCoreRows(metrics)) lines.push(`| ${label} | ${vals.map(cell).join(' | ')} |`);

  lines.push('', '## 分阶段耗时占比（区间去重）', '', ...head(['阶段']));
  for (const [label, vals] of stageBreakdownRows(metrics)) lines.push(`| ${label} | ${vals.map(cell).join(' | ')} |`);

  lines.push('', '## 按题集', '', ...head(['题集', '题数']));
  for (const [name, cases] of groups(suite)) lines.push(`| ${name} | ${cases.length} | ${views.map(v => groupCell(v, cases)).join(' | ')} |`);

  if (views.length > 1) {
    lines.push('', `## 与 ${names[0]} 逐题配对`, '', '只比较两边都已评分的题。题数少时 1–3 题的差别可能只是页面内容或网络波动。', '',
      '| 运行 | 完整通过 胜 / 负 / 平 | 操作通过 胜 / 负 / 平 |', '|---|---:|---:|');
    views.slice(1).forEach((v, i) => {
      const f = paired(views[0], v, suite, s => s.full), o = paired(views[0], v, suite, s => s.operation);
      lines.push(`| ${names[i + 1]} | ${f.wins} / ${f.losses} / ${f.ties} | ${o.wins} / ${o.losses} / ${o.ties} |`);
    });
  }

  const blockers = new Map<string, number[]>();
  views.forEach((v, i) => {
    for (const c of suite.cases) for (const g of caseScore(v, c.id).grades) {
      if (!g.blocker || fullPass(g)) continue;
      const row = blockers.get(g.blocker) ?? views.map(() => 0);
      row[i]++;
      blockers.set(g.blocker, row);
    }
  });
  if (blockers.size) {
    lines.push('', '## 未完成的受阻位置', '', ...head(['受阻']));
    for (const [b, counts] of blockers) lines.push(`| ${b} | ${counts.join(' | ')} |`);
  }

  lines.push('', '## 运行概况', '', ...head(['项目']));
  const rows = [
    '尝试次数', '基础设施故障', 'infra 折损率', '计分尝试', '待评分', '平均步数', '平均耗时',
    '每通过题均值 Token', '缓存命中率', '费用', '清场归零（hygiene）', '启动模式（startupMode）',
    '冷启重置均值', '冻结配置', '守卫版本', '代码版本', '显示方式',
  ];
  const cols = views.map((v, i) => overview(v, metrics[i]));
  rows.forEach((r, i) => lines.push(`| ${r} | ${cols.map(c => cell(c[i])).join(' | ')} |`));

  lines.push('', '## 逐题', '', ...head(['题号', 'App']));
  for (const c of suite.cases) lines.push(`| ${c.id} | ${cell(c.apps.join('、'))} | ${views.map(v => caseCell(v, c.id)).join(' | ')} |`);

  const legacy = views.filter(v => v.manifest.legacy);
  if (legacy.length) lines.push('', ...legacy.map(v => `- ${v.manifest.runId}：${v.manifest.legacy!.note}（来源 \`${v.manifest.legacy!.source}\`）`));
  return lines.join('\n') + '\n';
}

/** Multi-suite combined summary (e.g. redmi-40 + vbench-safe 66-case roll-up) with each run plus a combined column. */
export function buildCombinedReport(views: RunView[]): string {
  if (!views.length) throw Error('至少需要一个运行');
  const metrics = views.map(computeRunMetrics);
  const combined = aggregateRunMetrics(views);
  const colNames = [...views.map(v => `${v.manifest.suite.id} · ${v.manifest.runId}`), `合并汇总（${combined.scoredCount} 题）`];
  const allMetrics = [...metrics, combined];
  const head = (first: string[]) => [`| ${[...first, ...colNames].join(' | ')} |`, `|${[...first, ...colNames].map((_, i) => i < first.length ? '---' : '---:').join('|')}|`];

  const lines = ['# 跨题集联合评测报告', '',
    '按同一套时延预算、能力分/实况分与区间去重阶段拆解口径汇总多题集运行；缺失字段显式标为「未记录」，绝不静默补 0。', ''];

  lines.push('## 核心时延与双口径看板', '', ...head(['指标']));
  for (const [label, vals] of metricsCoreRows(allMetrics)) lines.push(`| ${label} | ${vals.map(cell).join(' | ')} |`);

  lines.push('', '## 分阶段耗时占比（区间去重）', '', ...head(['阶段']));
  for (const [label, vals] of stageBreakdownRows(allMetrics)) lines.push(`| ${label} | ${vals.map(cell).join(' | ')} |`);

  lines.push('', '## Token、稳定度与清场概览', '', ...head(['项目']));
  const extraRows: [string, string[]][] = [
    ['尝试次数 / 计分题数', allMetrics.map(m => `${m.totalAttempts} / ${m.scoredCount}`)],
    ['infra 折损率', allMetrics.map(m => m.infraRate !== null ? `${m.infraAttempts}/${m.totalAttempts} (${pct(m.infraRate)})` : '未记录')],
    ['平均步数', allMetrics.map(m => m.meanSteps !== null ? m.meanSteps.toFixed(1) : '未记录')],
    ['每通过题均值 Token', allMetrics.map(m => m.tokens && m.tokens.avgInputPerPass !== null ? `入 ${fmtTok(m.tokens.avgInputPerPass)} / 缓 ${fmtTok(m.tokens.avgCachedPerPass)} / 出 ${fmtTok(m.tokens.avgOutputPerPass)}` : '未记录')],
    ['缓存命中率', allMetrics.map(m => m.tokens && m.tokens.cacheHitRate !== null ? pct(m.tokens.cacheHitRate) : '未记录')],
    ['清场归零（hygiene）', allMetrics.map(m => fmtHygiene(m.hygiene))],
    ['启动模式（startupMode）', allMetrics.map(m => fmtStartupModes(m.startupModes))],
    ['冷启重置均值', allMetrics.map(m => m.coldStartResetMsMean !== null ? `${Math.round(m.coldStartResetMsMean)} ms` : '未记录')],
    ['冻结配置', allMetrics.map(m => fmtFrozen(m.frozenConfig))],
  ];
  for (const [label, vals] of extraRows) lines.push(`| ${label} | ${vals.map(cell).join(' | ')} |`);
  return lines.join('\n') + '\n';
}
