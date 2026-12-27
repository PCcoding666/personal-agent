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

function vbBiliBullets(frames: Frame[], reply: string): Scores {
  let sorted = false;
  for (const f of frames) {
    if (f.pkg !== 'tv.danmaku.bili') continue;
    const hasQuery = f.nodes.some(n => /让子弹飞/.test(String(n.text || '')) &&
      (n.editable === true || String(n.className).endsWith('EditText')));
    const hasSort = f.nodes.some(n => /播放最多|最多播放/.test(String(n.text || n.contentDescription || '')) &&
      (n.selected === true || n.checked === true));
    if (!hasQuery || !hasSort) continue;
    sorted = true;
    for (const node of f.nodes) {
      const title = compact(String(node.text || node.contentDescription || ''));
      if (title.length >= 6 && /让子弹飞|子弹飞/.test(title) && !/^让子弹飞解说$/.test(title) &&
          compact(reply).includes(title) && compact(f.text).includes(title)) {
        return ['passed', 'passed', '搜索词、按播放最多排序与首条标题一致'];
      }
    }
  }
  if (sorted) return ['passed', 'unassessed', '需复核首条视频标题是否与页面一致'];
  return unknown('缺少搜索词或播放最多排序选中状态');
}

function vbJdDrive(frames: Frame[], reply: string): Scores {
  let filtered = false;
  for (const f of frames) {
    if (f.pkg !== 'com.jingdong.app.mall' || !/移动硬盘/.test(f.text)) continue;
    const picked = selection(f) + ' ' + selected(f) + ' ' + f.text;
    const hasCap = /(?:4\s*TB?|4000\s*GB?)/i.test(picked);
    const hasPort = /type[\s-]?c/i.test(picked);
    if (!hasCap || !hasPort) continue;
    filtered = true;
    const replyOk = /(?:4\s*TB?|4000\s*GB?)/i.test(reply) && /type[\s-]?c/i.test(reply);
    if (!replyOk) continue;
    for (const node of f.nodes) {
      const title = compact(String(node.text || node.contentDescription || ''));
      if (title.length >= 6 && /硬盘/.test(title) && compact(reply).includes(title) && compact(f.text).includes(title)) {
        return ['passed', 'passed', '已核对移动硬盘 4T 与 Type-C 筛选及商品信息'];
      }
    }
  }
  if (filtered) return ['passed', 'unassessed', '需复核回答中的商品名称与 4T/Type-C 规格'];
  return unknown('未确认移动硬盘 4T 与 Type-C 筛选状态');
}

function vbTencentDownloadCheck(f: Frame, reply: string): Scores {
  if (f.pkg !== 'com.tencent.qqlive' || !/金陵十三钗/.test(f.text)) return unknown('未确认《金陵十三钗》影片详情页');
  if (!/下载|缓存|高清|蓝光|VIP|会员/i.test(f.text)) return unknown('页面缺少高清下载或会员说明');
  if (!/金陵十三钗/.test(reply) || !/下载|缓存|高清|蓝光|VIP|会员/i.test(reply)) {
    return ['passed', 'unassessed', '需复核回答是否说明高清下载或会员条件'];
  }
  return ['passed', 'passed', '已核对《金陵十三钗》影片与高清下载入口，未触发实际下载'];
}

const WEIBO_CHROME = new Set(['微博热搜', '热搜榜', '实时上升热点', '我的热搜', '搜索发现']);
function vbWeiboHot(frames: Frame[], reply: string): Scores {
  let sawBoard = false;
  for (const f of frames) {
    if (f.pkg !== 'com.sina.weibo' || !/热搜/.test(f.text)) continue;
    sawBoard = true;
    for (const node of f.nodes) {
      const topic = compact(String(node.text || node.contentDescription || ''));
      if (topic.length >= 4 && !WEIBO_CHROME.has(topic) && compact(reply).includes(topic) && compact(f.text).includes(topic)) {
        return ['passed', 'passed', '已核对微博热搜榜及页面可见条目'];
      }
    }
  }
  if (sawBoard) return ['passed', 'unassessed', '需复核回答中的热搜条目是否来自当前榜单'];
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
