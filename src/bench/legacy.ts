// `pa bench import`: turns a 2026-11 hand-built benchmark folder into a run in the current format, without copying
// artifacts. Two layouts existed:
//   full run   progress.json + reviews-*.json (+ first-pass-reviews.json), one model per folder
//   reruns     grades.json (a list, or {cases: [...]}) whose rows name their model and run folder
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { attemptRow, type RawResult } from './classify.ts';
import { workerSha256 } from './runner.ts';
import { loadSuite, type Suite } from './suite.ts';
import {
  SCHEMA, GRADES, appendAttempt, runPath, validateGrade, writeManifest,
  type Attempt, type GradeRow, type InfraCause, type Manifest, type Session,
} from './store.ts';

export interface ImportResult { runId: string; dir: string; attempts: number; grades: number; warnings: string[] }

const REPLAY_CAUSE: Record<string, InfraCause> = {
  model_service_transient: 'provider',
  stale_device_frames: 'device',
  benchmark_search_overlay: 'harness',
};

function readJson(file: string): any {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function rawFromFolder(dir: string, fallback: Partial<RawResult> = {}): RawResult {
  const file = existsSync(join(dir, 'result.json')) ? readJson(join(dir, 'result.json')) : {};
  return {
    ...file,
    status: file.status ?? fallback.status ?? 'error', summary: file.summary ?? fallback.summary ?? '',
    steps: Number.isInteger(file.steps) ? file.steps : fallback.steps ?? 0, submitted: file.submitted ?? fallback.submitted ?? false,
  };
}

function sessionFor(requests: any[], startedAt: string): Session[] {
  const seen = new Map<string, Session>();
  for (const req of requests) {
    const display = req.virtualDisplay ? 'virtual' as const : 'main' as const;
    const python = typeof req.python === 'string' ? req.python : null;
    const key = `${req.device}|${display}|${python}`;
    if (seen.has(key)) continue;
    let worker = null;
    if (python && existsSync(python) && !/\/(?:venv|\.venv)\/bin\/python/.test(python)) {
      try { worker = { path: python, sha256: workerSha256(python) }; } catch {}
    }
    seen.set(key, { startedAt, harness: { gitCommit: null, gitDirty: null, diffSha256: null, worker }, device: { address: req.device ?? null, display } });
  }
  return [...seen.values()];
}

/** Legacy evidence paths were relative to the batch folder or to the attempt; keep the ones inside the attempt. */
function mapEvidence(evidence: unknown, attemptDir: string, roots: string[]) {
  const kept: string[] = [], dropped: string[] = [];
  for (const e of Array.isArray(evidence) ? evidence : []) {
    if (typeof e !== 'string') continue;
    const candidates = isAbsolute(e) ? [e] : [attemptDir, ...roots].map(r => resolve(r, e));
    const hit = candidates.find(p => (p + sep).startsWith(attemptDir + sep) && existsSync(p) && statSync(p).isFile());
    if (hit) kept.push(relative(attemptDir, hit)); else dropped.push(e);
  }
  return { kept: [...new Set(kept)], dropped };
}

function gradeFrom(row: any, caseId: string, attempt: Attempt, attemptDir: string, roots: string[], source: string, gradedAt: string, warnings: string[]): GradeRow | null {
  if (!GRADES.includes(row.operation) || !GRADES.includes(row.answer)) { warnings.push(`${caseId}：${source} 等级无效，跳过`); return null; }
  const { kept, dropped } = mapEvidence(row.evidence, attemptDir, roots);
  if (dropped.length) warnings.push(`${caseId}：${source} 有 ${dropped.length} 个证据不在 ${attempt.attempt} 内，已略去`);
  if (!kept.length) { warnings.push(`${caseId}：${source} 没有可核对的证据，跳过`); return null; }
  return {
    schema: SCHEMA, caseId, attempt: attempt.attempt, operation: row.operation, answer: row.answer,
    reason: String(row.reason ?? '').trim() || '（旧记录未写理由）', evidence: kept,
    grader: { kind: 'manual', id: `legacy:${source}` }, gradedAt,
  };
}

function writeRun(benchRoot: string, runId: string, manifest: Manifest, attempts: Attempt[], grades: GradeRow[]) {
  const dir = runPath(benchRoot, runId);
  if (existsSync(join(dir, 'manifest.json'))) throw Error(`${runId} 已存在；要重新导入请先删除 ${dir}`);
  writeManifest(dir, manifest);
  for (const a of attempts) appendAttempt(dir, a);
  // First-pass grades may sit on attempts that were later replayed, so infra attempts are allowed here only.
  for (const g of grades) {
    const a = attempts.find(x => x.caseId === g.caseId && x.attempt === g.attempt)!;
    validateGrade(dir, g, a.infra ? attempts.map(x => x === a ? { ...x, infra: null } : x) : attempts);
    appendFileSync(join(dir, 'grades.jsonl'), JSON.stringify(g) + '\n', { mode: 0o600 });
  }
  return dir;
}

function baseManifest(runId: string, suite: Suite, model: string, variant: string, cases: string[], sessions: Session[], source: string, note: string, createdAt: string): Manifest {
  return {
    schema: SCHEMA, runId, createdAt,
    suite: { id: suite.id, path: suite.path, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256 },
    model, variant, options: { cases, repeat: 1, maxInfraRetries: 0, maxSteps: null, timeoutSec: null },
    sessions, legacy: { source, note },
  };
}

function importFullRun(src: string, suite: Suite, benchRoot: string, runId: string): ImportResult {
  const progress = readJson(join(src, 'progress.json'));
  const warnings: string[] = [];
  const runDir = runPath(benchRoot, runId);
  const reviewFiles = readdirSync(src).filter(f => /^reviews-.*\.json$/.test(f)).sort();
  const finals = new Map<string, { row: any; file: string }>();
  for (const file of reviewFiles) for (const row of readJson(join(src, file))) finals.set(row.id, { row, file });
  const firstPass: any[] = existsSync(join(src, 'first-pass-reviews.json')) ? readJson(join(src, 'first-pass-reviews.json')) : [];
  const attempts: Attempt[] = [], grades: GradeRow[] = [], requests: any[] = [];
  const known = new Set(suite.cases.map(c => c.id));
  for (const [caseId, entry] of Object.entries<any>(progress.cases ?? {})) {
    if (!known.has(caseId)) { warnings.push(`${caseId}：不在题集里，跳过`); continue; }
    // Reviews name the attempt either by folder name or by its path under the batch folder.
    const folderOf = (artifact: unknown) => typeof artifact === 'string' && artifact ? basename(artifact) : undefined;
    const reviewed = folderOf(finals.get(caseId)?.row.artifact);
    const rows: Attempt[] = [];
    for (const a of entry.attempts ?? []) {
      const dir = [a.artifact, join(src, 'runs', caseId, basename(String(a.artifact)))].find(p => typeof p === 'string' && existsSync(p));
      if (!dir) { warnings.push(`${caseId}：找不到 ${a.artifact}，跳过`); continue; }
      if (existsSync(join(dir, 'request.json'))) requests.push(readJson(join(dir, 'request.json')));
      const row = attemptRow(runDir, caseId, 0, resolve(dir), rawFromFolder(dir, a), undefined, a.time ?? undefined);
      if (entry.replay_reason && resolve(String(entry.first_pass_run)) === resolve(dir)) {
        row.infra = REPLAY_CAUSE[entry.replay_reason] ?? 'harness';
        row.note = `legacy 补测原因：${entry.replay_reason}`;
      }
      rows.push(row);
    }
    const reviewedIndex = rows.findIndex(r => r.attempt === reviewed);
    if (reviewed && reviewedIndex < 0) warnings.push(`${caseId}：复核指向的 ${reviewed} 不在运行记录里`);
    rows.forEach((r, i) => {
      if (i === reviewedIndex && r.infra) { r.note = `legacy：已复核的尝试（自动分类为 ${r.infra}）`; r.infra = null; }
      if (reviewedIndex >= 0 && i > reviewedIndex && !r.infra) { r.infra = 'harness'; r.note = 'legacy：复核之后的尝试，未计分'; }
    });
    attempts.push(...rows);
    const fp = firstPass.find(r => r.id === caseId);
    const fin = finals.get(caseId);
    const mtime = (file: string) => statSync(join(src, file)).mtime.toISOString();
    if (fp) {
      const target = rows.find(r => r.attempt === folderOf(fp.artifact));
      const same = fin && folderOf(fp.artifact) === reviewed && fp.operation === fin.row.operation && fp.answer === fin.row.answer && fp.reason === fin.row.reason;
      if (!target) warnings.push(`${caseId}：首轮复核指向的 ${fp.artifact} 不在运行记录里`);
      else if (!same) {
        const g = gradeFrom(fp, caseId, target, resolve(runDir, target.artifact), [src], 'first-pass-reviews.json', mtime('first-pass-reviews.json'), warnings);
        if (g) grades.push(g);
      }
    }
    if (fin) {
      const target = rows[reviewedIndex];
      if (target) {
        const g = gradeFrom(fin.row, caseId, target, resolve(runDir, target.artifact), [src], fin.file, mtime(fin.file), warnings);
        if (g) grades.push(g);
      }
    }
  }
  const createdAt = attempts.map(a => a.startedAt).filter((x): x is string => !!x).sort()[0] ?? new Date().toISOString();
  const cases = suite.cases.map(c => c.id).filter(id => attempts.some(a => a.caseId === id));
  const manifest = baseManifest(runId, suite, String(progress.model), 'legacy', cases, sessionFor(requests, createdAt), src,
    '由 2026-11 手工评测目录导入；评分来自当时的逐题复核，代码版本未记录', createdAt);
  const dir = writeRun(benchRoot, runId, manifest, attempts, grades);
  return { runId, dir, attempts: attempts.length, grades: grades.length, warnings };
}

function importGradeList(src: string, suite: Suite, benchRoot: string, runIdBase: string): ImportResult[] {
  const data = readJson(join(src, 'grades.json'));
  const rows: any[] = Array.isArray(data) ? data : data.cases ?? [];
  const pending = Array.isArray(data) ? [] : data.pending ?? [];
  const groups = new Map<string, { model: string; display: string; rows: any[] }>();
  for (const row of rows) {
    const runDir = resolve(src, row.run);
    const req = existsSync(join(runDir, 'request.json')) ? readJson(join(runDir, 'request.json')) : {};
    const model = String(req.model ?? row.model);
    const display = req.virtualDisplay ? 'virtual' : 'main';
    const key = `${row.model}|${display}`;
    const g = groups.get(key) ?? { model, display, rows: [] };
    g.rows.push(row);
    groups.set(key, g);
  }
  const results: ImportResult[] = [];
  const ambiguous = new Set([...groups.values()].map(g => g.rows[0].model).filter((m, i, all) => all.indexOf(m) !== i));
  for (const [, group] of groups) {
    const short = String(group.rows[0].model);
    const runId = `${runIdBase}-${short}${ambiguous.has(short) && group.display === 'main' ? '-main' : ''}`;
    const runDir = runPath(benchRoot, runId);
    const warnings: string[] = [];
    if (pending.length) warnings.push(`源目录还有 ${pending.length} 题标为待定（${pending.map((p: any) => p.id).join('、')}），未导入`);
    const attempts: Attempt[] = [], grades: GradeRow[] = [], requests: any[] = [];
    const mtime = statSync(join(src, 'grades.json')).mtime.toISOString();
    for (const row of group.rows) {
      const graded = resolve(src, row.run);
      const earlier = [...(row.previousRuns ?? []), ...(row.additionalRuns ?? []).map((r: any) => r.run)].map((p: string) => resolve(src, p));
      for (const dir of [...new Set(earlier)].filter(d => d !== graded)) {
        if (!existsSync(dir)) { warnings.push(`${row.id}：找不到 ${dir}`); continue; }
        const a = attemptRow(runDir, row.id, 0, dir, rawFromFolder(dir));
        a.infra = 'harness';
        a.note = 'legacy：被正式成绩取代的较早尝试';
        attempts.push(a);
      }
      if (!existsSync(graded)) { warnings.push(`${row.id}：找不到 ${row.run}，跳过`); continue; }
      if (existsSync(join(graded, 'request.json'))) requests.push(readJson(join(graded, 'request.json')));
      const a = attemptRow(runDir, row.id, 0, graded, rawFromFolder(graded));
      if (a.infra) { a.note = `legacy：已复核的尝试（自动分类为 ${a.infra}）`; a.infra = null; }
      attempts.push(a);
      const g = gradeFrom(row, row.id, a, graded, [src], 'grades.json', mtime, warnings);
      if (g) grades.push(g);
    }
    const createdAt = attempts.map(a => a.startedAt).filter((x): x is string => !!x).sort()[0] ?? mtime;
    const cases = suite.cases.map(c => c.id).filter(id => attempts.some(a => a.caseId === id));
    const manifest = baseManifest(runId, suite, group.model, group.display === 'main' && ambiguous.has(short) ? 'legacy-main' : 'legacy', cases,
      sessionFor(requests, createdAt), src, '由 2026-11 手工补测目录导入，只含部分题目', createdAt);
    results.push({ runId, dir: writeRun(benchRoot, runId, manifest, attempts, grades), attempts: attempts.length, grades: grades.length, warnings });
  }
  return results;
}

export function importLegacy(src: string, suiteDir: string, benchRoot: string, runId?: string): ImportResult[] {
  const folder = resolve(src);
  const suite = loadSuite(suiteDir);
  const base = runId ?? `legacy-${basename(folder)}`;
  if (existsSync(join(folder, 'progress.json')) && readdirSync(folder).some(f => /^reviews-.*\.json$/.test(f))) {
    return [importFullRun(folder, suite, benchRoot, base)];
  }
  if (existsSync(join(folder, 'grades.json'))) return importGradeList(folder, suite, benchRoot, base);
  throw Error(`${folder} 里既没有 progress.json + reviews-*.json，也没有 grades.json`);
}
