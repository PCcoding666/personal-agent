// 属性测试 o：Router 无效输出（24a0915）。harness 事件的无效输出一律忽略，不再把原始 JSON 发给用户；
// 模型把任务类型写在 action 里（{"action":"follow_up"}）视为 new_task + kind。
// 锚点：test/weixin.test.ts「Router 解析：action 写成任务类型视为 new_task；harness 事件的无效输出不回给用户」、
//       test/control.test.ts「Router 输出解析：别名归一、非法输出退化为回复」。
// 契约：
//   1. 非 dm 事件（harness/schedule/system）的无效输出 → ignore(router_output_invalid)，绝不回复原始 JSON。
//   2. dm 的无效 JSON（完整花括号）→ 固定提示；纯文本/非 JSON → 原样回复（逐条唯一文本对应）。
//   3. kind-in-action 归一为 new_task；标题/ack 逐条保留；harness 别名归一；subscribe 只留字符串；
//      append 仅当 taskId 在任务列表里才生效。
import assert from 'node:assert/strict';
import { parseDecision } from '../../src/router/router.ts';
import type { Task } from '../../src/core/types.ts';
import { prop, int, pickOf, record } from './kit.ts';

const token = (n: number) => n.toString(36);
const KINDS = ['run', 'handoff', 'follow_up', 'phone_call', 'mobile_task', 'public_lookup', 'computer_task', 'orchestrate'];
const PLACEHOLDER = '（Router 没有给出有效结果，请换个说法再试）';

/** 完整花括号但结构上必然无效的决策输出（唯一垃圾字段防巧合）。 */
const invalidJson = (n: number): string[] => [
  '{"action":"whatever"}',
  '{"action":"new_task"}',
  '{"action":"reply"}',
  '{"action":"reply","text":42}',
  `{"action":"append","taskId":"task_${token(n)}"}`,
  '{"action":123}',
  '{"action":"follow_up"}',
  `{"action":"mobile_task","title":${n}}`,
];
/** 非 JSON 输出：非 dm 一律忽略；dm 按纯文本原样回复。 */
const nonJson = (n: number): string[] => [
  '{broken json',
  'null',
  '[]',
  '42',
  `模型开小差了 ${token(n)}`,
  '',
  '   ',
];

prop('Router 无效输出：非 dm 事件一律 ignore，绝不把原始 JSON 回给用户', 7271, 200,
  record({ n: int(0, 1_000_000_000), kind: pickOf(['harness', 'schedule', 'system'] as const), json: pickOf([true, false]), idx: int(0, 7) }),
  ({ n, kind, json, idx }) => {
    const raw = json ? invalidJson(n)[idx] : nonJson(n)[idx % 7];
    const d = parseDecision(raw, [], kind);
    assert.deepEqual(d, { action: 'ignore', reason: 'router_output_invalid' }, `无效输出必须忽略：${raw.slice(0, 40)}`);
  },
);

prop('Router 无效输出：dm 无效 JSON 给固定提示，纯文本/非 JSON 原样回复', 7272, 200,
  record({ n: int(0, 1_000_000_000), idx: int(0, 7), mode: pickOf(['invalid-json', 'plain', 'braces-inside', 'non-json']) }),
  ({ n, idx, mode }) => {
    if (mode === 'invalid-json') {
      const d = parseDecision(invalidJson(n)[idx], [], 'dm');
      assert.equal(d.action, 'reply');
      if (d.action === 'reply') assert.equal(d.text, PLACEHOLDER, '无效 JSON 不得原样回显');
    } else if (mode === 'plain') {
      const text = `纯文本回答-${token(n)}  unique`;
      assert.deepEqual(parseDecision(text, [], 'dm'), { action: 'reply', text }, '纯文本必须原样回复');
    } else if (mode === 'braces-inside') {
      const text = `说明 {x-${token(n)}} 结尾`;
      assert.deepEqual(parseDecision(text, [], 'dm'), { action: 'reply', text }, '夹带花括号的普通文本仍原样回复');
    } else {
      const raw = nonJson(n)[idx % 7];
      const expected = raw.trim() === '' ? PLACEHOLDER : raw.trim();
      assert.deepEqual(parseDecision(raw, [], 'dm'), { action: 'reply', text: expected }, '非 JSON 输出按纯文本原样回复（空白给提示）');
    }
  },
);

prop('Router 归一：kind-in-action 视为 new_task，标题/ack/别名/subscribe 逐条对应', 7273, 200,
  record({ n: int(0, 1_000_000_000), kind: pickOf(KINDS), withAck: pickOf([true, false]) }),
  ({ n, kind, withAck }) => {
    const title = `任务-${token(n)}`;
    const ack = `收到-${token(n)}`;
    const raw = JSON.stringify({
      action: kind, title, ack: withAck ? ack : undefined,
      args: { harness: 'Claude', from: 'claude code', to: 'Codex', keep: `v-${token(n)}` },
      subscribe: [`s-${token(n)}`, 42, 's2', null],
    });
    const d = parseDecision(raw, [], 'harness');
    assert.equal(d.action, 'new_task', 'kind-in-action 必须归一为 new_task');
    if (d.action !== 'new_task') return;
    assert.equal(d.kind, kind, '任务类型必须保留');
    assert.equal(d.title, title, '标题逐条对应');
    assert.equal(d.ack, withAck ? ack : undefined, 'ack 逐条对应');
    assert.equal(d.args?.harness, 'claude-code');
    assert.equal(d.args?.from, 'claude-code');
    assert.equal(d.args?.to, 'codex');
    assert.equal(d.args?.keep, `v-${token(n)}`, '无关参数原样保留');
    assert.deepEqual(d.subscribe, [`s-${token(n)}`, 's2'], 'subscribe 只留字符串');
  },
);

prop('Router append：仅任务列表里的 taskId 生效，未知 taskId 视为无效', 7274, 150,
  record({ n: int(0, 1_000_000_000), known: pickOf([true, false]) }),
  ({ n, known }) => {
    const taskId = `task_${token(n)}`;
    const tasks = known ? [{ id: taskId } as Task] : [];
    const raw = JSON.stringify({ action: 'append', taskId, ack: `追加-${token(n)}`, args: { note: `n-${token(n)}` } });
    const d = parseDecision(raw, tasks, 'dm');
    if (known) {
      assert.equal(d.action, 'append');
      if (d.action !== 'append') return;
      assert.equal(d.taskId, taskId, 'taskId 逐条对应');
      assert.equal(d.ack, `追加-${token(n)}`);
      assert.deepEqual(d.args, { note: `n-${token(n)}` });
    } else {
      assert.deepEqual(d, { action: 'reply', text: PLACEHOLDER }, '未知 taskId 的 append 必须无效');
      assert.deepEqual(parseDecision(raw, [], 'harness'), { action: 'ignore', reason: 'router_output_invalid' });
    }
  },
);
