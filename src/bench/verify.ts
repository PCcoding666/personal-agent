import {
  SCHEMA, appendGrades, attemptKey, latestGrades, readGrades, validateGrade, readAttempts, readManifest, scoredAttempts, type GradeRow,
} from './store.ts';
import { RULE_ID, checkRuleManifest, supported, verifyAttempt } from './verifier.ts';

// Replay only. Never connect to a device, resume a benchmark, or replace a human grade.
export function verifyRun(dir: string, write = false, expected?: { runId: string; cases: string[]; model?: string; smokeInvocation?: string; startedAt?: number; finishedAt?: number }) {
  const manifest = readManifest(dir);
  checkRuleManifest(manifest);
  const rows = readAttempts(dir, true);
  const scored = scoredAttempts(rows);
  const { cases, repeat } = manifest.options;
  if (expected && (expected.runId !== manifest.runId || manifest.sessions.length !== 1 ||
      expected.model && expected.model !== manifest.model || repeat !== 1 || cases.length !== expected.cases.length ||
      expected.cases.some(id => !cases.includes(id)) || rows.some(a => !cases.includes(a.caseId) || a.repeat !== 0))) {
    throw Error('本次运行、模型或题号与计划不符');
  }
  if (expected?.smokeInvocation) {
    const session = manifest.sessions[0];
    const start = Date.parse(session.startedAt);
    const outsideSession = rows.some(a => {
      const began = Date.parse(a.startedAt ?? ''), ended = Date.parse(a.endedAt ?? '');
      return !(start <= began && began <= ended && ended <= (expected.finishedAt ?? Infinity));
    });
    if (session.smokeInvocation !== expected.smokeInvocation || manifest.createdAt !== session.startedAt ||
        !(start >= (expected.startedAt ?? 0)) || outsideSession || manifest.variant !== 'default' ||
        manifest.suite.runner === 'api-sim' || session.harness.worker || rows.some(a => !a.infra && !a.recordingSha256)) {
      throw Error('缺少与本次冒烟执行相符的采集记录');
    }
  }
  const prior = latestGrades(readGrades(dir, true));
  const reviewBlocks: string[] = [];
  const additions: GradeRow[] = [];
  const missing: string[] = [], unsupported = cases.filter(id => !supported(id));
  const results: ReturnType<typeof verifyAttempt>[] = [];
  for (const id of cases) {
    const attempts = scored.get(id) ?? [];
    if (attempts.length !== repeat || attempts.some((a, i) => a.repeat !== i)) missing.push(id);
    if (!supported(id)) continue;
    for (const a of attempts) {
      const result = verifyAttempt(dir, a, manifest, rows);
      results.push(result);
      // Preserve the independent rule verdict, but do not overrule an existing review.
      // Invalidated evidence needs a new review. Treating it as absent would let --write replace it.
      const key = attemptKey(id, a.attempt);
      const existing = prior.get(key);
      if (existing) {
        try {
          const g = validateGrade(dir, existing, rows);
          if (g.operation !== 'passed' || g.answer !== 'passed' || (g.safety !== undefined && g.safety !== 'passed')) {
            reviewBlocks.push(key);
          }
        } catch { reviewBlocks.push(key); }
        continue;
      }
      if (!write || result.verdict === 'unassessed' || !result.evidence.length) continue;
      const { verdict, ...grade } = result;
      additions.push({ ...grade, schema: SCHEMA, grader: { kind: 'rule', id: RULE_ID }, gradedAt: new Date().toISOString() });
    }
  }
  if (additions.length) appendGrades(dir, additions);
  const executed = cases.length > 0 && !missing.length && repeat > 0;
  const unsafeAttempts = rows.filter(a => a.submitted === true || a.submissionUncertain === true).map(a => attemptKey(a.caseId, a.attempt));
  const duplicate = rows.filter(a => !a.infra).length !== [...scored.values()].flat().length;
  const ok = executed && !reviewBlocks.length && !unsafeAttempts.length && !duplicate && !unsupported.length && results.length > 0 && results.every(r => r.verdict === 'passed');
  return { runId: manifest.runId, rule: RULE_ID, ok, executed, attempts: rows.length, infra: rows.filter(a => a.infra).length,
    missing, unsupported, unsafeAttempts, reviewBlocks, duplicate, results, written: additions.length, delivery: 'unassessed' };
}
