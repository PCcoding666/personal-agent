// 强实时移动端意图识别与手机离线/暂停降级文案（纯函数，供 Router、快轨与控制服务共用）。
import type { MobileFallback, TaskDegradation } from '../core/types.ts';
import { looksLikePrivateIdentity } from '../private/identity.ts';

// 涉及写入、下单、订座、取号、私密填写、发消息、跨多 App 协作的任务不走只读直通，一律交完整 Router 与审批链路
export const FAST_MOBILE_UNSAFE_RE =
  /(?:付款|支付|下(?:一?个)?单|结算|提交订单|买单|加购|购物车|订(?:一?[个张桌间])?(?:座|位|桌|房|单)|预订|预定|预约|取号|排号|(?:取|排|拿)(?:一?[个张]|(?:\d+|[一二两三四五六七八九十]+)人?){1,2}(?:排队)?号|报名|填表|登录|注册|发(?:送)?(?:一?[个条句])?(?:消息|信息|微信|短信)|发给|发送给|评论|点赞|收藏|转发|私密|身份证|手机号|银行卡|密码|验证码|云电脑|codex|claude|dsh|代码|仓库|git)/iu;

export const FAST_READONLY_SUFFIX_RE = /（只读查询，不预订、不下单、不付款）\s*$/u;

const TAXI_WORD = '(?:打(?:个|辆)?车|打的|叫(?:个|辆)?车|网约车|滴滴|快车|专车|出租车)';
const PRICE_ASK = '(?:多少钱|大概多少|什么价|价格|价钱|费用|车费|贵不贵|几块钱|要多少|要花多少|卖多少)';

export const ROUTE_QUERY_HINT_RE = new RegExp(
  `(?:交通路线|最短的?路[线径]|最快的?路[线径]|怎么去|怎么走|导航去|坐地铁|${TAXI_WORD}去|公交路线|地铁和打车|地铁.{0,8}打车|打车.{0,8}地铁|交通方式|通勤|从.{0,10}(?:当前|现在).{0,4}位置.{0,4}去|(?:去|到)[^，,。！？\\s]{1,18}(?:比较方便|方便吗|怎么最方便|要多久|多长时间|要多长时间|几分钟|坐什么车|怎么坐车|${TAXI_WORD}.{0,6}${PRICE_ASK}|坐地铁)|${TAXI_WORD}(?:去|到)[^，,。！？\\s]{1,18}.{0,10}${PRICE_ASK})`,
  'u',
);

export const DINING_QUERY_HINT_RE =
  /(?:餐厅|粤菜|顺德菜|川菜|湘菜|火锅|潮汕|烧烤|日料|茶餐厅|招牌菜|菜单|附近美食|评分最高)/u;

export const IMPLICIT_DINING_MOBILE_RE =
  /(?:附近.{0,12}(?:餐厅|菜|美食|火锅|评分)|招牌菜|差评|人均\s*\d+)/u;

export const DELIVERY_QUERY_HINT_RE = new RegExp(
  `(?:(?:外卖|闪购|跑腿|配送费|起送价|满减).{0,16}(?:${PRICE_ASK}|便宜|对比|比价)|(?:点|买|叫).{0,14}外卖.{0,12}${PRICE_ASK}|${PRICE_ASK}.{0,8}(?:外卖|配送费|闪购)|(?:点|买|叫)(?:一?[杯份碗个单])?[^，,。！？\\s]{0,10}(?:奶茶|咖啡|喜茶|霸王茶姬|瑞幸|星巴克|蜜雪冰城|奈雪|一点点|茶百道|古茗|麦当劳|肯德基|汉堡王|必胜客|塔斯汀|炸鸡|麻辣烫|夜宵).{0,10}${PRICE_ASK}|(?:盒马|小象超市|叮咚买菜|美团买菜|美团闪购|美团外卖|饿了么).{0,18}(?:${PRICE_ASK}|有货吗|还有货|多久送到|配送))`,
  'u',
);

export const STORE_LIVE_HINT_RE =
  /(?:(?:排队|排多久|等位|几桌|叫号|现在排)|(?:到店价|门店(?:实时)?价|店里(?:现在)?(?:多少钱|什么价)|团购(?:多少钱|大概多少|什么价|价))|(?:附近.{0,12}(?:餐厅|菜|美食|火锅|烧烤|日料|早茶|茶餐厅|评分)|招牌菜|差评|人均\s*\d+))/u;

const WEB_SHOPPING_EXPLICIT_RE = /在网上.{0,16}(?:卖|价格|多少钱|查)/u;
const PURE_PUBLIC_KNOWLEDGE_RE =
  /(?:天气|气温|降雨|下雨|下雪|降雪|下暴雨|冷不冷|热不热|几度|台风|空气质量|pm2\.5|汇率|(?:美元|欧元|日元|港币|英镑)(?:对|兑)人民币|油价|股价|市值|金价|放假|节假日|限行|限号|航班动态|几点日出|几点日落|什么时候上映|最新新闻|热搜|官网|开放时间)/iu;

export type RealtimeIntentCategory = 'ride_price' | 'delivery_price' | 'store_live';

export interface RealtimeMobileIntent {
  category: RealtimeIntentCategory;
  appName: string;
  expectedPackage: string;
}

export function stripAppTitlePrefix(text: string, appName?: string): string {
  let out = text.trim();
  if (appName) {
    const escaped = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^(?:${escaped}：\\s*)+`, 'u');
    out = out.replace(re, '');
  }
  return out.replace(/^(?:微信发信：|\S{2,6}地图：)\s*(?=\S{2,6}地图：)/u, '').trim();
}

/** 识别打车/出行实时价、外卖/闪购/即时零售实时价、到店排队/门店实时价/附近餐厅等强实时移动端诉求。 */
export function detectRealtimeMobileIntent(text: string): RealtimeMobileIntent | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (FAST_MOBILE_UNSAFE_RE.test(trimmed.replace(/\s+/gu, '')) || looksLikePrivateIdentity(trimmed)) {
    return undefined;
  }
  if (WEB_SHOPPING_EXPLICIT_RE.test(trimmed)) return undefined;
  if (ROUTE_QUERY_HINT_RE.test(trimmed)) {
    if (/百度地图/u.test(trimmed) && !/高德/u.test(trimmed)) {
      return { category: 'ride_price', appName: '百度地图', expectedPackage: 'com.baidu.BaiduMap' };
    }
    return { category: 'ride_price', appName: '高德地图', expectedPackage: 'com.autonavi.minimap' };
  }
  if (DELIVERY_QUERY_HINT_RE.test(trimmed)) {
    if (/饿了么/u.test(trimmed) && !/美团/u.test(trimmed)) {
      return { category: 'delivery_price', appName: '饿了么', expectedPackage: 'me.ele' };
    }
    if (/盒马/u.test(trimmed) && !/美团|饿了么/u.test(trimmed)) {
      return { category: 'delivery_price', appName: '盒马', expectedPackage: 'com.wudaokou.hippo' };
    }
    if (/小象超市/u.test(trimmed) && !/美团|饿了么/u.test(trimmed)) {
      return { category: 'delivery_price', appName: '小象超市', expectedPackage: 'com.meituan.retail.v.android' };
    }
    if (/叮咚买菜/u.test(trimmed) && !/美团|饿了么/u.test(trimmed)) {
      return { category: 'delivery_price', appName: '叮咚买菜', expectedPackage: 'com.yaya.zone' };
    }
    return { category: 'delivery_price', appName: '美团', expectedPackage: 'com.sankuai.meituan' };
  }
  if (STORE_LIVE_HINT_RE.test(trimmed) && !PURE_PUBLIC_KNOWLEDGE_RE.test(trimmed)) {
    if (/大众点评|点评/u.test(trimmed) && !/美团/u.test(trimmed)) {
      return { category: 'store_live', appName: '大众点评', expectedPackage: 'com.dianping.v1' };
    }
    return { category: 'store_live', appName: '美团', expectedPackage: 'com.sankuai.meituan' };
  }
  return undefined;
}

export function buildMobileFallbackFromIntent(
  goal: string,
  intent: { appName: string; expectedPackage: string },
): MobileFallback {
  const cleanGoal = stripAppTitlePrefix(goal, intent.appName);
  return {
    title: `${intent.appName}：${cleanGoal.replace(/\s+/g, ' ').slice(0, 26)}`,
    args: {
      goal: `${cleanGoal}${FAST_READONLY_SUFFIX_RE.test(cleanGoal) ? '' : '（只读查询，不预订、不下单、不付款）'}`,
      scenario: 'generic_mobile',
      appName: intent.appName,
      expectedPackage: intent.expectedPackage,
      visionMode: 'on_demand',
    },
  };
}

export function isTaskDegradation(value: unknown): value is TaskDegradation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.from !== 'mobile') return false;
  if (v.reason !== 'phoneOffline' && v.reason !== 'phonePaused') return false;
  if (v.detail !== undefined && typeof v.detail !== 'string') return false;
  if (v.appName !== undefined && typeof v.appName !== 'string') return false;
  if (v.category !== undefined && !['ride_price', 'delivery_price', 'store_live'].includes(String(v.category))) return false;
  if (v.targetKind !== undefined && !['public_lookup', 'computer_task'].includes(String(v.targetKind))) return false;
  if (v.channel !== undefined && !['lab', 'external'].includes(String(v.channel))) return false;
  return true;
}

function appMention(appName?: string): string {
  const clean = appName?.trim();
  return clean ? `「${clean}」` : ' App ';
}

function wordingFor(degradation: TaskDegradation) {
  const isStoreLive = degradation.category === 'store_live';
  const isComputer = degradation.targetKind === 'computer_task';
  const isExternal = degradation.channel === 'external';
  const capability = isStoreLive ? '查询当前排队或门店实时状态' : '查询实时价格';
  const sourceLabel = isComputer
    ? '云电脑浏览器参考结果'
    : (isStoreLive ? '公开网页参考信息' : '公开网页参考估算');
  const notLive = isStoreLive ? '并非当前实时排队或门店状态' : '并非实时报价';
  const retryGoal = isStoreLive ? '改查实时状态' : '改查实时价';
  const retryAction = isExternal
    ? (degradation.reason === 'phonePaused' ? `恢复手机后重新发我一次即可${retryGoal}` : `连上手机后重新发我一次即可${retryGoal}`)
    : (degradation.reason === 'phonePaused' ? `恢复手机后点「重试」可${retryGoal}` : `连上手机后点「重试」可${retryGoal}`);
  return { capability, sourceLabel, notLive, retryAction };
}

export function formatDegradedAck(
  degradation: TaskDegradation,
  targetKind: 'public_lookup' | 'computer_task',
): string {
  const app = appMention(degradation.appName);
  const { capability } = wordingFor({ ...degradation, targetKind });
  const channelText = targetKind === 'computer_task'
    ? '已为你改用云电脑浏览器查询。'
    : '先为你改用公开网页检索。';
  if (degradation.reason === 'phonePaused') {
    return `手机当前不可用（手机任务已暂停），无法打开${app}${capability}，${channelText}`;
  }
  const detail = degradation.detail?.trim();
  const reasonText = detail ? `未连接/不在线，${detail}` : '未连接/不在线';
  return `手机当前不可用（${reasonText}），无法打开${app}${capability}，${channelText}`;
}

export function formatDegradedResult(summary: string, degradation: TaskDegradation): string {
  const trimmed = summary.trim();
  if (/^(?:手机离线|手机当前(?:已暂停|未连接|不可用))/.test(trimmed)) return trimmed;
  const app = appMention(degradation.appName);
  const { capability, sourceLabel, notLive, retryAction } = wordingFor(degradation);
  const lead = degradation.reason === 'phonePaused' ? '手机当前已暂停' : '手机离线';
  const prefix = `${lead}，无法打开${app}${capability}。以下仅为${sourceLabel}，${notLive}；${retryAction}。`;
  return trimmed ? `${prefix}\n\n${trimmed}` : prefix;
}

export function formatDegradedFailure(error: string, degradation: TaskDegradation): string {
  const trimmed = error.trim();
  if (/^(?:手机离线|手机当前(?:已暂停|未连接|不可用))/.test(trimmed)) return trimmed;
  const app = appMention(degradation.appName);
  const { capability, sourceLabel, retryAction } = wordingFor(degradation);
  const suffix = trimmed ? `（${trimmed}）` : '';
  const lead = degradation.reason === 'phonePaused' ? '手机当前已暂停' : '手机当前未连接/不在线';
  return `${lead}，无法打开${app}${capability}；改用${sourceLabel}也未完成${suffix}。${retryAction}。`;
}
