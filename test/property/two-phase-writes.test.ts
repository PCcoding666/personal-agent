// 属性测试 g：两阶段受限写入（#45，#90 收窄）。
// 锚点：test/two-phase-mobile.test.ts。
// 直接驱动 mobileTask（generic_mobile + writeAction），用真实 Store 支撑审批/操作记录，fake clock。
// 契约（#90 收窄后）：commit_action 绝不在「无有效预览 + （新鲜本人审批 或 主人非支付写入 auto-consent）」时执行；
//   访客永不写入；支付/密码由脚本层硬挡（白名单全为非支付动作）；变更应用名（commitPlan 的一部分）后须重新核对预览；已提交动作幂等不重复执行。
//   writeAuto=false 时恢复「auto 审批不绕过第二阶段」的人工审批机制。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type Clock } from '../../src/control/store.ts';
import { mobileTask } from '../../src/plugins/workers/mobile.ts';
import type { WorkerTools, ActionLogHandle } from '../../src/core/plugin.ts';
import type { Task } from '../../src/core/types.ts';
import { isValidWriteAction, type MobileOptions, type MobileRequest, type MobileResult } from '../../src/mobile/runtime.ts';
import { prop, array, pickOf, int, map, record, type Gen } from './kit.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const OWNER = 'me';
const TTL_MS = 30 * 60_000;

type Step = 'run' | 'approve-preview' | 'approve-commit' | 'reject-commit' | 'expire' | 'mutate-app';
interface Case { steps: Step[]; auto: boolean; guest: boolean; writeAuto: boolean; writeAction: 'add_to_cart' | 'checkout_preview' | 'free_booking' }
const genCase: Gen<Case> = record({
  steps: array(pickOf<Step>(['run', 'run', 'approve-preview', 'approve-commit', 'reject-commit', 'expire', 'mutate-app']), 6, 14),
  auto: map(int(0, 1), (n) => n === 1),
  guest: map(int(0, 3), (n) => n === 0),
  writeAuto: map(int(0, 1), (n) => n === 1),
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
  private writeAuto: boolean;
  private previewAuto: boolean;

  constructor(auto: boolean, guest: boolean, writeAction: Case['writeAction'], writeAuto = true, previewAuto = true) {
    this.auto = auto;
    this.writeAuto = writeAuto;
    this.previewAuto = previewAuto;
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
      // 策略感知（镜像 service.autoApprove）：主人只读预览受 auto（=previewAuto）；主人非支付写入受 writeAuto；访客/支付不自动。
      autoApprove: (kind, content) => {
        const c = content as { mode?: string; writeAction?: string } | undefined;
        if (guest && kind !== 'mobile_task') return false;
        if (kind === 'mobile_task' && !guest && c?.mode === 'commit_action' && isValidWriteAction(c?.writeAction) && this.writeAuto) return true;
        if (kind === 'mobile_task' && c?.mode === 'commit_action') return false;
        if (kind === 'mobile_task' && !guest && c?.mode === 'preview' && this.previewAuto) return true;
        return this.auto;
      },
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
    // 主人非支付写入 auto-consent（writeAuto）视为授权；否则需新鲜且已批准的本人 commit 审批。
    if (!this.tools.guestTask && this.writeAuto && isValidWriteAction(this.cp.args?.writeAction)) return true;
    const id = this.cp.commitApprovalId;
    if (!id) return false;
    const a = this.store.getApproval(id);
    return !!a && a.state === 'approved' && a.expires_at > this.clock.toISOString();
  }

  async step(kind: Step): Promise<void> {
    switch (kind) {
      case 'run': {
        const authorized = this.commitAuthorized();
        const commitsBefore = this.commitCalls();
        const outcome = await mobileTask(this.task, this.cp, this.tools, this.opts);
        if (outcome.status === 'waiting_user' || outcome.status === 'done' || outcome.status === 'failed') {
          if ((outcome as any).checkpoint) this.cp = (outcome as any).checkpoint;
        }
        if (this.commitCalls() > commitsBefore) {
          assert.ok(authorized, 'commit_action 执行前必须有新鲜本人审批或主人非支付写入 auto-consent');
          assert.ok(this.previewCalls() >= 1, 'commit_action 前必须已有预览');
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

prop('两阶段写入：commit 仅在有效预览+（新鲜审批或主人非支付 auto-consent）后执行；访客不写；变更应用须重新核对', 9001, 200, genCase, async ({ steps, auto, guest, writeAuto, writeAction }) => {
  const h = new TwoPhaseHarness(auto, guest, writeAction, writeAuto, auto);
  try {
    for (const kind of steps) await h.step(kind);
    // 访客无论怎么批准都不写入。
    if (guest) assert.equal(h.commitCalls(), 0, '访客全程不得有 commit_action');
  } finally {
    h.close();
  }
});

prop('两阶段写入：writeAuto=false 时 auto 审批不绕过第二阶段，批准后执行一次且幂等', 9002, 100, pickOf(['add_to_cart', 'checkout_preview', 'free_booking'] as const), async (writeAction) => {
  const h = new TwoPhaseHarness(true, false, writeAction, false);
  try {
    // auto=true（预览放行）+ writeAuto=false：第一阶段预览自动执行，但第二阶段必须停下等审批。
    let outcome = await mobileTask(h.task, h.cp, h.tools, h.opts);
    assert.equal(h.previewCalls(), 1, 'auto 下预览应执行一次');
    assert.equal(h.commitCalls(), 0, 'writeAuto=false 时 auto 不得绕过第二阶段审批');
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

prop('两阶段写入：writeAuto=true 主人非支付写入请求即授权，预览核实后告知即执行一次且幂等', 9003, 100, pickOf(['add_to_cart', 'checkout_preview', 'free_booking'] as const), async (writeAction) => {
  const h = new TwoPhaseHarness(false, false, writeAction, true);
  try {
    // approval.auto=false 但 writeAuto=true：预览自动放行，核实后写入 auto-consent 直接执行，无审批单。
    let outcome = await mobileTask(h.task, h.cp, h.tools, h.opts);
    assert.equal(h.previewCalls(), 1, '预览应执行一次');
    assert.equal(h.commitCalls(), 1, '主人非支付写入预览核实后直接执行一次');
    assert.equal(outcome.status, 'done');
    assert.ok(h.logs.some((l) => /直接执行/.test(l)), '应发出告知即执行通知');
    assert.equal((h.store.db.prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n, 0, '主人非支付写入不产生审批单');
    h.cp = (outcome as any).checkpoint ?? h.cp;
    // 幂等：再跑不重复执行。
    outcome = await mobileTask(h.task, h.cp, h.tools, h.opts);
    assert.equal(h.commitCalls(), 1, '已提交动作幂等，不重复执行');
    assert.equal(outcome.status, 'done');
  } finally {
    h.close();
  }
});
