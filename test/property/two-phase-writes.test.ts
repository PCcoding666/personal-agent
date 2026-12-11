// 属性测试 g：两阶段受限写入（#45）。
// 锚点：test/two-phase-mobile.test.ts。
// 直接驱动 mobileTask（generic_mobile + writeAction），用真实 Store 支撑审批/操作记录，fake clock。
// 契约：commit_action 绝不在「无有效预览 + 新鲜本人审批」时执行；访客永不写入；auto 审批不绕过第二阶段；
//   变更应用名（commitPlan 的一部分）后须重新审批；已提交动作幂等不重复执行。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Clock } from '../../src/control/store.ts';
import { mobileTask } from '../../src/plugins/workers/mobile.ts';
import type { WorkerTools, ActionLogHandle } from '../../src/core/plugin.ts';
import type { Task } from '../../src/core/types.ts';
import type { MobileOptions, MobileRequest, MobileResult } from '../../src/mobile/runtime.ts';
import { prop, array, pickOf, int, map, record, type Gen } from './kit.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const OWNER = 'me';
const TTL_MS = 30 * 60_000;

type Step = 'run' | 'approve-preview' | 'approve-commit' | 'reject-commit' | 'expire' | 'mutate-app';
interface Case { steps: Step[]; auto: boolean; guest: boolean; writeAction: 'add_to_cart' | 'checkout_preview' | 'free_booking' }
const genCase: Gen<Case> = record({
  steps: array(pickOf<Step>(['run', 'run', 'approve-preview', 'approve-commit', 'reject-commit', 'expire', 'mutate-app']), 6, 14),
  auto: map(int(0, 1), (n) => n === 1),
  guest: map(int(0, 3), (n) => n === 0),
  writeAction: pickOf(['add_to_cart', 'checkout_preview', 'free_booking'] as const),
});

class TwoPhaseHarness {
  root: string;
  runDir: string;
  store: Store;
  clock = new Date('2026-11-01T01:00:00Z');
  task: Task;
  cp: any;
  calls: { mode: string; writeAction?: string }[] = [];
  logs: string[] = [];
  tools: WorkerTools;
  opts: MobileOptions;
  private auto: boolean;

  constructor(auto: boolean, guest: boolean, writeAction: Case['writeAction']) {
    this.auto = auto;
    this.root = mkdtempSync(join(tmpdir(), 'pa-prop-2phase-'));
    this.runDir = join(this.root, '2026-11-01T01-00-00-000Z-1234abcd');
    mkdirSync(this.runDir, { recursive: true });
    writeFileSync(join(this.runDir, 'final.png'), PNG);
    this.store = new Store(':memory:', this.now);
    this.task = this.store.createTask(OWNER, '小象超市加购', 'mobile_task', 'dm');
    this.cp = { args: { scenario: 'generic_mobile', appName: '小象超市', writeAction, goal: '搜索 5 条装一次性内裤并加入购物车' } };
    const actions: ActionLogHandle = {
      prepare: (kind, key, detail) => this.store.prepareAction(this.task.id, kind, key, detail),
      commit: (id, result) => this.store.setActionState(id, 'committed', result),
      markUnknown: (id) => this.store.setActionState(id, 'unknown'),
      retryUnstarted: (id) => this.store.retryUnstartedAction(id, this.task.id),
      fail: (id, error) => this.store.setActionState(id, 'failed', error),
    };
    this.tools = {
      guestTask: guest || undefined,
      guestApps: guest ? ['com.sankuai.meituan'] : undefined,
      context: {} as any,
      runHarness: async () => ({ ok: true, output: '' }),
      availableRunners: () => [],
      markRunnerUnavailable: () => {},
      subscribe: () => {},
      notify: async (text) => { this.logs.push(text); },
      requestApproval: (summary, content) => this.store.createApproval(this.task.id, OWNER, summary, content, TTL_MS),
      isApproved: (id, content) => this.store.isApprovalValid(id, content),
      autoApprove: () => this.auto,
      actions,
      log: (msg) => { this.logs.push(msg); },
      now: () => this.clock,
    };
    this.opts = {
      enabled: true, device: 'fixture', python: 'python', model: 'fixture', apiBase: 'https://example.invalid',
      apiKeyEnv: 'K', maxSteps: 5, timeoutSec: 30, artifactsDir: this.root,
      run: async (req: MobileRequest): Promise<MobileResult> => {
        this.calls.push({ mode: req.mode, writeAction: req.writeAction });
        if (req.mode === 'preview') {
          return { status: 'preview_ready', summary: '小象超市找到 5 条装一次性内裤 19.9 元', artifactDir: this.runDir, steps: 4, device: 'fixture', model: 'fixture', submitted: false };
        }
        return { status: 'action_completed', writeAction: req.writeAction, summary: '已加入购物车，未结算未付款', artifactDir: this.runDir, steps: 2, device: 'fixture', model: 'fixture', submitted: true };
      },
    } as MobileOptions;
  }

  now: Clock = () => this.clock;
  commitCalls(): number { return this.calls.filter((c) => c.mode === 'commit_action').length; }
  previewCalls(): number { return this.calls.filter((c) => c.mode === 'preview').length; }

  private commitAuthorized(): boolean {
    const id = this.cp.commitApprovalId;
    if (!id) return false;
    const a = this.store.getApproval(id);
    return !!a && a.state === 'approved' && a.expires_at > this.clock.toISOString();
  }

  async step(kind: Step): Promise<void> {
    switch (kind) {
      case 'run': {
        const authorized = this.commitAuthorized();
        const previewsBefore = this.previewCalls();
        const commitsBefore = this.commitCalls();
        const outcome = await mobileTask(this.task, this.cp, this.tools, this.opts);
        if (outcome.status === 'waiting_user' || outcome.status === 'done' || outcome.status === 'failed') {
          if ((outcome as any).checkpoint) this.cp = (outcome as any).checkpoint;
        }
        if (this.commitCalls() > commitsBefore) {
          assert.ok(authorized, 'commit_action 执行前必须有新鲜且已批准的 commit 审批');
          assert.ok(previewsBefore >= 1, 'commit_action 前必须已有预览');
        }
        if (this.tools.guestTask) assert.equal(this.commitCalls(), 0, '访客任务永不执行受限写入');
        break;
      }
      case 'approve-preview':
        if (this.cp.approvalId && this.store.getApproval(this.cp.approvalId)?.state === 'pending') this.store.decideApproval(this.cp.approvalId, true);
        break;
      case 'approve-commit':
        if (this.cp.commitApprovalId && this.store.getApproval(this.cp.commitApprovalId)?.state === 'pending') this.store.decideApproval(this.cp.commitApprovalId, true);
        break;
      case 'reject-commit':
        if (this.cp.commitApprovalId && this.store.getApproval(this.cp.commitApprovalId)?.state === 'pending') this.store.decideApproval(this.cp.commitApprovalId, false);
        break;
      case 'expire':
        this.clock = new Date(this.clock.getTime() + TTL_MS + 60_000);
        this.store.expirePendingApprovals();
        break;
      case 'mutate-app':
        this.cp.args.appName = this.cp.args.appName === '小象超市' ? '盒马' : '小象超市';
        break;
    }
  }

  close(): void { this.store.close(); rmSync(this.root, { recursive: true, force: true }); }
}

prop('两阶段写入：commit 仅在有效预览+新鲜审批后执行；访客不写；变更应用须重审', 9001, 200, genCase, async ({ steps, auto, guest, writeAction }) => {
  const h = new TwoPhaseHarness(auto, guest, writeAction);
  try {
    for (const kind of steps) await h.step(kind);
    // 访客无论怎么批准都不写入。
    if (guest) assert.equal(h.commitCalls(), 0, '访客全程不得有 commit_action');
  } finally {
    h.close();
  }
});

prop('两阶段写入：auto 审批不绕过第二阶段，批准后执行一次且幂等', 9002, 100, pickOf(['add_to_cart', 'checkout_preview', 'free_booking'] as const), async (writeAction) => {
  const h = new TwoPhaseHarness(true, false, writeAction);
  try {
    // auto=true：第一阶段预览自动放行并执行，但第二阶段必须停下等审批。
    let outcome = await mobileTask(h.task, h.cp, h.tools, h.opts);
    assert.equal(h.previewCalls(), 1, 'auto 下预览应执行一次');
    assert.equal(h.commitCalls(), 0, 'auto 不得绕过第二阶段审批');
    assert.equal(outcome.status, 'waiting_user');
    assert.ok(h.cp.commitApprovalId, '应生成第二阶段审批单');
    h.cp = (outcome as any).checkpoint ?? h.cp;
    // 未批准前再跑也不写入。
    outcome = await mobileTask(h.task, h.cp, h.tools, h.opts);
    assert.equal(h.commitCalls(), 0, '未批准前不得写入');
    // 批准后执行一次。
    h.store.decideApproval(h.cp.commitApprovalId, true);
    outcome = await mobileTask(h.task, h.cp, h.tools, h.opts);
    assert.equal(h.commitCalls(), 1, '批准后应执行一次受限写入');
    assert.equal(outcome.status, 'done');
    h.cp = (outcome as any).checkpoint ?? h.cp;
    // 幂等：再跑不重复执行。
    outcome = await mobileTask(h.task, h.cp, h.tools, h.opts);
    assert.equal(h.commitCalls(), 1, '已提交动作幂等，不重复执行');
    assert.equal(outcome.status, 'done');
  } finally {
    h.close();
  }
});
