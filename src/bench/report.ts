// `pa bench report`: one Markdown comparison for any number of runs of the same suite.
import { resolve } from 'node:path';
import { loadSuite, crossApp, type BenchCase, type Suite } from './suite.ts';
import {
  attemptKey, latestGrades, readAttempts, readGrades, readManifest, scoredAttempts,
  type Attempt, type Grade, type GradeRow, type Manifest,
} from './store.ts';

export interface RunView {
  dir: string;
  manifest: Manifest;
  attempts: Attempt[];
  grades: Map<string, GradeRow>;
  scored: Map<string, Attempt[]>;
  label: string;
  /** Set on a run with reruns laid over it: case id → the rerun whose attempts replaced the base's. */
  overlay?: Map<string, string>;
}

export function loadRunView(dir: string): RunView {
  const manifest = readManifest(dir);
  const attempts = readAttempts(dir);
  return { dir, manifest, attempts, grades: latestGrades(readGrades(dir)), scored: scoredAttempts(attempts), label: manifest.model };
}

/**
 * One run with later reruns of some of its cases laid over it (`pa bench report base+rerun`): for every case a rerun
 * scored, the rerun's attempts and grades replace the base's. Artifact paths become absolute so they still resolve.
 */
export function overlayViews(views: RunView[]): RunView {
  const [base, ...reruns] = views;
  const absolute = (v: RunView, a: Attempt): Attempt => ({ ...a, artifact: resolve(v.dir, a.artifact) });
  const attempts = base.attempts.map(a => absolute(base, a));
  const scored = new Map([...base.scored].map(([id, as]) => [id, as.map(a => absolute(base, a))]));
  const grades = new Map(base.grades);
  const overlay = new Map<string, string>();
  for (const v of reruns) {
    if (v.manifest.suite.id !== base.manifest.suite.id || v.manifest.model !== base.manifest.model)
      throw Error(`${v.manifest.runId} 的题集或模型和 ${base.manifest.runId} 不同，不能叠加`);
    attempts.push(...v.attempts.map(a => absolute(v, a)));
    for (const [id, as] of v.scored) { scored.set(id, as.map(a => absolute(v, a))); overlay.set(id, v.manifest.runId); }
    for (const [key, g] of v.grades) grades.set(key, g);
  }
  const manifest: Manifest = {
    ...base.manifest, runId: views.map(v => v.manifest.runId).join('+'), sessions: views.flatMap(v => v.manifest.sessions),
    options: { ...base.manifest.options, cases: [...new Set(views.flatMap(v => v.manifest.options.cases))] },
  };
  return { dir: base.dir, manifest, attempts, grades, scored, label: base.label, overlay };
}

/** Per case: how many repeats were scored and graded, and the share that passed. */
export interface CaseScore { included: boolean; scored: number; graded: number; operation: number; full: number; grades: GradeRow[]; infraOnly: boolean }

export const fullPass = (g: GradeRow) => g.operation === 'passed' && g.answer === 'passed';

export function caseScore(view: RunView, caseId: string): CaseScore {
  const included = view.manifest.options.cases.includes(caseId) || view.attempts.some(a => a.caseId === caseId);
  const scored = view.scored.get(caseId) ?? [];
  const grades = scored.map(a => view.grades.get(attemptKey(a.caseId, a.attempt))).filter((g): g is GradeRow => !!g);
  const share = (n: number) => grades.length ? n / grades.length : 0;
  return {
    included, scored: scored.length, graded: grades.length, grades,
    operation: share(grades.filter(g => g.operation === 'passed').length), full: share(grades.filter(fullPass).length),
    infraOnly: !scored.length && view.attempts.some(a => a.caseId === caseId),
  };
}

const LABEL: Record<Grade, string> = { passed: '通过', partial: '部分完成', failed: '未通过', unassessed: '未判定' };
const num = (n: number) => Number.isInteger(n) ? String(n) : n.toFixed(1);
const cell = (s: string) => s.replace(/\|/g, '&#124;').replace(/\n/g, ' ');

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
  const graded = scores.filter(s => s.graded);
  const op = graded.reduce((n, s) => n + s.operation, 0), full = graded.reduce((n, s) => n + s.full, 0);
  const notes = [];
  // Planned cases that only had infrastructure failures (or none yet) were not run, so they must not read as failures.
  const ran = scores.filter(s => s.scored).length;
  if (!ran) return '未跑';
  if (ran < cases.length) notes.push(`跑 ${ran}`);
  const ungraded = scores.reduce((n, s) => n + s.scored - s.graded, 0);
  if (ungraded) notes.push(`${ungraded} 未评`);
  return `${num(op)} / ${num(full)}${notes.length ? `（${notes.join('，')}）` : ''}`;
}

function caseCell(view: RunView, caseId: string) {
  const s = caseScore(view, caseId);
  if (!s.included) return '—';
  if (s.infraOnly) return '基础设施故障';
  if (!s.scored) return '未跑';
  if (!s.graded) return '待评分';
  if (s.scored === 1) return `${LABEL[s.grades[0].operation]} / ${LABEL[s.grades[0].answer]}`;
  const op = s.grades.filter(g => g.operation === 'passed').length, full = s.grades.filter(fullPass).length;
  return `操作 ${op}/${s.graded} · 完整 ${full}/${s.graded}${s.graded < s.scored ? `（${s.scored - s.graded} 未评）` : ''}`;
}

function overview(view: RunView) {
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
  return [
    String(view.attempts.length),
    Object.entries(infra).map(([k, v]) => `${k} ${v}`).join('，') || '0',
    String(scored.length),
    String(pending),
    steps === null ? '—' : steps.toFixed(1),
    secs === null ? '—' : `${Math.round(secs)} 秒`,
    costs.length ? `${costs.reduce((a, b) => a + b, 0).toFixed(2)} 元（${costs.length} 次有记录）` : '未记录',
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
    const d = pick(b) - pick(a);
    if (d > 1e-9) wins++; else if (d < -1e-9) losses++; else ties++;
  }
  return { wins, losses, ties };
}

/** Runs can only be compared on the suite they ran: another suite's cases would get this one's questions. */
export function assertSameSuite(views: RunView[], suite: Suite) {
  if (!views.length) throw Error('至少需要一个运行');
  for (const v of views) if (v.manifest.suite.id !== suite.id) throw Error(`${v.manifest.runId} 属于题集 ${v.manifest.suite.id}，不能和 ${suite.id} 放在一起比较`);
}

export function buildReport(views: RunView[], suite: Suite = loadSuite(views[0].manifest.suite.path)): string {
  assertSameSuite(views, suite);
  const labels = views.map(v => v.label + (v.manifest.variant !== 'default' && v.manifest.variant !== 'legacy' ? ` · ${v.manifest.variant}` : ''));
  const dup = labels.map((l, i) => labels.indexOf(l) !== i || labels.lastIndexOf(l) !== i);
  const names = labels.map((l, i) => dup[i] ? `${l}（${views[i].manifest.runId}）` : l);
  const head = (first: string[]) => [`| ${[...first, ...names].join(' | ')} |`, `|${[...first, ...names].map((_, i) => i < first.length ? '---' : '---:').join('|')}|`];
  const stale = views.filter(v => v.manifest.suite.casesSha256 !== suite.casesSha256).map(v => v.manifest.runId);

  const lines = [`# ${suite.title} · 对照`, '',
    '每格为「操作通过 / 完整通过」。完整通过要求操作和实际交给用户的回答都满足验收条件。每题每次重复取最后一次非基础设施故障的尝试；重复多次时按通过比例累加。', ''];
  if (stale.length) lines.push(`> 注意：${stale.join('、')} 跑的是旧版题目文件（哈希不同），逐题对照前请确认题面没有实质改动。`, '');
  lines.push('## 按题集', '', ...head(['题集', '题数']));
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
  const rows = ['尝试次数', '基础设施故障', '计分尝试', '待评分', '平均步数', '平均耗时', '费用', '守卫版本', '代码版本', '显示方式'];
  const cols = views.map(overview);
  rows.forEach((r, i) => lines.push(`| ${r} | ${cols.map(c => cell(c[i])).join(' | ')} |`));

  lines.push('', '## 逐题', '', ...head(['题号', 'App']));
  for (const c of suite.cases) lines.push(`| ${c.id} | ${cell(c.apps.join('、'))} | ${views.map(v => caseCell(v, c.id)).join(' | ')} |`);

  const legacy = views.filter(v => v.manifest.legacy);
  if (legacy.length) lines.push('', ...legacy.map(v => `- ${v.manifest.runId}：${v.manifest.legacy!.note}（来源 \`${v.manifest.legacy!.source}\`）`));
  return lines.join('\n') + '\n';
}
