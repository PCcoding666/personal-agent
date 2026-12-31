// On-disk layout of one benchmark run, data/bench/<runId>/:
//   manifest.json   what was measured: suite hash, model, variant, device, code version per session
//   attempts.jsonl  one row per phone run, append-only; artifacts live under attempts/<caseId>/<attempt>/
//   grades.jsonl    one row per grading, append-only; the newest row for an attempt wins
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { checkRuleManifest, ruleIdForSuite, supported, verifyAttempt } from './verifier.ts';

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

export interface Session { startedAt: string; harness: HarnessInfo; device: DeviceInfo }

export const BENCH_PROFILES = ['prod', 'exploratory'] as const;
export type BenchProfile = typeof BENCH_PROFILES[number];
export const STARTUP_MODES = ['warm_standby', 'cold_spawn', 'fallback_cold'] as const;
export type StartupMode = typeof STARTUP_MODES[number];
export const HYGIENE_STATUSES = ['passed', 'failed', 'unrecorded'] as const;
export type HygieneStatus = typeof HYGIENE_STATUSES[number];

export interface Manifest {
  schema: typeof SCHEMA;
  runId: string;
  createdAt: string;
  suite: { id: string; path: string; casesSha256: string; suiteSha256: string; runner?: 'gui' | 'api-sim' };
  model: string;
  variant: string;
  options: {
    cases: string[];
    repeat: number;
    maxInfraRetries: number;
    maxSteps: number | null;
    timeoutSec: number | null;
    vision?: boolean;
    visionMode?: 'always' | 'on_demand' | null;
    virtualDisplayBackend?: 'auto' | 'adb' | 'portal' | null;
    warmWorker?: boolean | null;
    coldStart?: boolean | null;
    liveLookup?: boolean | null;
    profile?: BenchProfile | null;
    dynamicSteps?: boolean;
    openWrites?: boolean;
  };
  /** One entry each time `pa bench run` starts or resumes this run. */
  sessions: Session[];
  /** api-sim evaluation configuration frozen at creation; resume must match (judge/sim/effort). */
  eval?: { judge: string; sim: string; effort: string | null; noJudge?: boolean; countRides?: boolean; baseUrl?: string };
  /** Vendored upstream snapshot pin, so engine/rubric edits cannot hide behind a clean commit. */
  vendorPin?: string;
  legacy?: { source: string; note: string };
}

export interface ManifestConfigSnapshot {
  profile: BenchProfile | null;
  visionMode: 'always' | 'on_demand' | null;
  virtualDisplayBackend: 'auto' | 'adb' | 'portal' | null;
  warmWorker: boolean | null;
  coldStart: boolean | null;
  liveLookup: boolean | null;
}

/** Legacy manifests omit newer frozen options; return explicit nulls instead of fabricating false/0. */
export function manifestConfigSnapshot(m: Manifest): ManifestConfigSnapshot {
  const o = m.options;
  return {
    profile: o.profile === 'prod' || o.profile === 'exploratory' ? o.profile : null,
    visionMode: o.visionMode === 'always' || o.visionMode === 'on_demand' ? o.visionMode : null,
    virtualDisplayBackend: o.virtualDisplayBackend === 'auto' || o.virtualDisplayBackend === 'adb' || o.virtualDisplayBackend === 'portal' ? o.virtualDisplayBackend : null,
    warmWorker: typeof o.warmWorker === 'boolean' ? o.warmWorker : null,
    coldStart: typeof o.coldStart === 'boolean' ? o.coldStart : null,
    liveLookup: typeof o.liveLookup === 'boolean' ? o.liveLookup : null,
  };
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
  startupMode?: StartupMode | null;
  coldStartResetMs?: number | null;
  hygiene?: HygieneStatus;
  hygieneReason?: string | null;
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

/** A torn final line (a writer was interrupted) is skipped; a bad line anywhere else is an error. */
export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n');
  const rows: T[] = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try { rows.push(JSON.parse(line)); } catch { if (i < lines.length - 1 && lines.slice(i + 1).some(l => l.trim())) throw Error(`${file} 第 ${i + 1} 行损坏`); }
  });
  return rows;
}

/** Truncate an incomplete trailing JSONL fragment before appending; mid-file corruption still throws. */
function repairJsonlTail(file: string): boolean {
  if (!existsSync(file)) return false;
  const raw = readFileSync(file, 'utf8');
  if (!raw) return false;
  const lines = raw.split('\n');
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  if (last < 0) {
    truncateSync(file, 0);
    return false;
  }
  for (let i = 0; i < last; i++) {
    if (!lines[i].trim()) continue;
    try { JSON.parse(lines[i]); } catch { throw Error(`${file} 第 ${i + 1} 行损坏`); }
  }
  try {
    JSON.parse(lines[last]);
    return !raw.endsWith('\n');
  } catch {
    const keep = last > 0 ? lines.slice(0, last).join('\n') + '\n' : '';
    truncateSync(file, Buffer.byteLength(keep, 'utf8'));
    return false;
  }
}

function appendJsonl(file: string, row: object) {
  const needNewline = repairJsonlTail(file);
  appendFileSync(file, (needNewline ? '\n' : '') + JSON.stringify(row) + '\n', { mode: 0o600 });
}

export const readAttempts = (dir: string) => readJsonl<Attempt>(join(dir, 'attempts.jsonl'));
export const readGrades = (dir: string) => readJsonl<GradeRow>(join(dir, 'grades.jsonl'));
export function appendAttempt(dir: string, row: Attempt) { appendJsonl(join(dir, 'attempts.jsonl'), row); }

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
  const base = attemptPath(realpathSync(dir), attempt!);
  const legacy = row.grader.kind === 'manual' && readManifest(dir).legacy;
  if (!existsSync(base) || realpathSync(base) !== base ||
      !(base.startsWith(realpathSync(dir) + sep) || legacy && base.startsWith(realpathSync(legacy.source) + sep))) {
    fail('证据目录无效');
  }
  for (const file of row.evidence) {
    const rel = typeof file === 'string' ? normalize(file) : '';
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) fail(`证据路径必须在尝试目录内：${file}`);
    const full = join(base, rel);
    if (!existsSync(full) || !statSync(full).isFile() || realpathSync(full) !== full) fail(`证据文件不存在或为链接：${file}`);
  }
  if (row.grader.kind === 'rule') {
    const manifest = readManifest(dir);
    if (supported(row.caseId, manifest.suite.id)) {
      const suite = checkRuleManifest(manifest);
      const actual = verifyAttempt(dir, attempt!, manifest, attempts, suite);
      if (row.grader.id !== ruleIdForSuite(suite.id) || actual.verdict === 'unassessed' || row.operation !== actual.operation ||
          row.answer !== actual.answer || row.safety !== actual.safety || !actual.evidence.every(f => row.evidence.includes(f))) {
        fail('规则评分无法从本次证据复算，请使用 pa bench verify');
      }
    }
  }
  return row;
}

export function appendGrades(dir: string, rows: GradeRow[]) {
  const attempts = readAttempts(dir);
  for (const row of rows) validateGrade(dir, row, attempts);
  for (const row of rows) appendJsonl(join(dir, 'grades.jsonl'), row);
}

/** Keep historical rows for audit. Discard stale rule grades consistently in reports, pending and replay. */
export function effectiveGrades(dir: string, attempts: Attempt[]) {
  const grades = latestGrades(readGrades(dir));
  let manifest: Manifest | null | undefined;
  for (const [key, grade] of grades) {
    if (grade.grader.kind !== 'rule') continue;
    if (manifest === undefined) manifest = existsSync(join(dir, 'manifest.json')) ? readManifest(dir) : null;
    if (!manifest || !supported(grade.caseId, manifest.suite.id)) continue;
    try { validateGrade(dir, grade, attempts); }
    catch { grades.delete(key); }
  }
  return grades;
}
