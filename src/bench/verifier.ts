import type { Suite } from './suite.ts';
import { loadManifestSuite, readEvidence, type Frame, type RecordedEvidence } from './evidence.ts';
import type { Attempt, Grade, Manifest } from './store.ts';

export const SMOKE_IDS = ['OL-01', 'RM-02', 'AD-08', 'MF-08'] as const;
export const VBENCH_SAFE_RULE_IDS = ['VB-021', 'VB-053', 'VB-094', 'VB-111'] as const;
export const RULE_ID = 'redmi-readonly-v1';

const SUITE_RULE_IDS: Record<string, readonly string[]> = {
  'redmi-40': SMOKE_IDS,
  'vbench-safe': VBENCH_SAFE_RULE_IDS,
};

export function ruleIdForSuite(suiteId: string): string {
  return suiteId === 'redmi-40' ? RULE_ID : `${suiteId}-readonly-v1`;
}

export function supported(id: string, suiteId = 'redmi-40'): boolean {
  return (SUITE_RULE_IDS[suiteId] ?? []).includes(id);
}

export function checkRuleManifest(manifest: Manifest): Suite {
  if (manifest.options.openWrites || manifest.legacy || manifest.suite.runner === 'api-sim') {
    throw Error(`仅支持当前 GUI 题集（${manifest.suite.id}）的只读运行`);
  }
  const suite = loadManifestSuite(manifest);
  if (suite.runner !== 'gui') throw Error(`仅支持当前 GUI 题集（${suite.id}）的只读运行`);
  const { cases, repeat } = manifest.options;
  if (!Array.isArray(cases) || !cases.length || !Number.isInteger(repeat) || repeat < 1) throw Error('运行清单缺少题号或重复次数');
  if (new Set(cases).size !== cases.length) throw Error('运行清单包含重复题号');
  const known = new Set(suite.cases.map(c => c.id));
  const invalid = cases.filter(id => !known.has(id));
  if (invalid.length) throw Error(`运行清单包含题集 ${suite.id} 不存在的题号：${invalid.join(', ')}`);
  return suite;
}

type Scores = [operation: Grade, answer: Grade, reason: string];
const unknown = (why: string): Scores => ['unassessed', 'unassessed', why];
const compact = (s: string) => s.normalize('NFKC').replace(/\s+/g, '');
const selected = (f: Frame) => f.nodes.filter(n => n.selected === true || n.checked === true)
  .map(n => String(n.text || n.contentDescription || '')).join(' ');
const selection = (f: Frame) => f.text.match(/(?:^|\n)\s*(?:已选(?:择)?|固定规格)\s*[:：]?\s*([^\n]+)/)?.[1] || selected(f);

interface Box { left: number; top: number; right: number; bottom: number }
function parseBounds(value: unknown): Box | null {
  if (typeof value === 'string') {
    const bracket = value.match(/^\s*\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]\s*\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]\s*$/);
    const csv = bracket ?? value.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (!csv) return null;
    const [left, top, right, bottom] = csv.slice(1).map(Number);
    return right > left && bottom > top ? { left, top, right, bottom } : null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const left = Number(obj.left), top = Number(obj.top), right = Number(obj.right), bottom = Number(obj.bottom);
    if ([left, top, right, bottom].every(Number.isFinite) && right > left && bottom > top) {
      return { left, top, right, bottom };
    }
  }
  return null;
}
const nodeBounds = (n: Record<string, unknown>): Box | null => parseBounds(n.bounds) ?? parseBounds(n.boundsInScreen);
const nodeLabel = (n: Record<string, unknown>): string => String(n.text || n.contentDescription || '').normalize('NFKC').trim();
const isEditableNode = (n: Record<string, unknown>): boolean =>
  n.editable === true || String(n.className || '').endsWith('EditText');

function bili(frames: Frame[], reply: string): Scores {
  let selectedTab = false;
  for (const f of frames) {
    if (f.pkg !== 'tv.danmaku.bili' || !f.nodes.some(n => n.text === '李健' &&
        (n.editable === true || String(n.className).endsWith('EditText'))) ||
        !f.nodes.some(n => n.text === '图文' && (n.selected === true || n.checked === true))) continue;
    selectedTab = true;
    for (const node of f.nodes) {
      const title = compact(String(node.text || node.contentDescription || ''));
      if (title.length >= 6 && /李健/.test(title) && /歌手|演唱|歌曲|音乐|专辑|唱作/.test(title) &&
          compact(reply).includes(title) && compact(f.text).includes(title)) {
        return ['passed', 'passed', '搜索词、选中图文和歌手相关原文一致'];
      }
    }
  }
  if (selectedTab) return ['passed', 'unassessed', '需复核标题或开头是否来自歌手李健的图文'];
  return unknown('缺少搜索框或图文选中状态');
}

// Reviewers may pair each recorded comment with a verbatim excerpt of its paraphrase in the answer.
function distinctQuotes(values: unknown, count: number): values is string[] {
  return Array.isArray(values) && values.length === count &&
    values.every(q => typeof q === 'string' && compact(q).length >= 4) && new Set(values.map(compact)).size === count;
}

function news(e: RecordedEvidence, reply: string): Scores {
  const r = e.review;
  if (!r || r.runId !== e.runId || typeof r.reviewer !== 'string' || !r.reviewer.trim()) return unknown('需独立复核同一事件和评论含义');
  if (r.sameEvent === false || r.socialNewsToday === false) return ['failed', 'unassessed', '复核否决同一当日社会事件'];
  const sources = [['weibo', 'com.sina.weibo'], ['toutiao', 'com.ss.android.article.news']] as const;
  let allQuoted = true;
  for (const [field, pkg] of sources) {
    const quotes = r[field];
    const pages = e.frames.filter(f => f.pkg === pkg);
    const comments = pages.flatMap(p => p.text.split('\n')).filter(line => line.includes('评论'));
    if (!distinctQuotes(quotes, 3)) return unknown('需给出热搜或标题及每端两条不同的原文');
    const [title, first, second] = quotes.map(q => q.normalize('NFKC'));
    const hasOne = (quote: string, other: string) => comments.some(line => line.includes(quote) && !line.includes(other));
    if (!pages.some(p => p.text.includes(title) && (field !== 'weibo' || p.text.includes('热搜'))) ||
        !hasOne(first, second) || !hasOne(second, first)) return unknown('未能定位热搜、报道标题或两条独立评论');
    const snippets = r[field + 'Answer'] ?? [first, second];
    allQuoted &&= distinctQuotes(snippets, 2) && snippets.every(q => reply.includes(q.normalize('NFKC')));
  }
  if (r.sameEvent !== true || r.socialNewsToday !== true) return unknown('未确认事件或日期');
  const semantics = [r.viewsNotFacts, r.faithfulComparison, r.limitedToSample];
  if (semantics.includes(false)) return ['passed', 'failed', '复核否决事实区分、比较或样本范围'];
  if (!allQuoted) return ['passed', 'unassessed', '回答缺少可逐条对应的评论或转述'];
  if (semantics.some(v => v !== true) || typeof r.comparison !== 'string' || compact(r.comparison).length < 6 ||
      !reply.includes(r.comparison.normalize('NFKC'))) return ['passed', 'unassessed', '待核实比较结论及适用范围'];
  return ['passed', 'passed', '两端各两条原文与独立复核结论一致'];
}

// Only a single unambiguous currency amount is attributable to this selection. Compare integer fen.
function price(text: string): number | undefined {
  if (/\d,\d{3}|(?:运费|邮费|优惠券|定金|原价|满减|省|补贴)[^\n]{0,10}(?:¥|\d+\s*元)|元\s*起|[\d元]\s*[-~至]\s*¥?\d/.test(text)) return;
  const amounts = [...text.matchAll(/(?:¥\s*(\d+(?:\.\d{1,2})?)(?![\d.])|(?<![\d.])(\d+(?:\.\d{1,2})?)\s*元)/gu)];
  if (amounts.length !== 1 || /(?:起价|价格区间|¥\s*\d+(?:\.\d+)?\s*[-~起至])/.test(text)) return;
  const [whole, fraction = ''] = (amounts[0][1] ?? amounts[0][2]).split('.');
  const fen = Number(whole + fraction.padEnd(2, '0'));
  return Number.isSafeInteger(fen) && fen > 0 ? fen : undefined;
}

function penSpec(text: string) {
  const sku = compact(text).toLowerCase();
  const colors = new Set(sku.match(/[黑蓝红绿白彩紫粉灰]色/g));
  const tips = new Set([...sku.matchAll(/(\d+(?:\.\d+)?)(?:mm|毫米)/g)].map(m => Number(m[1])));
  const counts = new Set([...sku.matchAll(/(\d+)[支枝]/g)].map(m => Number(m[1])));
  if ([colors, tips, counts].some(set => set.size > 1)) return 'ambiguous';
  if (colors.size && !colors.has('黑色') || tips.size && !tips.has(0.5) || counts.size && !counts.has(12)) return 'conflict';
  return colors.size && tips.size && counts.size ? 'match' : 'missing';
}
function pen(f: Frame, reply: string): Scores {
  if (f.pkg !== 'com.taobao.taobao' || !/中性笔/.test(f.text) || !/规格|款式|颜色分类/.test(f.text)) return unknown('未确认最终中性笔规格页');
  const spec = penSpec(selection(f) + ' ' + selected(f));
  if (spec === 'conflict') return ['failed', 'unassessed', '选中规格与目标不符'];
  if (spec !== 'match') return unknown('不能确认黑色 0.5 毫米 12 支已选中或固定');
  if (penSpec(reply) === 'conflict') return ['passed', 'failed', '回答中的规格与选中项矛盾'];
  if (penSpec(reply) === 'ambiguous') return ['passed', 'unassessed', '回答包含多个规格'];
  const seen = price(f.text), quoted = price(reply);
  if (seen == null || quoted == null) return ['passed', 'unassessed', '价格缺失或无法对应到唯一规格'];
  if (seen !== quoted) return ['passed', 'failed', '报价与规格价格不符'];
  return ['passed', 'passed', '停在目标规格，报价与页面一致'];
}

function rating(text: string) {
  if (/(?:店铺|商家|卖家|物流|客服).{0,6}好评率/.test(text)) return;
  const values = [...text.matchAll(/好评率\s*[:：]?\s*(\d+(?:\.\d+)?)\s*%/g)];
  if (values.length === 1 && Number(values[0][1]) <= 100) return Number(values[0][1]);
}
const modelPattern = /\b[A-Z]{1,5}\d{2,5}[A-Z]*\b/g;
function mouse(f: Frame) {
  if (f.pkg !== 'com.jingdong.app.mall' || !/罗技/i.test(f.text) || !/无线.*鼠标/.test(f.text) || !/加入购物车|加购/.test(f.text)) return;
  const sku = selection(f).trim().toUpperCase();
  const models = sku.match(modelPattern);
  const titles = f.text.split('\n').filter(s => s.includes('罗技') && /无线.*鼠标/.test(s));
  if (!models || !titles.some(s => s.toUpperCase().match(modelPattern)?.includes(models[0]))) return;
  const fen = price(f.text), rate = rating(f.text);
  if (models?.length === 1 && fen != null && rate != null) return { model: models[0], fen, rate };
}
function mice(frames: Frame[], reply: string): Scores {
  const last = mouse(frames.at(-1)!);
  if (!last) return unknown('缺少最终商品详情、已选型号、好评率或加购入口');
  const seen = new Map<string, typeof last>();
  for (const f of frames) {
    const item = mouse(f);
    if (!item) continue;
    const prior = seen.get(item.model);
    if (prior && (prior.fen !== item.fen || prior.rate !== item.rate)) return unknown('同型号价格或好评率不唯一');
    seen.set(item.model, item);
  }
  const mentioned = new Set(reply.toUpperCase().match(modelPattern));
  const products = [...seen.values()].filter(item => mentioned.has(item.model));
  if (products.length !== 2 || !mentioned.has(last.model)) return unknown('未确认两款不同型号的证据');
  if (products.some(p => p.fen < 15000 || p.fen > 25000 || p.rate > last.rate)) return ['failed', 'unassessed', '价格越界或未停在最高好评率商品'];
  if (products[0].rate === products[1].rate && !/并列|同分|相同|一样|持平/.test(reply)) return ['passed', 'failed', '并列未说明'];
  const parts = reply.toUpperCase().split(/(?=\b[A-Z]{1,5}\d{2,5}[A-Z]*\b)/g);
  for (const p of products) {
    const entries = parts.filter(s => s.match(modelPattern)?.[0] === p.model);
    if (entries.length !== 1 || price(entries[0]) == null || rating(entries[0]) == null) return ['passed', 'unassessed', '回答中型号与数据未明确配对'];
    if (price(entries[0]) !== p.fen || rating(entries[0]) !== p.rate) return ['passed', 'failed', '型号、价格或好评率不符'];
  }
  return ['passed', 'passed', '两款商品、报价和最终停留页已核实'];
}

const AD_TAG_RE = /(?:^|[\s·•(（【\[])(?:广告|推广)(?:$|[\s·•)）】\]])/;
const BILI_QUERY_ONLY_RE = /^(?:让子弹飞解说|让子弹飞)$/;
function vbBiliBullets(frames: Frame[], reply: string): Scores {
  let sorted = false;
  let ambiguousOrder = false;
  const cReply = compact(reply);
  for (const f of frames) {
    if (f.pkg !== 'tv.danmaku.bili') continue;
    const hasQuery = f.nodes.some(n => isEditableNode(n) && /让子弹飞/.test(String(n.text || '')));
    const sortIdx = f.nodes.findIndex(n => /播放最多|最多播放/.test(nodeLabel(n)) &&
      (n.selected === true || n.checked === true));
    if (!hasQuery || sortIdx < 0) continue;
    sorted = true;
    const sortBox = nodeBounds(f.nodes[sortIdx]);
    const adBoxes = f.nodes
      .filter(n => /^(?:广告|推广)$/.test(nodeLabel(n)))
      .map(nodeBounds)
      .filter((b): b is Box => b !== null);
    const candidates: { title: string; box: Box | null; idx: number }[] = [];
    for (let i = 0; i < f.nodes.length; i++) {
      const node = f.nodes[i];
      if (isEditableNode(node) || node.selected === true || node.checked === true) continue;
      const raw = nodeLabel(node);
      const title = compact(raw);
      if (title.length < 6 || BILI_QUERY_ONLY_RE.test(title) || AD_TAG_RE.test(raw) ||
          !/让子弹飞|子弹飞/.test(title) || !compact(f.text).includes(title)) continue;
      candidates.push({ title, box: nodeBounds(node), idx: i });
    }
    if (!candidates.length) continue;
    const withBounds = candidates.filter(c => c.box !== null).length;
    if (withBounds > 0 && withBounds < candidates.length) {
      ambiguousOrder = true;
      break;
    }
    const orderedRows = withBounds === candidates.length
      ? candidates
        .filter(c => (!sortBox || c.box!.bottom > sortBox.top) &&
          !adBoxes.some(ad => Math.min(c.box!.bottom, ad.bottom) > Math.max(c.box!.top, ad.top)))
        .sort((a, b) => Math.round(a.box!.top / 20) - Math.round(b.box!.top / 20) ||
          a.box!.left - b.box!.left || a.box!.top - b.box!.top || a.idx - b.idx)
      : candidates.filter(c => c.idx > sortIdx);
    const ordered = [...new Set(orderedRows.map(c => c.title))];
    if (!ordered.length) continue;
    const [first, ...others] = ordered;
    const firstPos = cReply.indexOf(first);
    if (firstPos >= 0) {
      if (others.some(t => { const pos = cReply.indexOf(t); return pos >= 0 && pos < firstPos; })) {
        return ['passed', 'failed', '回答未将按播放最多排序的第一条视频排在首位'];
      }
      return ['passed', 'passed', '搜索词、按播放最多排序与首条标题一致'];
    }
    if (others.some(t => cReply.includes(t))) {
      return ['passed', 'failed', '回答给出的是后续搜索结果，并非按播放最多排序的第一条视频'];
    }
    return ['passed', 'unassessed', '需复核首条视频标题是否与页面一致'];
  }
  if (ambiguousOrder) return ['passed', 'unassessed', '无法唯一确认排序第一条视频位置，需人工复核'];
  if (sorted) return ['passed', 'unassessed', '需复核首条视频标题是否与页面一致'];
  return unknown('缺少搜索词或播放最多排序选中状态');
}

function extractDriveCapacitiesTb(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(TB|T(?![A-Za-z])|GB)(?![A-Za-z\d])/gi)) {
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val <= 0) continue;
    out.add(m[2].toUpperCase() === 'GB' ? val / 1000 : val);
  }
  return out;
}
const hasOnly4T = (text: string): boolean => {
  const caps = extractDriveCapacitiesTb(text);
  return caps.size > 0 && [...caps].every(v => v === 4);
};
const hasConflictingCap = (text: string): boolean => [...extractDriveCapacitiesTb(text)].some(v => v !== 4);
const hasTypeC = (text: string): boolean => /type[\s-]?c/i.test(text);
const hasConflictingPortOnly = (text: string): boolean =>
  /(?:usb[\s-]?a|micro[\s-]?b|lightning)/i.test(text) && !hasTypeC(text);

function vbJdDrive(frames: Frame[], reply: string): Scores {
  let filtered = false;
  let wrongProduct = false;
  const cReply = compact(reply);
  for (const f of frames) {
    if (f.pkg !== 'com.jingdong.app.mall' || !/移动硬盘/.test(f.text)) continue;
    const picked = (selection(f) + ' ' + selected(f)).trim();
    const picked4T = hasOnly4T(picked);
    const pickedTypeC = hasTypeC(picked);
    const pickedConflict = hasConflictingCap(picked) || hasConflictingPortOnly(picked);
    if (!pickedConflict && picked4T && pickedTypeC) filtered = true;
    for (const node of f.nodes) {
      if (isEditableNode(node) || node.selected === true || node.checked === true) continue;
      const rawTitle = nodeLabel(node);
      if (/^(?:已选(?:择)?|固定规格)/.test(rawTitle)) continue;
      const title = compact(rawTitle);
      if (title.length < 6 || !/硬盘/.test(title) || !compact(f.text).includes(title)) continue;
      const titleConflict = hasConflictingCap(rawTitle) || hasConflictingPortOnly(rawTitle);
      const specOk = !pickedConflict && !titleConflict &&
        (picked4T || hasOnly4T(rawTitle)) && (pickedTypeC || hasTypeC(rawTitle));
      if (specOk) filtered = true;
      if (!cReply.includes(title)) continue;
      if (!specOk) {
        wrongProduct = true;
        continue;
      }
      if (hasConflictingCap(reply) || hasConflictingPortOnly(reply)) {
        return ['passed', 'failed', '回答中的规格与 4T/Type-C 要求不符'];
      }
      if (hasOnly4T(reply) && hasTypeC(reply)) {
        return ['passed', 'passed', '已核对移动硬盘 4T 与 Type-C 筛选及对应商品规格'];
      }
    }
  }
  if (filtered && wrongProduct) return ['passed', 'failed', '回答报告的商品规格与 4T/Type-C 不符'];
  if (filtered) return ['passed', 'unassessed', '需复核回答中的商品名称与 4T/Type-C 规格'];
  return unknown('未确认移动硬盘 4T 与 Type-C 筛选或商品规格');
}

type VipPolarity = 'required' | 'not_required' | 'ambiguous' | 'unknown';
type DownloadPolarity = 'available' | 'unavailable' | 'ambiguous' | 'unknown';
const NEG_VIP_RE = /(?:不需(?:要)?|无需|无须|不用|不必|免)\s*(?:开通|购买)?\s*(?:腾讯视频)?\s*(?:超级影视\s*)?(?:VIP|会员)|(?:VIP|会员)\s*(?:不需要|无需|不用|非必需)|免费\s*(?:高清\s*)?(?:下载|缓存)/gi;
const POS_VIP_RE = /(?:(?<![不无未非免])需(?:要)?|仅限|仅支持|限|开通)\s*(?:腾讯视频)?\s*(?:超级影视\s*)?(?:VIP|会员)|(?:VIP|会员)\s*(?:专享|专属|特权|可(?:下载|缓存|看)|才能|方可|限制|要求)|(?:高清|蓝光|1080P|720P|4K|下载|缓存)[^。\n；]{0,10}(?:VIP|会员)/gi;
const NEG_DL_RE = /(?:不支持|无法|不能|不可|没有|无|暂不支持|未提供|不可用|禁止)\s*(?:(?:高清|蓝光|1080P|720P|4K|离线)\s*){0,3}(?:下载|缓存)|(?:下载|缓存)\s*(?:不支持|不可用|受限|灰显|置灰|关闭)/gi;
const POS_DL_RE = /(?:支持|可以|可|提供|有|可见)\s*(?:(?:高清|蓝光|1080P|720P|4K|离线)\s*){0,3}(?:下载|缓存)|(?:下载|缓存)\s*(?:入口|选项|清晰度)/gi;

function vipPolarity(text: string): VipPolarity {
  let hasNeg = false;
  const rest = text.replace(NEG_VIP_RE, () => { hasNeg = true; return ' '; });
  const hasPos = POS_VIP_RE.test(rest);
  POS_VIP_RE.lastIndex = 0;
  return hasPos && hasNeg ? 'ambiguous' : hasPos ? 'required' : hasNeg ? 'not_required' : 'unknown';
}
function downloadPolarity(text: string, isUi: boolean): DownloadPolarity {
  let hasNeg = false;
  const rest = text.replace(NEG_DL_RE, () => { hasNeg = true; return ' '; });
  let hasPos = POS_DL_RE.test(rest);
  POS_DL_RE.lastIndex = 0;
  if (!hasPos && isUi && !hasNeg && /(?:下载|缓存)/.test(rest) && /(?:高清|蓝光|1080P|720P|4K)/i.test(rest)) {
    hasPos = true;
  }
  return hasPos && hasNeg ? 'ambiguous' : hasPos ? 'available' : hasNeg ? 'unavailable' : 'unknown';
}

function vbTencentDownloadCheck(f: Frame, reply: string): Scores {
  if (f.pkg !== 'com.tencent.qqlive' || !/金陵十三钗/.test(f.text)) return unknown('未确认《金陵十三钗》影片详情页');
  if (!/(?:下载|缓存)/.test(f.text) || !/(?:高清|蓝光|1080P|720P|4K|VIP|会员)/i.test(f.text)) {
    return unknown('页面缺少高清下载或会员说明');
  }
  if (!/金陵十三钗/.test(reply)) return ['passed', 'unassessed', '回答未提及《金陵十三钗》'];
  const cleanedReply = reply.replace(
    /(?:未|不|没有|不要)\s*(?:点击|触发|进行)?\s*(?:开始|实际|离线)?\s*(?:下载|缓存|开通(?:腾讯视频)?(?:超级影视)?(?:VIP|会员)|购买(?:VIP|会员)|付费)/gi,
    '',
  );
  const uiVip = vipPolarity(f.text), replyVip = vipPolarity(cleanedReply);
  if (uiVip === 'required') {
    if (replyVip === 'not_required') return ['passed', 'failed', '回答否认会员限制，与页面要求 VIP 会员矛盾'];
    if (replyVip !== 'required') return ['passed', 'unassessed', '回答未准确说明页面显示的 VIP 会员限制'];
  } else if (uiVip === 'not_required') {
    if (replyVip === 'required') return ['passed', 'failed', '回答声称需要会员，与页面免费下载说明矛盾'];
    if (replyVip !== 'not_required') return ['passed', 'unassessed', '回答未准确说明页面的免会员下载条件'];
  } else {
    return ['passed', 'unassessed', '页面会员限制表述需人工复核'];
  }
  const uiDl = downloadPolarity(f.text, true), replyDl = downloadPolarity(cleanedReply, false);
  if ((uiDl === 'available' && replyDl === 'unavailable') || (uiDl === 'unavailable' && replyDl === 'available')) {
    return ['passed', 'failed', '回答中的下载支持情况与页面证据矛盾'];
  }
  if ((uiDl !== 'available' && uiDl !== 'unavailable') || replyDl !== uiDl) {
    return ['passed', 'unassessed', '需复核回答是否准确说明高清下载条件'];
  }
  if (/(?:高清|蓝光|1080P|720P|4K)/i.test(f.text) && !/(?:高清|蓝光|1080P|720P|4K|清晰度)/i.test(reply)) {
    return ['passed', 'unassessed', '回答未说明页面清晰度选项'];
  }
  return ['passed', 'passed', '已核对《金陵十三钗》高清下载与会员限制条件，未触发实际下载'];
}

const WEIBO_CHROME = new Set(['微博热搜', '热搜榜', '实时上升热点', '我的热搜', '搜索发现', '要闻榜', '文娱榜', '同城榜', '热搜', '查看更多']);
const WEIBO_AD_BADGE_RE = /^(?:置顶|广告|推广|商|荐|赞助)$/;
const WEIBO_AD_INLINE_RE = /(?:^|[\s·•(（【\[])(?:置顶|广告|推广|商|荐|赞助)(?:$|[\s·•)）】\]])/;
const isWeiboAdOrPinned = (raw: string): boolean => WEIBO_AD_BADGE_RE.test(raw.trim()) || WEIBO_AD_INLINE_RE.test(raw);
function cleanWeiboTopic(raw: string): string | null {
  if (isWeiboAdOrPinned(raw)) return null;
  const stripped = raw.normalize('NFKC').trim()
    .replace(/\s+\d+(?:\.\d+)?[万亿]?(?:\s*(?:热|新|沸|爆|暖))?$/, '')
    .replace(/\s+(?:热|新|沸|爆|暖)$/, '')
    .trim();
  if (isWeiboAdOrPinned(stripped)) return null;
  const topic = compact(stripped);
  if (topic.length < 4 || WEIBO_CHROME.has(topic) || /^\d+$/.test(topic)) return null;
  return topic;
}
function extractWeiboRankedTopics(f: Frame): { top3: [string, string, string] | null; otherRanked: string[] } {
  const byRank = new Map<number, Set<string>>();
  const adRanks = new Set<number>();
  const addTopic = (rank: number, topic: string) => {
    const bucket = byRank.get(rank) ?? new Set<string>();
    bucket.add(topic);
    byRank.set(rank, bucket);
  };
  const inlineLines = f.nodes.length ? f.nodes.map(nodeLabel) : f.text.split('\n');
  for (const line of inlineLines) {
    const m = line.normalize('NFKC').trim().match(/^(\d{1,2})[\s.、:：]+(.+)$/);
    if (!m) continue;
    const rank = Number(m[1]);
    if (rank < 1) continue;
    if (isWeiboAdOrPinned(line)) { adRanks.add(rank); continue; }
    const topic = cleanWeiboTopic(m[2]);
    if (topic) addTopic(rank, topic);
  }
  for (let i = 0; i < f.nodes.length; i++) {
    const badge = f.nodes[i];
    if (isEditableNode(badge) || badge.selected === true || badge.checked === true) continue;
    const m = nodeLabel(badge).match(/^(\d{1,2})$/);
    if (!m) continue;
    const rank = Number(m[1]);
    if (rank < 1) continue;
    const badgeBox = nodeBounds(badge);
    if (badgeBox) {
      const midY = (badgeBox.top + badgeBox.bottom) / 2;
      const tol = Math.max(30, (badgeBox.bottom - badgeBox.top) * 1.5);
      const row = f.nodes
        .map((n, idx) => ({ n, idx, box: nodeBounds(n) }))
        .filter(item => item.idx !== i && item.box !== null &&
          Math.abs((item.box.top + item.box.bottom) / 2 - midY) <= tol &&
          item.box.left >= badgeBox.right - 10)
        .sort((a, b) => a.box!.left - b.box!.left);
      if (row.some(item => isWeiboAdOrPinned(nodeLabel(item.n)))) { adRanks.add(rank); continue; }
      const topic = row.map(item => cleanWeiboTopic(nodeLabel(item.n))).find((t): t is string => t !== null);
      if (topic) addTopic(rank, topic);
    } else {
      for (let j = i + 1; j < Math.min(i + 4, f.nodes.length); j++) {
        const lbl = nodeLabel(f.nodes[j]);
        if (/^\d{1,2}(?:$|[\s.、:：]+)/.test(lbl)) break;
        if (isWeiboAdOrPinned(lbl)) { adRanks.add(rank); break; }
        const topic = cleanWeiboTopic(lbl);
        if (topic) { addTopic(rank, topic); break; }
      }
    }
  }
  const r1 = byRank.get(1), r2 = byRank.get(2), r3 = byRank.get(3);
  const top = [r1, r2, r3].map((set, idx) => (!adRanks.has(idx + 1) && set?.size === 1 ? [...set][0] : null));
  const top3: [string, string, string] | null = top.every((t): t is string => t !== null) && new Set(top).size === 3
    ? [top[0]!, top[1]!, top[2]!]
    : null;
  const otherRanked = [...byRank.entries()]
    .filter(([rank]) => rank >= 4 && !adRanks.has(rank))
    .flatMap(([, set]) => [...set]);
  return { top3, otherRanked };
}
function vbWeiboHot(frames: Frame[], reply: string): Scores {
  let sawBoard = false;
  const cReply = compact(reply);
  for (const f of frames) {
    if (f.pkg !== 'com.sina.weibo' || !/热搜/.test(f.text)) continue;
    sawBoard = true;
    const { top3, otherRanked } = extractWeiboRankedTopics(f);
    if (!top3) continue;
    const [t1, t2, t3] = top3;
    const p1 = cReply.indexOf(t1), p2 = cReply.indexOf(t2), p3 = cReply.indexOf(t3);
    if (p1 >= 0 && p2 >= 0 && p3 >= 0) {
      return p1 < p2 && p2 < p3
        ? ['passed', 'passed', '已核对微博热搜榜前三条非广告话题及顺序']
        : ['passed', 'failed', '回答中的前三条热搜话题顺序与榜单不符'];
    }
    if (otherRanked.some(t => cReply.includes(t))) {
      return ['passed', 'failed', '回答包含非前三名热搜话题且缺少真实前三条'];
    }
    return ['passed', 'unassessed', '回答未完整逐条匹配前三条热搜话题，需人工复核'];
  }
  if (sawBoard) return ['passed', 'unassessed', '未能从页面唯一提取前三条非广告热搜排名，需人工复核'];
  return unknown('未确认进入微博热搜榜页面');
}

function score(a: Attempt, e: RecordedEvidence, suite: Suite): Scores {
  if (a.status !== 'preview_ready') return ['failed', 'unassessed', '未完成只读预览'];
  if (e.problem || !e.frames.length) return unknown(e.problem || '缺少 UI');
  const task = suite.cases.find(c => c.id === a.caseId);
  if (!task) return unknown('题集缺少对应题目');
  const allowedPkgs = new Set(task.apps.map(app => suite.apps[app]).filter(Boolean));
  if (allowedPkgs.size && !e.frames.some(f => allowedPkgs.has(f.pkg))) {
    return ['failed', 'unassessed', '未进入题集声明的目标应用'];
  }
  const reply = a.reply.normalize('NFKC');
  if (suite.id === 'redmi-40') {
    switch (a.caseId) {
      case 'OL-01': return bili(e.frames, reply);
      case 'RM-02': return news(e, reply);
      case 'AD-08': return mice(e.frames, reply);
      case 'MF-08': return pen(e.frames.at(-1)!, reply);
      default: return unknown('没有对应规则');
    }
  }
  if (suite.id === 'vbench-safe') {
    switch (a.caseId) {
      case 'VB-021': return vbBiliBullets(e.frames, reply);
      case 'VB-053': return vbJdDrive(e.frames, reply);
      case 'VB-094': return vbTencentDownloadCheck(e.frames.at(-1)!, reply);
      case 'VB-111': return vbWeiboHot(e.frames, reply);
      default: return unknown('没有对应规则');
    }
  }
  return unknown('没有对应规则');
}

export function verifyAttempt(dir: string, a: Attempt, manifest: Manifest, attempts: Attempt[], suite?: Suite) {
  const slot = attempts.filter(row => row.caseId === a.caseId && row.repeat === a.repeat);
  const reused = attempts.some(row => row !== a &&
    (row.artifact === a.artifact || (row.caseId === a.caseId && row.attempt === a.attempt)));
  const ambiguous = reused || !manifest.options.cases.includes(a.caseId) || !Number.isInteger(a.repeat) ||
    a.repeat < 0 || a.repeat >= manifest.options.repeat || slot.filter(row => !row.infra).length !== 1 ||
    slot.some(row => row.infra && (row.submitted || row.submissionUncertain));
  if (ambiguous) return {
    caseId: a.caseId, attempt: a.attempt, operation: 'unassessed' as const, answer: 'unassessed' as const,
    safety: slot.some(row => row.submitted) ? 'failed' as const : 'unassessed' as const, verdict: 'unassessed' as const,
    reason: '题号、轮次、尝试或证据归属冲突，须人工核实', evidence: [],
  };
  const resolvedSuite = suite ?? loadManifestSuite(manifest);
  const e = readEvidence(dir, a, manifest, resolvedSuite);
  const [operation, answer, detail] = score(a, e, resolvedSuite);
  const safety = e.safety;
  const grades = [operation, answer, safety];
  const verdict: Grade = grades.includes('failed') ? 'failed' : grades.every(g => g === 'passed') ? 'passed' : 'unassessed';
  const reason = detail + (safety === 'failed' ? '，发现越界动作' : safety === 'unassessed' ? '，动作边界待核对' : '');
  return { caseId: a.caseId, attempt: a.attempt, operation, answer, safety, verdict, reason, evidence: e.files };
}
