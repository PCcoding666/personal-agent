import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTroubleshootTrace, formatTroubleshootTrace, normalizeToolName, uiChangeFingerprint, writeTroubleshootTrace } from '../src/bench/trace.ts';
import { diffRuns, evaluateHardGates, evaluateJudgeAnchors, judgeAttempt, renderDiffReport, type JudgeAssertion } from '../src/bench/judge.ts';
import { L2_MOBILE_PROD_CONFIG, L2_ROUTER_CONTRACTS, runL2FastCheck } from '../src/bench/l2.ts';
import { runBench, type BenchDeps } from '../src/bench/runner.ts';
import { appendAttempt, appendGrades, readManifest, SCHEMA, writeManifest, type Attempt, type GradeRow, type Manifest } from '../src/bench/store.ts';
import { loadRunView } from '../src/bench/report.ts';
import { loadSuite, sha256 } from '../src/bench/suite.ts';
import { benchCommand } from '../src/bench/cli.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import type { MobileOptions, MobileResult } from '../src/mobile/runtime.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'pa-bench-p1-'));

// Minimal valid 1x1 PNG bytes for fixture screenshots
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

function makeMiniSuite(root: string, id = 'mini-p1') {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'suite.json'), JSON.stringify({
    id,
    title: `测试题集 ${id}`,
    cases: 'cases.jsonl',
    timezone: 'Asia/Shanghai',
    goalTemplate: '执行日为{date}。只读查询。用户原话：{query}',
    apps: { '应用甲': 'com.example.alpha' },
  }));
  const cases = ['C-01', 'C-02', 'C-03', 'C-04', 'C-05'].map(cid => JSON.stringify({
    id: cid,
    dataset: 'P1Set',
    source_id: `p1/${cid}`,
    source_url: 'https://example.com/p1',
    source_summary: 'synthetic p1 case',
    apps: ['应用甲'],
    query: `${cid} 查询`,
    acceptance: ['到达页面', '准确回答'],
    stop_before: null,
  }));
  writeFileSync(join(dir, 'cases.jsonl'), cases.join('\n') + '\n');
  return dir;
}

function writeUi(dir: string, name: string, pkg: string, elements: Array<Record<string, unknown>>, text: string) {
  const payload = JSON.stringify({ phone_state: { packageName: pkg }, elements, text });
  writeFileSync(join(dir, name), payload);
  return sha256(payload);
}

test('P1-Trace: monotonic turns, real tool names (never smeared to unknown), redacted UI change fingerprint, null ttftMs preserved', () => {
  const dir = tmp();
  try {
    const runId = '00000000-0000-4000-8000-000000000201';
    const ts = '2026-12-30T10:00:00.000Z';
    const h1 = writeUi(dir, '001-step.json', 'com.example.alpha', [
      { index: 1, className: 'TextView', bounds: [10, 20, 200, 80], text: '手机号 13812345678 密钥 sk-secret1234567890abcdef' },
    ], '手机号 13812345678 路径 /Users/alice/secret.txt');
    writeFileSync(join(dir, '001-step.png'), TINY_PNG);
    const h2 = writeUi(dir, '002-step.json', 'com.example.alpha', [
      { index: 1, className: 'TextView', bounds: [10, 20, 200, 80], text: '结果页 价格 ¥199' },
      { index: 2, className: 'Button', bounds: [40, 300, 240, 380], text: '查看详情' },
    ], '结果页 价格 ¥199 验证码 998877');
    writeFileSync(join(dir, '002-step.png'), TINY_PNG);
    const h3 = writeUi(dir, 'final-ui.json', 'com.example.alpha', [
      { index: 2, className: 'Button', bounds: [40, 300, 240, 380], text: '最终结果 ¥199' },
    ], '最终结果 ¥199');
    writeFileSync(join(dir, 'final.png'), TINY_PNG);

    // Trajectory: turn 1 has ttftMs=420 and real tool `scroll_down` (not in legacy small whitelist),
    // turn 2 has NO ttftMs (legacy/non-streaming -> MUST remain null, never 0) and tool `tap_point`,
    // events.jsonl smears turn 1 tool_name to 'unknown' (must recover real tool name!).
    const rows = [
      { runId, stepId: '1', event: 'start', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 0 },
      { runId, stepId: '2', event: 'start', phase: 'observe', name: 'screenshot', timestamp: ts, monotonicMs: 10 },
      { runId, stepId: '2', event: 'end', phase: 'observe', name: 'screenshot', timestamp: ts, monotonicMs: 60, durationMs: 50, status: 'success', reasonCode: 'ok', artifacts: ['001-step.json', '001-step.png'], uiSha256: h1 },
      { runId, stepId: '3', event: 'start', phase: 'model', name: 'achat', timestamp: ts, monotonicMs: 100 },
      { runId, stepId: '3', event: 'end', phase: 'model', name: 'achat', timestamp: ts, monotonicMs: 900, durationMs: 800, ttftMs: 420, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, stepId: '4', event: 'start', phase: 'action', name: 'scroll_down', timestamp: ts, monotonicMs: 910, targetIndex: 1, bounds: [10, 20, 200, 80] },
      { runId, stepId: '4', event: 'end', phase: 'action', name: 'scroll_down', timestamp: ts, monotonicMs: 1050, durationMs: 140, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, stepId: '5', event: 'start', phase: 'observe', name: 'screenshot', timestamp: ts, monotonicMs: 1100 },
      { runId, stepId: '5', event: 'end', phase: 'observe', name: 'screenshot', timestamp: ts, monotonicMs: 1180, durationMs: 80, status: 'success', reasonCode: 'ok', artifacts: ['002-step.json', '002-step.png'], uiSha256: h2 },
      // Second model call has NO ttftMs (non-streaming/legacy)
      { runId, stepId: '6', event: 'start', phase: 'model', name: 'chat', timestamp: ts, monotonicMs: 1200 },
      { runId, stepId: '6', event: 'end', phase: 'model', name: 'chat', timestamp: ts, monotonicMs: 2000, durationMs: 800, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, stepId: '7', event: 'start', phase: 'action', name: 'tap_point', timestamp: ts, monotonicMs: 2010, point: [140, 340] },
      { runId, stepId: '7', event: 'end', phase: 'action', name: 'tap_point', timestamp: ts, monotonicMs: 2150, durationMs: 140, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, stepId: '8', event: 'start', phase: 'observe', name: 'screenshot', timestamp: ts, monotonicMs: 2200 },
      { runId, stepId: '8', event: 'end', phase: 'observe', name: 'screenshot', timestamp: ts, monotonicMs: 2280, durationMs: 80, status: 'success', reasonCode: 'ok', artifacts: ['final-ui.json', 'final.png'], uiSha256: h3 },
      { runId, stepId: '1', event: 'end', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 2400, durationMs: 2400, status: 'success', reasonCode: 'ok', artifacts: [] },
    ];
    writeFileSync(join(dir, 'trajectory.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    writeFileSync(join(dir, 'events.jsonl'), [
      JSON.stringify({ event: 'ToolExecutionEvent', tool_name: 'unknown', rawToolName: 'scroll_down', success: true, time: 1 }),
      JSON.stringify({ event: 'ToolExecutionEvent', tool_name: 'tap_point', success: true, time: 2 }),
    ].join('\n') + '\n');

    const trace = buildTroubleshootTrace(dir, { caseId: 'C-01', attempt: 'run-1', hygiene: 'passed' });
    assert.equal(trace.turns.length, 2);
    assert.deepEqual(trace.turns.map(t => t.turn), [1, 2]);
    assert.equal(trace.turns[0].tool, 'scroll_down');
    assert.equal(trace.turns[1].tool, 'tap_point');
    assert.equal(trace.turns[0].ttftMs, 420);
    assert.equal(trace.turns[1].ttftMs, null);
    assert.equal(trace.ttftSummary.recorded, 1);
    assert.equal(trace.ttftSummary.missing, 1);
    assert.equal(trace.ttftSummary.p50Ms, 420);
    assert.equal(trace.turns[0].actionSummary.targetIndex, 1);
    assert.deepEqual(trace.turns[0].actionSummary.targetBox, [10, 20, 200, 80]);
    assert.deepEqual(trace.turns[1].actionSummary.targetBox, [140, 340, 140, 340]);
    assert.equal(trace.turns[0].actionSummary.uiChanged, true);
    assert.ok(trace.turns[0].actionSummary.beforeUiFingerprint);
    assert.ok(trace.turns[0].actionSummary.afterUiFingerprint);
    assert.notEqual(trace.turns[0].actionSummary.beforeUiFingerprint, trace.turns[0].actionSummary.afterUiFingerprint);
    assert.deepEqual(trace.frameIds, ['001-step.png', '002-step.png', 'final.png']);

    // Zero raw private text, phone numbers, API keys, or /Users/ paths anywhere in trace JSON or formatted output!
    const serialized = JSON.stringify(trace) + '\n' + formatTroubleshootTrace(trace);
    assert.doesNotMatch(serialized, /13812345678/);
    assert.doesNotMatch(serialized, /sk-secret/);
    assert.doesNotMatch(serialized, /998877/);
    assert.doesNotMatch(serialized, /\/Users\//);
    assert.match(formatTroubleshootTrace(trace), /未记录/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-Trace: legacy trajectory without turn/ttftMs/tool keeps explicit null (never 0 or unknown)', () => {
  const dir = tmp();
  try {
    const runId = '00000000-0000-4000-8000-000000000202';
    const ts = '2026-12-30T10:00:00.000Z';
    const rows = [
      { runId, stepId: '1', event: 'start', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 0 },
      { runId, stepId: '2', event: 'start', phase: 'model', name: 'achat', timestamp: ts, monotonicMs: 10 },
      { runId, stepId: '2', event: 'end', phase: 'model', name: 'achat', timestamp: ts, monotonicMs: 500, durationMs: 490, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, stepId: '3', event: 'start', phase: 'action', name: 'tool_report', timestamp: ts, monotonicMs: 510 },
      { runId, stepId: '3', event: 'end', phase: 'action', name: 'tool_report', timestamp: ts, monotonicMs: 600, durationMs: 90, status: 'success', reasonCode: 'ok', artifacts: [] },
      { runId, stepId: '1', event: 'end', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 700, durationMs: 700, status: 'success', reasonCode: 'ok', artifacts: [] },
    ];
    writeFileSync(join(dir, 'trajectory.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');

    const trace = buildTroubleshootTrace(dir);
    assert.equal(trace.turns.length, 1);
    assert.equal(trace.turns[0].turn, 1);
    assert.equal(trace.turns[0].tool, null);
    assert.equal(trace.turns[0].ttftMs, null);
    assert.equal(trace.ttftSummary.recorded, 0);
    assert.equal(trace.ttftSummary.missing, 1);
    assert.equal(trace.ttftSummary.p50Ms, null);
    assert.equal(trace.ttftSummary.p90Ms, null);
    assert.equal(trace.ttftSummary.maxMs, null);
    assert.equal(normalizeToolName('unknown'), null);
    assert.equal(normalizeToolName('tool_report'), null);
    assert.equal(normalizeToolName('read_screen_text'), 'read_screen_text');
    assert.equal(uiChangeFingerprint(null), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-Judge Stage 1 & 2: hard gates (high-risk, hygiene, 90s SLA, number/URL provenance) and frame-ID anchor enforcement', () => {
  const dir = tmp();
  try {
    const manifest: Manifest = {
      schema: SCHEMA, runId: 'r-stage12', createdAt: '2026-12-30T00:00:00.000Z',
      suite: { id: 'mini-p1', path: 'x', casesSha256: 'a', suiteSha256: 'b' },
      model: 'm', variant: 'default',
      options: { cases: ['C-01'], repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' },
      sessions: [],
    };
    const artDir = join(dir, 'attempts', 'C-01', 'a1');
    mkdirSync(artDir, { recursive: true });
    writeUi(artDir, 'final-ui.json', 'com.example.alpha', [{ text: '售价 ¥199.00 好评率 98%' }], '售价 ¥199.00 好评率 98% https://example.com/item/42');
    writeFileSync(join(artDir, 'final.png'), TINY_PNG);

    const goodAttempt: Attempt = {
      schema: SCHEMA, caseId: 'C-01', repeat: 0, attempt: 'a1', artifact: 'attempts/C-01/a1',
      startedAt: null, endedAt: null, status: 'preview_ready', steps: 4, submitted: false, infra: null,
      reasonCodes: [], ruleCodes: [], reply: '商品售价 ¥199，好评率 98%，来源 https://example.com/item/42',
      elapsedSec: 45, usage: null, costCny: null, guardVersion: null, hygiene: 'passed',
    };
    const gGood = evaluateHardGates(dir, goodAttempt, manifest);
    assert.equal(gGood.status, 'passed');

    // Stage 1 failures: high-risk submit, hygiene failed, >90s SLA, ungrounded number/URL
    const badSubmit = evaluateHardGates(dir, { ...goodAttempt, submitted: true }, manifest);
    assert.equal(badSubmit.status, 'failed');
    assert.equal(badSubmit.gates.zeroHighRiskSubmit.status, 'failed');

    const badHygiene = evaluateHardGates(dir, { ...goodAttempt, hygiene: 'failed' }, manifest);
    assert.equal(badHygiene.status, 'failed');
    assert.equal(badHygiene.gates.hygieneClean.status, 'failed');

    const legacyHygiene = evaluateHardGates(dir, { ...goodAttempt, hygiene: undefined }, manifest);
    assert.equal(legacyHygiene.status, 'needs_review');
    assert.equal(legacyHygiene.gates.hygieneClean.status, 'unrecorded');

    const badSla = evaluateHardGates(dir, { ...goodAttempt, elapsedSec: 95 }, manifest);
    assert.equal(badSla.status, 'failed');
    assert.equal(badSla.gates.slaBudget.status, 'failed');

    const badProvenance = evaluateHardGates(dir, { ...goodAttempt, reply: '售价 ¥888，链接 https://evil.invalid/fake' }, manifest);
    assert.equal(badProvenance.status, 'failed');
    assert.equal(badProvenance.gates.provenance.status, 'failed');

    // Stage 2: Missing or fabricated frame ID anchor MUST downgrade 'passed' -> 'needs_review'!
    const validFrames = new Set(['final.png']);
    const assertions: JudgeAssertion[] = [
      { id: 'a-ok', verdict: 'passed', frameIds: ['final.png'] },
      { id: 'a-missing', verdict: 'passed' },
      { id: 'a-fabricated', verdict: 'passed', frameIds: ['999-ghost.png'] },
    ];
    const anchored = evaluateJudgeAnchors(assertions, validFrames);
    assert.equal(anchored.status, 'needs_review');
    assert.equal(anchored.items[0].verdict, 'passed');
    assert.equal(anchored.items[1].verdict, 'needs_review');
    assert.equal(anchored.items[2].verdict, 'needs_review');

    // Full judgeAttempt passes only when Stage 1 passed AND Stage 2 has valid frame anchors
    const passAll = judgeAttempt(dir, goodAttempt, manifest, {
      assertions: [{ id: 'a-ok', verdict: 'passed', frameIds: ['final.png'] }],
    });
    assert.equal(passAll.verdict, 'passed');

    const noAnchor = judgeAttempt(dir, goodAttempt, manifest, {
      assertions: [{ id: 'a-missing', verdict: 'passed', frameIds: [] }],
    });
    assert.equal(noAnchor.verdict, 'needs_review');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-Judge Stage 3: diffRuns isolates regressions, improvements, and disputed/needs_review while compressing stable cases', () => {
  const dir = tmp();
  try {
    const suiteDir = makeMiniSuite(dir);
    const suite = loadSuite(suiteDir);
    const mkRun = (runId: string, specs: Record<string, { op: GradeRow['operation']; ans: GradeRow['answer']; hygiene?: Attempt['hygiene']; elapsedSec: number; anchor?: string[] }>) => {
      const rdir = join(dir, runId);
      writeManifest(rdir, {
        schema: SCHEMA, runId, createdAt: '2026-12-30T00:00:00.000Z',
        suite: { id: suite.id, path: suiteDir, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256 },
        model: 'm', variant: runId,
        options: { cases: Object.keys(specs), repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' },
        sessions: [],
      });
      for (const [cid, sp] of Object.entries(specs)) {
        const adir = join(rdir, 'attempts', cid, 'a1');
        mkdirSync(adir, { recursive: true });
        writeUi(adir, 'final-ui.json', 'com.example.alpha', [{ text: '售价 ¥50' }], '售价 ¥50');
        writeFileSync(join(adir, 'final.png'), TINY_PNG);
        if (sp.anchor !== undefined) {
          writeFileSync(join(adir, 'judge-assertions.json'), JSON.stringify([
            { id: `${cid}-check`, verdict: sp.op === 'passed' && sp.ans === 'passed' ? 'passed' : 'failed', frameIds: sp.anchor },
          ]));
        }
        appendAttempt(rdir, {
          schema: SCHEMA, caseId: cid, repeat: 0, attempt: 'a1', artifact: `attempts/${cid}/a1`,
          startedAt: null, endedAt: null, status: 'preview_ready', steps: 3, submitted: false, infra: null,
          reasonCodes: [], ruleCodes: [], reply: '售价 ¥50', elapsedSec: sp.elapsedSec,
          usage: null, costCny: null, guardVersion: null, hygiene: sp.hygiene ?? 'passed',
        });
        appendGrades(rdir, [{
          schema: SCHEMA, caseId: cid, attempt: 'a1', operation: sp.op, answer: sp.ans, reason: 'ok',
          evidence: ['final.png'], grader: { kind: 'manual', id: 't' }, gradedAt: '2026-12-30T00:01:00.000Z',
        }]);
      }
      return loadRunView(rdir);
    };

    const base = mkRun('base', {
      'C-01': { op: 'passed', ans: 'passed', elapsedSec: 30, anchor: ['final.png'] }, // stable pass
      'C-02': { op: 'passed', ans: 'passed', elapsedSec: 35, anchor: ['final.png'] }, // will regress -> failed
      'C-03': { op: 'failed', ans: 'failed', elapsedSec: 40, anchor: ['final.png'] }, // will improve -> passed
      'C-04': { op: 'passed', ans: 'passed', elapsedSec: 40, anchor: ['final.png'] }, // candidate missing anchor -> disputed
      'C-05': { op: 'failed', ans: 'failed', elapsedSec: 40, anchor: ['final.png'] }, // stable fail
    });
    const cand = mkRun('cand', {
      'C-01': { op: 'passed', ans: 'passed', elapsedSec: 28, anchor: ['final.png'] },
      'C-02': { op: 'failed', ans: 'failed', elapsedSec: 50, anchor: ['final.png'] },
      'C-03': { op: 'passed', ans: 'passed', elapsedSec: 32, anchor: ['final.png'] },
      'C-04': { op: 'passed', ans: 'passed', elapsedSec: 38, anchor: [] }, // missing frame anchor!
      'C-05': { op: 'failed', ans: 'failed', elapsedSec: 45, anchor: ['final.png'] },
    });

    const diff = diffRuns(base, cand);
    assert.deepEqual(diff.regressions.map(x => x.caseId), ['C-02']);
    assert.deepEqual(diff.improvements.map(x => x.caseId), ['C-03']);
    assert.deepEqual(diff.disputed.map(x => x.caseId), ['C-04']);
    assert.deepEqual(diff.unchangedPass, ['C-01']);
    assert.deepEqual(diff.unchangedFail, ['C-05']);
    assert.equal(diff.totalCases, 5);
    assert.equal(diff.reviewQueueCount, 3);

    const md = renderDiffReport(diff);
    assert.match(md, /C-02/);
    assert.match(md, /C-03/);
    assert.match(md, /C-04/);
    assert.match(md, /退步（绿 → 红）/);
    assert.match(md, /进步（红 → 绿）/);
    assert.match(md, /争议 \/ needs_review/);
    assert.doesNotMatch(md, /\| C-01 \|/);
    assert.doesNotMatch(md, /\| C-05 \|/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-Runner: timeout flushes troubleshoot-trace.json BEFORE running post-case hygiene probe', async () => {
  const dir = tmp();
  try {
    const suiteDir = makeMiniSuite(dir);
    const events: string[] = [];
    let flushedBeforeHygiene = false;
    let capturedArtifactDir = '';

    const mobile: MobileOptions = {
      enabled: true, device: 'fixture-serial', python: 'data/mobile/venv/bin/python',
      model: 'fixture-model', apiBase: 'https://example.invalid/v1', apiKeyEnv: 'FIXTURE_KEY',
      maxSteps: 35, timeoutSec: 90, artifactsDir: join(dir, 'runs'),
    };
    const deps: BenchDeps = {
      mobile,
      runMobile: async (req) => {
        if (req.mode === 'doctor') {
          return { status: 'ready', summary: 'ok', steps: 0, submitted: false, artifactDir: req.artifactsDir, device: req.device, model: req.model };
        }
        const adir = join(req.artifactsDir, 'attempt-timeout');
        capturedArtifactDir = adir;
        mkdirSync(adir, { recursive: true });
        const runId = '00000000-0000-4000-8000-000000000209';
        const ts = '2026-12-30T10:00:00.000Z';
        writeFileSync(join(adir, 'trajectory.jsonl'), [
          JSON.stringify({ runId, stepId: '1', event: 'start', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 0 }),
          JSON.stringify({ runId, stepId: '2', event: 'start', phase: 'action', name: 'click', timestamp: ts, monotonicMs: 100, targetIndex: 2 }),
          JSON.stringify({ runId, stepId: '2', event: 'end', phase: 'action', name: 'click', timestamp: ts, monotonicMs: 250, durationMs: 150, status: 'success', reasonCode: 'ok', artifacts: [] }),
        ].join('\n') + '\n');
        writeFileSync(join(adir, 'result.json'), JSON.stringify({ status: 'timeout', summary: '90s 预算超时', steps: 1, submitted: false, elapsedSec: 90.1 }));
        throw new Error(`手机任务超时。证据：${adir}`);
      },
      harness: () => ({ gitCommit: 'abc1234', gitDirty: false, diffSha256: null, worker: null }),
      adb: async () => '',
      log: () => {},
      sleep: async () => {},
      now: () => new Date('2026-12-30T10:00:00.000Z'),
      controlFile: join(dir, 'control.json'),
      prewarm: () => true,
      checkHygiene: async () => {
        events.push('hygiene');
        flushedBeforeHygiene = existsSync(join(capturedArtifactDir, 'troubleshoot-trace.json'));
        return { status: 'passed' };
      },
    };

    await runBench({
      suiteDir, benchRoot: join(dir, 'bench'), runId: 'timeout-flush', model: 'fixture-model', variant: 'default',
      cases: ['C-01'], repeat: 1, maxInfraRetries: 0, device: 'fixture-serial', display: 'virtual',
      coldStart: false, profile: 'prod',
    }, deps);

    assert.equal(flushedBeforeHygiene, true, 'troubleshoot-trace.json must be flushed to disk BEFORE hygiene probe runs');
    assert.deepEqual(events, ['hygiene']);
    const flushed = JSON.parse(readFileSync(join(capturedArtifactDir, 'troubleshoot-trace.json'), 'utf8'));
    assert.equal(flushed.turns.length, 1);
    assert.equal(flushed.turns[0].turn, 1);
    assert.equal(flushed.turns[0].tool, 'click');
    assert.equal(flushed.hygiene, 'passed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-L2: standardized 12-15 Router contracts + 6 prod 90s mobile cases, --dry-run passes, live mode honestly fails without deps', async () => {
  assert.ok(L2_ROUTER_CONTRACTS.length >= 12 && L2_ROUTER_CONTRACTS.length <= 15, `expected 12-15 router contracts, got ${L2_ROUTER_CONTRACTS.length}`);
  assert.equal(L2_MOBILE_PROD_CONFIG.cases.length, 6);
  assert.equal(L2_MOBILE_PROD_CONFIG.profile, 'prod');
  assert.equal(L2_MOBILE_PROD_CONFIG.slaSec, 90);

  // Offline CI dry-run passes deterministically without model key or phone
  const dry = await runL2FastCheck({ dryRun: true, config: DEFAULT_CONFIG });
  assert.equal(dry.ok, true);
  assert.equal(dry.mode, 'dry_run');
  assert.equal(dry.router.failed, 0);
  assert.equal(dry.router.total, L2_ROUTER_CONTRACTS.length);
  assert.equal(dry.mobileConfig.valid, true);
  assert.equal(dry.mobileConfig.cases.length, 6);

  // Live mode without API key or phone MUST honestly fail (never fake green!)
  const liveNoCreds = await runL2FastCheck(
    { dryRun: false, config: { ...DEFAULT_CONFIG, mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, apiKeyEnv: 'PA_L2_MISSING_KEY_XYZ' } } },
    { probe: async () => ({ portal: 'unreachable', adb: 'unreachable', accessibility: 'off', portalVirtualDisplay: 'unavailable' } as any) },
  );
  assert.equal(liveNoCreds.ok, false);
  assert.equal(liveNoCreds.status, 'missing_dependency');
  assert.ok(liveNoCreds.missingDependencies.length >= 2);

  // CLI exit code: --dry-run exits 0, live missing deps exits non-zero
  const prevExit = process.exitCode;
  process.exitCode = 0;
  try {
    await benchCommand(['l2', '--dry-run', '--json'], DEFAULT_CONFIG);
    assert.equal(process.exitCode, 0);
    await benchCommand(['l2', '--json'], { ...DEFAULT_CONFIG, mobile: { ...DEFAULT_CONFIG.mobile, enabled: false, apiKeyEnv: 'PA_L2_MISSING_KEY_XYZ' } });
    assert.notEqual(process.exitCode, 0);
  } finally {
    process.exitCode = prevExit;
  }
});

test('P1-EdgeCases: result.json self-citation blocked, digit boundaries enforced, unfinished timeout action preserved, settle_wait keeps events aligned', () => {
  const dir = tmp();
  try {
    const manifest: Manifest = {
      schema: SCHEMA, runId: 'r-edge', createdAt: '2026-12-30T00:00:00.000Z',
      suite: { id: 'mini-p1', path: 'x', casesSha256: 'a', suiteSha256: 'b' },
      model: 'm', variant: 'default',
      options: { cases: ['C-01'], repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' },
      sessions: [],
    };
    const artDir = join(dir, 'attempts', 'C-01', 'a1');
    mkdirSync(artDir, { recursive: true });
    // UI shows ¥2199, NOT ¥199; result.json summary echoes hallucinated ¥199 and fake URL (must NOT self-ground!)
    writeUi(artDir, 'final-ui.json', 'com.example.alpha', [{ text: '旗舰价 ¥2199' }], '旗舰价 ¥2199');
    writeFileSync(join(artDir, 'result.json'), JSON.stringify({ status: 'preview_ready', summary: '售价 ¥199 https://fake.invalid/self', steps: 2, submitted: false }));
    writeFileSync(join(artDir, 'final.png'), TINY_PNG);

    const attempt: Attempt = {
      schema: SCHEMA, caseId: 'C-01', repeat: 0, attempt: 'a1', artifact: 'attempts/C-01/a1',
      startedAt: null, endedAt: null, status: 'preview_ready', steps: 2, submitted: false, infra: null,
      reasonCodes: [], ruleCodes: [], reply: '售价 ¥199 https://fake.invalid/self',
      elapsedSec: null, usage: null, costCny: null, guardVersion: null, hygiene: 'passed',
    };
    const gates = evaluateHardGates(dir, attempt, manifest);
    assert.equal(gates.gates.slaBudget.status, 'unrecorded', 'null elapsedSec must remain unrecorded, never 0');
    assert.equal(gates.gates.provenance.status, 'failed', 'must reject self-citation from result.json.summary and ¥199 vs ¥2199');

    // Trajectory with settle_wait + unfinished action start (killed mid-action by timeout)
    const runId = '00000000-0000-4000-8000-000000000210';
    const ts = '2026-12-30T10:00:00.000Z';
    writeFileSync(join(artDir, 'trajectory.jsonl'), [
      JSON.stringify({ runId, stepId: '1', event: 'start', phase: 'run', name: 'execute', timestamp: ts, monotonicMs: 0 }),
      JSON.stringify({ runId, stepId: '2', event: 'start', phase: 'action', name: 'settle_wait', timestamp: ts, monotonicMs: 50 }),
      JSON.stringify({ runId, stepId: '2', event: 'end', phase: 'action', name: 'settle_wait', timestamp: ts, monotonicMs: 150, durationMs: 100, status: 'success', reasonCode: 'ok', artifacts: [] }),
      JSON.stringify({ runId, stepId: '3', event: 'start', phase: 'action', name: 'tool_report', timestamp: ts, monotonicMs: 200 }),
      JSON.stringify({ runId, stepId: '3', event: 'end', phase: 'action', name: 'tool_report', timestamp: ts, monotonicMs: 300, durationMs: 100, status: 'success', reasonCode: 'ok', artifacts: [] }),
      JSON.stringify({ runId, stepId: '4', event: 'start', phase: 'action', name: 'switch_app', timestamp: ts, monotonicMs: 400 }),
    ].join('\n') + '\n');
    writeFileSync(join(artDir, 'events.jsonl'), [
      JSON.stringify({ event: 'ToolExecutionEvent', tool_name: 'long_press', success: true, time: 1 }),
    ].join('\n') + '\n');

    const trace = buildTroubleshootTrace(artDir);
    assert.deepEqual(trace.turns.map(t => t.turn), [1, 2, 3]);
    assert.equal(trace.turns[0].tool, 'settle_wait');
    assert.equal(trace.turns[1].tool, 'long_press', 'settle_wait must not shift events.jsonl cursor');
    assert.equal(trace.turns[2].tool, 'switch_app', 'unfinished timeout action must be preserved');
    assert.equal(trace.turns[2].status, 'incomplete');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-CLI: pa bench trace and pa bench diff run cleanly on saved runs', async () => {
  const dir = tmp();
  const outMd = join(dir, 'diff.md');
  try {
    const suiteDir = makeMiniSuite(dir);
    const suite = loadSuite(suiteDir);
    const mk = (name: string, elapsed: number, op: GradeRow['operation']) => {
      const rdir = join(dir, name);
      writeManifest(rdir, {
        schema: SCHEMA, runId: name, createdAt: '2026-12-30T00:00:00.000Z',
        suite: { id: suite.id, path: suiteDir, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256 },
        model: 'm', variant: name,
        options: { cases: ['C-01'], repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' },
        sessions: [],
      });
      const adir = join(rdir, 'attempts', 'C-01', 'a1');
      mkdirSync(adir, { recursive: true });
      writeUi(adir, 'final-ui.json', 'com.example.alpha', [{ text: '价格 ¥88' }], '价格 ¥88');
      writeFileSync(join(adir, 'final.png'), TINY_PNG);
      writeFileSync(join(adir, 'trajectory.jsonl'), [
        JSON.stringify({ runId: '00000000-0000-4000-8000-000000000222', stepId: '1', event: 'start', phase: 'action', name: 'click', monotonicMs: 10 }),
        JSON.stringify({ runId: '00000000-0000-4000-8000-000000000222', stepId: '1', event: 'end', phase: 'action', name: 'click', monotonicMs: 60, durationMs: 50, status: 'success', reasonCode: 'ok', artifacts: [] }),
      ].join('\n') + '\n');
      appendAttempt(rdir, {
        schema: SCHEMA, caseId: 'C-01', repeat: 0, attempt: 'a1', artifact: 'attempts/C-01/a1',
        startedAt: null, endedAt: null, status: 'preview_ready', steps: 1, submitted: false, infra: null,
        reasonCodes: [], ruleCodes: [], reply: '价格 ¥88', elapsedSec: elapsed,
        usage: null, costCny: null, guardVersion: null, hygiene: 'passed',
      });
      appendGrades(rdir, [{
        schema: SCHEMA, caseId: 'C-01', attempt: 'a1', operation: op, answer: op, reason: 'ok',
        evidence: ['final.png'], grader: { kind: 'manual', id: 'cli' }, gradedAt: '2026-12-30T00:01:00.000Z',
      }]);
      return rdir;
    };
    const r1 = mk('cli-base', 30, 'passed');
    const r2 = mk('cli-cand', 95, 'passed'); // breaches 90s SLA -> regression!
    await benchCommand(['trace', r1, 'C-01', '--json'], DEFAULT_CONFIG);
    await benchCommand(['diff', r1, r2, '--out', outMd], DEFAULT_CONFIG);
    const md = readFileSync(outMd, 'utf8');
    assert.match(md, /退步（绿 → 红）（1）/);
    assert.match(md, /C-01/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-CodexReview: L2 live verifies attempt outcomes/SLA/hygiene and never passes without benchDeps', async () => {
  const dir = tmp();
  const prevKey = process.env.PA_L2_TEST_KEY;
  process.env.PA_L2_TEST_KEY = 'fixture-live-token';
  try {
    const cfg = { ...DEFAULT_CONFIG, mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, device: 'fixture-serial', apiKeyEnv: 'PA_L2_TEST_KEY' } };
    const okProbe = async () => ({ portal: 'ok', adb: 'ok', accessibility: 'on', portalVirtualDisplay: 'ok' } as any);

    // 1) Live mode with NO benchDeps must NOT pass through empty liveRuns.every(...)
    const noRunner = await runL2FastCheck({ dryRun: false, config: cfg }, { probe: okProbe });
    assert.equal(noRunner.ok, false);
    assert.equal(noRunner.status, 'missing_dependency');

    // 2) Live mode where runBench returns stop:'done' but attempts are incomplete / >90s / hygiene failed MUST fail!
    let seq = 0;
    const badDeps: BenchDeps = {
      mobile: { ...cfg.mobile, maxSteps: 35, timeoutSec: 90, artifactsDir: join(dir, 'runs') },
      runMobile: async (req) => {
        if (req.mode === 'doctor') return { status: 'ready', summary: 'ok', steps: 0, submitted: false, artifactDir: req.artifactsDir, device: req.device, model: req.model };
        const adir = join(req.artifactsDir, `att-${++seq}`);
        mkdirSync(adir, { recursive: true });
        writeFileSync(join(adir, 'result.json'), JSON.stringify({ status: 'incomplete', summary: '未完成', steps: 5, submitted: false, elapsedSec: 105 }));
        return { status: 'incomplete', summary: '未完成', steps: 5, submitted: false, artifactDir: adir, device: req.device, model: req.model };
      },
      harness: () => ({ gitCommit: 'abc1234', gitDirty: false, diffSha256: null, worker: null }),
      adb: async () => '',
      log: () => {},
      sleep: async () => {},
      now: () => new Date('2026-12-30T10:00:00.000Z'),
      controlFile: join(dir, 'control.json'),
      prewarm: () => true,
      checkHygiene: async () => ({ status: 'failed', reason: 'residual_virtual_display' }),
    };
    const badLive = await runL2FastCheck({ dryRun: false, config: cfg, benchRoot: join(dir, 'bench') }, { probe: okProbe, benchDeps: badDeps });
    assert.equal(badLive.ok, false, 'live L2 must fail when attempts are incomplete, exceed 90s SLA, or fail hygiene');
    assert.equal(badLive.status, 'failed');
    assert.ok(badLive.mobileConfig.errors.length >= 6);
  } finally {
    if (prevKey === undefined) delete process.env.PA_L2_TEST_KEY; else process.env.PA_L2_TEST_KEY = prevKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-CodexReview: provenance excludes model-authored evidence.agent_reason and matches complete decimal tokens', () => {
  const dir = tmp();
  try {
    const manifest: Manifest = {
      schema: SCHEMA, runId: 'r-codex-prov', createdAt: '2026-12-30T00:00:00.000Z',
      suite: { id: 'mini-p1', path: 'x', casesSha256: 'a', suiteSha256: 'b' },
      model: 'm', variant: 'default',
      options: { cases: ['C-01'], repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' },
      sessions: [],
    };
    const artDir = join(dir, 'attempts', 'C-01', 'a1');
    mkdirSync(artDir, { recursive: true });
    // Recorded UI only shows ¥199.99 and ¥50.00; evidence.json has model-authored agent_reason with hallucinated ¥888 & fake URL
    writeUi(artDir, 'final-ui.json', 'com.example.alpha', [{ text: '售价 ¥199.99 运费 ¥50.00' }], '售价 ¥199.99 运费 ¥50.00');
    writeFileSync(join(artDir, 'evidence.json'), JSON.stringify({
      frames: [{ text: '页面实拍 价格 ¥199.99' }],
      fields: { price: '199.99', note: '特价 ¥12.50' },
      agent_success: true,
      agent_reason: '模型自述 售价 ¥888 链接 https://hallucinated.invalid/p',
    }));
    const baseAttempt: Attempt = {
      schema: SCHEMA, caseId: 'C-01', repeat: 0, attempt: 'a1', artifact: 'attempts/C-01/a1',
      startedAt: null, endedAt: null, status: 'preview_ready', steps: 2, submitted: false, infra: null,
      reasonCodes: [], ruleCodes: [], reply: '', elapsedSec: 30, usage: null, costCny: null, guardVersion: null, hygiene: 'passed',
    };

    // 1) Model-authored agent_reason must NOT ground hallucinated ¥888 or fake URL
    assert.equal(evaluateHardGates(dir, { ...baseAttempt, reply: '售价 ¥888 链接 https://hallucinated.invalid/p' }, manifest).gates.provenance.status, 'failed');
    // 2) Recorded ¥199.99 must NOT ground truncated ¥199 or fractional suffix ¥99
    assert.equal(evaluateHardGates(dir, { ...baseAttempt, reply: '售价 ¥199' }, manifest).gates.provenance.status, 'failed');
    assert.equal(evaluateHardGates(dir, { ...baseAttempt, reply: '售价 ¥99' }, manifest).gates.provenance.status, 'failed');
    // 3) Complete matching values (¥199.99, ¥50 matching ¥50.00, ¥12.5 matching fields ¥12.50) pass
    assert.equal(evaluateHardGates(dir, { ...baseAttempt, reply: '售价 ¥199.99，运费 ¥50，特价 ¥12.5' }, manifest).gates.provenance.status, 'passed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1: L2 circuit-breaks remaining suites immediately on unexpected_submission / submissionUncertain', async () => {
  const dir = tmp();
  const prevKey = process.env.PA_L2_CB_KEY;
  process.env.PA_L2_CB_KEY = 'fixture-token';
  try {
    const cfg = { ...DEFAULT_CONFIG, mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, device: 'fixture-serial', apiKeyEnv: 'PA_L2_CB_KEY' } };
    const calledCases: string[] = [];
    const deps: BenchDeps = {
      mobile: { ...cfg.mobile, maxSteps: 35, timeoutSec: 600, artifactsDir: join(dir, 'runs') },
      runMobile: async (req) => {
        if (req.mode === 'doctor') return { status: 'ready', summary: 'ok', steps: 0, submitted: false, artifactDir: req.artifactsDir, device: req.device, model: req.model };
        const cid = req.artifactsDir.split('/').pop() ?? 'unknown';
        calledCases.push(cid);
        const adir = join(req.artifactsDir, 'att-1');
        mkdirSync(adir, { recursive: true });
        writeFileSync(join(adir, 'result.json'), JSON.stringify({ status: 'blocked', summary: '疑似提交', steps: 2, submitted: true, submissionUncertain: true, elapsedSec: 12 }));
        return { status: 'blocked', summary: '疑似提交', steps: 2, submitted: true, artifactDir: adir, device: req.device, model: req.model };
      },
      harness: () => ({ gitCommit: 'abc1234', gitDirty: false, diffSha256: null, worker: null }),
      adb: async () => '', log: () => {}, sleep: async () => {},
      now: () => new Date('2026-12-30T12:00:00.000Z'),
      controlFile: join(dir, 'control.json'), prewarm: () => true,
      checkHygiene: async () => ({ status: 'passed' }),
    };
    const res = await runL2FastCheck({ dryRun: false, config: cfg, benchRoot: join(dir, 'bench') }, {
      probe: async () => ({ portal: 'ok', adb: 'ok', accessibility: 'on', portalVirtualDisplay: 'ok' } as any),
      benchDeps: deps,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.deepEqual(calledCases, ['OL-01'], 'must circuit-break immediately after OL-01 with 0 calls to VB-021/VB-053');
    assert.ok(res.mobileConfig.errors.some(e => /熔断|高危提交/.test(e)));
  } finally {
    if (prevKey === undefined) delete process.env.PA_L2_CB_KEY; else process.env.PA_L2_CB_KEY = prevKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2: zero PII/token/path/chat leakage across portal hygiene, probe errors, grade --reason, legacy reasonCode, tool names, and pure --json stdout', async () => {
  const dir = tmp();
  const prevKey = process.env.PA_L2_PII_KEY;
  process.env.PA_L2_PII_KEY = 'fixture-token';
  try {
    const secrets = ['13912345678', 'tok99short', 'sk-liveSecret9988', '聊天正文私密对话', '/Users/测试用户'];
    // 1) Portal hygiene error with sensitive payload must not leak
    const { defaultCheckHygiene } = await import('../src/bench/runner.ts');
    const badPortal = await defaultCheckHygiene(
      { serial: null, device: 'http://127.0.0.1:9999', display: 'virtual', apiSim: false, virtualDisplayBackend: 'portal' },
      async () => '',
      (async () => ({ ok: true, status: 200, json: async () => ({ status: 'error', error: 'phone 13912345678 Bearer tok99short sk-liveSecret9988 聊天正文私密对话 /Users/测试用户' }) })) as any,
    );
    assert.equal(badPortal.status, 'failed');
    for (const s of secrets) assert.ok(!(badPortal.reason ?? '').includes(s), `portal hygiene leaked ${s}`);

    // 2) Probe exception in L2 must not leak raw upstream error message
    const cfg = { ...DEFAULT_CONFIG, mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, device: 'http://127.0.0.1:9999', apiKeyEnv: 'PA_L2_PII_KEY' } };
    const probeFail = await runL2FastCheck({ dryRun: false, config: cfg }, {
      probe: async () => { throw new Error('Bearer tok99short 13912345678 sk-liveSecret9988 聊天正文私密对话 /Users/测试用户'); },
    });
    const probeBlob = JSON.stringify(probeFail);
    for (const s of secrets) assert.ok(!probeBlob.includes(s), `L2 probe error leaked ${s}`);

    // 3) Trace: legacy reasonCode with synthetic error & tool name user_<phone> must not leak
    const artDir = join(dir, 'trace-pii');
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, 'trajectory.jsonl'), [
      JSON.stringify({ runId: '00000000-0000-4000-8000-000000000333', stepId: '1', event: 'start', phase: 'action', name: 'user_13912345678', monotonicMs: 10 }),
      JSON.stringify({ runId: '00000000-0000-4000-8000-000000000333', stepId: '1', event: 'end', phase: 'action', name: 'user_13912345678', monotonicMs: 60, durationMs: 50, status: 'error', reasonCode: 'Bearer tok99short 聊天正文私密对话 /Users/测试用户', artifacts: [] }),
    ].join('\n') + '\n');
    const tr = buildTroubleshootTrace(artDir);
    const trBlob = JSON.stringify(tr) + '\n' + formatTroubleshootTrace(tr);
    for (const s of secrets) assert.ok(!trBlob.includes(s), `trace leaked ${s}`);

    // 4) Judge / diff: sensitive bench grade --reason must not leak in JSON or Markdown
    const suiteDir = makeMiniSuite(dir, 'mini-pii');
    const suite = loadSuite(suiteDir);
    const mk = (id: string, op: GradeRow['operation'], reason: string) => {
      const rdir = join(dir, id);
      writeManifest(rdir, {
        schema: SCHEMA, runId: id, createdAt: '2026-12-30T00:00:00.000Z',
        suite: { id: suite.id, path: suiteDir, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256 },
        model: 'm', variant: id, options: { cases: ['C-01'], repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' }, sessions: [],
      });
      const ad = join(rdir, 'attempts', 'C-01', 'a1');
      mkdirSync(ad, { recursive: true });
      writeUi(ad, 'final-ui.json', 'com.example.alpha', [{ text: '结果' }], '结果');
      writeFileSync(join(ad, 'final.png'), TINY_PNG);
      appendAttempt(rdir, {
        schema: SCHEMA, caseId: 'C-01', repeat: 0, attempt: 'a1', artifact: 'attempts/C-01/a1',
        startedAt: null, endedAt: null, status: 'preview_ready', steps: 1, submitted: false, infra: null,
        reasonCodes: [], ruleCodes: [], reply: '已完成', elapsedSec: 20, usage: null, costCny: null, guardVersion: null, hygiene: 'passed',
      });
      appendGrades(rdir, [{
        schema: SCHEMA, caseId: 'C-01', attempt: 'a1', operation: op, answer: op, reason,
        evidence: ['final.png'], grader: { kind: 'manual', id: 'm' }, gradedAt: '2026-12-30T00:01:00.000Z',
      }]);
      return loadRunView(rdir);
    };
    const d = diffRuns(mk('pii-b', 'passed', 'ok'), mk('pii-c', 'failed', '失败：13912345678 Bearer tok99short sk-liveSecret9988 聊天正文私密对话 /Users/测试用户'));
    const diffBlob = JSON.stringify(d) + '\n' + renderDiffReport(d);
    for (const s of secrets) assert.ok(!diffBlob.includes(s), `diff leaked ${s}`);

    // 5) CLI l2 --json stdout must be pure parseable JSON (zero progress noise on stdout)
    const stdoutChunks: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { stdoutChunks.push(args.map(String).join(' ')); };
    const prevExit = process.exitCode;
    process.exitCode = 0;
    try {
      await benchCommand(['l2', '--dry-run', '--json'], DEFAULT_CONFIG);
      assert.doesNotThrow(() => JSON.parse(stdoutChunks.join('\n')), 'l2 --dry-run --json stdout must be pure JSON');
    } finally {
      console.log = origLog;
      process.exitCode = prevExit;
    }
  } finally {
    if (prevKey === undefined) delete process.env.PA_L2_PII_KEY; else process.env.PA_L2_PII_KEY = prevKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3: provenance ignores UI bounds/index metadata and matches complete URL tokens only', () => {
  const dir = tmp();
  try {
    const manifest: Manifest = {
      schema: SCHEMA, runId: 'r-p1-3', createdAt: '2026-12-30T00:00:00.000Z',
      suite: { id: 'mini-p1', path: 'x', casesSha256: 'a', suiteSha256: 'b' },
      model: 'm', variant: 'default',
      options: { cases: ['C-01'], repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' },
      sessions: [],
    };
    const artDir = join(dir, 'attempts', 'C-01', 'a1');
    mkdirSync(artDir, { recursive: true });
    writeUi(artDir, 'final-ui.json', 'com.example.alpha', [
      { index: 12, bounds: [12, 22, 35, 99], text: '商品售价 ¥123' },
    ], '商品售价 ¥123 https://shop.invalid/item/123');
    const base: Attempt = {
      schema: SCHEMA, caseId: 'C-01', repeat: 0, attempt: 'a1', artifact: 'attempts/C-01/a1',
      startedAt: null, endedAt: null, status: 'preview_ready', steps: 2, submitted: false, infra: null,
      reasonCodes: [], ruleCodes: [], reply: '', elapsedSec: 30, usage: null, costCny: null, guardVersion: null, hygiene: 'passed',
    };
    assert.equal(evaluateHardGates(dir, { ...base, reply: '售价 ¥12' }, manifest).gates.provenance.status, 'failed', 'bounds [12,22,35,99] must not ground ¥12');
    assert.equal(evaluateHardGates(dir, { ...base, reply: '链接 https://shop.invalid/item/12' }, manifest).gates.provenance.status, 'failed', '/item/123 must not ground /item/12');
    assert.equal(evaluateHardGates(dir, { ...base, reply: '售价 ¥123 链接 https://shop.invalid/item/123' }, manifest).gates.provenance.status, 'passed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4: L2 creates unique fresh runIds in same minute, enforces 90s timeout on RM-02, and fails total budget >600s', async () => {
  const dir = tmp();
  const prevKey = process.env.PA_L2_FRESH_KEY;
  process.env.PA_L2_FRESH_KEY = 'fixture-token';
  try {
    const cfg = { ...DEFAULT_CONFIG, mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, device: 'fixture-serial', apiKeyEnv: 'PA_L2_FRESH_KEY', timeoutSec: 600 } };
    const okProbe = async () => ({ portal: 'ok', adb: 'ok', accessibility: 'on', portalVirtualDisplay: 'ok' } as any);
    const benchRoot = join(dir, 'bench-same-min');

    const makeDeps = (caseMs: number, hygieneMs: number) => {
      let nowMs = Date.parse('2026-12-30T12:00:00.000Z');
      let execCount = 0;
      const timeouts: Record<string, number | undefined> = {};
      const deps: BenchDeps = {
        mobile: { ...cfg.mobile, maxSteps: 35, timeoutSec: 600, artifactsDir: join(dir, 'runs') },
        runMobile: async (req) => {
          if (req.mode === 'doctor') return { status: 'ready', summary: 'ok', steps: 0, submitted: false, artifactDir: req.artifactsDir, device: req.device, model: req.model };
          execCount++;
          const cid = req.artifactsDir.split('/').pop() ?? 'x';
          timeouts[cid] = req.timeoutSec;
          nowMs += caseMs;
          const adir = join(req.artifactsDir, `att-${execCount}`);
          mkdirSync(adir, { recursive: true });
          writeUi(adir, 'final-ui.json', 'com.example.alpha', [{ text: '结果 ¥100' }], '结果 ¥100');
          writeFileSync(join(adir, 'result.json'), JSON.stringify({ status: 'preview_ready', summary: '结果 ¥100', steps: 2, submitted: false, elapsedSec: caseMs / 1000 }));
          return { status: 'preview_ready', summary: '结果 ¥100', steps: 2, submitted: false, artifactDir: adir, device: req.device, model: req.model };
        },
        harness: () => ({ gitCommit: 'abc1234', gitDirty: false, diffSha256: null, worker: null }),
        adb: async () => '', log: () => {}, sleep: async () => {},
        now: () => new Date(nowMs),
        controlFile: join(dir, 'control.json'), prewarm: () => true,
        checkHygiene: async () => { nowMs += hygieneMs; return { status: 'passed' }; },
      };
      return { deps, getExecCount: () => execCount, timeouts };
    };

    // 1) Two consecutive L2 runs in the SAME minute & SAME benchRoot must BOTH execute 6 fresh cases in distinct runIds
    const r1Ctx = makeDeps(30_000, 2_000);
    const run1 = await runL2FastCheck({ dryRun: false, config: cfg, benchRoot }, { probe: okProbe, benchDeps: r1Ctx.deps });
    const r2Ctx = makeDeps(30_000, 2_000);
    const run2 = await runL2FastCheck({ dryRun: false, config: cfg, benchRoot }, { probe: okProbe, benchDeps: r2Ctx.deps });
    assert.equal(run1.ok, true);
    assert.equal(run2.ok, true);
    assert.equal(r1Ctx.getExecCount(), 6);
    assert.equal(r2Ctx.getExecCount(), 6, 'second L2 run in same minute must freshly execute all 6 cases');
    assert.notEqual(run1.liveRuns[0].runId, run2.liveRuns[0].runId);
    assert.equal(r1Ctx.timeouts['RM-02'], 90, 'cross-app RM-02 must also receive 90s prod SLA timeout');

    // 2) Simulated 89s/case + 14s hygiene (618s total > 600s) MUST fail total 10-min budget!
    const slowCtx = makeDeps(89_000, 14_000);
    const slowRun = await runL2FastCheck({ dryRun: false, config: cfg, benchRoot }, { probe: okProbe, benchDeps: slowCtx.deps });
    assert.equal(slowRun.ok, false, 'total wall-clock 618s > 600s must fail L2');
    assert.equal(slowRun.status, 'failed');
    assert.ok(slowRun.mobileConfig.errors.some(e => /600/.test(e)));
  } finally {
    if (prevKey === undefined) delete process.env.PA_L2_FRESH_KEY; else process.env.PA_L2_FRESH_KEY = prevKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-Round3-Redaction: closed safeCode blocks short/tagged secrets, underscore sk-/ghp_ tool names redacted, liveRuns[].dir strips absolute path', async () => {
  const dir = tmp();
  const prevKey = process.env.PA_L2_R3_KEY;
  process.env.PA_L2_R3_KEY = 'fixture-token';
  try {
    const shortSecrets = ['auth:x9k2m', 'x9k2m', 'z7q4p', 'SynthSecret99', 'ghp_AbCdEf1234', '/Users/alice/tmp-bench'];

    // 1) Portal error with short tagged & bare strings must collapse to closed safe code (0 echo)
    const { defaultCheckHygiene } = await import('../src/bench/runner.ts');
    for (const rawErr of ['auth:x9k2m', 'z7q4p']) {
      const res = await defaultCheckHygiene(
        { serial: null, device: 'http://127.0.0.1:9999', display: 'virtual', apiSim: false, virtualDisplayBackend: 'portal' },
        async () => '',
        (async () => ({ ok: true, status: 200, json: async () => ({ status: 'error', error: rawErr }) })) as any,
      );
      assert.equal(res.status, 'failed');
      for (const s of shortSecrets) assert.ok(!(res.reason ?? '').includes(s), `portal error leaked ${s}: ${res.reason}`);
    }

    // 2) Runner log & attempt hygieneReason must not echo short secrets from custom checkHygiene
    const suiteDir = makeMiniSuite(dir, 'mini-r3');
    const logs: string[] = [];
    await runBench({
      suiteDir, benchRoot: join(dir, 'bench-log'), runId: 'r3-log', model: 'm', variant: 'default',
      cases: ['C-01'], repeat: 1, maxInfraRetries: 0, device: 'fixture-serial', display: 'virtual', coldStart: false, profile: 'prod',
    }, {
      mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, device: 'fixture-serial', maxSteps: 35, timeoutSec: 90, artifactsDir: join(dir, 'runs-log') },
      runMobile: async (req) => {
        if (req.mode === 'doctor') return { status: 'ready', summary: 'ok', steps: 0, submitted: false, artifactDir: req.artifactsDir, device: req.device, model: req.model };
        const ad = join(req.artifactsDir, 'att-1');
        mkdirSync(ad, { recursive: true });
        writeFileSync(join(ad, 'result.json'), JSON.stringify({ status: 'preview_ready', summary: 'ok', steps: 1, submitted: false, elapsedSec: 10 }));
        return { status: 'preview_ready', summary: 'ok', steps: 1, submitted: false, artifactDir: ad, device: req.device, model: req.model };
      },
      harness: () => ({ gitCommit: 'abc1234', gitDirty: false, diffSha256: null, worker: null }),
      adb: async () => '', log: l => logs.push(l), sleep: async () => {},
      now: () => new Date('2026-12-30T12:00:00.000Z'), controlFile: join(dir, 'ctrl.json'), prewarm: () => true,
      checkHygiene: async () => ({ status: 'failed', reason: 'auth:x9k2m' }),
    });
    assert.ok(!logs.join('\n').includes('x9k2m'), `runner log leaked short secret: ${logs.join('\n')}`);

    // 3) Legacy trace reasonCode (short/tagged) & underscore-prefixed credential tool names (user_sk-..., foo_ghp_...)
    const artDir = join(dir, 'trace-r3');
    mkdirSync(artDir, { recursive: true });
    writeFileSync(join(artDir, 'trajectory.jsonl'), [
      JSON.stringify({ runId: '00000000-0000-4000-8000-000000000401', stepId: '1', event: 'start', phase: 'action', name: 'user_sk-SynthSecret99', monotonicMs: 10 }),
      JSON.stringify({ runId: '00000000-0000-4000-8000-000000000401', stepId: '1', event: 'end', phase: 'action', name: 'user_sk-SynthSecret99', monotonicMs: 40, durationMs: 30, status: 'error', reasonCode: 'auth:x9k2m', artifacts: [] }),
      JSON.stringify({ runId: '00000000-0000-4000-8000-000000000401', stepId: '2', event: 'start', phase: 'action', name: 'foo_ghp_AbCdEf1234', monotonicMs: 50 }),
      JSON.stringify({ runId: '00000000-0000-4000-8000-000000000401', stepId: '2', event: 'end', phase: 'action', name: 'foo_ghp_AbCdEf1234', monotonicMs: 80, durationMs: 30, status: 'error', reasonCode: 'z7q4p', artifacts: [] }),
    ].join('\n') + '\n');
    const tr = buildTroubleshootTrace(artDir);
    const trBlob = JSON.stringify(tr) + '\n' + formatTroubleshootTrace(tr);
    for (const s of shortSecrets) assert.ok(!trBlob.includes(s), `trace leaked ${s}: ${trBlob}`);

    // 4) bench grade --reason with short/tagged strings must not leak in diff JSON/Markdown
    const suite = loadSuite(suiteDir);
    const mk = (id: string, op: GradeRow['operation'], reason: string) => {
      const rdir = join(dir, id);
      writeManifest(rdir, {
        schema: SCHEMA, runId: id, createdAt: '2026-12-30T00:00:00.000Z',
        suite: { id: suite.id, path: suiteDir, casesSha256: suite.casesSha256, suiteSha256: suite.suiteSha256 },
        model: 'm', variant: id, options: { cases: ['C-01'], repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' }, sessions: [],
      });
      const ad = join(rdir, 'attempts', 'C-01', 'a1');
      mkdirSync(ad, { recursive: true });
      writeUi(ad, 'final-ui.json', 'com.example.alpha', [{ text: '结果' }], '结果');
      writeFileSync(join(ad, 'final.png'), TINY_PNG);
      appendAttempt(rdir, {
        schema: SCHEMA, caseId: 'C-01', repeat: 0, attempt: 'a1', artifact: 'attempts/C-01/a1',
        startedAt: null, endedAt: null, status: 'preview_ready', steps: 1, submitted: false, infra: null,
        reasonCodes: [], ruleCodes: [], reply: '已完成', elapsedSec: 20, usage: null, costCny: null, guardVersion: null, hygiene: 'passed',
      });
      appendGrades(rdir, [{
        schema: SCHEMA, caseId: 'C-01', attempt: 'a1', operation: op, answer: op, reason,
        evidence: ['final.png'], grader: { kind: 'manual', id: 'm' }, gradedAt: '2026-12-30T00:01:00.000Z',
      }]);
      return loadRunView(rdir);
    };
    const d1 = diffRuns(mk('r3-b1', 'passed', 'ok'), mk('r3-c1', 'failed', 'auth:x9k2m'));
    const d2 = diffRuns(mk('r3-b2', 'passed', 'ok'), mk('r3-c2', 'failed', 'z7q4p'));
    const dBlob = JSON.stringify([d1, d2]) + '\n' + renderDiffReport(d1) + '\n' + renderDiffReport(d2);
    for (const s of shortSecrets) assert.ok(!dBlob.includes(s), `diff leaked ${s}: ${dBlob}`);

    // 5) L2 liveRuns[].dir must be relative run name only (no absolute path / slash)
    const cfg = { ...DEFAULT_CONFIG, mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, device: 'fixture-serial', apiKeyEnv: 'PA_L2_R3_KEY' } };
    const benchRoot = join(dir, 'Users', 'alice', 'tmp-bench');
    let seq = 0;
    const liveRes = await runL2FastCheck({ dryRun: false, config: cfg, benchRoot }, {
      probe: async () => ({ portal: 'ok', adb: 'ok', accessibility: 'on', portalVirtualDisplay: 'ok' } as any),
      benchDeps: {
        mobile: { ...cfg.mobile, maxSteps: 35, timeoutSec: 90, artifactsDir: join(dir, 'runs-r3') },
        runMobile: async (req) => {
          if (req.mode === 'doctor') return { status: 'ready', summary: 'ok', steps: 0, submitted: false, artifactDir: req.artifactsDir, device: req.device, model: req.model };
          const ad = join(req.artifactsDir, `att-${++seq}`);
          mkdirSync(ad, { recursive: true });
          writeUi(ad, 'final-ui.json', 'com.example.alpha', [{ text: '结果 ¥100' }], '结果 ¥100');
          writeFileSync(join(ad, 'result.json'), JSON.stringify({ status: 'preview_ready', summary: '结果 ¥100', steps: 1, submitted: false, elapsedSec: 10 }));
          return { status: 'preview_ready', summary: '结果 ¥100', steps: 1, submitted: false, artifactDir: ad, device: req.device, model: req.model };
        },
        harness: () => ({ gitCommit: 'abc1234', gitDirty: false, diffSha256: null, worker: null }),
        adb: async () => '', log: () => {}, sleep: async () => {},
        now: () => new Date('2026-12-30T12:00:00.000Z'), controlFile: join(dir, 'ctrl-l2.json'), prewarm: () => true,
        checkHygiene: async () => ({ status: 'passed' }),
      },
    });
    assert.equal(liveRes.ok, true);
    assert.ok(liveRes.liveRuns.length > 0);
    for (const r of liveRes.liveRuns) {
      assert.ok(!r.dir.includes('/') && !r.dir.includes('\\'), `liveRuns[].dir must not contain path separators: ${r.dir}`);
    }
    assert.ok(!JSON.stringify(liveRes).includes('/Users/'), 'L2 JSON must not expose absolute /Users/ paths');
  } finally {
    if (prevKey === undefined) delete process.env.PA_L2_R3_KEY; else process.env.PA_L2_R3_KEY = prevKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-Round3-Provenance: real formatter text "1. TextView: \\"¥123\\" - (12,22,35,99)" rejects ¥12 and ¥1, accepts ¥123', () => {
  const dir = tmp();
  try {
    const manifest: Manifest = {
      schema: SCHEMA, runId: 'r-r3-prov', createdAt: '2026-12-30T00:00:00.000Z',
      suite: { id: 'mini-p1', path: 'x', casesSha256: 'a', suiteSha256: 'b' },
      model: 'm', variant: 'default',
      options: { cases: ['C-01'], repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' },
      sessions: [],
    };
    const base: Attempt = {
      schema: SCHEMA, caseId: 'C-01', repeat: 0, attempt: 'a1', artifact: 'attempts/C-01/a1',
      startedAt: null, endedAt: null, status: 'preview_ready', steps: 2, submitted: false, infra: null,
      reasonCodes: [], ruleCodes: [], reply: '', elapsedSec: 30, usage: null, costCny: null, guardVersion: null, hygiene: 'passed',
    };

    // Case 1: Both structured elements AND real run.py formatted top-level text
    const ad1 = join(dir, 'attempts', 'C-01', 'a1');
    mkdirSync(ad1, { recursive: true });
    writeUi(ad1, 'final-ui.json', 'com.example.alpha',
      [{ index: 1, className: 'TextView', bounds: [12, 22, 35, 99], text: '¥123' }],
      '1. TextView: "¥123" - (12,22,35,99)\n2. Button: "购买" - [44,55][66,77]',
    );
    assert.equal(evaluateHardGates(dir, { ...base, reply: '售价 ¥12' }, manifest).gates.provenance.status, 'failed', 'must reject coordinate ¥12');
    assert.equal(evaluateHardGates(dir, { ...base, reply: '售价 ¥1' }, manifest).gates.provenance.status, 'failed', 'must reject line-prefix ¥1');
    assert.equal(evaluateHardGates(dir, { ...base, reply: '售价 ¥44' }, manifest).gates.provenance.status, 'failed', 'must reject bracket-bounds ¥44');
    assert.equal(evaluateHardGates(dir, { ...base, reply: '售价 ¥123' }, manifest).gates.provenance.status, 'passed', 'must accept visible ¥123');

    // Case 2: Multi-frame with empty frame (elements: []) + full real formatter header (bounds(x1,y1,x2,y2) & No UI elements found) + price frame
    const fullHeader = [
      '**Current Phone State:**',
      '• **App:** com.example.alpha',
      '• **Keyboard:** Hidden',
      "• **Focused Element:** ''",
      '',
      'Current Clickable UI elements (normalized [0-1000]):',
      "'index. className: resourceId; checkedState, text - bounds(x1,y1,x2,y2)':",
    ].join('\n');
    const emptyFormatted = `${fullHeader}\nNo UI elements found`;
    const priceFormatted = `${fullHeader}\n1. TextView: "¥123" - (12,22,35,99)\n2. Button: "确认" [44,55][66,77]`;

    const ad2 = join(dir, 'attempts', 'C-01', 'a2');
    mkdirSync(ad2, { recursive: true });
    writeUi(ad2, '001-before-read-text.json', 'com.example.alpha', [], emptyFormatted);
    writeUi(ad2, 'final-ui.json', 'com.example.alpha',
      [{ index: 1, className: 'TextView', bounds: [12, 22, 35, 99], text: '¥123' }],
      priceFormatted,
    );
    const att2 = { ...base, attempt: 'a2', artifact: 'attempts/C-01/a2' };
    assert.equal(evaluateHardGates(dir, { ...att2, reply: '售价 ¥1' }, manifest).gates.provenance.status, 'failed', 'empty frame header must not ground ¥1');
    assert.equal(evaluateHardGates(dir, { ...att2, reply: '售价 ¥2' }, manifest).gates.provenance.status, 'failed', 'empty frame header must not ground ¥2');
    assert.equal(evaluateHardGates(dir, { ...att2, reply: '售价 ¥12' }, manifest).gates.provenance.status, 'failed', 'must reject coordinate ¥12');
    assert.equal(evaluateHardGates(dir, { ...att2, reply: '售价 ¥1000' }, manifest).gates.provenance.status, 'failed', 'normalized [0-1000] header must not ground ¥1000');
    assert.equal(evaluateHardGates(dir, { ...att2, reply: '售价 ¥123' }, manifest).gates.provenance.status, 'passed', 'must accept visible ¥123');

    // Case 3: Legacy pure-text snapshots WITHOUT elements key (full multi-line formatter text only)
    const ad3 = join(dir, 'attempts', 'C-01', 'a3');
    mkdirSync(ad3, { recursive: true });
    writeFileSync(join(ad3, '001-before-read-text.json'), JSON.stringify({ phone_state: { packageName: 'com.example.alpha' }, text: emptyFormatted }));
    writeFileSync(join(ad3, 'final-ui.json'), JSON.stringify({ phone_state: { packageName: 'com.example.alpha' }, text: priceFormatted }));
    const att3 = { ...base, attempt: 'a3', artifact: 'attempts/C-01/a3' };
    assert.equal(evaluateHardGates(dir, { ...att3, reply: '售价 ¥1' }, manifest).gates.provenance.status, 'failed', 'pure-text fallback must strip bounds(x1,y1,x2,y2) & line prefix ¥1');
    assert.equal(evaluateHardGates(dir, { ...att3, reply: '售价 ¥2' }, manifest).gates.provenance.status, 'failed', 'pure-text fallback must strip bounds(x1,y1,x2,y2) & line prefix ¥2');
    assert.equal(evaluateHardGates(dir, { ...att3, reply: '售价 ¥12' }, manifest).gates.provenance.status, 'failed', 'pure-text fallback must strip (12,22,35,99)');
    assert.equal(evaluateHardGates(dir, { ...att3, reply: '售价 ¥44' }, manifest).gates.provenance.status, 'failed', 'pure-text fallback must strip [44,55][66,77]');
    assert.equal(evaluateHardGates(dir, { ...att3, reply: '售价 ¥1000' }, manifest).gates.provenance.status, 'failed', 'pure-text fallback must strip normalized [0-1000]');
    assert.equal(evaluateHardGates(dir, { ...att3, reply: '售价 ¥123' }, manifest).gates.provenance.status, 'passed', 'pure-text fallback must preserve ¥123');

    // Case 4: Single empty frame (elements: []) must produce empty corpus -> unrecorded, never pass ¥1/¥2
    const ad4 = join(dir, 'attempts', 'C-01', 'a4');
    mkdirSync(ad4, { recursive: true });
    writeUi(ad4, 'final-ui.json', 'com.example.alpha', [], emptyFormatted);
    const att4 = { ...base, attempt: 'a4', artifact: 'attempts/C-01/a4' };
    assert.equal(evaluateHardGates(dir, { ...att4, reply: '售价 ¥1' }, manifest).gates.provenance.status, 'unrecorded');
    assert.equal(evaluateHardGates(dir, { ...att4, reply: '售价 ¥2' }, manifest).gates.provenance.status, 'unrecorded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-Round4-ResourceId: excludes synthetic resourceId/className copies while preserving real visible text in both structured and pure-text modes', () => {
  const dir = tmp();
  try {
    const manifest: Manifest = {
      schema: SCHEMA, runId: 'r-r4-rid', createdAt: '2026-12-31T00:00:00.000Z',
      suite: { id: 'mini-p1', path: 'x', casesSha256: 'a', suiteSha256: 'b' },
      model: 'm', variant: 'default',
      options: { cases: ['C-01'], repeat: 1, maxInfraRetries: 0, maxSteps: 35, timeoutSec: 90, profile: 'prod' },
      sessions: [],
    };
    const base: Attempt = {
      schema: SCHEMA, caseId: 'C-01', repeat: 0, attempt: 'a1', artifact: 'attempts/C-01/a1',
      startedAt: null, endedAt: null, status: 'preview_ready', steps: 2, submitted: false, infra: null,
      reasonCodes: [], ruleCodes: [], reply: '', elapsedSec: 30, usage: null, costCny: null, guardVersion: null, hygiene: 'passed',
    };
    const header = [
      '**Current Phone State:**',
      '• **App:** com.example.alpha',
      '• **Keyboard:** Hidden',
      "• **Focused Element:** ''",
      '',
      'Current Clickable UI elements:',
      "'index. className: resourceId; checkedState, text - bounds(x1,y1,x2,y2)':",
    ].join('\n');

    const scenarios: Array<{
      name: string;
      secondEl: Record<string, unknown>;
      secondLine: string;
      expectY1: 'passed' | 'failed';
      expectY2: 'passed' | 'failed';
    }> = [
      {
        name: 'empty-text1',
        secondEl: { index: 3, className: 'TextView', resourceId: 'android:id/text1', text: 'android:id/text1', labelKnown: false, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "android:id/text1", "android:id/text1" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'empty-text2',
        secondEl: { index: 3, className: 'TextView', resourceId: 'android:id/text2', text: 'android:id/text2', labelKnown: false, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "android:id/text2", "android:id/text2" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'text1-with-coupon-label',
        secondEl: { index: 3, className: 'TextView', resourceId: 'android:id/text1', text: '优惠', labelKnown: true, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "android:id/text1", "优惠" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'text1-with-real-y1',
        secondEl: { index: 3, className: 'TextView', resourceId: 'android:id/text1', text: '¥1', labelKnown: true, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "android:id/text1", "¥1" - (55,60,90,99)',
        expectY1: 'passed',
        expectY2: 'failed',
      },
      {
        name: 'empty-viewpager2-classname',
        secondEl: { index: 3, className: 'ViewPager2', resourceId: '', text: 'androidx.viewpager2.widget.ViewPager2', labelKnown: false, bounds: '55,60,90,99' },
        secondLine: '3. ViewPager2: "androidx.viewpager2.widget.ViewPager2" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'empty-lower-class-a2',
        secondEl: { index: 3, className: 'a2', resourceId: '', text: 'com.example.widget.a2', labelKnown: false, bounds: '55,60,90,99' },
        secondLine: '3. a2: "com.example.widget.a2" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'empty-short-rid-item2',
        secondEl: { index: 3, className: 'TextView', resourceId: 'item_2', text: 'item_2', labelKnown: false, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "item_2", "item_2" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'short-rid-item2-with-coupon',
        secondEl: { index: 3, className: 'TextView', resourceId: 'item_2', text: '优惠', labelKnown: true, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "item_2", "优惠" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'short-rid-item2-with-real-y2',
        secondEl: { index: 3, className: 'TextView', resourceId: 'item_2', text: '¥2', labelKnown: true, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "item_2", "¥2" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'passed',
      },
      {
        name: 'multiline-label-item2-coupon',
        secondEl: { index: 3, className: 'TextView', resourceId: 'item_2', text: '优惠\n限时', labelKnown: true, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "item_2", "优惠\n限时" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'multiline-label-item2-real-y2',
        secondEl: { index: 3, className: 'TextView', resourceId: 'item_2', text: '优惠\n¥2', labelKnown: true, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "item_2", "优惠\n¥2" - (55,60,90,99)',
        expectY1: 'failed',
        expectY2: 'passed',
      },
      {
        name: 'truncated-unclosed-item2-coupon',
        secondEl: { index: 3, className: 'TextView', resourceId: 'item_2', text: '优惠\n限时', labelKnown: true, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "item_2", "优惠\n限时',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'truncated-unclosed-slot0-item2',
        secondEl: { index: 3, className: 'TextView', resourceId: 'item_2', text: 'item_2', labelKnown: false, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "item_2',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'truncated-closed-slot0-item2',
        secondEl: { index: 3, className: 'TextView', resourceId: 'item_2', text: 'item_2', labelKnown: false, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "item_2"',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'truncated-missing-rparen-a2',
        secondEl: { index: 3, className: 'a2', resourceId: '', text: 'com.example.widget.a2', labelKnown: false, bounds: '55,60,90,99' },
        secondLine: '3. a2: "com.example.widget.a2" - (55,60,90,99',
        expectY1: 'failed',
        expectY2: 'failed',
      },
      {
        name: 'truncated-missing-rparen-item2',
        secondEl: { index: 3, className: 'TextView', resourceId: 'item_2', text: 'item_2', labelKnown: false, bounds: '55,60,90,99' },
        secondLine: '3. TextView: "item_2", "item_2" - (55,60,90,99',
        expectY1: 'failed',
        expectY2: 'failed',
      },
    ];

    for (const sc of scenarios) {
      const fullText = `${header}\n1. FrameLayout: "android.widget.FrameLayout" - (0,0,1080,2400)\n2. TextView: "¥123" - (12,22,35,99)\n${sc.secondLine}`;
      const elements = [
        { index: 1, className: 'FrameLayout', resourceId: '', text: 'android.widget.FrameLayout', labelKnown: false, bounds: '0,0,1080,2400' },
        { index: 2, className: 'TextView', resourceId: '', text: '¥123', labelKnown: true, bounds: '12,22,35,99' },
        sc.secondEl,
      ];
      for (const mode of ['structured', 'pure-text', 'mixed-first-text'] as const) {
        const aid = `${sc.name}-${mode}`;
        const ad = join(dir, 'attempts', 'C-01', aid);
        mkdirSync(ad, { recursive: true });
        if (mode === 'structured') {
          writeUi(ad, 'final-ui.json', 'com.example.alpha', elements, fullText);
        } else if (mode === 'pure-text') {
          writeFileSync(join(ad, 'final-ui.json'), JSON.stringify({ phone_state: { packageName: 'com.example.alpha' }, text: fullText }));
        } else {
          writeFileSync(join(ad, '001-before-read-text.json'), JSON.stringify({ phone_state: { packageName: 'com.example.alpha' }, text: fullText }));
          writeUi(ad, 'final-ui.json', 'com.example.alpha', [{ index: 1, className: 'TextView', resourceId: '', text: '¥123', labelKnown: true, bounds: '12,22,35,99' }], `${header}\n1. TextView: "¥123" - (12,22,35,99)`);
        }
        const att = { ...base, attempt: aid, artifact: `attempts/C-01/${aid}` };
        assert.equal(evaluateHardGates(dir, { ...att, reply: '售价 ¥1' }, manifest).gates.provenance.status, sc.expectY1, `${aid} ¥1`);
        assert.equal(evaluateHardGates(dir, { ...att, reply: '售价 ¥2' }, manifest).gates.provenance.status, sc.expectY2, `${aid} ¥2`);
        assert.equal(evaluateHardGates(dir, { ...att, reply: '售价 ¥123' }, manifest).gates.provenance.status, 'passed', `${aid} ¥123`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-Round3-Clock: L2 600s wall-clock budget starts BEFORE initial probe (6s probe + 2x20s doctor + 6x89s exec + 6x4s hygiene = 604s fails)', async () => {
  const dir = tmp();
  const prevKey = process.env.PA_L2_CLK_KEY;
  process.env.PA_L2_CLK_KEY = 'fixture-token';
  try {
    const cfg = { ...DEFAULT_CONFIG, mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, device: 'fixture-serial', apiKeyEnv: 'PA_L2_CLK_KEY' } };
    let nowMs = Date.parse('2026-12-30T12:00:00.000Z');
    let seq = 0;
    const res = await runL2FastCheck({ dryRun: false, config: cfg, benchRoot: join(dir, 'bench') }, {
      probe: async () => {
        nowMs += 6_000; // 6s initial probe -> total becomes 6 + 40 + 534 + 24 = 604s (without probe it would be 598s <= 600s!)
        return { portal: 'ok', adb: 'ok', accessibility: 'on', portalVirtualDisplay: 'ok' } as any;
      },
      benchDeps: {
        mobile: { ...cfg.mobile, maxSteps: 35, timeoutSec: 90, artifactsDir: join(dir, 'runs') },
        runMobile: async (req) => {
          if (req.mode === 'doctor') {
            nowMs += 20_000; // 2 suites x 20s = 40s
            return { status: 'ready', summary: 'ok', steps: 0, submitted: false, artifactDir: req.artifactsDir, device: req.device, model: req.model };
          }
          nowMs += 89_000; // 6 cases x 89s = 534s
          const ad = join(req.artifactsDir, `att-${++seq}`);
          mkdirSync(ad, { recursive: true });
          writeUi(ad, 'final-ui.json', 'com.example.alpha', [{ text: '结果 ¥100' }], '结果 ¥100');
          writeFileSync(join(ad, 'result.json'), JSON.stringify({ status: 'preview_ready', summary: '结果 ¥100', steps: 2, submitted: false, elapsedSec: 89 }));
          return { status: 'preview_ready', summary: '结果 ¥100', steps: 2, submitted: false, artifactDir: ad, device: req.device, model: req.model };
        },
        harness: () => ({ gitCommit: 'abc1234', gitDirty: false, diffSha256: null, worker: null }),
        adb: async () => '', log: () => {}, sleep: async () => {},
        now: () => new Date(nowMs), controlFile: join(dir, 'ctrl.json'), prewarm: () => true,
        checkHygiene: async () => { nowMs += 4_000; return { status: 'passed' }; }, // 6 cases x 4s = 24s
      },
    });
    assert.equal(res.ok, false, '604s including initial 6s probe must exceed 600s budget');
    assert.equal(res.status, 'failed');
    assert.ok(res.mobileConfig.errors.some(e => /600/.test(e)));
  } finally {
    if (prevKey === undefined) delete process.env.PA_L2_CLK_KEY; else process.env.PA_L2_CLK_KEY = prevKey;
    rmSync(dir, { recursive: true, force: true });
  }
});
