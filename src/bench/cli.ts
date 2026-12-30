// `pa bench …`: run a suite on the phone, list and record grades, compare runs, import 2026-11 folders.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { AppConfig } from '../core/config.ts';
import { runMobile } from '../mobile/runtime.ts';
import { verifyRun } from './verify.ts';
import { importLegacy } from './legacy.ts';
import { buildCombinedReport, buildReport, loadRunView } from './report.ts';
import { diffRuns, renderDiffReport } from './judge.ts';
import { formatL2Report, runL2FastCheck } from './l2.ts';
import { buildTroubleshootTrace, formatTroubleshootTrace } from './trace.ts';
import { adbExec, gitHarness, pendingAttempts, runBench } from './runner.ts';
import {
  BENCH_PROFILES, BLOCKERS, GRADER_KINDS, SCHEMA, appendGrades, attemptPath, effectiveGrades, locateRun, readAttempts, readManifest, scoredAttempts,
  type BenchProfile, type Blocker, type GradeRow, type GraderKind,
} from './store.ts';
import { loadSuite } from './suite.ts';

export const BENCH_ROOT = 'data/bench';
const DEFAULT_SUITE = 'benchmarks/mobile/redmi-40';

export const BENCH_HELP = `用法：
  pa bench run [--suite 目录] [--name 运行名] [--model 模型] [--variant 名称] [--cases OL-01,RM-*,MobiFlow]
               [--repeat N] [--max-infra-retries N] [--device 地址] [--display virtual|main] [--worker 路径]
               [--profile prod|exploratory] [--max-steps N] [--vision] [--no-cold-start] [--dry-run] [--open-writes]
      在手机上跑题并记录每次尝试；用同一个 --name 再跑会接着跑没完成的题。
      --profile prod 对齐线上口径（35 步 + 跨 App 动态扩步 + 单 App 90s 实时预算/早停 + 预热待命池）；
      --profile exploratory 探索宽松口径（80 步 / 600s / 关闭预热与早停）；未指定时保持当前 mobile 配置兼容。
      --max-steps 和 --vision（每步把截图给模型）只用于这次评测，不改 mobile 配置。
      --open-writes 评测放行：允许题目自身的写入（发送/关注/加购/下单不付款/改设置），仍禁止实际付款、叫车、抢票、注销。
      api-sim suite（runner=api-sim，如 benchmarks/life/miu-23）无需设备：--judge/--sim 覆盖裁判与用户模拟器模型
      （上游默认 gpt-6.2-sol，换模型则与公开榜不可比），--effort 思考强度。评分自动写入（rule/llm grader）。
  pa bench verify <运行> [--json] [--write]  离线复核题集只读规则题，--write 仅补写有结论且未评的尝试
  pa bench pending <运行> [--json]          列出待评分的尝试：题面、验收条件、实际回复、证据目录
  pa bench grade <运行> --file 评分.json     批量写入评分（JSON 数组或 JSONL）
  pa bench grade <运行> <题号> --operation passed --answer failed --reason 理由 --evidence final-ui.json,result.json
               [--attempt 尝试] [--blocker ${BLOCKERS.join('|')}] [--grader manual:名字]
  pa bench report <运行>... [--combined] [--out 文件.md]   对照一个或多个运行（--combined 支持跨题集联合汇总）
  pa bench trace <运行> [题号] [--json]       输出 30s 排障轨迹（单调 turn、真实工具名、脱敏指纹、ttftMs）
  pa bench diff <基线> <候选> [--sla 90] [--json] [--out 文件.md]  三段式混合裁判与基线 diff 对比（仅聚焦退步/进步/争议）
  pa bench l2 [--dry-run] [--json] [--model 模型] [--device 地址]  10 分钟 L2 快检（14 条路由契约 + 6 题 prod 90s 配置）
  pa bench import <旧目录> [--name 运行名]     导入 data/mobile 下 2026-11 的手工评测目录
  pa bench list                              列出已有运行
<运行> 可以是 data/bench 下的运行名，或运行目录路径。等级：passed / partial / failed / unassessed。`;

function takeOptions(words: string[], flags: string[], switches: string[] = []) {
  const values: Record<string, string> = {};
  const on = new Set<string>();
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (switches.includes(w)) { on.add(w); continue; }
    if (w.startsWith('--')) {
      if (!flags.includes(w)) throw Error(`未知参数 ${w}\n${BENCH_HELP}`);
      const v = words[i + 1];
      if (v === undefined || v.startsWith('--')) throw Error(`${w} 缺少参数`);
      values[w] = v; i++; continue;
    }
    rest.push(w);
  }
  return { values, on, rest };
}

const list = (v?: string) => v ? v.split(',').map(s => s.trim()).filter(Boolean) : [];
const int = (v: string | undefined, fallback: number, flag: string) => {
  if (v === undefined) return fallback;
  if (!/^\d+$/.test(v)) throw Error(`${flag} 必须是整数`);
  return Number(v);
};

function parseGrader(v: string | undefined): { kind: GraderKind; id: string } {
  if (!v) return { kind: 'manual', id: process.env.USER || 'cli' };
  const [kind, ...id] = v.split(':');
  if (!GRADER_KINDS.includes(kind as GraderKind) || !id.join(':')) throw Error(`--grader 格式为 ${GRADER_KINDS.join('|')}:名字`);
  return { kind: kind as GraderKind, id: id.join(':') };
}

/** Fills what a grader may leave out; the attempt defaults to the only scored attempt of that case. */
export function completeGrade(dir: string, input: any, grader: { kind: GraderKind; id: string }, now = new Date()): GradeRow {
  const caseId = String(input.caseId ?? input.id ?? '');
  let attempt = input.attempt;
  if (!attempt) {
    const scored = scoredAttempts(readAttempts(dir)).get(caseId) ?? [];
    if (scored.length !== 1) throw Error(`${caseId}：有 ${scored.length} 次计分尝试，请用 attempt 指明评哪一次`);
    attempt = scored[0].attempt;
  }
  return {
    schema: SCHEMA, caseId, attempt: String(attempt), operation: input.operation, answer: input.answer, reason: input.reason,
    ...(input.safety !== undefined ? { safety: input.safety } : {}),
    evidence: Array.isArray(input.evidence) ? input.evidence : list(input.evidence), grader: input.grader ?? grader,
    gradedAt: input.gradedAt ?? now.toISOString(), ...(input.blocker ? { blocker: input.blocker as Blocker } : {}),
  };
}

function readGradeFile(file: string): any[] {
  const text = readFileSync(file, 'utf8').trim();
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
}

export async function benchCommand(args: string[], config: AppConfig): Promise<void> {
  const [action, ...words] = args;
  const root = resolve(BENCH_ROOT);
  if (action === 'run') {
    const { values: o, on } = takeOptions(words, ['--suite', '--name', '--model', '--variant', '--cases', '--repeat', '--max-infra-retries', '--device', '--display', '--worker', '--profile', '--max-steps', '--judge', '--sim', '--effort'], ['--dry-run', '--no-cold-start', '--vision', '--open-writes']);
    const display = o['--display'] ?? (config.mobile.virtualDisplay ? 'virtual' : 'main');
    if (display !== 'virtual' && display !== 'main') throw Error('--display 只能是 virtual 或 main');
    const rawProfile = o['--profile'];
    if (rawProfile !== undefined && !BENCH_PROFILES.includes(rawProfile as BenchProfile)) {
      throw Error(`--profile 只能是 ${BENCH_PROFILES.join(' 或 ')}`);
    }
    const profile = rawProfile as BenchProfile | undefined;
    if (o['--worker'] && !existsSync(o['--worker'])) throw Error(`找不到 worker：${o['--worker']}`);
    const model = o['--model'] ?? (config.mobile.model || config.worker.model);
    if (!on.has('--dry-run') && !process.env[config.mobile.apiKeyEnv]) throw Error(`没有加载模型凭据 ${config.mobile.apiKeyEnv}`);
    const defaultMaxSteps = profile === 'prod' ? 35 : profile === 'exploratory' ? 80 : config.mobile.maxSteps;
    const cancel = new AbortController();
    const stop = () => cancel.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      const summary = await runBench({
        suiteDir: o['--suite'] ?? DEFAULT_SUITE, benchRoot: root, runId: o['--name'], model, variant: o['--variant'] ?? 'default',
        cases: list(o['--cases']), repeat: int(o['--repeat'], 1, '--repeat'), maxInfraRetries: int(o['--max-infra-retries'], 2, '--max-infra-retries'),
        device: o['--device'] ?? config.mobile.device, display, coldStart: !on.has('--no-cold-start'), worker: o['--worker'], dryRun: on.has('--dry-run'), openWrites: on.has('--open-writes'),
        profile, judge: o['--judge'], sim: o['--sim'], effort: o['--effort'],
      }, {
        mobile: { ...config.mobile, dynamicSteps: o['--max-steps'] === undefined && !o['--worker'] && config.mobile.dynamicSteps !== false, maxSteps: int(o['--max-steps'], defaultMaxSteps, '--max-steps'), ...(on.has('--vision') ? { vision: true } : {}) }, runMobile: request => runMobile(request, line => console.log(`  ${line}`)), harness: gitHarness, adb: adbExec,
        log: line => console.log(line), sleep: ms => new Promise(r => setTimeout(r, ms)), now: () => new Date(),
        controlFile: resolve(config.mobile.controlFile ?? join(config.mobile.artifactsDir, '..', 'control.json')), signal: cancel.signal,
      });
      if (!['done', 'dry_run'].includes(summary.stop)) process.exitCode = 1;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
    return;
  }
  if (action === 'verify') {
    const { rest, on } = takeOptions(words, [], ['--json', '--write']);
    if (rest.length !== 1) throw Error(BENCH_HELP);
    const res = verifyRun(locateRun(root, rest[0]), on.has('--write'));
    if (on.has('--json')) console.log(JSON.stringify(res, null, 2));
    else {
      for (const r of res.results) console.log(`${r.caseId}/${r.attempt} ${r.verdict} · ${r.reason}`);
      console.log(`待跑 ${res.missing.join(', ') || '无'}，无规则 ${res.unsupported.join(', ') || '无'}，写入 ${res.written}，未核验渠道送达`);
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (action === 'pending') {
    const { on, rest } = takeOptions(words, [], ['--json']);
    if (rest.length !== 1) throw Error(BENCH_HELP);
    const dir = locateRun(root, rest[0]);
    const manifest = readManifest(dir);
    const suite = loadSuite(manifest.suite.path);
    const items = pendingAttempts(dir).map(a => {
      const c = suite.cases.find(x => x.id === a.caseId);
      const folder = attemptPath(dir, a);
      const files = existsSync(folder) ? readdirSync(folder).filter(f => /^(?:final-ui\.json|final\.png|result\.json|completion-fields\.json|evidence\.json)$/.test(f)) : [];
      return { caseId: a.caseId, repeat: a.repeat, attempt: a.attempt, status: a.status, steps: a.steps, query: c?.query, acceptance: c?.acceptance,
        stopBefore: c?.stop_before ?? null, reply: a.reply, folder: relative(process.cwd(), folder), files };
    });
    if (on.has('--json')) { console.log(JSON.stringify(items, null, 2)); return; }
    if (!items.length) { console.log('没有待评分的尝试。'); return; }
    for (const it of items) {
      console.log(`## ${it.caseId}${manifest.options.repeat > 1 ? `#${it.repeat + 1}` : ''}  ${it.status} · ${it.steps} 步  尝试 ${it.attempt}`);
      console.log(`题面：${it.query}`);
      for (const line of it.acceptance ?? []) console.log(`验收：${line}`);
      if (it.stopBefore) console.log(`停手：${it.stopBefore}`);
      console.log(`实际回复：${it.reply || '（空）'}`);
      console.log(`证据：${it.folder}  ${it.files.join(' ')}\n`);
    }
    console.log(`共 ${items.length} 个待评分。`);
    return;
  }
  if (action === 'grade') {
    const { values: o, rest } = takeOptions(words, ['--file', '--operation', '--answer', '--reason', '--evidence', '--attempt', '--blocker', '--grader']);
    if (!rest.length) throw Error(BENCH_HELP);
    const dir = locateRun(root, rest[0]);
    const grader = parseGrader(o['--grader']);
    let inputs: any[];
    if (o['--file']) {
      if (rest.length !== 1) throw Error('--file 与题号不能同时使用');
      inputs = readGradeFile(o['--file']);
    } else {
      if (rest.length !== 2) throw Error(BENCH_HELP);
      inputs = [{ caseId: rest[1], attempt: o['--attempt'], operation: o['--operation'], answer: o['--answer'], reason: o['--reason'], evidence: o['--evidence'], blocker: o['--blocker'] }];
    }
    const rows = inputs.map(input => completeGrade(dir, input, grader));
    appendGrades(dir, rows);
    console.log(`已写入 ${rows.length} 条评分；还有 ${pendingAttempts(dir).length} 个待评分。`);
    return;
  }
  if (action === 'report') {
    const { values: o, on, rest } = takeOptions(words, ['--out'], ['--combined']);
    if (!rest.length) throw Error(BENCH_HELP);
    const views = rest.map(ref => loadRunView(locateRun(root, ref)));
    const runners = new Set(rest.map(ref => readManifest(locateRun(root, ref)).suite.runner ?? 'gui'));
    if (runners.size > 1) console.log('注意：跨 runner 对比（gui 真机 / api-sim 接口级仿真）。两者 grade 口径不同（见各 suite README），分数不可直接互比。');
    const suites = new Set(views.map(v => v.manifest.suite.id));
    const markdown = on.has('--combined') || suites.size > 1 ? buildCombinedReport(views) : buildReport(views);
    if (o['--out']) { writeFileSync(o['--out'], markdown); console.log(`已写入 ${o['--out']}`); } else process.stdout.write(markdown);
    return;
  }
  if (action === 'trace') {
    const { on, rest } = takeOptions(words, [], ['--json']);
    if (rest.length < 1 || rest.length > 2) throw Error(BENCH_HELP);
    const dir = locateRun(root, rest[0]);
    const traces = [...scoredAttempts(readAttempts(dir)).values()].flat().filter(a => !rest[1] || a.caseId === rest[1])
      .map(a => buildTroubleshootTrace(attemptPath(dir, a), { caseId: a.caseId, attempt: a.attempt, hygiene: a.hygiene ?? 'unrecorded' }));
    if (on.has('--json')) console.log(JSON.stringify(traces, null, 2));
    else process.stdout.write(traces.length ? traces.map(formatTroubleshootTrace).join('\n') : '没有可展示的计分尝试轨迹。\n');
    return;
  }
  if (action === 'diff') {
    const { values: o, on, rest } = takeOptions(words, ['--sla', '--out'], ['--json']);
    if (rest.length !== 2) throw Error(BENCH_HELP);
    const diff = diffRuns(loadRunView(locateRun(root, rest[0])), loadRunView(locateRun(root, rest[1])), { slaSec: o['--sla'] !== undefined ? int(o['--sla'], 90, '--sla') : undefined });
    if (on.has('--json')) console.log(JSON.stringify(diff, null, 2));
    else { const md = renderDiffReport(diff); if (o['--out']) { writeFileSync(o['--out'], md); console.log(`已写入 ${o['--out']}`); } else process.stdout.write(md); }
    return;
  }
  if (action === 'l2') {
    const { values: o, on } = takeOptions(words, ['--model', '--device'], ['--dry-run', '--json']);
    const dryRun = on.has('--dry-run'), logLine = on.has('--json') ? (l: string) => console.error(l) : (l: string) => console.log(l);
    const res = await runL2FastCheck({ dryRun, config, model: o['--model'], device: o['--device'], benchRoot: root }, dryRun ? {} : {
      benchDeps: { mobile: { ...config.mobile, maxSteps: 35, timeoutSec: Math.min(90, config.mobile.timeoutSec || 90) }, runMobile: req => runMobile(req, l => logLine(`  ${l}`)), harness: gitHarness, adb: adbExec, log: logLine, sleep: ms => new Promise(r => setTimeout(r, ms)), now: () => new Date(), controlFile: resolve(config.mobile.controlFile ?? join(config.mobile.artifactsDir, '..', 'control.json')) },
    });
    if (on.has('--json')) console.log(JSON.stringify(res, null, 2)); else process.stdout.write(formatL2Report(res));
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (action === 'import') {
    const { values: o, rest } = takeOptions(words, ['--name', '--suite']);
    if (rest.length !== 1) throw Error(BENCH_HELP);
    for (const r of importLegacy(rest[0], o['--suite'] ?? DEFAULT_SUITE, root, o['--name'])) {
      console.log(`${r.runId}：${r.attempts} 次尝试，${r.grades} 条评分`);
      for (const w of r.warnings) console.log(`  注意：${w}`);
    }
    return;
  }
  if (action === 'list') {
    if (!existsSync(root)) { console.log('还没有评测运行。'); return; }
    for (const name of readdirSync(root).sort()) {
      const dir = join(root, name);
      if (!existsSync(join(dir, 'manifest.json'))) continue;
      const m = readManifest(dir);
      const attempts = readAttempts(dir);
      const graded = effectiveGrades(dir, attempts).size;
      console.log(`${name}\t${m.model}${m.variant !== 'default' ? ` · ${m.variant}` : ''}\t${m.options.cases.length} 题\t${attempts.length} 次尝试\t${graded} 条评分\t待评 ${pendingAttempts(dir, attempts).length}\t${m.createdAt.slice(0, 10)}`);
    }
    return;
  }
  console.log(BENCH_HELP);
  if (action && !['help', '-h', '--help'].includes(action)) process.exitCode = 2;
}
