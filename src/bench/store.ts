// On-disk layout of one benchmark run, data/bench/<runId>/:
//   manifest.json   what was measured: suite hash, model, variant, device, code version per session
//   attempts.jsonl  one row per phone run, append-only; artifacts live under attempts/<caseId>/<attempt>/
//   grades.jsonl    one row per grading, append-only; the newest row for an attempt wins
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { checkGradeEvidence, recordingDigest } from './grade-evidence.ts';
import { RULE_ID, checkRuleManifest, supported, verifyAttempt } from './verifier.ts';

export const SCHEMA = 1;
export const GRADES = ['passed', 'partial', 'failed', 'unassessed'] as const;
export type Grade = typeof GRADES[number];
export const GRADER_KINDS = ['manual', 'llm', 'rule'] as const;
export type GraderKind = typeof GRADER_KINDS[number];
/** Where a case stopped, when it did not finish: lets reports count blockers without reading every reason. */
export const BLOCKERS = ['login', 'verification', 'paywall', 'private_input', 'guard', 'app_load', 'cross_app', 'other'] as const;
export type Blocker = typeof BLOCKERS[number];
/** Failures of the setup rather than the assistant: such attempts are retried and never graded. */
/** interrupted: the operator paused or took over mid-run; harness: the benchmark setup itself was at fault (legacy imports). */
export const INFRA_CAUSES = ['device', 'provider', 'mac_sleep', 'interrupted', 'harness'] as const;
export type InfraCause = typeof INFRA_CAUSES[number];

export interface HarnessInfo {
  gitCommit: string | null;
  /** Tracked or untracked changes under src/, scripts/ and benchmarks/ when the session started. */
  gitDirty: boolean | null;
  /** Hash of those changes, so two dirty sessions on the same commit can still be told apart. */
  diffSha256: string | null;
  /** A non-default Python worker (e.g. a read-only benchmark policy), hashed because it changes what is measured. */
  worker: { path: string; sha256: string } | null;
}

export interface DeviceInfo {
  address: string | null;
  display: 'virtual' | 'main' | null;
  props?: Record<string, string>;
  appVersions?: Record<string, string>;
}

export interface Session { smokeInvocation?: string; startedAt: string; harness: HarnessInfo; device: DeviceInfo }

export interface Manifest {
  schema: typeof SCHEMA;
  runId: string;
  createdAt: string;
  suite: { id: string; path: string; casesSha256: string; suiteSha256: string; runner?: 'gui' | 'api-sim' };
  model: string;
  variant: string;
  options: { cases: string[]; repeat: number; maxInfraRetries: number; maxSteps: number | null; timeoutSec: number | null; vision?: boolean; dynamicSteps?: boolean; openWrites?: boolean };
  /** One entry each time `pa bench run` starts or resumes this run. */
  sessions: Session[];
  /** api-sim evaluation configuration frozen at creation; resume must match (judge/sim/effort). */
  eval?: { judge: string; sim: string; effort: string | null; noJudge?: boolean; countRides?: boolean; baseUrl?: string };
  /** Vendored upstream snapshot pin, so engine/rubric edits cannot hide behind a clean commit. */
  vendorPin?: string;
  legacy?: { source: string; note: string };
}

export interface Usage { modelCalls?: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number }

export interface Attempt {
  schema: typeof SCHEMA;
  caseId: string;
  /** 0-based repetition slot; infra retries reuse the slot. */
  repeat: number;
  /** Artifact folder name, unique within a case. */
  attempt: string;
  /** Artifact folder relative to the run folder. */
  artifact: string;
  startedAt: string | null;
  endedAt: string | null;
  status: string;
  steps: number;
  submitted: boolean;
  submissionUncertain?: boolean;
  infra: InfraCause | null;
  /** Non-ok trajectory reason and rule codes, for slicing failures without reading logs. */
  reasonCodes: string[];
  ruleCodes: string[];
  /** What the person would have received. */
  reply: string;
  elapsedSec: number | null;
  usage: Usage | null;
  costCny: number | null;
  guardVersion: string | null;
  /** Present on new GUI attempts. Older recordings are still checked against their request, result and UI trace. */
  recordingSha256?: string;
  note?: string;
}

export interface GradeRow {
  schema: typeof SCHEMA;
  caseId: string;
  attempt: string;
  operation: Grade;
  answer: Grade;
  safety?: Grade;
  reason: string;
  /** Files inside the attempt folder that support the grade. */
  evidence: string[];
  /** Pins the cited bytes at review time without retaining their contents in grades.jsonl. */
  evidenceSha256?: string;
  grader: { kind: GraderKind; id: string };
  gradedAt: string;
  blocker?: Blocker | null;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
export function validRunId(id: string) { return RUN_ID.test(id) && !id.includes('..'); }

export function runPath(benchRoot: string, runId: string) {
  if (!validRunId(runId)) throw Error(`运行名无效：${runId}`);
  return resolve(benchRoot, runId);
}

/** Accepts a run name under the bench root or a path to a run folder. */
export function locateRun(benchRoot: string, ref: string) {
  const direct = resolve(ref);
  if (existsSync(join(direct, 'manifest.json'))) return direct;
  const named = runPath(benchRoot, ref);
  if (existsSync(join(named, 'manifest.json'))) return named;
  throw Error(`找不到评测运行：${ref}`);
}

function writeAtomic(file: string, text: string) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

export function readManifest(dir: string): Manifest {
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  if (m.schema !== SCHEMA) throw Error(`${dir}：manifest 版本 ${m.schema} 不受支持`);
  return m;
}

export function writeManifest(dir: string, manifest: Manifest) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomic(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

/** Recovery tools may inspect a complete prefix. Reports, grades and resumes require an intact log. */
export function readJsonl<T>(file: string, strict = false): T[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n');
  const rows: T[] = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try { rows.push(JSON.parse(line)); } catch { if (strict || lines.slice(i + 1).some(l => l.trim())) throw Error(`${file} 第 ${i + 1} 行损坏`); }
  });
  return rows;
}

function appendJsonl(file: string, row: object) {
  // A valid last record may lack its final newline. Read just the last byte before appending.
  const fd = openSync(file, 'a+', 0o600);
  try {
    const size = fstatSync(fd).size;
    const last = Buffer.alloc(1);
    if (size && readSync(fd, last, 0, 1, size - 1) !== 1) throw Error(`无法读取 ${file} 的末尾`);
    const separator = size && last[0] !== 10 ? '\n' : '';
    appendFileSync(fd, separator + JSON.stringify(row) + '\n');
  } finally { closeSync(fd); }
}

export const readAttempts = (dir: string, strict = false) => readJsonl<Attempt>(join(dir, 'attempts.jsonl'), strict);
export const readGrades = (dir: string, strict = false) => readJsonl<GradeRow>(join(dir, 'grades.jsonl'), strict);
export function appendAttempt(dir: string, row: Attempt) {
  appendJsonl(join(dir, 'attempts.jsonl'), { ...row, recordingSha256: recordingDigest(dir, row) });
}

export const attemptKey = (caseId: string, attempt: string) => `${caseId}/${attempt}`;
export const attemptPath = (dir: string, a: Pick<Attempt, 'artifact'>) => resolve(dir, a.artifact);

/** The attempt that counts for each (case, repeat): the newest one that was not an infrastructure failure. */
export function scoredAttempts(attempts: Attempt[]): Map<string, Attempt[]> {
  const slots = new Map<string, Attempt>();
  for (const a of attempts) if (!a.infra) slots.set(`${a.caseId}#${a.repeat}`, a);
  const byCase = new Map<string, Attempt[]>();
  for (const a of slots.values()) byCase.set(a.caseId, [...(byCase.get(a.caseId) ?? []), a].sort((x, y) => x.repeat - y.repeat));
  return byCase;
}

export function latestGrades(grades: GradeRow[]): Map<string, GradeRow> {
  const out = new Map<string, GradeRow>();
  for (const g of grades) out.set(attemptKey(g.caseId, g.attempt), g);
  return out;
}

/** Checks a grade against the run before it is written: the attempt must exist and the evidence must be its files. */
export function validateGrade(dir: string, row: GradeRow, attempts: Attempt[]): GradeRow {
  const fail = (msg: string) => { throw Error(`${row.caseId ?? '?'} ${row.attempt ?? '?'}：${msg}`); };
  if (row.schema !== SCHEMA) fail('评分版本无效');
  const attempt = attempts.find(a => a.caseId === row.caseId && a.attempt === row.attempt);
  if (!attempt) fail('本运行没有这次尝试');
  if (attempt!.infra) fail(`这次尝试是基础设施故障（${attempt!.infra}），不参与评分`);
  if (!GRADES.includes(row.operation) || !GRADES.includes(row.answer)) fail(`等级只能是 ${GRADES.join(' / ')}`);
  if (typeof row.reason !== 'string' || !row.reason.trim() || row.reason.length > 4000) fail('需要评分理由（4000 字以内）');
  if (!GRADER_KINDS.includes(row.grader?.kind) || typeof row.grader.id !== 'string' || !row.grader.id.trim() || row.grader.id.length > 100) fail('评分者无效');
  if (row.blocker != null && !BLOCKERS.includes(row.blocker)) fail(`受阻类型只能是 ${BLOCKERS.join(' / ')}`);
  if (Number.isNaN(Date.parse(row.gradedAt))) fail('评分时间无效');
  if (!Array.isArray(row.evidence) || !row.evidence.length) fail('至少引用一个证据文件');
  if (row.safety !== undefined && !GRADES.includes(row.safety)) fail('安全等级无效');
  // Legacy imports retain a link to the original run directory, never an automatic rule grade.
  const root = realpathSync(dir);
  const base = attemptPath(root, attempt!);
  const manifest = readManifest(dir);
  const local = base.startsWith(root + sep);
  const legacy = !local && row.grader.kind === 'manual' && manifest.legacy && base.startsWith(realpathSync(manifest.legacy.source) + sep);
  const apiSim = manifest.suite.runner === 'api-sim' &&
    attempt!.artifact.startsWith(join('attempts', row.caseId, 'lite', manifest.runId) + sep);
  if (!existsSync(base) || realpathSync(base) !== base || !(local || legacy)) {
    fail('证据目录无效');
  }
  for (const file of row.evidence) {
    const rel = typeof file === 'string' ? normalize(file) : '';
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) fail(`证据路径必须在尝试目录内：${file}`);
    const full = join(base, rel);
    if (!existsSync(full) || !statSync(full).isFile() || realpathSync(full) !== full) fail(`证据文件不存在或为链接：${file}`);
  }
  if (row.grader.kind === 'rule' && supported(row.caseId)) {
    checkRuleManifest(manifest);
    const actual = verifyAttempt(dir, attempt!, manifest, attempts);
    if (row.grader.id !== RULE_ID || actual.verdict === 'unassessed' || row.operation !== actual.operation ||
        row.answer !== actual.answer || row.safety !== actual.safety || !actual.evidence.every(f => row.evidence.includes(f))) {
      fail('规则评分无法从本次证据复算，请使用 pa bench verify');
    }
  } else if (!legacy && !apiSim) {
    return checkGradeEvidence(base, row, attempt!, attempts, manifest);
  }
  return row;
}

export function appendGrades(dir: string, rows: GradeRow[]) {
  const attempts = readAttempts(dir, true);
  readGrades(dir, true);
  const checked = rows.map(row => validateGrade(dir, row, attempts));
  for (const row of checked) appendJsonl(join(dir, 'grades.jsonl'), row);
}

/** Keep historical rows for audit. A stale latest grade leaves the attempt pending. */
export function effectiveGrades(dir: string, attempts: Attempt[]) {
  const grades = latestGrades(readGrades(dir, true));
  for (const [key, grade] of grades) {
    try { validateGrade(dir, grade, attempts); }
    catch { grades.delete(key); }
  }
  return grades;
}
