// 用户点名要用云电脑时直接建任务，不依赖模型判断。
import type { RouterDecision } from '../core/types.ts';

const NAME = '(?:云电脑|云端电脑|云桌面|云端桌面|云端浏览器)';
// 「用云电脑查一下……」「在云端浏览器里打开……」「让云电脑帮我……」
const LEAD = new RegExp(`^(?:请|麻烦|帮我|帮忙|你)?\\s*(?:用|使用|在|让|通过|打开)\\s*(?:我的|那台)?${NAME}(?:上|里|中)?[，,：:\\s]*(?:帮我|帮忙|给我|替我|去)?[，,：:\\s]*`, 'u');
// 问云电脑本身（是什么、怎么用、现在什么状态）不是要它办事。
const ABOUT = /^(?:是什么|是啥|怎么用|如何使用|能做什么|能干什么|可以做什么|有什么用|在线吗|开着吗|还在吗|的?状态|现在怎么样|[吗呢？?])/u;

export function computerDecision(text: string): RouterDecision | undefined {
  const lead = text.match(LEAD);
  if (!lead) return undefined;
  const goal = text.slice(lead[0].length).trim();
  if (goal.length < 2 || ABOUT.test(goal)) return undefined;
  return {
    action: 'new_task',
    kind: 'computer_task',
    title: `云电脑：${goal.replace(/\s+/g, ' ').slice(0, 24)}`,
    args: { goal },
    ack: '好的，我在云电脑上处理，完成后把结论和来源发给你。',
  };
}
