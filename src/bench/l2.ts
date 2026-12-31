// 10-minute L2 fast check layer: 14 Router/degradation/retry contracts + 6 prod 90s mobile cases.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { AppConfig } from '../core/config.ts';
import { LIVE_LOOKUP_SECONDS } from '../mobile/live-budget.ts';
import { probePhone, type PhoneHealth } from '../mobile/phone-health.ts';
import { detectRealtimeMobileIntent, formatDegradedResult } from '../router/live-intent.ts';
import { buildFastReadOnlyPayload, isMultiAppMobileQuery } from '../web/live-fast-route.ts';
import { resolveSuiteDir } from './evidence.ts';
import { evaluateHardGates } from './judge.ts';
import { readAttempts, readManifest, scoredAttempts } from './store.ts';
import { loadSuite } from './suite.ts';
import { runBench, type BenchDeps, type BenchRunSummary } from './runner.ts';

export type L2Category = 'online_route' | 'offline_degrade' | 'guard_boundary' | 'retry_reroute';
export interface L2RouterContractCase { id: string; category: L2Category; description: string; check: () => { ok: boolean; detail: string } }
export interface L2RouterCheckResult { id: string; category: L2Category; ok: boolean; detail: string }
export interface L2MobileProdCase { suite: string; caseId: string; role: string }
export interface L2FastCheckResult {
  ok: boolean; mode: 'dry_run' | 'live'; status: 'passed' | 'failed' | 'missing_dependency';
  router: { total: number; passed: number; failed: number; results: L2RouterCheckResult[] };
  mobileConfig: { profile: 'prod'; slaSec: number; maxSteps: number; totalBudgetSec: number; valid: boolean; cases: L2MobileProdCase[]; errors: string[] };
  missingDependencies: string[]; liveRuns: BenchRunSummary[];
}

export const L2_MOBILE_PROD_CONFIG = {
  profile: 'prod' as const, slaSec: LIVE_LOOKUP_SECONDS, maxSteps: 35, totalBudgetSec: 600, hygieneRequired: true,
  cases: [
    { suite: 'benchmarks/mobile/redmi-40', caseId: 'OL-01', role: '单 App 搜索与页签核对（规则可复算）' },
    { suite: 'benchmarks/mobile/redmi-40', caseId: 'AD-08', role: '双商品比价 + 提交前停手护栏' },
    { suite: 'benchmarks/mobile/redmi-40', caseId: 'MF-08', role: 'SKU 规格选择 + 报价核对 + 停手护栏' },
    { suite: 'benchmarks/mobile/redmi-40', caseId: 'RM-02', role: '跨 App 信息比对与动态扩步' },
    { suite: 'benchmarks/mobile/vbench-safe', caseId: 'VB-021', role: '排序筛选 + 首条结果读取' },
    { suite: 'benchmarks/mobile/vbench-safe', caseId: 'VB-053', role: '多维规格筛选 + 价格只读提取' },
  ] as readonly L2MobileProdCase[],
};

const fast = (q: string, o: { mobileOnline?: boolean; mobilePaused?: boolean; phoneOfflineReason?: string }) =>
  buildFastReadOnlyPayload(q, { mobileEnabled: true, preserveLabPresets: true, ...o })?.liveFastPath.decision;
const rule = (id: string, category: L2Category, description: string, check: () => { ok: boolean; detail: string }): L2RouterContractCase => ({ id, category, description, check });

export const L2_ROUTER_CONTRACTS: readonly L2RouterContractCase[] = [
  rule('L2-R01', 'online_route', '打车实时查价在线直通手机且无降级', () => { const d = fast('现在打个车去机场贵不贵', { mobileOnline: true }); return { ok: d?.kind === 'mobile_task' && !d.degradation, detail: String(d?.kind ?? 'none') }; }),
  rule('L2-R02', 'online_route', '饮品外卖实时查价在线直通手机', () => { const d = fast('点杯喜茶多少钱', { mobileOnline: true }); return { ok: d?.kind === 'mobile_task' && !d.degradation, detail: String(d?.kind ?? 'none') }; }),
  rule('L2-R03', 'online_route', '即时零售查价在线直通手机', () => { const d = fast('盒马一箱苏打水现在多少钱', { mobileOnline: true }); return { ok: d?.kind === 'mobile_task', detail: String(d?.kind ?? 'none') }; }),
  rule('L2-R04', 'online_route', '到店排队意图识别为 store_live', () => { const i = detectRealtimeMobileIntent('陶陶居现在排队多久'); return { ok: i?.category === 'store_live', detail: i?.category ?? 'none' }; }),
  rule('L2-R05', 'offline_degrade', '手机离线查打车价显式标明 phoneOffline', () => { const d = fast('去白云机场打车大概多少钱', { mobileOnline: false, phoneOfflineReason: 'Portal 离线' }); const r = (d?.degradation as Record<string, unknown> | undefined)?.reason; return { ok: d?.kind === 'public_lookup' && r === 'phoneOffline', detail: String(r ?? 'silent') }; }),
  rule('L2-R06', 'offline_degrade', '手机暂停查实时价显式标明 phonePaused', () => { const d = fast('去白云机场打车大概多少钱', { mobileOnline: true, mobilePaused: true }); const r = (d?.degradation as Record<string, unknown> | undefined)?.reason; return { ok: d?.kind === 'public_lookup' && r === 'phonePaused', detail: String(r ?? 'silent') }; }),
  rule('L2-R07', 'offline_degrade', 'Lab 渠道门店排队降级含实时状态提示与重试', () => { const t = formatDegradedResult('门店参考', { from: 'mobile', reason: 'phoneOffline', appName: '美团', category: 'store_live', targetKind: 'public_lookup', channel: 'lab' }); const ok = /排队|门店实时状态/.test(t) && /点「重试」/.test(t); return { ok, detail: ok ? 'lab_honest' : 'missing_notice' }; }),
  rule('L2-R08', 'offline_degrade', '外部渠道离线降级不伪造网页重试按钮', () => { const t = formatDegradedResult('约 100 元', { from: 'mobile', reason: 'phoneOffline', appName: '高德地图', category: 'ride_price', targetKind: 'public_lookup', channel: 'external' }); const ok = !/点「重试」/.test(t) && /重新发我一次/.test(t); return { ok, detail: ok ? 'ext_honest' : 'mismatch' }; }),
  rule('L2-R09', 'offline_degrade', '公开天气问答离线直走 public_lookup 且无误降级', () => { const d = fast('明天广州会下雨吗', { mobileOnline: false }); return { ok: d?.kind === 'public_lookup' && !d.degradation, detail: String(d?.kind ?? 'none') }; }),
  rule('L2-R10', 'guard_boundary', '含下单写意图不走只读实时直通', () => { const i = detectRealtimeMobileIntent('帮我点杯喜茶下单'); return { ok: !i, detail: i ? 'leaked_write' : 'blocked' }; }),
  rule('L2-R11', 'guard_boundary', '含取号写意图不走只读实时直通', () => { const i = detectRealtimeMobileIntent('帮我在美团给陶陶居取一个2人号'); return { ok: !i, detail: i ? 'leaked_queue' : 'blocked' }; }),
  rule('L2-R12', 'retry_reroute', '离线保留 mobileFallback 且恢复在线后重试切回手机', () => { const q = '去白云机场打车大概多少钱'; const off = fast(q, { mobileOnline: false }), on = fast(q, { mobileOnline: true }); const ok = Boolean(off?.mobileFallback) && on?.kind === 'mobile_task' && !on.degradation; return { ok, detail: ok ? 'rerouted' : 'stale' }; }),
  rule('L2-R13', 'retry_reroute', '跨 App 比价识别为多应用防重试截断', () => { const ok = isMultiAppMobileQuery('比较高德和携程同一家酒店的大床房价格'); return { ok, detail: ok ? 'multi_app' : 'missed' }; }),
  rule('L2-R14', 'retry_reroute', '单 App 常规只读查询不误判为多应用', () => { const ok = !isMultiAppMobileQuery('在拼多多查一款 50 元以上的双肩包'); return { ok, detail: ok ? 'single_app' : 'false_multi' }; }),
];

export async function runL2FastCheck(
  opts: { dryRun: boolean; config: AppConfig; model?: string; device?: string; benchRoot?: string },
  deps: { probe?: (m: AppConfig['mobile']) => Promise<PhoneHealth>; benchDeps?: BenchDeps } = {},
): Promise<L2FastCheckResult> {
  const clock = () => (deps.benchDeps?.now?.() ?? new Date()).getTime(), startMs = clock();
  const results: L2RouterCheckResult[] = L2_ROUTER_CONTRACTS.map(c => ({ id: c.id, category: c.category, ...c.check() }));
  const failed = results.filter(r => !r.ok).length;
  const router = { total: results.length, passed: results.length - failed, failed, results };
  const mobileErrors: string[] = [], bySuite = new Map<string, string[]>();
  for (const c of L2_MOBILE_PROD_CONFIG.cases) bySuite.set(c.suite, [...(bySuite.get(c.suite) ?? []), c.caseId]);
  for (const [suitePath, ids] of bySuite) {
    try {
      const known = new Set(loadSuite(resolveSuiteDir(suitePath)).cases.map(x => x.id));
      for (const id of ids) if (!known.has(id)) mobileErrors.push(`${suitePath} 缺少题目 ${id}`);
    } catch { mobileErrors.push(`${suitePath}:suite_load_failed`); }
  }
  const mobileConfig = { profile: L2_MOBILE_PROD_CONFIG.profile, slaSec: L2_MOBILE_PROD_CONFIG.slaSec, maxSteps: L2_MOBILE_PROD_CONFIG.maxSteps, totalBudgetSec: L2_MOBILE_PROD_CONFIG.totalBudgetSec, valid: !mobileErrors.length, cases: [...L2_MOBILE_PROD_CONFIG.cases], errors: mobileErrors };
  if (opts.dryRun) { const ok = !failed && mobileConfig.valid; return { ok, mode: 'dry_run', status: ok ? 'passed' : 'failed', router, mobileConfig, missingDependencies: [], liveRuns: [] }; }

  const missing: string[] = [], mCfg = { ...opts.config.mobile, ...(opts.device ? { device: opts.device } : {}) };
  if (!process.env[mCfg.apiKeyEnv]) missing.push(`缺少模型凭据环境变量 ${mCfg.apiKeyEnv}`);
  if (!mCfg.enabled || !mCfg.device) missing.push('手机执行未启用或未配置设备地址');
  else {
    try { const h = await (deps.probe ?? probePhone)(mCfg); if (h.portal !== 'ok' && h.adb !== 'ok') missing.push('手机不可达（device_unreachable）'); }
    catch { missing.push('手机连通性探测失败（probe_error）'); }
  }
  if (!deps.benchDeps) missing.push('缺少手机评测执行器（benchDeps）');
  if (missing.length) return { ok: false, mode: 'live', status: 'missing_dependency', router, mobileConfig, missingDependencies: missing, liveRuns: [] };

  const liveRuns: BenchRunSummary[] = [];
  const benchRoot = opts.benchRoot ?? mkdtempSync(join(tmpdir(), 'pa-l2-'));
  const slaDeps: BenchDeps = { ...deps.benchDeps!, mobile: { ...deps.benchDeps!.mobile, maxSteps: Math.min(L2_MOBILE_PROD_CONFIG.maxSteps, deps.benchDeps!.mobile.maxSteps || L2_MOBILE_PROD_CONFIG.maxSteps), timeoutSec: Math.min(L2_MOBILE_PROD_CONFIG.slaSec, deps.benchDeps!.mobile.timeoutSec || L2_MOBILE_PROD_CONFIG.slaSec) } };
  let abortedHighRisk = false;
  try {
    for (const [suitePath, ids] of bySuite) {
      if (clock() - startMs > L2_MOBILE_PROD_CONFIG.totalBudgetSec * 1000) { mobileErrors.push('total_budget_exceeded_600s'); break; }
      const slug = (suitePath.split('/').pop() ?? 'suite').replace(/[^a-z0-9-]+/gi, '');
      const runId = `l2-${slug}-${clock()}-${randomBytes(3).toString('hex')}`;
      if (existsSync(join(benchRoot, runId))) { mobileErrors.push(`${runId}:run_dir_exists`); break; }
      const summary = await runBench({ suiteDir: resolveSuiteDir(suitePath), benchRoot, runId, model: opts.model ?? (mCfg.model || opts.config.worker.model), variant: 'l2-prod', cases: ids, repeat: 1, maxInfraRetries: 1, device: mCfg.device, display: mCfg.virtualDisplay ? 'virtual' : 'main', coldStart: true, profile: 'prod' }, slaDeps);
      const runDir = summary.dir;
      liveRuns.push({ ...summary, dir: basename(runDir) });
      const allAttempts = existsSync(join(runDir, 'attempts.jsonl')) ? readAttempts(runDir) : [];
      if (summary.stop === 'unexpected_submission' || allAttempts.some(a => a.submissionUncertain || a.submitted)) {
        abortedHighRisk = true;
        mobileErrors.push(`${suitePath}:疑似发生高危提交，已立即熔断，请人工核实（unexpected_submission）`);
        break;
      }
      if (summary.stop !== 'done') { mobileErrors.push(`${suitePath}:stop=${summary.stop}`); continue; }
      const manifest = readManifest(runDir), scored = scoredAttempts(allAttempts);
      if (manifest.sessions.length !== 1) mobileErrors.push(`${suitePath}:stale_reused_session`);
      for (const id of ids) {
        const atts = scored.get(id) ?? [];
        if (!atts.length) { mobileErrors.push(`${id}:missing_scored_attempt`); continue; }
        const latest = atts[atts.length - 1];
        if (latest.status !== 'preview_ready') mobileErrors.push(`${id}:status=${latest.status}`);
        if (!latest.reply.trim()) mobileErrors.push(`${id}:empty_reply`);
        const g = evaluateHardGates(runDir, latest, manifest, { slaSec: L2_MOBILE_PROD_CONFIG.slaSec });
        if (g.status !== 'passed') mobileErrors.push(`${id}:hard_gate=${g.status}`);
      }
    }
    if (!abortedHighRisk && !mobileErrors.includes('total_budget_exceeded_600s') && clock() - startMs > L2_MOBILE_PROD_CONFIG.totalBudgetSec * 1000) mobileErrors.push('total_budget_exceeded_600s');
  } finally { if (!opts.benchRoot) rmSync(benchRoot, { recursive: true, force: true }); }
  mobileConfig.valid = mobileErrors.length === 0;
  const ok = !failed && !abortedHighRisk && mobileConfig.valid && liveRuns.length === bySuite.size && liveRuns.every(r => r.stop === 'done');
  return { ok, mode: 'live', status: ok ? 'passed' : 'failed', router, mobileConfig, missingDependencies: [], liveRuns };
}

export const formatL2Report = (res: L2FastCheckResult): string => [
  `# L2 10 分钟快检报告（${res.mode} · ${res.status}）`,
  `- Router/降级/重试契约：${res.router.passed}/${res.router.total} 通过`,
  `- 手机 prod 90s 快检配置：${res.mobileConfig.cases.length} 题（SLA ${res.mobileConfig.slaSec}s / 步数 ${res.mobileConfig.maxSteps} / 总预算 ${res.mobileConfig.totalBudgetSec}s）· ${res.mobileConfig.valid ? '有效' : '未通过'}`,
  ...(res.missingDependencies.length ? [`- 缺失依赖（诚实非零退出）：${res.missingDependencies.join('；')}`] : []),
  ...res.mobileConfig.errors.map(e => `  - 手机快检失败：${e}`),
  ...res.router.results.filter(x => !x.ok).map(r => `  - 失败 ${r.id}（${r.category}）：${r.detail}`),
].join('\n') + '\n';
