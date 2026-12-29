// 全双工工作台与 /lab 共享的 0ms 确定性只读直通路由器（纯函数，无状态）：
// 将高确定性单 App 只读查询与公开网页查询跳过慢 Router 直通对应通道，同时严格拦截写入/私密/跨应用请求。
import type { TaskDegradation } from '../core/types.ts';
import { KNOWN_APPS } from '../mobile/phone-health.ts';
import { looksLikePrivateIdentity } from '../private/inbox.ts';
import {
  DELIVERY_QUERY_HINT_RE,
  DINING_QUERY_HINT_RE,
  FAST_MOBILE_UNSAFE_RE,
  FAST_READONLY_SUFFIX_RE,
  IMPLICIT_DINING_MOBILE_RE,
  ROUTE_QUERY_HINT_RE,
  STORE_LIVE_HINT_RE,
  buildMobileFallbackFromIntent,
  detectRealtimeMobileIntent,
  formatDegradedAck,
  stripAppTitlePrefix,
} from '../router/live-intent.ts';
import { isTaskStatusQuery, isWeChatSendRequest } from './live-sidecar.ts';
export { FAST_MOBILE_UNSAFE_RE, FAST_READONLY_SUFFIX_RE, stripAppTitlePrefix } from '../router/live-intent.ts';

export const FAST_MOBILE_APPS: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/美团/u, '美团', 'com.sankuai.meituan'],
  [/大众点评|(?:^|[在用去开和跟与及、比对，,。\s])点评(?!(?:怎么样|如何|好不好|多不多|内容|区))/u, '大众点评', 'com.dianping.v1'],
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
  [/小象超市/u, '小象超市', 'com.meituan.retail.v.android'],
  [/叮咚买菜/u, '叮咚买菜', 'com.yaya.zone'],
  [/拼多多/u, '拼多多', 'com.xunmeng.pinduoduo'],
  [/飞猪/u, '飞猪', 'com.taobao.trip'],
  [/去哪儿/u, '去哪儿', 'com.Qunar'],
];

// 收紧“多”的前文边界，避免“拼多多 App / 拼多多平台”被误命中
const MULTI_APP_CUE_RE = /(?:跨\s*(?:app|应用|平台)|(?<!拼多)多\s*(?:个|款|家)?\s*(?:app|应用|平台)|(?:两|几|各)[个家]\s*(?:app|应用|平台)|哪个\s*(?:app|应用|平台)|哪家\s*(?:app|平台))/iu;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EXTRA_COMPARE_APPS: ReadonlyArray<readonly [string, RegExp]> = [
  ['com.sdu.didi.psnger', /滴滴/u],
  ['com.tmall.wireless', /天猫/u],
  ['com.suning.mobile.ebuy', /苏宁(?:易购)?/u],
  ['com.achievo.vipshop', /唯品会/u],
  ['com.shizhuang.duapp', /得物/u],
];
const MULTI_APP_BY_PACKAGE: ReadonlyArray<readonly RegExp[]> = (() => {
  const byPkg = new Map<string, RegExp[]>();
  const push = (pkg: string, re: RegExp) => {
    const list = byPkg.get(pkg) ?? [];
    list.push(re);
    byPkg.set(pkg, list);
  };
  for (const [re, _name, pkg] of FAST_MOBILE_APPS) push(pkg, re);
  for (const [pkg, name] of Object.entries(KNOWN_APPS)) {
    const isAscii = /^[A-Za-z0-9]+$/.test(name);
    push(pkg, isAscii ? new RegExp(`\\b${escapeRe(name)}\\b`, 'iu') : new RegExp(escapeRe(name), 'u'));
  }
  for (const [pkg, re] of EXTRA_COMPARE_APPS) push(pkg, re);
  return [...byPkg.values()];
})();

/** 识别提及多个 App（按包名去重合并 FAST_MOBILE_APPS、KNOWN_APPS 与常见电商平台）或明确要求跨 App/跨平台比价的指令。 */
export function isMultiAppMobileQuery(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (MULTI_APP_CUE_RE.test(trimmed)) return true;
  let hits = 0;
  for (const patterns of MULTI_APP_BY_PACKAGE) {
    if (patterns.some(re => re.test(trimmed))) hits += 1;
    if (hits > 1) return true;
  }
  return false;
}

const PRESET_MOBILE_SCENARIO_RE = /(?:排队|排多久|等位|几桌|矿泉水|报名)/u;
const SIMPLE_NEARBY_CARD_RE = /附近/u;
const COMPLEX_DINING_FILTER_RE = /(?:评分|人均|预算|\d+\s*元|招牌菜|差评|评价|包间|停车|聚餐|[市省区县路街站店馆城湾港园场院楼](?:附近))/u;
const FAST_PUBLIC_LOOKUP_RE = /(?:天气|气温|降雨|下雨|下雪|降雪|下暴雨|冷不冷|热不热|几度|台风|空气质量|pm2\.5|汇率|(?:美元|欧元|日元|港币|英镑)(?:对|兑)人民币|油价|股价|市值|金价|放假|节假日|限行|限号|航班动态|几点日出|几点日落|什么时候上映|最新新闻|热搜|官网|票价|开放时间|在网上.{0,16}(?:卖|价格|多少钱|查))/iu;

export function buildFastReadOnlyPayload(
  goal: string,
  opts: {
    mobileEnabled: boolean;
    mobileOnline?: boolean | 'unknown';
    mobilePaused?: boolean;
    phoneOfflineReason?: string;
    computerEnabled?: boolean;
    computerOnline?: boolean | 'unknown';
    preserveLabPresets?: boolean;
    target?: string;
    explicitAppName?: string;
  },
): { liveFastPath: { decision: Record<string, unknown> } } | undefined {
  const trimmed = goal.trim();
  if (!trimmed) return undefined;
  const target = opts.target ?? 'auto';
  if (opts.mobileEnabled) {
    const skipForPreset = opts.preserveLabPresets && (
      PRESET_MOBILE_SCENARIO_RE.test(trimmed)
      || (SIMPLE_NEARBY_CARD_RE.test(trimmed) && DINING_QUERY_HINT_RE.test(trimmed) && !COMPLEX_DINING_FILTER_RE.test(trimmed))
    );
    const fastApp = !skipForPreset ? resolveFastMobileApp(trimmed, target, opts.explicitAppName) : undefined;
    if (fastApp) {
      const mobileFallback = buildMobileFallbackFromIntent(trimmed, { appName: fastApp.name, expectedPackage: fastApp.pkg });
      const phoneUnavailable = opts.mobileOnline === false || opts.mobilePaused === true;
      if (!phoneUnavailable) {
        return {
          liveFastPath: {
            decision: {
              action: 'new_task',
              kind: 'mobile_task',
              title: mobileFallback.title,
              args: mobileFallback.args,
              ack: `正在用手机${fastApp.name}直通查询（已跳过慢路由）。`,
            },
          },
        };
      }
      const short = trimmed.replace(/\s+/g, ' ').slice(0, 24);
      const useComputer = Boolean(opts.computerEnabled && opts.computerOnline !== false);
      const targetKind = useComputer ? 'computer_task' : 'public_lookup';
      const category = detectRealtimeMobileIntent(trimmed)?.category;
      const degradation: TaskDegradation = {
        from: 'mobile',
        reason: opts.mobilePaused ? 'phonePaused' : 'phoneOffline',
        ...(opts.phoneOfflineReason ? { detail: opts.phoneOfflineReason } : {}),
        appName: fastApp.name,
        ...(category ? { category } : {}),
        targetKind,
        channel: 'lab',
      };
      return {
        liveFastPath: {
          decision: {
            action: 'new_task',
            kind: targetKind,
            title: useComputer ? `云电脑：${short}` : `查询：${short}`,
            args: useComputer ? { goal: trimmed } : { query: trimmed },
            mobileFallback,
            degradation,
            ack: formatDegradedAck(degradation, targetKind),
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
  if (FAST_MOBILE_UNSAFE_RE.test(goal.replace(/\s+/gu, '')) || isWeChatSendRequest(goal, explicitAppName) || isTaskStatusQuery(goal) || isMultiAppMobileQuery(goal)) return undefined;
  if (explicitAppName && explicitAppName.trim()) {
    const clean = explicitAppName.trim();
    const hit = FAST_MOBILE_APPS.find(([re, name]) => name === clean || re.test(clean));
    if (hit) return { name: hit[1], pkg: hit[2] };
  }
  const hits = FAST_MOBILE_APPS.filter(([re]) => re.test(goal));
  if (hits.length === 1) return { name: hits[0][1], pkg: hits[0][2] };
  if (hits.length > 1) return undefined;
  // 未显式说 App 名时，高确定性单 App 场景（交通/打车实时价 → 高德地图，外卖/闪购实时价、附近餐厅/招牌菜/差评 → 美团）直接走直通
  if (ROUTE_QUERY_HINT_RE.test(goal)) return { name: '高德地图', pkg: 'com.autonavi.minimap' };
  if (DELIVERY_QUERY_HINT_RE.test(goal)) return { name: '美团', pkg: 'com.sankuai.meituan' };
  if (DINING_QUERY_HINT_RE.test(goal) && (target === 'mobile' || IMPLICIT_DINING_MOBILE_RE.test(goal))) {
    return { name: '美团', pkg: 'com.sankuai.meituan' };
  }
  return undefined;
}

export function resolveFastPublicLookup(goal: string, target: string): { query: string; title: string } | undefined {
  if (target === 'mobile' || target === 'computer' || target === 'harness') return undefined;
  if (FAST_MOBILE_UNSAFE_RE.test(goal.replace(/\s+/gu, '')) || isTaskStatusQuery(goal) || looksLikePrivateIdentity(goal) || isMultiAppMobileQuery(goal)) return undefined;
  if (FAST_MOBILE_APPS.some(([re]) => re.test(goal))) return undefined;
  if (ROUTE_QUERY_HINT_RE.test(goal) || DELIVERY_QUERY_HINT_RE.test(goal) || DINING_QUERY_HINT_RE.test(goal) || STORE_LIVE_HINT_RE.test(goal)) return undefined;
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
