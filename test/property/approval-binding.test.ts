// 属性测试 a：审批内容绑定（#45 / 2a1e682）。
// 锚点：test/control.test.ts「审批绑定内容哈希」、test/two-phase-mobile.test.ts。
// stableStringify 未导出，经公开的 contentHash / createApproval / isApprovalValid 契约验证。
import assert from 'node:assert/strict';
import { Store, contentHash, type Clock } from '../../src/control/store.ts';
import { prop, record, looseRecord, option, jsonValue, int, nat, pickOf, Rng, type Gen } from './kit.ts';

const OWNER = 'me';
const T0 = new Date('2026-11-01T01:00:00Z');

interface PlanBox { plan: Record<string, unknown>; permSeed: number }

const genPlan: Gen<PlanBox> = record({
  plan: looseRecord(pickOf(['goal', 'cwd', 'prompt', 'args', 'harness', 'nested', 'k1', 'k2', '中文键']), option(jsonValue(2), 0.15), 1, 6),
  permSeed: nat(0xffff_ffff),
});

/** 深度键置换：数组顺序是语义，保持不变；对象键洗牌。 */
function deepPermute(value: unknown, rng: Rng): unknown {
  if (Array.isArray(value)) return value.map((v) => deepPermute(v, rng));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of rng.shuffle(Object.keys(obj))) out[key] = deepPermute(obj[key], rng);
    return out;
  }
  return value;
}

type Path = (string | number)[];
function leafPaths(value: unknown, prefix: Path = []): Path[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => leafPaths(v, [...prefix, i]));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.keys(obj).filter((k) => obj[k] !== undefined).flatMap((k) => leafPaths(obj[k], [...prefix, k]));
  }
  return value === undefined ? [] : [prefix];
}
function getAt(value: unknown, path: Path): unknown {
  return path.reduce<any>((acc, key) => acc?.[key], value);
}
function setAt(value: unknown, path: Path, next: unknown): unknown {
  if (!path.length) return next;
  const [head, ...rest] = path;
  if (Array.isArray(value)) {
    const copy = [...value];
    copy[head as number] = setAt(value[head as number], rest, next);
    return copy;
  }
  const obj = { ...(value as Record<string, unknown>) };
  obj[head as string] = setAt(obj[head as string], rest, next);
  return obj;
}

/** 语义变更：改一个已定义叶子；没有叶子时新增一个已定义键。 */
function mutatePlan(plan: Record<string, unknown>, rng: Rng): Record<string, unknown> {
  const paths = leafPaths(plan);
  if (!paths.length) return { ...plan, __mutant__: 'added' };
  const path = rng.pick(paths);
  const leaf = getAt(plan, path);
  let next: unknown;
  if (typeof leaf === 'number') next = leaf + 1;
  else if (typeof leaf === 'string') next = leaf + '改';
  else if (typeof leaf === 'boolean') next = !leaf;
  else if (leaf === null) next = '非空';
  else if (Array.isArray(leaf)) next = [...leaf, '追加'];
  else next = { changed: true };
  return setAt(plan, path, next) as Record<string, unknown>;
}

function fakeClock(): { now: Clock; advance: (ms: number) => void; set: (d: Date) => void } {
  let current = new Date(T0);
  return { now: () => current, advance: (ms) => { current = new Date(current.getTime() + ms); }, set: (d) => { current = d; } };
}

prop('contentHash：JSON 往返与深度键置换后哈希稳定（含 undefined 值键）', 4501, 200, genPlan, ({ plan, permSeed }) => {
  const h0 = contentHash(plan);
  const roundTrip = JSON.parse(JSON.stringify(plan));
  assert.equal(contentHash(roundTrip), h0, 'JSON 往返（检查点落库）后哈希必须不变');
  const permuted = deepPermute(plan, new Rng(permSeed));
  assert.equal(contentHash(permuted), h0, '对象键置换后哈希必须不变');
  // undefined 值键不构成语义：新增/删除都不改哈希。
  assert.equal(contentHash({ ...plan, __undef__: undefined }), h0);
});

prop('contentHash：任何语义变更都改变哈希', 4502, 200, genPlan, ({ plan, permSeed }) => {
  const mutated = mutatePlan(plan, new Rng(permSeed));
  assert.notEqual(contentHash(mutated), contentHash(plan), '语义变更后哈希必须不同');
});

prop('审批绑定：置换/往返内容仍有效，语义变更立即失效', 4503, 200, genPlan, ({ plan, permSeed }) => {
  const clock = fakeClock();
  const store = new Store(':memory:', clock.now);
  try {
    const task = store.createTask(OWNER, '手机任务', 'mobile_task', 'dm');
    const id = store.createApproval(task.id, OWNER, '预览审批', plan, 30 * 60_000);
    assert.equal(store.decideApproval(id, true).state, 'approved');
    assert.ok(store.isApprovalValid(id, plan), '原始内容必须有效');
    assert.ok(store.isApprovalValid(id, deepPermute(plan, new Rng(permSeed))), '键置换后必须有效');
    assert.ok(store.isApprovalValid(id, JSON.parse(JSON.stringify(plan))), 'JSON 往返后必须有效');
    assert.equal(store.isApprovalValid(id, mutatePlan(plan, new Rng(permSeed))), false, '语义变更后必须失效');
    assert.equal(store.isApprovalValid(id, { ...plan, __undef__: undefined }), true, 'undefined 值键不算语义变更');
  } finally {
    store.close();
  }
});

prop('审批过期边界：恰好到期仍有效，过 1ms 失效；待审批过期同边界', 4504, 200,
  record({ ttl: int(1, 120), extraMs: int(0, 5000), permSeed: nat(0xffff_ffff) }),
  ({ ttl, extraMs }) => {
    const clock = fakeClock();
    const store = new Store(':memory:', clock.now);
    try {
      const task = store.createTask(OWNER, '手机任务', 'mobile_task', 'dm');
      const plan = { goal: '订位', partySize: 4 };
      const ttlMs = ttl * 60_000;
      const expiresAt = new Date(T0.getTime() + ttlMs);
      // 全部审批都在 T0 创建，到期时刻一致，便于精确卡边界。
      const id = store.createApproval(task.id, OWNER, '预览', plan, ttlMs);
      const atBoundary = store.createApproval(task.id, OWNER, '边界', plan, ttlMs);
      const pastBoundary = store.createApproval(task.id, OWNER, '过期', plan, ttlMs);
      const pending = store.createApproval(task.id, OWNER, '待决', plan, ttlMs);
      store.decideApproval(id, true);

      clock.set(expiresAt);
      assert.ok(store.isApprovalValid(id, plan), '恰好到期时刻（now == expires_at）仍有效');
      assert.equal(store.decideApproval(atBoundary, true).state, 'approved', '恰好到期仍可批准');
      store.expirePendingApprovals();
      assert.equal(store.getApproval(pending)?.state, 'pending', '恰好到期时刻待审批仍 pending');

      clock.set(new Date(expiresAt.getTime() + 1));
      assert.equal(store.isApprovalValid(id, plan), false, '超过到期时刻即失效');
      assert.equal(store.decideApproval(pastBoundary, true).state, 'expired', '过 1ms 批准落为 expired');
      assert.equal(store.isApprovalValid(pastBoundary, plan), false);
      clock.set(new Date(expiresAt.getTime() + 1 + extraMs));
      store.expirePendingApprovals();
      assert.equal(store.getApproval(pending)?.state, 'expired');
      assert.throws(() => store.decideApproval(pending, true), /审批已处理：expired/);
    } finally {
      store.close();
    }
  });
