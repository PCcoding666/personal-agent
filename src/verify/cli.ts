import { execFileSync, execSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { AppConfig } from '../core/config.ts';
import {
  checkFixRegressionTestGuard, checkNoHardcodedAppPlaybook, checkNoNewAnyEscape, checkNoSilentCatch,
  checkPrBodyContractGuard, checkPrReportGate, checkPrSizeGuard, checkRemotePrGate,
  checkSilentCatchCeiling, runAllGuards,
} from './guards.ts';
import { runSmoke } from './smoke.ts';
import { runAntiRot } from './anti-rot.ts';
import { parseLiveProbeNames, runLiveGate } from './live-gate.ts';
import { verifyAllStateMachines } from './state-machines.ts';
import { AUTO_MERGE_POLICY, classifyPrTier, formatTrustMetricsMarkdown, formatTrustMetricsText, runTrustMetrics } from './trust-metrics.ts';
import { auditDecisionLedger, formatAuditLedgerMarkdown, formatAuditLedgerText } from './audit-ledger.ts';
import { captureWorkbenchScenario, renderRegressionHtml, verifyHtmlFile } from './visual-e2e.ts';

function flagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === flag) {
      return args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
    }
    if (a.startsWith(`${flag}=`)) {
      return a.slice(flag.length + 1);
    }
  }
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.some(a => a === flag || a.startsWith(`${flag}=`));
}

export async function verifyCommand(args: string[], config: AppConfig, root = process.cwd(), configPath?: string): Promise<void> {
  const [sub, ...rest] = args;
  const asJson = rest.includes('--json');

  if (!sub || sub === 'help' || sub === '-h' || sub === '--help') {
    console.log(`用法：
  pa verify guards [--json]                                  运行架构分层、清洁脱敏与 feature-map 静态护栏
  pa verify state-machines [--write-docs] [--json]           穷举校验三大高危并发状态机、反例变异自证与状态图零漂移
  pa verify pr-gate [--base origin/main] [--head HEAD] [--pr <number>] [--repo <owner/name>] [--remote-only|--only-verifier] [--require-verifier|--no-require-verifier] [--json]  校验 PR 视觉报告、体积与静态契约及远端审查/CI/验收签章门禁
  pa verify smoke [--dry-run] [--cases OL-01,RM-02] [--model ...] [--name ...]  执行只读冒烟并复核结果，--dry-run 仅预检
  pa verify visual [--before <dir>] [--after <dir>] [--out <htmlPath>] [--title <标题>]  运行真实无头 Chrome 前后对比视觉回归
  pa verify html-check <htmlPath>                            使用无头 Chrome 检查归档 HTML 是否零破图、零报错
  pa verify live-gate [--probes search,router,redmi] [--timeout-ms 90000] [--json]  运行红线 #10/#11/#12 真实世界只读探活（缺依赖退出 2，失败退出 1）
  pa verify anti-rot [--json]                                运行每日验证防腐只读巡检，检出文档/技能/CLI/CI 漂移
  pa verify trust-metrics [--days 30] [--repo <owner/name>] [--json|--markdown]  统计近 N 天 4 项信任指标与低危自动合并准入评估
  pa verify audit-ledger <path-to-tsv> [--json|--markdown]   校验过夜决策账本 TSV 格式与隐私安全并输出晨间 Attention 摘要`);
    return;
  }

  if (sub === 'guards') {
    const res = runAllGuards(root);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else {
      for (const c of res.checks) {
        console.log(`${c.ok ? '✓' : '✖'} [${c.name}] ${c.details.join('；')}`);
      }
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'state-machines') {
    for (const flag of rest) {
      if (flag !== '--write-docs' && flag !== '--json') throw new Error(`无效的 state-machines 参数：${flag}`);
    }
    const res = verifyAllStateMachines(root, { writeDocs: rest.includes('--write-docs') });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else {
      for (const m of res.machines) {
        console.log(`${m.violations.length === 0 && m.deadlocks.length === 0 && !m.truncated ? '✓' : '✖'} [${m.id}] states=${m.statesExplored}, transitions=${m.transitionsExplored}, invariants=${m.invariantsChecked}, violations=${m.violations.length}`);
      }
      const caught = res.mutations.filter(m => m.caught).length;
      console.log(`${caught === res.mutations.length ? '✓' : '✖'} [mutations] ${caught}/${res.mutations.length} 破损变异均检出最短反例`);
      console.log(`${res.docInSync ? '✓' : '✖'} [docs] ${res.docPath} ${res.docInSync ? '与模型逐字节一致' : '缺失或发生漂移'}`);
      for (const err of res.errors) console.error(`  - ${err}`);
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'pr-gate') {
    const baseRef = flagValue(rest, '--base') ?? 'origin/main';
    const headRef = flagValue(rest, '--head') ?? 'HEAD';
    const hasPrFlag = hasFlag(rest, '--pr');
    const rawPr = flagValue(rest, '--pr');
    const onlyVerifier = rest.includes('--only-verifier');
    const remoteOnly = rest.includes('--remote-only') || onlyVerifier;
    const wantReq = rest.includes('--require-verifier');
    const wantNoReq = rest.includes('--no-require-verifier');
    if (wantReq && wantNoReq) {
      const errRes = { name: 'pr-gate', ok: false, details: ['不能同时传入 --require-verifier 与 --no-require-verifier'] };
      if (asJson) console.log(JSON.stringify(errRes, null, 2)); else console.log(`✖ [pr-gate] ${errRes.details[0]}`);
      process.exitCode = 1; return;
    }
    if (onlyVerifier && wantNoReq) {
      const errRes = { name: 'pr-gate', ok: false, details: ['--only-verifier 不能与 --no-require-verifier 同时使用'] };
      if (asJson) console.log(JSON.stringify(errRes, null, 2)); else console.log(`✖ [pr-gate] ${errRes.details[0]}`);
      process.exitCode = 1; return;
    }
    const runLocal = (extra: { labels?: string[]; prTitle?: string } = {}) => {
      const explicitHead = flagValue(rest, '--head');
      const size = checkPrSizeGuard(root, { baseRef, headRef: explicitHead, labels: extra.labels });
      const checks = [
        checkPrReportGate(root, { baseRef, headRef: explicitHead }), size,
        checkNoSilentCatch(root, { baseRef, headRef }), checkSilentCatchCeiling(root),
        checkNoNewAnyEscape(root, { baseRef, headRef: explicitHead }), checkNoHardcodedAppPlaybook(root),
        checkFixRegressionTestGuard(root, { baseRef, headRef: explicitHead, prTitle: extra.prTitle }),
        checkPrBodyContractGuard(),
      ];
      const failed = checks.flatMap(c => (c.ok ? [] : c.details));
      const tierDetail = size.ok || size.changedFiles.length > 0 ? classifyPrTier(size.changedFiles, size.prodChangedLines, size.prodModules) : null;
      return { name: 'pr-local-gate', ok: failed.length === 0, details: failed.length ? failed : checks.flatMap(c => c.details), checks, size, mergeTier: tierDetail?.tier ?? null, mergeTierDetail: tierDetail, autoMergePolicy: AUTO_MERGE_POLICY };
    };
    if (!hasPrFlag) {
      if (remoteOnly || wantReq) {
        const errRes = { name: 'pr-gate', ok: false, details: [`${onlyVerifier ? '--only-verifier' : remoteOnly ? '--remote-only' : '--require-verifier'} 必须配合 --pr <number> 使用`] };
        if (asJson) console.log(JSON.stringify(errRes, null, 2)); else console.log(`✖ [${errRes.name}] ${errRes.details.join('；')}`);
        process.exitCode = 1; return;
      }
      const local = runLocal();
      if (asJson) console.log(JSON.stringify(local, null, 2));
      else for (const c of local.checks) console.log(`${c.ok ? '✓' : '✖'} [${c.name}] ${c.details.join('；')}`);
      if (!local.ok) process.exitCode = 1;
      return;
    }
    const prNum = rawPr && /^[1-9]\d*$/.test(rawPr) ? Number(rawPr) : NaN;
    let localHeadSha: string | undefined;
    let localHeadErr: string | undefined;
    if (!remoteOnly) {
      try {
        localHeadSha = execFileSync('git', ['rev-parse', '--verify', `${headRef}^{commit}`], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      } catch (e) {
        localHeadErr = `无法解析本地提交 ${headRef}：${(e as Error).message}`;
      }
    }
    const remote = Number.isInteger(prNum) && prNum > 0
      ? (localHeadErr
          ? {
              name: 'pr-remote-gate',
              ok: false,
              details: [localHeadErr],
              pr: prNum,
              unresolvedReviewThreads: null,
              headSha: null,
              verifyPassed: false,
              verifierVerdict: null, verifierAgent: null, verifierCommentUrl: null, labels: [] as string[], prTitle: null,
            }
          : checkRemotePrGate(root, { pr: prNum, repo: flagValue(rest, '--repo'), expectedHeadSha: localHeadSha, requireVerifier: !wantNoReq, onlyVerifier }))
      : {
          name: 'pr-remote-gate',
          ok: false,
          details: [`--pr 参数无效（需要正整数 PR 编号，收到：${rawPr ?? '空'}）`],
          pr: 0,
          unresolvedReviewThreads: null,
          headSha: null,
          verifyPassed: false,
          verifierVerdict: null, verifierAgent: null, verifierCommentUrl: null, labels: [] as string[], prTitle: null,
        };
    if (remoteOnly) {
      const res = {
        name: 'pr-gate',
        ok: remote.ok,
        details: remote.details,
        mergeTier: null,
        autoMergePolicy: AUTO_MERGE_POLICY,
        remote,
      };
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else console.log(`${remote.ok ? '✓' : '✖'} [${remote.name}] ${remote.details.join('；')}`);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    const local = runLocal({ labels: remote.labels, prTitle: remote.prTitle ?? undefined });
    const combined = {
      name: 'pr-gate',
      ok: local.ok && remote.ok,
      details: [...local.details, ...remote.details],
      mergeTier: local.mergeTier,
      mergeTierDetail: local.mergeTierDetail,
      autoMergePolicy: AUTO_MERGE_POLICY,
      local,
      remote,
    };
    if (asJson) console.log(JSON.stringify(combined, null, 2));
    else {
      for (const c of local.checks) console.log(`${c.ok ? '✓' : '✖'} [${c.name}] ${c.details.join('；')}`);
      console.log(`${remote.ok ? '✓' : '✖'} [${remote.name}] ${remote.details.join('；')}`);
    }
    if (!combined.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'smoke') {
    const dryRun = rest.includes('--dry-run');
    const rawCases = flagValue(rest, '--cases');
    const cases = rawCases?.split(',').map(s => s.trim());
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i];
      if (flag === '--dry-run' || flag === '--json') continue;
      if (!['--cases', '--name', '--model'].includes(flag) || !flagValue(rest, flag) || rest.indexOf(flag) !== i) {
        throw Error(`无效或重复的 smoke 参数：${flag}`);
      }
      i++;
    }
    const model = flagValue(rest, '--model');
    const name = flagValue(rest, '--name');
    const res = await runSmoke(root, config, { cases, model, name, dryRun, configPath });
    if (asJson || dryRun) console.log(JSON.stringify(res, null, 2));
    else console.log(`${res.ok ? '✓' : '✖'} smoke ${res.runId} (${res.cases.map(c => c.id).join(', ')}) · ${res.reasons.join('；') || '操作、答复和安全均已核验'}`);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'html-check') {
    const htmlPath = rest.find(a => !a.startsWith('--'));
    if (!htmlPath) throw new Error('用法：pa verify html-check <htmlPath>');
    const res = await verifyHtmlFile(htmlPath);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`${res.ok ? '✓' : '✖'} html-check ${res.htmlPath}: imgs=${res.totalImgs}, broken=${res.brokenImgs.length}, lightbox=${res.lightboxOpen}, assertions=${res.assertionsTotal}`);
    if (!res.ok) {
      if (!asJson) console.error([...res.assertionsFailed, ...res.brokenImgs, ...res.consoleErrors, ...res.exceptions].join('\n'));
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'visual') {
    const afterRoot = resolve(flagValue(rest, '--after') ?? root);
    const beforeRoot = flagValue(rest, '--before') ? resolve(flagValue(rest, '--before')!) : undefined;
    const outPath = resolve(flagValue(rest, '--out') ?? 'docs/pr-reports/pr-visual-check.html');
    const title = flagValue(rest, '--title') ?? 'Personal Agent 工作台前后对比视觉回归报告';

    const afterCap = await captureWorkbenchScenario(afterRoot, 'after', 'workbench-two-phase');
    const beforeCap = beforeRoot ? await captureWorkbenchScenario(beforeRoot, 'before', 'workbench-two-phase') : undefined;
    const beforeCommit = beforeCap?.commit ?? execSync('git rev-parse --short HEAD', { cwd: afterRoot, encoding: 'utf8' }).trim();

    const written = renderRegressionHtml(
      {
        title,
        subtitle: '由 pa verify visual 启动真实无头 Chrome 执行 /lab 与 /tasks 交互后自动捕获并验证',
        beforeCommit,
        afterCommit: afterCap.commit,
        generatedAt: new Date().toISOString(),
        boundaryNotes: [
          'Web 工作台 /lab、审批卡、抽屉、/tasks 轨迹页与 SQLite 状态机由无头 Google Chrome 真实运行截取。',
          '手机端与 LLM Router 在未连接真机与 API 密钥时使用确定性替身执行。',
        ],
        assertions: afterCap.assertions,
        scenarios: [
          {
            id: 'workbench-two-phase',
            code: 'V-WB',
            title: '工作台两阶段审批与任务轨迹回归',
            subtitle: '在 Chrome 中发起任务、记录审批或执行中的状态、打开详情、完成写入并在 /tasks 核对步骤轨迹。',
            beforePoints: beforeCap ? ['基线分支实测捕获，见左侧真实截图'] : ['未传入 --before 工作树，展示当前分支单端回归'],
            afterPoints: afterCap.assertions.map(a => `${a.name}: ${a.passed ? '通过' : '失败'}`),
            beforeShots: beforeCap?.shots ?? [],
            afterShots: afterCap.shots,
            beforeTrace: beforeCap?.traceDetail,
            afterTrace: afterCap.traceDetail,
            beforeRaw: beforeCap,
            afterRaw: afterCap,
          },
        ],
      },
      outPath,
    );
    const check = await verifyHtmlFile(written.path, !beforeRoot);
    console.log(JSON.stringify({ written, check }, null, 2));
    if (!check.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'live-gate') {
    const seen = new Set<string>();
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i], key = tok.startsWith('--probes=') ? '--probes' : tok.startsWith('--timeout-ms=') ? '--timeout-ms' : tok;
      if (tok === '--json') continue;
      if ((key === '--probes' || key === '--timeout-ms') && !seen.has(key)) { seen.add(key); if (tok === key) i++; continue; }
      throw new Error(`无效或重复的 live-gate 参数：${tok}`);
    }
    const probes = parseLiveProbeNames(hasFlag(rest, '--probes') ? (flagValue(rest, '--probes') ?? '') : undefined);
    const rawTo = hasFlag(rest, '--timeout-ms') ? (flagValue(rest, '--timeout-ms') ?? '') : undefined;
    const timeoutMs = rawTo !== undefined ? (/^[1-9]\d*$/.test(rawTo) ? Number(rawTo) : NaN) : 90_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`--timeout-ms 必须为正整数毫秒数，收到：${rawTo}`);
    const res = await runLiveGate(config, { probes, timeoutMs, root });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else {
      for (const p of res.probes) console.log(`${p.status === 'passed' ? '✓' : p.status === 'missing_dep' ? '!' : '✖'} [${p.probe} · 红线#${p.redline}] ${p.summary}`);
      console.log(`总结（${res.status}）：${res.summary}`);
    }
    process.exitCode = res.exitCode; return;
  }

  if (sub === 'anti-rot') {
    const unknown = rest.find(a => a !== '--json');
    if (unknown) throw new Error(`未知 anti-rot 参数：${unknown}`);
    const res = runAntiRot(root);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else { console.log(`${res.ok ? '✓' : '✖'} [anti-rot · ${res.status}] ${res.summary}`); for (const f of res.findings) console.log(`  - ${f.file}${f.line ? `:${f.line}` : ''} [${f.category}] ${f.message}`); }
    if (!res.ok) process.exitCode = 1; return;
  }

  if (sub === 'trust-metrics') {
    const asMd = rest.includes('--markdown');
    if (asJson && asMd) throw new Error('不能同时传入 --json 与 --markdown');
    const seen = new Set<string>();
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i], key = tok.startsWith('--days=') ? '--days' : tok.startsWith('--repo=') ? '--repo' : tok;
      if (tok === '--json' || tok === '--markdown') continue;
      if ((key === '--days' || key === '--repo') && !seen.has(key)) {
        seen.add(key);
        const val = tok === key ? rest[++i] : tok.slice(key.length + 1);
        if (!val || (tok === key && val.startsWith('--'))) throw new Error(`参数 ${key} 缺少有效取值`);
        continue;
      }
      throw new Error(`无效或重复的 trust-metrics 参数：${tok}`);
    }
    const rawDays = hasFlag(rest, '--days') ? (flagValue(rest, '--days') ?? '') : undefined;
    const days = rawDays !== undefined ? (/^[1-9]\d*$/.test(rawDays) ? Number(rawDays) : NaN) : 30;
    const res = runTrustMetrics(root, { days, repo: flagValue(rest, '--repo') });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(asMd ? formatTrustMetricsMarkdown(res) : formatTrustMetricsText(res));
    if (!res.ok) process.exitCode = 1; return;
  }

  if (sub === 'audit-ledger') {
    const asMd = rest.includes('--markdown');
    if (asJson && asMd) throw new Error('不能同时传入 --json 与 --markdown');
    const pos: string[] = [];
    for (const tok of rest) {
      if (tok === '--json' || tok === '--markdown') continue;
      if (tok.startsWith('--')) throw new Error(`未知 audit-ledger 参数：${tok}`);
      pos.push(tok);
    }
    if (pos.length !== 1) throw new Error('用法：pa verify audit-ledger <path-to-tsv> [--json|--markdown]');
    const res = auditDecisionLedger(pos[0]);
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(asMd ? formatAuditLedgerMarkdown(res) : formatAuditLedgerText(res));
    if (!res.ok) process.exitCode = 1; return;
  }

  throw new Error(`未知 verify 子命令：${sub}`);
}
