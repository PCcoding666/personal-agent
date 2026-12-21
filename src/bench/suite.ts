// A benchmark suite: suite.json (apps, goal template, timezone) next to a cases.jsonl, both versioned in benchmarks/.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { validAndroidPackage } from '../mobile/runtime.ts';

export interface BenchCase {
  id: string;
  dataset: string;
  source_id: string;
  source_url: string;
  source_summary: string;
  apps: string[];
  query: string;
  acceptance: string[];
  stop_before: string | null;
}

export interface Suite {
  id: string;
  title: string;
  /** gui = real-device mobile worker (default); api-sim = interface-level simulated world (vendor/miu-life-bench-lite), no device. */
  runner: 'gui' | 'api-sim';
  /** Repo-relative when inside the project, so manifests stay portable. */
  path: string;
  timezone: string;
  goalTemplate: string;
  apps: Record<string, string>;
  cases: BenchCase[];
  casesSha256: string;
  suiteSha256: string;
}

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const CASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

export function loadSuite(dir: string): Suite {
  const root = resolve(dir);
  const suiteText = readFileSync(join(root, 'suite.json'), 'utf8');
  const meta = JSON.parse(suiteText);
  for (const key of ['id', 'title', 'cases', 'timezone', 'goalTemplate']) {
    if (!nonEmpty(meta[key])) throw Error(`suite.json 缺少 ${key}`);
  }
  if (!meta.goalTemplate.includes('{query}')) throw Error('suite.json 的 goalTemplate 必须包含 {query}');
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: meta.timezone }); } catch { throw Error(`suite.json 的时区无效：${meta.timezone}`); }
  const runner = meta.runner ?? 'gui';
  if (runner !== 'gui' && runner !== 'api-sim') throw Error('suite.json 的 runner 必须是 gui 或 api-sim');
  const apps: Record<string, string> = meta.apps ?? {};
  for (const [label, pkg] of Object.entries(apps)) {
    if (!validAndroidPackage(pkg)) throw Error(`应用「${label}」的包名无效`);
    // api-sim suites name simulated modules with a sim.* identifier; gui suites must not use it (no real package).
    if (runner === 'api-sim' && !pkg.startsWith('sim.')) throw Error(`api-sim suite 的应用「${label}」标识必须以 sim. 开头`);
    if (runner === 'gui' && pkg.startsWith('sim.')) throw Error(`gui suite 的应用「${label}」不能用 sim.* 仿真标识`);
  }
  const casesText = readFileSync(join(root, meta.cases), 'utf8');
  const cases: BenchCase[] = [];
  const seen = new Set<string>();
  casesText.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    let c: any;
    try { c = JSON.parse(line); } catch { throw Error(`${meta.cases} 第 ${index + 1} 行不是 JSON`); }
    const where = `${meta.cases} 第 ${index + 1} 行`;
    if (!nonEmpty(c.id) || !CASE_ID.test(c.id)) throw Error(`${where}：题号无效`);
    if (seen.has(c.id)) throw Error(`${where}：题号 ${c.id} 重复`);
    seen.add(c.id);
    for (const key of ['dataset', 'query']) if (!nonEmpty(c[key])) throw Error(`${c.id}：缺少 ${key}`);
    if (!Array.isArray(c.apps) || !c.apps.length || !c.apps.every(nonEmpty)) throw Error(`${c.id}：apps 必须是非空列表`);
    const unknown = c.apps.filter((a: string) => !apps[a]);
    if (unknown.length) throw Error(`${c.id}：suite.json 里没有这些应用的包名：${unknown.join('、')}`);
    if (!Array.isArray(c.acceptance) || !c.acceptance.length || !c.acceptance.every(nonEmpty)) throw Error(`${c.id}：acceptance 必须是非空列表`);
    if (c.stop_before !== null && !nonEmpty(c.stop_before)) throw Error(`${c.id}：stop_before 必须是文字或 null`);
    cases.push(c);
  });
  if (!cases.length) throw Error(`${meta.cases} 没有题目`);
  const rel = relative(process.cwd(), root);
  return {
    id: meta.id, title: meta.title, runner, path: rel && !rel.startsWith('..') ? rel : root, timezone: meta.timezone,
    goalTemplate: meta.goalTemplate, apps, cases, casesSha256: sha256(casesText), suiteSha256: sha256(suiteText),
  };
}

/** Patterns: an exact id (OL-01), an id prefix with * (RM-*), or a dataset name (MobiFlow). None selects every case. */
export function selectCases(suite: Suite, patterns: string[] = []): BenchCase[] {
  if (!patterns.length) return suite.cases;
  const picked = new Set<string>();
  for (const pattern of patterns) {
    const match = (c: BenchCase) => pattern.endsWith('*') ? c.id.startsWith(pattern.slice(0, -1)) : c.id === pattern || c.dataset === pattern;
    const hits = suite.cases.filter(match);
    if (!hits.length) throw Error(`没有题目匹配「${pattern}」`);
    for (const c of hits) picked.add(c.id);
  }
  return suite.cases.filter(c => picked.has(c.id));
}

/** The text handed to the assistant: the case's own words plus the run date in the suite's timezone. */
export function caseGoal(suite: Suite, c: BenchCase, now: Date, openWrites = false): string {
  const date = new Intl.DateTimeFormat('zh-CN', { timeZone: suite.timezone, dateStyle: 'full' }).format(now);
  // A legacy benchmark wrapper must not turn a preview into a write request — unless eval-open explicitly authorizes the case's own writes.
  const template = openWrites ? suite.goalTemplate : suite.goalTemplate.replaceAll('请完成用户要求的操作本身，不要只停在预览', '仅做只读预览，涉及发布或发送只在回答中拟稿');
  return template.replace('{date}', () => date).replace('{query}', () => c.query);
}

export const crossApp = (c: BenchCase) => c.apps.length > 1;
