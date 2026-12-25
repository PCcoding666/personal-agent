// `pa bench report`: one Markdown comparison for any number of runs of the same suite.
import { loadSuite, crossApp, type BenchCase, type Suite } from './suite.ts';
import {
  attemptKey, effectiveGrades, readAttempts, readManifest, scoredAttempts,
  type Attempt, type Grade, type GradeRow, type Manifest,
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
  const attempts = readAttempts(dir, true);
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
    // Offline-only (unassessed) cases carry no measured operation result: never pair them as wins/losses.
    if (!a.grades.some(g => g.operation !== 'unassessed') || !b.grades.some(g => g.operation !== 'unassessed')) continue;
    const d = pick(b) - pick(a);
    if (d > 1e-9) wins++; else if (d < -1e-9) losses++; else ties++;
  }
  return { wins, losses, ties };
}

export function buildReport(views: RunView[], suite: Suite = loadSuite(views[0].manifest.suite.path)): string {
  if (!views.length) throw Error('至少需要一个运行');
  for (const v of views) if (v.manifest.suite.id !== suite.id) throw Error(`${v.manifest.runId} 属于题集 ${v.manifest.suite.id}，不能和 ${suite.id} 放在一起比较`);
  // Evaluator models change comparability: name them in every api-sim column header.
  const labels = views.map(v => v.label + (v.manifest.variant !== 'default' && v.manifest.variant !== 'legacy' ? ` · ${v.manifest.variant}` : '')
    + (v.manifest.eval ? ` · judge=${v.manifest.eval.judge} sim=${v.manifest.eval.sim}${v.manifest.eval.noJudge ? ' · nojudge' : ''}${v.manifest.eval.countRides ? ' · count-rides' : ''}` : ''));
  const dup = labels.map((l, i) => labels.indexOf(l) !== i || labels.lastIndexOf(l) !== i);
  const names = labels.map((l, i) => dup[i] ? `${l}（${views[i].manifest.runId}）` : l);
  const head = (first: string[]) => [`| ${[...first, ...names].join(' | ')} |`, `|${[...first, ...names].map((_, i) => i < first.length ? '---' : '---:').join('|')}|`];
  const stale = views.filter(v => v.manifest.suite.casesSha256 !== suite.casesSha256).map(v => v.manifest.runId);

  const lines = [`# ${suite.title} · 对照`, '',
    '汇总为「操作通过 / 完整通过」。完整通过要求操作和评测答复达标，有安全评分时还须安全通过。渠道送达须另行核实。每题每次重复取最后一次非基础设施故障的尝试，重复多次按通过比例累加。', ''];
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
