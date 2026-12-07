// 买日用品、问商品价格：直接在手机上的美团超市看商品和价格，不经模型，也不先做网页检索（Issue #40）。
// 只认很明确的说法；拿不准的（餐厅、外卖、票务、出行、指名其他平台）都放过去，交给后面的规则和模型。
import type { RouterDecision } from '../core/types.ts';

const UNIT = '条|包|盒|瓶|箱|袋|个|件|双|卷|支|斤|提|罐|片|只|份|桶|块|套';
const COUNT = '\\d+|[一两二三四五六七八九十]+';
// 买什么：「帮我买5条一次性内裤」「我想买点纸巾」「囤两箱牛奶」
const BUY = new RegExp(`(?:买|购买|囤)(?:点|些|一些|一点)?\\s*(?:(${COUNT})\\s*(${UNIT}))?\\s*([^\\s，,。！？?!；;]{1,20})`, 'u');
// 问价格：「洗衣液多少钱」「看看抽纸什么价」
const PRICE = /^(?:请问|帮我|帮忙|麻烦)?(?:看看|查查|查一下|看一下|问问)?\s*([^\s，,。！？?!；;]{1,20}?)\s*(?:现在|在美团|美团上|超市里)?(?:多少钱|什么价|啥价|价格(?:是)?多少|卖多少)/u;
// 有没有：「看看美团超市有没有纸巾」
const STOCK = /有没有(?:卖)?\s*([^\s，,。！？?!；;]{1,20}?)(?:卖)?(?:[吗呢呀啊]|$|[，,。！？?!])/u;
const TRAILING = /(?:吗|呢|吧|啊|呀|哈|嘛|给我|回来|过来|送到.*|到家.*)+$/u;

// 不是超市商品：吃饭外卖、票务出行、金融、虚拟商品、指名其他平台或云电脑，以及在问为什么、问历史的话。
const NOT_GROCERY = /餐厅|饭店|吃饭|外卖|买单|一杯|奶茶|咖啡店|瑞幸|星巴克|喜茶|堂食|订位|订座|排队|取号|门票|车票|机票|火车|高铁|航班|酒店|民宿|演出|大会|活动|报名|课程|会员|充值|话费|流量|游戏|基金|股票|理财|保险|房子|买房|买车|汽车|淘宝|京东|拼多多|抖音|天猫|闲鱼|云电脑|官网|为什么|为啥|怎么回事|之前|刚才|订单|电话|打给|打车|座位|位子|空位|费|房租|租金|快递|维修/u;

export interface ShoppingTarget { productQuery: string; quantity?: string }

export function shoppingTarget(text: string): ShoppingTarget | undefined {
  const t = text.trim();
  if (!t || t.length > 120 || NOT_GROCERY.test(t)) return undefined;
  let query: string | undefined, quantity: string | undefined;
  const buy = t.match(BUY);
  if (buy) {
    query = buy[3];
    if (buy[1] && buy[2]) quantity = buy[1] + buy[2];
  } else {
    // 「有没有」很宽（有没有位子、有没有空），只在说到超市或卖的时候才当商品问。
    query = t.match(PRICE)?.[1] ?? (/超市|卖/u.test(t) ? t.match(STOCK)?.[1] : undefined);
  }
  query = query?.replace(TRAILING, '').replace(/^(?:美团超市|美团|超市|小象超市)(?:里|上|的)?/u, '').trim();
  // 「买什么好」「买东西」这类没有具体商品的不接。
  if (!query || query.length < 2 || /^(?:什么|东西|啥|哪个|哪些|一下|这个|那个)/u.test(query)) return undefined;
  return { productQuery: query, ...(quantity ? { quantity } : {}) };
}

export function shoppingDecision(text: string): RouterDecision | undefined {
  const target = shoppingTarget(text);
  if (!target) return undefined;
  return {
    action: 'new_task',
    kind: 'mobile_task',
    title: `美团超市：${target.productQuery}${target.quantity ? ' ×' + target.quantity : ''}`.slice(0, 40),
    args: { goal: text.trim(), scenario: 'meituan_shopping', ...target },
    ack: `好的，我在手机上的美团超市看看「${target.productQuery}」的价格，只看不下单。`,
  };
}
