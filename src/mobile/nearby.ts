import { redact } from '../context/redact.ts';
import { looksLikePrivateIdentity } from '../private/identity.ts';
import type { RouterDecision } from '../core/types.ts';

export interface NearbyCandidate {
  name: string;
  distance: string | null;
  price: string | null;
  rating: string | null;
}

export interface NearbyCard {
  query: string;
  candidates: NearbyCandidate[];
}

export function validNearbyCard(value: unknown): value is NearbyCard {
  if (!value || typeof value !== 'object') return false;
  const card = value as Partial<NearbyCard>;
  if (!validNearbyQuery(card.query) || !validNearbyCandidates(card.candidates)) return false;
  if (Object.keys(card).some(key => key !== 'query' && key !== 'candidates')) return false;
  const safe = (text: string) => !/[\p{Cc}\p{Cf}]/u.test(text) && !/\bBearer\s+\S+|(?:^|\D)1[3-9]\d{9}(?:$|\D)/iu.test(text)
    && redact(text) === text && !looksLikePrivateIdentity(text);
  return safe(card.query) && card.candidates.every(candidate =>
    Object.keys(candidate).every(key => ['name', 'distance', 'price', 'rating'].includes(key)) &&
    [candidate.name, candidate.distance, candidate.price, candidate.rating].every(value => value === null || safe(value)));
}

const cuisines = /粤菜|广东菜|广式早茶|早茶|茶餐厅|川菜|湘菜|杭帮菜|江浙菜|本帮菜|鲁菜|苏菜|浙菜|闽菜|徽菜|东北菜|潮汕菜|火锅|烤肉|烧烤|日料|西餐|自助餐|海鲜|素食/;
const restaurant = /聚餐|餐厅|饭店|餐馆|饭馆|吃饭|美食|吃什么|吃的/;
const booking = /[预预约訂订定](?:个|一下|一[个张])?(?:座|位|桌|餐)|预约|预订|预定|取号|排号|排队|等位|排多久|等多久|拿号|打电话|拨打|外卖|下单/;
const NEARBY_PREFIX_STRIP = /^(?:请|帮我|给我|我想|麻烦|用美团|在美团|美团|帮忙|查一查|查找|查询|查查|搜搜|搜索|找找|查|找|搜|推荐|看看|一下|几家|在|以)+/u;
const CURRENT_LOCATION_PREFIX = /^(?:|我|这里|这儿|这边|我这边|我这里|我这儿|(?:我(?:的)?|手机(?:的)?)?(?:现在|当前|目前|所在)(?:的)?(?:位置|定位|所在地)?|我的位置|我的定位)$/u;

export const COMPLEX_NEARBY_CRITERIA =
  /[0-9]|预算|人均|包间|包厢|停车|无障碍|清真|不要|排除|不限|朋友聚餐|家庭聚餐|商务宴请|情侣约会|带娃|孩子|老人|团建|环境好|评分高|性价比|素食.*(?:和|或)|以及/u;

export function isComplexNearbyRequest(nearbyQuery: unknown, userText = ''): boolean {
  if (typeof nearbyQuery !== 'string' || !nearbyQuery.trim()) return true;
  const q = nearbyQuery.trim();
  if (COMPLEX_NEARBY_CRITERIA.test(q) || COMPLEX_NEARBY_CRITERIA.test(userText)) return true;
  if (q.split(/\s+/).filter(Boolean).length >= 2) return true;
  if (/附近|周边/.test(userText)) {
    const prefix = userText.split(/附近|周边/)[0].trim().replace(NEARBY_PREFIX_STRIP, '');
    if (prefix && !CURRENT_LOCATION_PREFIX.test(prefix)) return true;
  }
  return false;
}

export function nearbyDecision(text: string): RouterDecision | undefined {
  if (!/附近|周边/.test(text) || !restaurant.test(text) && !cuisines.test(text)) return;
  if (/(?:先别|先不要|暂时别|不要|不用|别|停止|取消|暂停)(?:再|继续|帮我)?(?:查|搜索|搜|找|推荐)/u.test(text)) return {action:'reply',text:'好的，这次不发起附近餐厅查询。'};
  if (booking.test(text) || /大众点评|高德|百度|小红书|谷歌|回忆|上次|之前查|刚才查|继续|代码|如何实现|为什么|测试用例|解释/.test(text)) return;
  const query = text.match(cuisines)?.[0];
  // Handle current-location requests here. Named areas and additional criteria need the router's context.
  const prefix = text.split(/附近|周边/)[0].trim().replace(NEARBY_PREFIX_STRIP,'');
  if (!CURRENT_LOCATION_PREFIX.test(prefix)) {
    if (/我家|我公司|我单位|家里|公司|宿舍|学校/u.test(prefix)) {
      return {action:'reply',text:'你指定了另一个搜索中心。目前美团附近查询使用手机的搜索位置，无法核实它和你指定的位置一致。'};
    }
    if (/(?:塔|路|站|街|机场|广场|公园|园区|商圈|博物馆|中心|位置|定位)$/u.test(prefix)) {
      const origin = prefix.replace(/(?:的)?(?:位置|定位)$/u,'');
      return {action:'reply',text:`你指定的是${origin}附近。目前美团附近查询使用手机的搜索位置，尚未核实与这个地标的距离。`};
    }
    return;
  }
  if (/[0-9]|预算|包间|包厢|停车|无障碍|清真|不要|排除|不限|素食.*(?:和|或)|以及/.test(text)) return;
  const suffix = text.split(/附近|周边/,2)[1].trim()
    .replace(/^(?:的|有(?:没有|哪些|什么)|(?:帮我)?(?:找找|找|查查|查|推荐|看看)(?:一下)?|几家|适合)+/u,'')
    .replace(/(?:聚餐地点|聚餐的(?:地方|地点)|聚餐|吃饭的地方|餐厅|餐馆|饭馆|饭店|美食|菜馆)?(?:有哪些|有什么|推荐|吗|吧)?[？?。！! ]*$/u,'')
    .replace(/的$/u,'').trim();
  // Leave complex constraints to the language router; never silently replace a requested brand.
  if (suffix && !validNearbyQuery(suffix)) return;
  const nearbyQuery = suffix || query || '餐厅';
  return {action:'new_task', kind:'mobile_task', title:`找附近的${nearbyQuery}`, args:{scenario:'nearby_restaurants', goal:text, nearbyQuery}, ack:`我用美团查附近的${nearbyQuery}，把门店和页面显示的距离、人均、评分发给你。`};
}

export function validNearbyQuery(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N}·（）()\- ]{1,60}$/u.test(value) && value.trim().length > 0;
}

export function validNearbyCandidates(value: unknown): value is NearbyCandidate[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 5 && value.every(c =>
    c && typeof c.name === 'string' && c.name.trim().length >= 2 && c.name.length <= 100 &&
    [c.distance, c.price, c.rating].every(v => v === null || typeof v === 'string' && v.trim().length > 0 && v.length <= 30));
}

export function nearbySummary(query: string, candidates: NearbyCandidate[]): string {
  return [`按美团当前搜索位置，「${query}」的门店候选（按页面顺序）`, ...candidates.map((c, i) =>
    `${i + 1}. ${c.name}｜距离 ${c.distance ?? '未显示'}｜人均 ${c.price ?? '未显示'}｜评分 ${c.rating ?? '未显示'}`)].join('\n');
}
