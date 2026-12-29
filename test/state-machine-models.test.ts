import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  ALL_STATE_MACHINES,
  APPROVAL_RETRY_MACHINE,
  STATE_MACHINES_DOC_REL,
  VIRTUAL_DISPLAY_MACHINE,
  exploreStateMachine,
  renderStateMachinesDoc,
  verifyAllStateMachines,
} from '../src/verify/state-machines.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(t: TestContext, prefix = 'pa-sm-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('三大高危并发状态机确定性穷举：零截断、零违背、探索数千条状态迁移且耗时 <2s', () => {
  const t0 = Date.now();
  const report = verifyAllStateMachines(REPO_ROOT);
  const elapsedMs = Date.now() - t0;

  assert.equal(report.ok, true, `预期全部状态机校验通过，实际失败：${report.errors.join('；')}`);
  assert.equal(report.machines.length, 3);
  assert.deepEqual(
    report.machines.map(m => m.id),
    ['portal-call-lifecycle', 'virtual-display-hygiene', 'approval-offline-retry'],
  );

  let totalStates = 0;
  let totalTransitions = 0;
  let totalInvariants = 0;
  for (const m of report.machines) {
    assert.equal(m.truncated, false, `${m.id} 状态空间不应被截断`);
    assert.equal(m.violations.length, 0, `${m.id} 存在不变量违背：${JSON.stringify(m.violations)}`);
    assert.equal(m.deadlocks.length, 0, `${m.id} 存在非终态死锁：${JSON.stringify(m.deadlocks)}`);
    assert.ok(m.statesExplored >= 50, `${m.id} 可达状态数过少：${m.statesExplored}`);
    assert.ok(m.transitionsExplored >= 150, `${m.id} 探索边数过少：${m.transitionsExplored}`);
    totalStates += m.statesExplored;
    totalTransitions += m.transitionsExplored;
    totalInvariants += m.invariantsChecked;
  }

  assert.equal(totalInvariants, 10, '三大状态机共应覆盖 I1–I10 共 10 条硬不变量');
  assert.ok(totalStates >= 500, `总探索状态数过少：${totalStates}`);
  assert.ok(totalTransitions >= 2000, `总探索迁移数过少：${totalTransitions}`);
  assert.ok(elapsedMs < 2000, `全量穷举+变异自证耗时 ${elapsedMs}ms 超过 2000ms 上限`);
});

test('反例变异自证（防假绿）：I1–I10 全部 10 条不变量各自注入破损变体均能检出最短反例路径', () => {
  const report = verifyAllStateMachines(REPO_ROOT);
  const expectedInvariants = ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7', 'I8', 'I9', 'I10'];
  const covered = [...new Set(report.mutations.map(m => m.targetInvariant))];

  assert.deepEqual(covered, expectedInvariants, '10 条硬不变量须逐条具备破损变异自证');
  assert.ok(report.mutations.length >= 12, '应覆盖 I1–I10 及混配选路与超时抑制变异');
  for (const mut of report.mutations) {
    assert.equal(mut.caught, true, `变异 ${mut.id} 未被目标不变量 ${mut.targetInvariant} 捕获`);
    assert.ok(mut.counterexample && mut.counterexample.length > 0, `变异 ${mut.id} 缺少最短反例路径`);
    assert.equal(mut.violatedInvariant, mut.targetInvariant);
  }
});

test('确定性校验：连续两次探索结果与自动生成的 docs/STATE_MACHINES.md 逐字节一致', () => {
  const doc1 = renderStateMachinesDoc(ALL_STATE_MACHINES);
  const doc2 = renderStateMachinesDoc(ALL_STATE_MACHINES);
  assert.equal(doc1, doc2, '状态图文档生成必须完全确定性');

  assert.equal((doc1.match(/```mermaid\nstateDiagram-v2\n/g) ?? []).length, 3, '须包含 3 张 Mermaid stateDiagram-v2 状态图');
  for (const inv of ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7', 'I8', 'I9', 'I10']) {
    assert.ok(doc1.includes(`| ${inv} |`), `文档缺少不变量 ${inv} 清单条目`);
  }

  const onDisk = readFileSync(join(REPO_ROOT, STATE_MACHINES_DOC_REL), 'utf8');
  assert.equal(onDisk, doc1, '仓库内 docs/STATE_MACHINES.md 必须与当前模型自动生成结果逐字节一致');
});

test('零漂移门禁（fail-closed）：docs/STATE_MACHINES.md 缺失或被篡改 1 字节即报错，--write-docs 可自动恢复一致', (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'docs'), { recursive: true });

  // 1. 缺失文档 -> fail-closed
  const missing = verifyAllStateMachines(dir);
  assert.equal(missing.ok, false);
  assert.equal(missing.docInSync, false);
  assert.ok(missing.errors.some(e => e.includes('docs/STATE_MACHINES.md')));

  // 2. 写入篡改文档 -> fail-closed
  const expectedDoc = renderStateMachinesDoc(ALL_STATE_MACHINES);
  writeFileSync(join(dir, STATE_MACHINES_DOC_REL), `${expectedDoc}\n<!-- drift -->\n`, 'utf8');
  const drifted = verifyAllStateMachines(dir);
  assert.equal(drifted.ok, false);
  assert.equal(drifted.docInSync, false);

  // 3. writeDocs: true 自动写回并恢复一致
  const fixed = verifyAllStateMachines(dir, { writeDocs: true });
  assert.equal(fixed.ok, true, `writeDocs 后应通过，实际错误：${fixed.errors.join('；')}`);
  assert.equal(fixed.docInSync, true);
  assert.equal(readFileSync(join(dir, STATE_MACHINES_DOC_REL), 'utf8'), expectedDoc);
});

test('自定义破损模型直测：exploreStateMachine 返回 BFS 最短反例序列', () => {
  const callSpec = ALL_STATE_MACHINES[0];
  const m1 = callSpec.mutations.find(m => m.targetInvariant === 'I1');
  assert.ok(m1, '应存在针对 I1 的破损变体');
  const res = exploreStateMachine(callSpec, { mutate: m1.mutate });
  const v = res.violations.find(item => item.invariantId === 'I1');
  assert.ok(v, 'I1 应抓出违背');
  assert.deepEqual(v.trace, ['cancel_in_preflight', 'late_preflight_pass_after_cancel']);
});

test('CLI 集成：pa verify state-machines --json 输出完整指标且退出码为 0，非法参数 fail-closed', () => {
  const stdout = execFileSync(
    process.execPath,
    ['--no-warnings', 'src/main.ts', 'verify', 'state-machines', '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  const parsed = JSON.parse(stdout) as {
    ok: boolean;
    docInSync: boolean;
    machines: Array<{ id: string; statesExplored: number; transitionsExplored: number; invariantsChecked: number; violations: unknown[] }>;
    mutations: Array<{ id: string; targetInvariant: string; caught: boolean }>;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.docInSync, true);
  assert.equal(parsed.machines.length, 3);
  assert.ok(parsed.mutations.length >= 12);
  assert.ok(parsed.mutations.every(m => m.caught));

  assert.throws(() => {
    execFileSync(
      process.execPath,
      ['--no-warnings', 'src/main.ts', 'verify', 'state-machines', '--unknown-flag'],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  });
});

test('结构性死锁检测与截断检测：exploreStateMachine 能抓出非终态死锁和状态上限截断', () => {
  const deadlockRes = exploreStateMachine({
    id: 'synthetic-deadlock',
    title: '合成死锁测试',
    redlines: ['#8'],
    summary: 'test',
    initial: { phase: 'waiting' },
    phaseOf: s => s.phase,
    terminalPhases: ['done'],
    encode: s => s.phase,
    transitions: () => [],
    invariants: [],
    mutations: [],
  });
  assert.equal(deadlockRes.deadlocks.length, 1);
  assert.equal(deadlockRes.deadlocks[0].phase, 'waiting');

  const truncRes = exploreStateMachine(ALL_STATE_MACHINES[0], { maxStates: 5 });
  assert.equal(truncRes.truncated, true);
  assert.equal(truncRes.statesExplored, 5);
});

test('审查回归 1（I9 强制超期收口）：删除全部 approval_timeout_expire 迁移后 I9 必须立刻检出违背', () => {
  const res = exploreStateMachine(APPROVAL_RETRY_MACHINE, {
    mutate: (_s, base) => base.filter(t => t.event !== 'approval_timeout_expire'),
  });
  const hit = res.violations.find(v => v.invariantId === 'I9');
  assert.ok(hit, '即使存在手机在线/离线切换保持活跃，抑制超期迁移也必须被 I9 抓出');
  assert.ok(hit.trace.length > 0);
});

test('审查回归 2（I7 混配双结果对齐 usesPortalVirtualDisplay）：覆盖 dual_auto->adb 与 dual_portal->portal，错选即违背 I7', () => {
  const clean = exploreStateMachine(VIRTUAL_DISPLAY_MACHINE);
  assert.ok(clean.mermaid.includes('select_config_dual_auto'), '须覆盖 dual_auto 混配路径');
  assert.ok(clean.mermaid.includes('select_config_dual_portal'), '须覆盖 dual_portal 混配路径');
  assert.equal(clean.violations.length, 0);

  const wrongDualAuto = exploreStateMachine(VIRTUAL_DISPLAY_MACHINE, {
    mutate: (s, base) => s.phase !== 'lock_wait' || s.configMode !== 'dual_auto'
      ? base
      : base.map(t => t.event === 'acquire_lock_ok' ? { event: t.event, next: { ...t.next, effectiveBackend: 'portal' } } : t),
  });
  assert.ok(wrongDualAuto.violations.some(v => v.invariantId === 'I7'), 'dual_auto 错选 portal 必须触发 I7 违背');
});
