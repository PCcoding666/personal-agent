// 买日用品、问商品价格：直接在手机上的美团超市看商品和价格，不经模型，也不先做网页检索（Issue #40）。
// 只认很明确的说法：以「（帮我）买 / 囤」开头的请求，或者点名超市、美团的问价和问有没有卖。
// 拿不准的（餐厅、票务、出行、指名其他平台、提醒备忘、已经发生的事）都放过去，交给后面的规则和模型。
import type { RouterDecision } from '../core/types.ts';

const UNIT = '条|條|包|盒|瓶|箱|袋|个|個|件|双|雙|卷|支|斤|提|罐|片|只|份|桶|块|套|打';
const COUNT = '\\d+|[一两二三四五六七八九十]+';
const SHOP = '(?:美团超市|小象超市|美团闪购|美团|超市)';
// 句首：「可以帮我」「我想」「帮我去美团超市」
const LEAD = `^(?:请|麻烦你?|可以|能不能|能否)?\\s*(?:你)?(?:帮我|给我|替我|帮忙)?(?:我想|我要|想|要)?(?:去|在)?${SHOP}?(?:里|上)?`;
// 买什么：「帮我买5条一次性内裤」「我想买点纸巾」「囤两箱牛奶」「买个蛋糕」
const BUY = new RegExp(`${LEAD}(?:买|购买|囤)(?:一下|点|些|一些|一点)?\\s*(?:(${COUNT})\\s*(${UNIT}))?\\s*(?:[个個只份件]\\s*)?([^，,。！？?!；;]{1,24})`, 'u');
// 问价格，须点名超市或美团：「美团超市洗衣液多少钱」「帮我去小象超市看看鸡蛋多少钱」
const PRICE = new RegExp(`^(?:请问|帮我|帮忙|麻烦)?(?:去|在)?${SHOP}?(?:里|上)?(?:看看|查查|查一下|看一下|问问)?\\s*([^，,。！？?!；;]{1,20}?)\\s*(?:现在|在?${SHOP}(?:里|上)?)?(?:多少钱|什么价|啥价|价格(?:是)?多少|卖多少)`, 'u');
// 有没有：「看看美团超市有没有纸巾」，须说到超市或卖
const STOCK = /有没有(?:卖)?\s*([^\s，,。！？?!；;]{1,20}?)(?:卖)?(?:[吗嗎呢呀啊]|$|[，,。！？?!])/u;
const TRAILING = /(?:吗|嗎|呢|吧|啊|呀|哈|嘛|给我|回来|过来|送到.*|到家.*|多少钱|什么价|的价格|价格)+$/u;
const POSTFIX_QUANTITY = new RegExp(`^(.+?)\\s*((?:${COUNT})\\s*(?:${UNIT}))$`, 'u');

// 不是超市商品：吃饭外卖、票务出行、金融、虚拟商品、礼物、指名其他平台或云电脑、提醒备忘，以及在问为什么、问历史的话。
const NOT_GROCERY = new RegExp([
  '餐厅|饭店|吃饭|外卖|买单|一杯|奶茶|咖啡店|瑞幸|星巴克|喜茶|堂食|订位|订座|排队|取号|人均',
  '票|演唱会|电影|演出|大会|活动|报名|课程|火车|高铁|航班|酒店|民宿|打车|机场',
  '会员|充值|话费|流量|游戏|基金|股票|理财|保险|比特币|黄金|汇率|房子|买房|买车|汽车|服务器|域名|礼物|鲜花|一束|束花|送给|送(?:女|男|妈|爸|朋友|老师|领导|同事|人)',
  '淘宝|京东|拼多多|抖音|天猫|闲鱼|盒马|叮咚|朴朴|山姆|饿了么|云电脑|官网',
  '为什么|为啥|怎么回事|之前|刚才|订单|记录|提醒|记一下|备忘|不用|别买|已经|还是|方案|调研',
  '电话|打给|座位|位子|空位|费|房租|租金|快递|维修|开门|关门|营业|几点',
].join('|'), 'u');

export interface ShoppingTarget { productQuery: string; quantity?: string }

export function shoppingTarget(text: string): ShoppingTarget | undefined {
  // 「三十块钱的水果」里的钱数不是数量。
  const t = text.trim().replace(/(?:\d+|[一两二三四五六七八九十百]+)\s*块钱?的/gu, '');
  if (!t || t.length > 120 || NOT_GROCERY.test(t)) return undefined;
  let query: string | undefined, quantity: string | undefined;
  const buy = t.match(BUY);
  if (buy) {
    query = buy[3];
    if (buy[1] && buy[2]) quantity = buy[1] + buy[2];
  } else if (new RegExp(SHOP, 'u').test(t)) {
    query = t.match(PRICE)?.[1] ?? t.match(STOCK)?.[1];
  } else if (/卖/u.test(t)) {
    query = t.match(STOCK)?.[1];
  }
  query = query?.replace(TRAILING, '').replace(new RegExp(`^${SHOP}(?:里|上|的)?`, 'u'), '').trim();
  // 「一次性内裤5条」：数量写在后面
  const post = query?.match(POSTFIX_QUANTITY);
  if (post && !quantity) { query = post[1]; quantity = post[2].replace(/\s+/gu, ''); }
  query = query?.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '').trim();
  // 「买什么好」「买东西」「买了纸巾吗」这类没有具体商品或说的是已经买过的，不接。
  if (!query || query.length < 2 || /^(?:什么|东西|啥|哪个|哪些|这个|那个|这件|那件|了|过)/u.test(query)) return undefined;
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
