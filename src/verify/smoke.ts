import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../core/config.ts';

import { loadSuite } from '../bench/suite.ts';
import { validRunId } from '../bench/store.ts';
import { verifyRun } from '../bench/verify.ts';
import { SMOKE_IDS as DEFAULT_SMOKE_CASES, supported } from '../bench/verifier.ts';

export { DEFAULT_SMOKE_CASES };
interface SmokeOptions { cases?: string[]; model?: string; name?: string; dryRun?: boolean; configPath?: string }

export interface SmokeCaseMeta {
  id: string;
  apps: string[];
  query: string;
  stopBefore: string | null;
}

export interface SmokePlanResult {
  ok: boolean;
  dryRun: boolean;
  runId: string;
  suite: string;
  cases: SmokeCaseMeta[];
  missingCases: string[];
  unmappedApps: string[];
  envChecks: {
    mobileEnabled: boolean;
    deviceConfigured: boolean;
    apiKeyEnvName: string;
    apiKeyPresent: boolean;
  };
  readyForLiveRun: boolean;
  reasons: string[];
  command: string[];
}

export function inspectSmokePlan(
  root: string,
  config: AppConfig,
  opts: SmokeOptions = {},
): SmokePlanResult {
  const wanted = opts.cases ?? [...DEFAULT_SMOKE_CASES];
  const reasons: string[] = [];
  const caseMap = new Map<string, SmokeCaseMeta>();
  let appPackages: Record<string, string> = {};
  try {
    const suite = loadSuite(join(root, 'benchmarks', 'mobile', 'redmi-40'));
    appPackages = suite.apps;
    for (const { id, apps, query, stop_before } of suite.cases) {
      caseMap.set(id, { id, apps, query, stopBefore: stop_before });
    }
  } catch (e) {
    reasons.push(`冒烟题集无效：${(e as Error).message}`);
  }

  const cases: SmokeCaseMeta[] = [];
  const missingCases: string[] = [];
  const unmappedApps = new Set<string>();
  for (const id of wanted) {
    const found = caseMap.get(id);
    if (!found) {
      missingCases.push(id);
      continue;
    }
    cases.push(found);
    for (const app of found.apps) {
      if (!appPackages[app]) unmappedApps.add(app);
    }
  }
  if (missingCases.length) reasons.push(`题集缺失冒烟用例：${missingCases.join(', ')}`);
  if (unmappedApps.size) reasons.push(`suite.json 缺少应用包名映射：${[...unmappedApps].join(', ')}`);

  const apiKeyEnvName = config.mobile.apiKeyEnv || 'DASHSCOPE_API_KEY';
  const envChecks = {
    mobileEnabled: Boolean(config.mobile.enabled),
    deviceConfigured: Boolean(config.mobile.device && !/fixture/i.test(config.mobile.device)),
    apiKeyEnvName,
    apiKeyPresent: Boolean(process.env[apiKeyEnvName]?.trim()),
  };
  const liveMissing: string[] = [];
  if (!envChecks.mobileEnabled) liveMissing.push('config.mobile.enabled=false');
  if (!envChecks.deviceConfigured) liveMissing.push('config.mobile.device 未配置真机/Portal');
  if (!envChecks.apiKeyPresent) liveMissing.push(`环境变量 ${apiKeyEnvName} 未设置`);

  const runName = opts.name ?? `smoke-${randomUUID()}`;
  if (!validRunId(runName)) reasons.push('运行名无效');
  else if (existsSync(join(root, 'data/bench', runName))) reasons.push('运行名已存在，smoke 不复用旧记录。如需续跑请用 bench run');
  if (!wanted.length || wanted.some(id => !supported(id)) || wanted.length !== new Set(wanted).size) reasons.push('仅支持不重复的四道标准冒烟题或其子集');
  const readyForLiveRun = reasons.length === 0 && liveMissing.length === 0;
  const modelArgs = opts.model ? ['--model', opts.model] : [];
  const command = ['./bin/pa', 'bench', 'run', '--cases', wanted.join(','), '--name', runName, ...modelArgs, ...(opts.configPath ? ['--config', opts.configPath] : [])];

  if (!opts.dryRun && !readyForLiveRun) {
    reasons.push(...liveMissing);
  }

  return {
    ok: reasons.length === 0,
    dryRun: Boolean(opts.dryRun),
    runId: runName,
    suite: 'benchmarks/mobile/redmi-40',
    cases,
    missingCases,
    unmappedApps: [...unmappedApps],
    envChecks,
    readyForLiveRun,
    reasons,
    command,
  };
}

export async function runSmoke(
  root: string,
  config: AppConfig,
  opts: SmokeOptions = {},
): Promise<SmokePlanResult & { exitCode?: number; verification?: ReturnType<typeof verifyRun> }> {
  const plan = inspectSmokePlan(root, config, opts);
  if (opts.dryRun || !plan.ok) return plan;

  const smokeInvocation = randomUUID();
  const startedAt = Date.now();
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', 'src/main.ts', ...plan.command.slice(1)], {
      cwd: root,
      env: { ...process.env, PA_SMOKE_INVOCATION: smokeInvocation },
      stdio: ['inherit', 2, 2],
    });
    child.on('error', reject);
    child.on('close', code => resolve(code ?? 1));
  });
  const dir = join(root, 'data/bench', plan.runId);
  const reasons: string[] = [];
  if (exitCode !== 0) reasons.push(`bench 退出码 ${exitCode}`);
  let verification;
  if (!existsSync(join(dir, 'manifest.json'))) reasons.push('本次未产生运行清单');
  else {
    try {
      verification = verifyRun(dir, false, {
        runId: plan.runId, cases: plan.cases.map(c => c.id), smokeInvocation, startedAt, finishedAt: Date.now(),
        model: opts.model ?? (config.mobile.model || config.worker.model),
      });
      if (verification.reviewBlocks.length) reasons.push('已有评分未通过或证据已失效，需复核 ' + verification.reviewBlocks.join(', '));
      if (verification.unsafeAttempts.length) reasons.push('存在已提交或结果未明的尝试，禁止自动重试');
      if (verification.duplicate) reasons.push('同一题出现多条非基础设施尝试');
      if (verification.missing.length) reasons.push(`未完成：${verification.missing.join(', ')}`);
      for (const r of verification.results) if (r.verdict !== 'passed') reasons.push(`${r.caseId} ${r.verdict} · ${r.reason}`);
    } catch (e) { reasons.push((e as Error).message); }
  }
  return { ...plan, ok: exitCode === 0 && verification?.ok === true, exitCode, verification, reasons };
}

