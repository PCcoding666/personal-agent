// Manual reviews and rule grades must both refer to the same recorded task.
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import { PRIVATE_MOBILE_EVIDENCE } from '../mobile/runtime.ts';
import { caseGoal, loadSuite, sha256, type Suite } from './suite.ts';
import type { Attempt, GradeRow, Manifest } from './store.ts';

type Data = Record<string, unknown>;
const core = ['request.json', 'result.json', 'trajectory.jsonl'];
const uiFile = /^(?:\d{3}-[a-z-]+|final-ui)\.json$/;
const nonempty = (s: unknown): s is string => typeof s === 'string' && !!s.trim();
const guiFolder = (a: Attempt) => /^[\w.-]+$/.test(a.caseId) && /^[\w.-]+$/.test(a.attempt) &&
  ![a.caseId, a.attempt].some(p => p === '.' || p === '..') && a.artifact === join('attempts', a.caseId, a.attempt);

function read(base: string, file: string) {
  const path = join(base, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024 || realpathSync(path) !== path) throw Error('证据文件无效');
  return readFileSync(path);
}

function parse(text: string): Data {
  const obj = JSON.parse(text);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Object.keys(obj).length) throw Error('证据内容无效');
  return obj;
}

// A digest detects replacement. It cannot make contradictory fields true at collection time.
export function evidenceValidator(a: Attempt, m: Manifest, request: Data, suite: Suite) {
  if (!Number.isInteger(a.steps) || a.steps <= 0) throw Error();
  const started = Date.parse(a.startedAt ?? '');
  const session = m.sessions.findLast(s => Date.parse(s.startedAt) <= started);
  const task = suite.cases.find(c => c.id === a.caseId);
  if (!session || !task || !(Date.parse(a.endedAt ?? '') >= started)) throw Error();
  // Reconstruct the complete dated instruction. A substring also matches a different assignment quoting this one.
  const packages = task.apps.map(app => suite.apps[app]);
  const switches = packages.length > 1 ? packages : undefined;
  const goal = caseGoal(suite, task, new Date(started), m.options.openWrites === true);
  if (request.goal !== goal || request.scenario !== 'generic_mobile' || request.writeAction ||
      request.expectedPackage !== packages[0] || JSON.stringify(request.switchApps) !== JSON.stringify(switches) ||
      request.device !== session.device.address || request.virtualDisplay !== (session.device.display === 'virtual') ||
      request.maxSteps !== m.options.maxSteps || request.timeoutSec !== m.options.timeoutSec ||
      (request.vision ?? false) !== (m.options.vision ?? false) ||
      (request.dynamicSteps ?? false) !== (m.options.dynamicSteps === true && packages.length > 1) ||
      (request.evalOpenWrites ?? false) !== (m.options.openWrites ?? false) ||
      (!m.options.openWrites && request.privateViewOnly !== true)) throw Error();
  const identity = {
    caseId: a.caseId, runId: request.runId, artifactDir: request.artifactDir, model: m.model,
    guardVersion: a.guardVersion, gitCommit: session.harness.gitCommit, diffSha256: session.harness.diffSha256,
  };
  return (data: Data, file = '') => {
    for (const [key, value] of Object.entries(identity)) {
      if (key in data && data[key] !== value) throw Error();
    }
    const trace = file === 'trajectory.jsonl';
    // The native recorder numbers retries within a span. Artifact attempts are folder names.
    const retry = trace && typeof data.attempt === 'number' && Number.isInteger(data.attempt) && data.attempt > 0;
    if ('attempt' in data && !retry && data.attempt !== a.attempt) throw Error();
    if (trace) {
      if (data.runId !== request.runId || 'trace_id' in data && data.trace_id !== request.runId) throw Error();
      if (data.phase === 'run' && data.name === 'execute' && data.event === 'end' &&
          data.status === 'success' && 'reasonCode' in data && data.reasonCode !== 'ok') throw Error();
    } else if ('status' in data && data.status !== a.status) throw Error();
    const version = file === 'guard-version.json' ? a.guardVersion : session.harness.gitCommit;
    if ('version' in data && (!nonempty(version) || data.version !== version)) throw Error();
    if (data.ok === false || data.executed === false || data.failed === true ||
        typeof data.failed === 'number' && data.failed > 0) throw Error();
  };
}

// The Python recorder emits one run/execute enclosing numbered spans. A child
// can fail before a successful retry. The outer result is the task outcome.
function checkExecution(trace: Data[], expected: string) {
  const open = new Map<string, string>();
  let started = 0, ended = false, observed = false;
  for (const row of trace) {
    if (ended) throw Error();
    const { stepId, phase, name, event, status } = row;
    if (event === 'tool_report' && open.has('1')) continue;
    if (!nonempty(stepId) || !nonempty(phase) || !nonempty(name)) throw Error();
    const key = phase + '/' + name;
    if (event === 'start') {
      if (stepId !== String(++started) || (started === 1) !== (key === 'run/execute')) throw Error();
      open.set(stepId, key);
      continue;
    }
    if (event !== 'end' || open.get(stepId) !== key || !nonempty(status)) throw Error();
    open.delete(stepId);
    if (key === 'run/execute') {
      if (status !== expected) throw Error();
      ended = true;
    }
    if (status === 'success' && (phase === 'observe' || phase === 'action')) observed = true;
  }
  if (open.size || !ended || !observed) throw Error();
}

// Hash and parse the same bytes, even if a file is replaced during review.
function recording(base: string) {
  const files = new Map<string, Buffer>();
  const hashes = core.map(file => {
    if (!existsSync(join(base, file))) return null;
    const bytes = read(base, file);
    files.set(file, bytes);
    return sha256(bytes);
  });
  return { digest: sha256(JSON.stringify(hashes)), bytes: (file: string) => files.get(file) ?? read(base, file) };
}

// Keep recording attempts even when collection failed. Such attempts can still receive a failure review.
export function recordingDigest(dir: string, a: Attempt) {
  if (!guiFolder(a) || a.infra) return;
  try {
    const base = join(realpathSync(dir), a.artifact);
    if (realpathSync(base) !== base || existsSync(join(base, PRIVATE_MOBILE_EVIDENCE))) return;
    return recording(base).digest;
  } catch { return; }
}

export function checkGradeEvidence(base: string, row: GradeRow, a: Attempt, attempts: Attempt[], m: Manifest): GradeRow {
  const fail = (detail: string): never => { throw Error(`${a.caseId} ${a.attempt}：${detail}`); };
  // A failure or a partial result can document a broken recording. It grants no pass on any axis.
  if (![row.operation, row.answer, row.safety].includes('passed')) return row;
  if (row.grader.kind === 'rule') fail('没有可复算的规则，不能自动评为通过');
  if (a.endedAt && Date.parse(row.gradedAt) < Date.parse(a.endedAt)) fail('评分时间早于本次尝试结束');
  const mixedReview = row.grader.kind === 'manual' && a.status === 'incomplete' && row.answer !== 'passed';
  if (a.status !== 'preview_ready' && !mixedReview || a.submissionUncertain || a.submitted && !m.options.openWrites) {
    fail('尝试未完成或提交状态不安全，不能评为通过');
  }
  if (!guiFolder(a) || existsSync(join(base, PRIVATE_MOBILE_EVIDENCE)) || !m.options.cases.includes(a.caseId) ||
      typeof a.submitted !== 'boolean' ||
      !Number.isInteger(a.repeat) || a.repeat < 0 || a.repeat >= m.options.repeat ||
      attempts.findLast(b => b.caseId === a.caseId && b.repeat === a.repeat && !b.infra) !== a ||
      attempts.some(b => b !== a && (b.artifact === a.artifact || b.caseId === a.caseId && b.attempt === a.attempt))) {
    fail('证据目录私密或尝试归属不明确');
  }

  try {
    const { digest, bytes } = recording(base);
    if (a.recordingSha256 !== undefined && a.recordingSha256 !== digest) throw Error();
    const request = parse(bytes('request.json').toString());
    const suite = loadSuite(m.suite.path);
    if (suite.id !== m.suite.id || suite.casesSha256 !== m.suite.casesSha256 || suite.suiteSha256 !== m.suite.suiteSha256 ||
        !nonempty(request.runId) || request.mode !== 'preview' || request.model !== m.model ||
        !nonempty(request.artifactDir) || !request.artifactDir.endsWith(sep + m.runId + sep + a.artifact)) throw Error();
    const checkIdentity = evidenceValidator(a, m, request, suite);
    checkIdentity(request);
    const result = parse(bytes('result.json').toString());
    checkIdentity(result);
    if (result.artifactDir !== request.artifactDir || result.model !== m.model || result.status !== a.status ||
        result.steps !== a.steps || result.submitted !== a.submitted || result.submissionUncertain ||
        !nonempty(result.summary) || result.summary.slice(0, 4000) !== a.reply) throw Error();

    const cited = row.evidence.map(normalize);
    if (!cited.includes('result.json') && !cited.some(file => uiFile.test(file))) throw Error();
    const trace = bytes('trajectory.jsonl').toString().trim().split('\n').map(parse);
    for (const event of trace) checkIdentity(event, 'trajectory.jsonl');
    checkExecution(trace, mixedReview ? 'incomplete' : 'success');
    const digests = cited.map(file => {
      const payload = bytes(file);
      const hash = sha256(payload);
      if (!payload.length) throw Error();
      if (uiFile.test(file)) {
        const refs = trace.filter(event => event.phase === 'observe' && event.name === 'screenshot' &&
          event.event === 'end' && event.status === 'success' && Array.isArray(event.artifacts) && event.artifacts.includes(file));
        if (refs.length !== 1 || refs[0].uiSha256 !== hash) throw Error();
        const ui = parse(payload.toString());
        checkIdentity(ui);
        if (!nonempty((ui.phone_state as Data)?.packageName) || !Array.isArray(ui.elements) ||
            !nonempty(ui.text) && !ui.elements.length) throw Error();
      } else if (!core.includes(file) && file.endsWith('.json')) {
        checkIdentity(parse(payload.toString()), file);
      } else if (!core.includes(file) && file.endsWith('.jsonl')) {
        for (const event of payload.toString().trim().split('\n').map(parse)) checkIdentity(event, file);
      }
      return [file, hash];
    });
    const evidenceSha256 = sha256(JSON.stringify([m.runId, m.model, a, digest, digests]));
    if (row.evidenceSha256 !== undefined && row.evidenceSha256 !== evidenceSha256) throw Error();
    return { ...row, evidenceSha256 };
  } catch {
    return fail('证据缺失、损坏或与本次任务不符');
  }
}
