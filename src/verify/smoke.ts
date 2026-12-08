import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../core/config.ts';

export const DEFAULT_SMOKE_CASES = ['OL-01', 'RM-02', 'AD-08', 'MF-08'] as const;

export interface SmokeCaseMeta {
  id: string;
  apps: string[];
  query: string;
  stopBefore: string | null;
}

export interface SmokePlanResult {
  ok: boolean;
  dryRun: boolean;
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
  opts: { cases?: string[]; model?: string; name?: string; dryRun?: boolean } = {},
): SmokePlanResult {
  const wanted = opts.cases?.length ? opts.cases : [...DEFAULT_SMOKE_CASES];
  const suiteDir = join(root, 'benchmarks', 'mobile', 'redmi-40');
  const casesFile = join(suiteDir, 'cases.jsonl');
  const suiteFile = join(suiteDir, 'suite.json');

  const reasons: string[] = [];
  const caseMap = new Map<string, SmokeCaseMeta>();
  if (!existsSync(casesFile)) {
    reasons.push('缺少 benchmarks/mobile/redmi-40/cases.jsonl');
  } else {
    for (const line of readFileSync(casesFile, 'utf8').split('\n').filter(Boolean)) {
      try {
        const raw = JSON.parse(line);
        caseMap.set(raw.id, {
          id: raw.id,
          apps: Array.isArray(raw.apps) ? raw.apps : [],
          query: String(raw.query ?? ''),
          stopBefore: raw.stop_before ?? null,
        });
      } catch {
        /* ignore */
      }
    }
  }

  let appPackages: Record<string, string> = {};
  if (!existsSync(suiteFile)) {
    reasons.push('缺少 benchmarks/mobile/redmi-40/suite.json');
  } else {
    try {
      const suite = JSON.parse(readFileSync(suiteFile, 'utf8'));
      appPackages = suite.packages ?? suite.apps ?? {};
    } catch (e) {
      reasons.push(`suite.json 解析失败：${(e as Error).message}`);
    }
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

  const readyForLiveRun = reasons.length === 0 && liveMissing.length === 0;
  const runName = opts.name || `smoke-${new Date().toISOString().slice(0, 10)}`;
  const modelArgs = opts.model ? ['--model', opts.model] : [];
  const command = ['./bin/pa', 'bench', 'run', '--cases', wanted.join(','), '--name', runName, ...modelArgs];

  if (!opts.dryRun && !readyForLiveRun) {
    reasons.push(...liveMissing);
  }

  return {
    ok: reasons.length === 0,
    dryRun: Boolean(opts.dryRun),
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
  opts: { cases?: string[]; model?: string; name?: string; dryRun?: boolean } = {},
): Promise<SmokePlanResult & { exitCode?: number }> {
  const plan = inspectSmokePlan(root, config, opts);
  if (opts.dryRun || !plan.ok) return plan;

  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', 'src/main.ts', ...plan.command.slice(2)], {
      cwd: root,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('close', code => resolve(code ?? 1));
  });
  return { ...plan, ok: exitCode === 0, exitCode };
}

export function listSmokeCasesDefault(): string[] {
  return [...DEFAULT_SMOKE_CASES];
}

export function hasLocalChromeBinary(): boolean {
  try {
    return execFileSync('test', ['-x', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'], { stdio: 'ignore' }) !== null;
  } catch {
    return false;
  }
}
