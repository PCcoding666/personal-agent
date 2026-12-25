import {
  SCHEMA, appendGrades, attemptKey, effectiveGrades, readAttempts, readManifest, scoredAttempts, type GradeRow,
} from './store.ts';
import { checkRuleManifest, ruleIdForSuite, supported, verifyAttempt } from './verifier.ts';

// Replay only. Never connect to a device, resume a benchmark, or replace a human grade.
export function verifyRun(dir: string, write = false, expected?: { runId: string; cases: string[]; model?: string }) {
  const manifest = readManifest(dir);
  const suite = checkRuleManifest(manifest);
  const rule = ruleIdForSuite(suite.id);
  const rows = readAttempts(dir);
  const scored = scoredAttempts(rows);
  const { cases, repeat } = manifest.options;
  if (expected && (expected.runId !== manifest.runId || manifest.sessions.length !== 1 ||
      expected.model && expected.model !== manifest.model || repeat !== 1 || cases.length !== expected.cases.length ||
      expected.cases.some(id => !cases.includes(id)) || rows.some(a => !cases.includes(a.caseId) || a.repeat !== 0))) {
    throw Error('本次运行、模型或题号与计划不符');
  }
  const grades = effectiveGrades(dir, rows);
  const additions: GradeRow[] = [];
  const missing: string[] = [], unsupported = cases.filter(id => !supported(id, suite.id));
  const results: ReturnType<typeof verifyAttempt>[] = [];
  for (const id of cases) {
    const attempts = scored.get(id) ?? [];
    if (attempts.length !== repeat || attempts.some((a, i) => a.repeat !== i)) missing.push(id);
    if (!supported(id, suite.id)) continue;
    for (const a of attempts) {
      const result = verifyAttempt(dir, a, manifest, rows, suite);
      results.push(result);
      if (!write || result.verdict === 'unassessed' || !result.evidence.length || grades.has(attemptKey(id, a.attempt))) continue;
      const { verdict, ...grade } = result;
      additions.push({ ...grade, schema: SCHEMA, grader: { kind: 'rule', id: rule }, gradedAt: new Date().toISOString() });
    }
  }
  if (additions.length) appendGrades(dir, additions);
  const executed = cases.length > 0 && !missing.length && repeat > 0;
  const unsafeAttempts = rows.filter(a => a.submitted === true || a.submissionUncertain === true).map(a => attemptKey(a.caseId, a.attempt));
  const duplicate = rows.filter(a => !a.infra).length !== [...scored.values()].flat().length;
  const ok = executed && !unsafeAttempts.length && !duplicate && !unsupported.length && results.length > 0 && results.every(r => r.verdict === 'passed');
  return { runId: manifest.runId, rule, ok, executed, attempts: rows.length, infra: rows.filter(a => a.infra).length,
    missing, unsupported, unsafeAttempts, duplicate, results, written: additions.length, delivery: 'unassessed' };
}
