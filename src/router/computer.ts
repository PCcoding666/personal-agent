// 用户点名要用云电脑办一件事时直接建任务，不依赖模型判断。
// 这条规则排在模型之前，所以只认很明确的说法；拿不准的都放过去，交给后面的规则和模型。
import type { RouterDecision } from '../core/types.ts';

const NAME = '(?:云电脑|云端电脑|云桌面|云端桌面|云端浏览器)';
// 「用云电脑查一下……」「请在云端浏览器里打开……」「让云电脑帮我下载……」
const LEAD = new RegExp(`^(?:请|麻烦|帮我|帮忙)?\\s*(?:用|使用|让|在|通过)\\s*(?:我的|那台)?${NAME}(?:上|里|中)?[，,\\s]*(?:帮我|帮忙|给我|替我|去)?[，,\\s]*`, 'u');
// 目标要以一个办事的动词开头。「用云电脑安全吗」「让云电脑停下来」「在云电脑上的任务跑完了没」这类
// 问云电脑本身、管理已有任务的话都不以这些词开头，不会被截走。
const ACTION = /^(?:查|搜|找|打开|访问|浏览|下载|登录|看(?!起来|来|样子|上去)|读|整理|统计|比较|对比|汇总|总结|截|运行|执行|跑一?下|写|保存|翻译|检查|核对|监控|抓取|收集|调研|研究)/u;
// 工作台「交给云电脑」输入框用的写法：冒号后面整段都是目标，不再猜。
const EXPLICIT = /^用云电脑[:：]\s*/u;

function task(goal: string): RouterDecision {
  return {
    action: 'new_task',
    kind: 'computer_task',
    title: `云电脑：${goal.replace(/\s+/g, ' ').slice(0, 24)}`,
    args: { goal },
    ack: '好的，我在云电脑上处理，完成后把结论和来源发给你。',
  };
}

const CROSS_CHANNEL = /(?:，|,|。|\s)(?:再|然后|接着|之后|最后|顺便).*(?:手机|App|美团|小象|淘宝|京东|大众点评|12306|高德|携程|加购|下单|订位|取号|打电话)/iu;

export function computerDecision(text: string): RouterDecision | undefined {
  const explicit = text.match(EXPLICIT);
  if (explicit) {
    const goal = text.slice(explicit[0].length).trim();
    return goal.length >= 2 ? task(goal) : undefined;
  }
  const lead = text.match(LEAD);
  if (!lead) return undefined;
  const goal = text.slice(lead[0].length).trim();
  if (goal.length < 4 || !ACTION.test(goal) || CROSS_CHANNEL.test(goal)) return undefined;
  return task(goal);
}
