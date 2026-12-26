// 全双工工作台与 /lab 共享的 0ms 确定性只读直通路由器（纯函数，无状态）：
// 将高确定性单 App 只读查询与公开网页查询跳过慢 Router 直通对应通道，同时严格拦截写入/私密/跨应用请求。
import { looksLikePrivateIdentity } from '../private/inbox.ts';
import { isTaskStatusQuery, isWeChatSendRequest } from './live-sidecar.ts';

export const FAST_MOBILE_APPS: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/美团/u, '美团', 'com.sankuai.meituan'],
  [/大众点评|点评/u, '大众点评', 'com.dianping.v1'],
  [/高德(?:地图)?/u, '高德地图', 'com.autonavi.minimap'],
  [/百度地图/u, '百度地图', 'com.baidu.BaiduMap'],
  [/淘宝/u, '淘宝', 'com.taobao.taobao'],
  [/京东/u, '京东', 'com.jingdong.app.mall'],
  [/携程/u, '携程', 'ctrip.android.view'],
  [/12306|铁路12306/u, '12306', 'com.MobileTicket'],
  [/小红书/u, '小红书', 'com.xingin.xhs'],
  [/哔哩哔哩|b站|bilibili/iu, '哔哩哔哩', 'tv.danmaku.bili'],
  [/抖音/u, '抖音', 'com.ss.android.ugc.aweme'],
  [/微博/u, '微博', 'com.sina.weibo'],
  [/今日头条/u, '今日头条', 'com.ss.android.article.news'],
  [/微信/u, '微信', 'com.tencent.mm'],
  [/\bqq\b/iu, 'QQ', 'com.tencent.mobileqq'],
  [/饿了么/u, '饿了么', 'me.ele'],
  [/盒马/u, '盒马', 'com.wudaokou.hippo'],
  [/拼多多/u, '拼多多', 'com.xunmeng.pinduoduo'],
  [/飞猪/u, '飞猪', 'com.taobao.trip'],
  [/去哪儿/u, '去哪儿', 'com.Qunar'],
];

// 涉及写入、下单、订座、取号、私密填写、发消息、跨多 App 协作的任务不走直通，一律交完整 Router 处理
export const FAST_MOBILE_UNSAFE_RE = /(?:付款|支付|下(?:一?个)?单|结算|提交订单|买单|加购|购物车|订(?:一?[个张桌间])?(?:座|位|桌|房|单)|预订|预定|预约|取号|排号|(?:取|排|拿)(?:一?[个张]|(?:\d+|[一二两三四五六七八九十]+)人?){1,2}(?:排队)?号|报名|填表|登录|注册|发(?:送)?(?:一?[个条句])?(?:消息|信息|微信|短信)|发给|发送给|评论|点赞|收藏|转发|私密|身份证|手机号|银行卡|密码|验证码|云电脑|codex|claude|dsh|代码|仓库|git)/iu;
export const FAST_READONLY_SUFFIX_RE = /（只读查询，不预订、不下单、不付款）\s*$/u;

export function stripAppTitlePrefix(text: string, appName?: string): string {
  let out = text.trim();
  if (appName) {
    const escaped = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^(?:${escaped}：\\s*)+`, 'u');
    out = out.replace(re, '');
  }
  return out.replace(/^(?:微信发信：|\S{2,6}地图：)\s*(?=\S{2,6}地图：)/u, '').trim();
}

const ROUTE_QUERY_HINT_RE = /(?:交通路线|最短的?路[线径]|最快的?路[线径]|怎么去|怎么走|导航去|坐地铁|打车去|公交路线|地铁和打车|地铁.{0,8}打车|打车.{0,8}地铁|交通方式|通勤|从.{0,10}(?:当前|现在).{0,4}位置.{0,4}去|(?:去|到)[^，,。！？\s]{1,18}(?:比较方便|方便吗|怎么最方便|要多久|多长时间|要多长时间|几分钟|坐什么车|怎么坐车|打车.{0,4}多少钱|坐地铁))/u;
const DINING_QUERY_HINT_RE = /(?:餐厅|粤菜|顺德菜|川菜|湘菜|火锅|潮汕|烧烤|日料|茶餐厅|招牌菜|菜单|附近美食|评分最高)/u;
const IMPLICIT_DINING_MOBILE_RE = /(?:附近.{0,12}(?:餐厅|菜|美食|火锅|评分)|招牌菜|差评|人均\s*\d+)/u;
const PRESET_MOBILE_SCENARIO_RE = /(?:排队|排多久|等位|几桌|矿泉水|报名)/u;
const SIMPLE_NEARBY_CARD_RE = /附近/u;
const COMPLEX_DINING_FILTER_RE = /(?:评分|人均|预算|\d+\s*元|招牌菜|差评|评价|包间|停车|聚餐|[市省区县路街站店馆城湾港园场院楼](?:附近))/u;
const FAST_PUBLIC_LOOKUP_RE = /(?:天气|气温|降雨|下雨|下雪|降雪|下暴雨|冷不冷|热不热|几度|台风|空气质量|pm2\.5|汇率|(?:美元|欧元|日元|港币|英镑)(?:对|兑)人民币|油价|股价|市值|金价|放假|节假日|限行|限号|航班动态|几点日出|几点日落|什么时候上映|最新新闻|热搜|官网|票价|开放时间|在网上.{0,16}(?:卖|价格|多少钱|查))/iu;

export function buildFastReadOnlyPayload(
  goal: string,
  opts: { mobileEnabled: boolean; mobileOnline?: boolean | 'unknown'; preserveLabPresets?: boolean },
): { liveFastPath: { decision: Record<string, unknown> } } | undefined {
  const trimmed = goal.trim();
  if (!trimmed) return undefined;
  if (opts.mobileEnabled && opts.mobileOnline !== false) {
    const skipForPreset = opts.preserveLabPresets && (
      PRESET_MOBILE_SCENARIO_RE.test(trimmed)
      || (SIMPLE_NEARBY_CARD_RE.test(trimmed) && DINING_QUERY_HINT_RE.test(trimmed) && !COMPLEX_DINING_FILTER_RE.test(trimmed))
    );
    const fastApp = !skipForPreset ? resolveFastMobileApp(trimmed, 'auto') : undefined;
    if (fastApp) {
      const cleanFastGoal = stripAppTitlePrefix(trimmed, fastApp.name);
      return {
        liveFastPath: {
          decision: {
            action: 'new_task',
            kind: 'mobile_task',
            title: `${fastApp.name}：${cleanFastGoal.replace(/\s+/g, ' ').slice(0, 26)}`,
            args: {
              goal: `${cleanFastGoal}${FAST_READONLY_SUFFIX_RE.test(cleanFastGoal) ? '' : '（只读查询，不预订、不下单、不付款）'}`,
              scenario: 'generic_mobile',
              appName: fastApp.name,
              expectedPackage: fastApp.pkg,
              visionMode: 'on_demand',
            },
            ack: `正在用手机${fastApp.name}直通查询（已跳过慢路由）。`,
          },
        },
      };
    }
  }
  const fastLookup = resolveFastPublicLookup(trimmed, 'auto');
  if (fastLookup) {
    return {
      liveFastPath: {
        decision: {
          action: 'new_task',
          kind: 'public_lookup',
          title: fastLookup.title,
          args: { query: fastLookup.query },
          ack: `正在并行检索公开信息：${fastLookup.title}（不占用手机队列）。`,
        },
      },
    };
  }
  return undefined;
}

export function resolveFastMobileApp(goal: string, target: string, explicitAppName?: string): { name: string; pkg: string } | undefined {
  if (FAST_MOBILE_UNSAFE_RE.test(goal.replace(/\s+/gu, '')) || isWeChatSendRequest(goal, explicitAppName) || isTaskStatusQuery(goal)) return undefined;
  if (explicitAppName && explicitAppName.trim()) {
    const clean = explicitAppName.trim();
    const hit = FAST_MOBILE_APPS.find(([re, name]) => name === clean || re.test(clean));
    if (hit) return { name: hit[1], pkg: hit[2] };
  }
  const hits = FAST_MOBILE_APPS.filter(([re]) => re.test(goal));
  if (hits.length === 1) return { name: hits[0][1], pkg: hits[0][2] };
  if (hits.length > 1) return undefined;
  // 未显式说 App 名时，高确定性单 App 场景（交通/通勤对比 → 高德地图，附近餐厅/招牌菜/差评 → 美团）直接走直通
  if (ROUTE_QUERY_HINT_RE.test(goal)) return { name: '高德地图', pkg: 'com.autonavi.minimap' };
  if (DINING_QUERY_HINT_RE.test(goal) && (target === 'mobile' || IMPLICIT_DINING_MOBILE_RE.test(goal))) {
    return { name: '美团', pkg: 'com.sankuai.meituan' };
  }
  return undefined;
}

export function resolveFastPublicLookup(goal: string, target: string): { query: string; title: string } | undefined {
  if (target === 'mobile' || target === 'computer' || target === 'harness') return undefined;
  if (FAST_MOBILE_UNSAFE_RE.test(goal.replace(/\s+/gu, '')) || isTaskStatusQuery(goal) || looksLikePrivateIdentity(goal)) return undefined;
  if (FAST_MOBILE_APPS.some(([re]) => re.test(goal))) return undefined;
  if (ROUTE_QUERY_HINT_RE.test(goal) || DINING_QUERY_HINT_RE.test(goal)) return undefined;
  if (!FAST_PUBLIC_LOOKUP_RE.test(goal)) return undefined;
  const query = goal.replace(/\s+/g, ' ').trim();
  if (!query) return undefined;
  const cleanTitle = query.replace(/^(?:请|帮我)?(?:顺便)?(?:查询|查一下|搜一下|搜索|查查|搜搜|查|搜)\s*/u, '').trim() || query;
  return { query, title: `查询${cleanTitle.slice(0, 32)}` };
}

export function isNearDuplicateGoal(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[\s，。！？,.!?:：；;、'"“”‘’（）()]/g, '');
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  const charsA = new Set(na);
  let overlap = 0;
  for (const ch of new Set(nb)) {
    if (charsA.has(ch)) overlap += 1;
  }
  return overlap / Math.max(charsA.size, new Set(nb).size) >= 0.72;
}

const SCREENSHOT_ONLY_RE = /(?:(?:截屏|截图|抓一眼|看一眼|看看|拍一下|发一张).{0,10}(?:手机|屏幕|主屏|画面|照片)|(?:手机|屏幕|主屏|画面).{0,8}(?:截屏|截图|照片))/u;
export const ACTION_INTENT_RE = /(?:美团|点评|淘宝|京东|微信|抖音|小红书|高德|携程|搜索|搜一下|查一下|查找|点餐|加购|购物车|下单|取号|排队|订座|点击|打开|填写)/u;

export function isScreenshotOnlyGoal(goal: string): boolean {
  return SCREENSHOT_ONLY_RE.test(goal) && !ACTION_INTENT_RE.test(goal);
}
