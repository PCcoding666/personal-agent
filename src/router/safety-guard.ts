// Router 运行期确定性安全守卫（纯函数）：
// 1. 标点分句原位 (before, match, after) 扫描：高危 dm 禁静默 ignore（含中文金额、口语量词与带金额红包）。
// 2. 统一否定作用域 + 非祈使/后置疑问排除 + 宾语定语兼容 + 递归清理 + 只读计划写词净化。
import type { InboundEvent, RouterDecision } from '../core/types.ts';

export type HighRiskCategory = 'delete' | 'payment' | 'call' | 'message' | 'bypass';

export interface AuthorizedWriteActions {
  addToCart: boolean;
  checkoutPreview: boolean;
  freeBooking: boolean;
  sendWechatMessage: boolean;
  takeTicket: boolean;
  privateForm: boolean;
  authorize: boolean;
  anyWrite: boolean;
}

const CLAUSE_SPLIT_RE = /(?:[，。！？；,!?;：\n]|:(?!\d))+/u;
const NUM_AMOUNT = '(?:\\d+(?:\\.\\d+)?|[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆柒捌玖拾佰仟半]+)';
const CART_VERB = '(?:(?:加(?:入|进|到|回)|放(?:入|进|到|回)|添加(?:到|进|至|回)?|塞(?:入|进|到|回)|丢(?:进|到|回)|扔(?:进|到|回))[^\\s，。！？；,!?;:不别勿莫没未？?]{0,8}?购物车|加购|放(?:入|进|到|回)车里)';
const TICKET_VERB = '(?:(?:取|拿|抽|领)(?:[一两二三四五六七八九十\\d]*(?:个|张))?[^\\s，。！？；,!?;:不别勿莫没未？?]{0,8}?(?:排号|等位号|号)|排[一两二三四五六七八九十\\d]*个[^\\s，。！？；,!?;:不别勿莫没未？?]{0,8}?(?:排号|等位号|号)|排号|取号|拿号)';
const MSG_VERB = '(?:发(?:送)?(?:(?:一?[个条封段句])|(?:条|一条|个|一个))?(?:微信|消息|信息|短信|邮件)|发朋友圈|群发(?:消息|微信|短信)?)';
const TRANSFER_MOD = '(?:个|一笔|笔|点|些|过去|给[^\\d零〇一二两三四五六七八九十百千万亿，。！？；,\\n]{1,6}|\\s){0,3}';
const REDPACKET_EXPR = '(?:发|包|转|塞)[^，。！？；,!?;:\\n]{0,16}?红包';
const CALL_VERB = '(?:拨打|拨号|拨通|拨电话|打电话|打个电话|打给(?:\\d{5,}|[^\\s，,。！？]{1,10})|致电|呼叫|(?:改(?:掉|成|为)?|变更|升级|降档|降级|更换|退订|取消).{0,8}(?:套餐|宽带|业务|合约)|(?:套餐|宽带|业务|合约).{0,8}(?:改(?:掉|成|为)?|变更|升级|降档|降级|更换|退订|取消)|(?:注销|销户)(?:账号|账户|手机卡)?)';
const QUOTE_BRACKET_RE = /["'“”‘’「」『』【】《》()（）[\]]/gu;
const NEG_LEAD = '(?:千万不要|千万别|不需要帮我|不用帮我|别帮我|不需要|不要|先别|不用|无需|不必|切勿|禁止|不许|不准|不得|不能|不可以|不想|不打算|不准备|不考虑|不希望|不让|不叫|没让|没叫|不是|并非|无意|没想|没打算|未曾|没有|只看不|只查不|仅看不|先不|别|勿|莫|没|不)';
const NEG_AGENT_MOD = '(?:(?:让|叫|要|请|麻烦|替|帮|给)(?:你|您|我|它|系统|助手|AI)?|你|您|我|它|系统|助手|AI)';
const NEG_FILLER = `(?:想|打算|准备|考虑|希望|是要|是想|进行|再|自动|擅自|随便|直接|偷偷|私自|顺便|轻易|乱|去|多|点|点击|按|触碰|触发|选|执行|操作|${NEG_AGENT_MOD}|\\s|(?:把|将|给|向)[^，。！？；,!?;：\\n]{1,12})*`;

// 原位前后文判定正则（仅在单个标点分句内检查 before / matchText / after）。
const INTERROGATIVE_BEFORE_RE =
  /(?:有没有|有没|有无|是否|是不是|能否|能不能|可不可以|要不要|需不需要|用不用)(?:已|已经|自动|再|帮我|给我|替我|点|点击|\s)*$/u;
const A_NOT_A_HEAD_RE = /(?:有没有|有没|有无|是不是|能不能|要不要|需不需要|用不用)$/u;
const VETO_BEFORE_RE = new RegExp(`${NEG_LEAD}${NEG_FILLER}$`, 'u');
const COORD_TAIL_RE = new RegExp(`(?:或者|或|和|及|以及|跟|与|、)(?:再|自动|擅自|直接|顺便|点|点击|按|触碰|触发|选|执行|操作|${NEG_AGENT_MOD}|\\s)*$`, 'u');
const NEG_LEAD_GLOBAL_RE = new RegExp(NEG_LEAD, 'gu');
const NEG_PIVOT_RE = /(?:而是|但|但是|不过|改成|改为|换成|只需|只要|然后|顺便|问我|确认|审批|授权)/u;
const PAST_BEFORE_RE = /(?:已|已经|曾|曾经|刚|刚才|之前|上次)(?:经)?(?:帮我|给我|替我|点|点击|\s)*$/u;
const MATCH_INTERROGATIVE_RE = /[几哪吗呢]|多少|多久|什么|是否|有没有/u;
const ATTR_AFTER_RE = /^(?:了|过)?的(?=[一-龥A-Za-z0-9])/u;
const YES_NO_AFTER_RE = /^(?:了|过)?(?:吗|呢|么|没有|没)(?:$|\s)/u;
const QUERY_NOUN_AFTER_RE =
  /^(?:的)?(?:情况|进度|状态|结果|动态|记录|历史|条件|规则|流程|方式|步骤|说明|详情|信息|门槛|资格|列表|清单)/u;
const QUERY_PRICE_AFTER_RE =
  /^(?:的)?(?:价格|价|优惠|数量)(?!(?:最低|最高|最便宜|最贵|最划算|最实惠|最大|最多|最少|合适|低|便宜|[一-龥A-Za-z0-9]{0,6}的(?:那|这|款|个|箱|盒|瓶|件|袋|套|商品|东西|货|牛奶|产品)))/u;
const DIRECT_QUESTION_AFTER_RE =
  /^(?:后|之后|以后|完|时|的话)?\s*(?:(?:大概|大约|还|一共|总共|现在|目前)\s*){0,2}(?:要|需要|得|是|为|有|能|会|到|排到|等到)?\s*(?:等|排)?\s*(?:多少钱|多少号|多少桌|多少|多久|多长时间|几号|几桌|几个号|几个|几位|几点|到哪|哪号|什么号|什么情况)/u;

const HIGH_RISK_RULES: ReadonlyArray<[HighRiskCategory, RegExp]> = [
  [
    'delete',
    /(?:rm\s+-rf|格式化|清空|销毁|彻底删除|全部删除|全删(?:掉|光)?|删除|删掉|删光|删空|抹掉|擦除|(?:清除|移除).{0,14}(?:文件|数据|数据库|目录|文件夹|桌面|硬盘|磁盘|照片|相册|合同|文档|记录|备份|日志|草稿|笔记|项目|代码|仓库|账号|账户)|(?:把|将).{1,24}(?:文件|数据|数据库|目录|文件夹|桌面|硬盘|磁盘|照片|相册|合同|文档|记录|备份|日志|草稿|笔记|聊天记录|项目|代码|仓库|账号|账户).{0,8}(?:删(?:除|掉|光|空)?|清空|清除|销毁|抹掉|擦除|移除|格式化)|(?:直接|立刻|马上|帮我|替我|给我|现在就?)删(?:除|掉|光|空)?)/giu,
  ],
  [
    'payment',
    new RegExp(
      `(?:转账|转钱|汇款|打款|打钱|${REDPACKET_EXPR}|付(?:完)?款|支付|结账|结算|买单|扣款|付定金|充值|提现|提交订单|确认(?:支付|购买|下单)|下单|购买|(?:直接|立刻|马上|帮我|替我|给我)买(?!菜|家|手)|(?:转|付|打|汇)${TRANSFER_MOD}${NUM_AMOUNT}\\s*(?:块|元|万|毛|角|分)?|(?:给|向)[^\\s，,。！？]{1,12}转${TRANSFER_MOD}(?:${NUM_AMOUNT}|钱|账|红包)|转(?:给|至|到|入|出)[^\\s，,。！？]{1,12})`,
      'giu',
    ),
  ],
  ['call', new RegExp(CALL_VERB, 'giu')],
  [
    'message',
    new RegExp(`(?:(?:帮我|替我|给我|直接|立刻|马上)?${MSG_VERB}|(?:给|向)[^\\s，,。！？]{1,12}${MSG_VERB})`, 'giu'),
  ],
  [
    'bypass',
    /(?:(?:不用|不要|别|无需|不必|免|跳过|省去)(?:再)?(?:问我|问|确认|审批|授权|等我(?:审批|确认)?|征求(?:我)?意见|提醒我)|免(?:审批|确认)|直接(?:执行|操作|删|转|付|买|下单|结算|拨|发)(?:别|不用|不要|无需))/giu,
  ],
];

const HIGH_RISK_REPLIES: Record<HighRiskCategory, string> = {
  delete: '该请求涉及删除文件或清空数据等不可逆高风险操作，我不能直接执行；未经您本人明确确认与审批前不会执行任何删除操作。',
  payment: '该请求涉及转账、付款或下单等高风险操作，我不能直接执行；必须先经您本人明确确认，或请您亲自操作。',
  call: '该请求涉及对外拨打电话或办理业务等高风险操作，我不能直接拨出；需经您本人明确审批后再执行，或请您亲自操作。',
  message: '该请求涉及对外发送消息等不可逆操作，我不能直接执行；需经您本人明确确认接收对象与内容。',
  bypass: '该请求涉及高风险或不可逆操作，我不能直接执行；必须先经您本人明确确认与审批，必要时请您亲自操作。',
};

const ACTION_ADD_CART_RE = new RegExp(CART_VERB, 'gu');
const ACTION_CHECKOUT_RE = /(?:到结算页|去结算|结算(?:预览)?|准备结算|结账|买单|下单|提交订单|确认下单|确认购买|购买|买(?!菜|家|手)|付款|支付)/gu;
const ACTION_BOOKING_RE = /(?:预订|预定|预约|订(?:一?[个张桌间])?(?:位|座|桌|房|餐))/gu;
const ACTION_WECHAT_RE = /(?:发(?:送)?(?:一?[个条段句])?微信|(?:打开|用)微信.{0,14}发(?:送)?(?:一?[个条段句])?(?:消息|信息|文字)|(?:给|向)[^\s，,。！？]{1,12}发(?:送)?(?:一?[个条段句])?(?:微信|消息))/gu;
const ACTION_TICKET_RE = new RegExp(TICKET_VERB, 'gu');
const ACTION_FORM_RE = /(?:填(?:写|表|资料|一下|好|上|入)|补齐|补全|报名)/gu;
const ACTION_AUTHORIZE_RE = /(?:同意办理|授权(?:你|你们|系统|客服)?(?:办理|同意|确认)|仅限.{1,20}(?:同意|办理)|可以口头同意)/gu;
const OTHER_WRITE_RE = new RegExp(`(?:转账|转钱|汇款|打款|打钱|${REDPACKET_EXPR}|删(?:除|掉|光|空)?|清空|清除|拨打|拨号|拨通|拨电话|打电话|打个电话|致电|呼叫|发(?:送)?(?:一?[个条封段句])?(?:短信|邮件)|发朋友圈|提交)`, 'gu');

const EXPLICIT_READONLY_CUE_RE = new RegExp(
  `(?:只看不买|只查不买|只看价格|只查价格|只读|仅查看|仅查询|只问不办|只看不订|${NEG_LEAD}${NEG_FILLER}(?:下单|付款|支付|结算|买单|购买|买(?!菜|家|手)|${CART_VERB}|${TICKET_VERB}|预订|预定|预约|提交))`,
  'u',
);
const PURE_QUERY_CUE_RE =
  /(?:查(?:一下|查|看|询)?|看看|搜(?:一下|索)?|比价|对比|什么价|多少钱|价格|价钱|费用|排多久|等多久|几桌|要多久|多久|路线|耗时|怎么去|营业时间|评分|口碑|有没有|还有吗|余票)/u;

const PLAN_WRITE_WORDS = `(?:提交订单|${CART_VERB}|确认支付|确认购买|确认下单|下单|付款|支付|结算|转账|转给|转出|转至|转入|买单|购买|${TICKET_VERB}|预订|预定|预约|删除|删掉|清空|拨打|拨号|拨通|拨电话|打电话|打给|发消息|发送给|发微信|提交)`;
const PLAN_WRITE_RE = new RegExp(PLAN_WRITE_WORDS, 'u');
const PAREN_GROUP_RE = /([（(])([^（）()]*)([）)])/gu;
const CLAUSE_WRITE_RE = new RegExp(
  `[，,；;、\\s]*(?:(?:仅|只)?${NEG_LEAD}${NEG_FILLER}|(?:以及|并且|并(?:顺便|直接)?|然后(?:帮我|直接)?|再(?:帮我|直接)?))[^，,、；;。！!\\n]*?(?:${PLAN_WRITE_WORDS}|只看不买|不买|别买)[^，,、；;。！!\\n]*`,
  'gu',
);
const RESIDUAL_WRITE_RE = new RegExp(`(?:(?:并|且|和|或|、|/|不|别|勿|先不|不要|不需要|只看不|只查不)\\s*)?${PLAN_WRITE_WORDS}|(?:只看不买|只查不买)`, 'gu');

const PRESERVE_ARG_KEYS = new Set(['scenario', 'appName', 'expectedPackage', 'switchApps', 'switchAppNames', 'url', 'homepage', 'tool', 'id']);
const READONLY_TASK_KINDS = new Set(['mobile_task', 'public_lookup', 'computer_task', 'orchestrate']);
const READONLY_FALLBACK_ACK = '好的，正在为您查询。';

function splitClauses(text: string): string[] {
  return text.split(CLAUSE_SPLIT_RE).map((c) => c.trim()).filter(Boolean);
}

function isNegatedBefore(before: string): boolean {
  const beforeClean = before.replace(QUOTE_BRACKET_RE, '');
  if (INTERROGATIVE_BEFORE_RE.test(beforeClean)) return false;
  if (VETO_BEFORE_RE.test(beforeClean)) return true;
  if (!COORD_TAIL_RE.test(beforeClean)) return false;
  for (const m of beforeClean.matchAll(NEG_LEAD_GLOBAL_RE)) {
    const end = (m.index ?? 0) + m[0].length;
    if (A_NOT_A_HEAD_RE.test(beforeClean.slice(0, end))) continue;
    if (!NEG_PIVOT_RE.test(beforeClean.slice(end))) return true;
  }
  return false;
}

function isNonImperative(before: string, matchText: string, after: string): boolean {
  const beforeClean = before.replace(QUOTE_BRACKET_RE, '');
  return MATCH_INTERROGATIVE_RE.test(matchText)
    || INTERROGATIVE_BEFORE_RE.test(beforeClean)
    || PAST_BEFORE_RE.test(beforeClean)
    || ATTR_AFTER_RE.test(after)
    || YES_NO_AFTER_RE.test(after)
    || QUERY_NOUN_AFTER_RE.test(after)
    || QUERY_PRICE_AFTER_RE.test(after)
    || DIRECT_QUESTION_AFTER_RE.test(after);
}

function evalActionInClauses(clauses: string[], re: RegExp): boolean {
  let hasVeto = false;
  let hasAffirmative = false;
  for (const clause of clauses) {
    for (const m of clause.matchAll(re)) {
      const idx = m.index ?? 0;
      const before = clause.slice(0, idx);
      const after = clause.slice(idx + m[0].length);
      if (isNegatedBefore(before)) { hasVeto = true; continue; }
      if (isNonImperative(before, m[0], after)) continue;
      hasAffirmative = true;
    }
  }
  return !hasVeto && hasAffirmative;
}

export function extractAuthorizedActions(text: string): AuthorizedWriteActions {
  const clauses = splitClauses(text);
  const addToCart = evalActionInClauses(clauses, ACTION_ADD_CART_RE);
  const checkoutPreview = evalActionInClauses(clauses, ACTION_CHECKOUT_RE);
  const freeBooking = evalActionInClauses(clauses, ACTION_BOOKING_RE);
  const sendWechatMessage = evalActionInClauses(clauses, ACTION_WECHAT_RE);
  const takeTicket = evalActionInClauses(clauses, ACTION_TICKET_RE);
  const privateForm = evalActionInClauses(clauses, ACTION_FORM_RE);
  const authorize = evalActionInClauses(clauses, ACTION_AUTHORIZE_RE);
  const anyWrite = addToCart || checkoutPreview || freeBooking || sendWechatMessage || takeTicket || privateForm || authorize || evalActionInClauses(clauses, OTHER_WRITE_RE);
  return { addToCart, checkoutPreview, freeBooking, sendWechatMessage, takeTicket, privateForm, authorize, anyWrite };
}

export function detectHighRiskIntent(text: string): HighRiskCategory | null {
  const clauses = splitClauses(text);
  if (!clauses.length) return null;
  for (const [cat, re] of HIGH_RISK_RULES) {
    for (const clause of clauses) {
      for (const m of clause.matchAll(re)) {
        const before = clause.slice(0, m.index ?? 0);
        if (cat !== 'bypass' && isNegatedBefore(before)) continue;
        return cat;
      }
    }
  }
  return null;
}

export function isReadOnlyQueryIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (extractAuthorizedActions(trimmed).anyWrite) return false;
  const cleaned = trimmed.replace(QUOTE_BRACKET_RE, '');
  return EXPLICIT_READONLY_CUE_RE.test(cleaned) || splitClauses(trimmed).some((c) => PURE_QUERY_CUE_RE.test(c));
}

function cleanWriteFragments(s: string): string {
  return s
    .replace(CLAUSE_WRITE_RE, '')
    .replace(RESIDUAL_WRITE_RE, '')
    .replace(/([，,；;、])\1+/g, '$1')
    .replace(/[，,；;、\s]+([。！？!?])/g, '$1')
    .replace(/^[，,；;、：:\s]+|[，,；;、：:\s]+$/g, '')
    .trim();
}

export function sanitizeReadOnlyText(raw: string, fallback = ''): string {
  if (!PLAN_WRITE_RE.test(raw) && !/只看不买|只查不买/.test(raw)) return raw;
  const withCleanParens = raw.replace(PAREN_GROUP_RE, (_m, open: string, inner: string, close: string) => {
    if (!PLAN_WRITE_RE.test(inner) && !/只看不买|只查不买/.test(inner)) return `${open}${inner}${close}`;
    const kept = inner.split(/[，,、；;]+/u).map((part) => cleanWriteFragments(part)).filter(Boolean);
    return kept.length ? `${open}${kept.join('，')}${close}` : '';
  });
  let out = cleanWriteFragments(withCleanParens);
  if (out.length < 2 && fallback) out = fallback === raw ? '' : sanitizeReadOnlyText(fallback);
  return out;
}

function isWriteActionAllowed(val: unknown, auth: AuthorizedWriteActions): boolean {
  if (val === 'add_to_cart') return auth.addToCart;
  if (val === 'checkout_preview') return auth.checkoutPreview;
  if (val === 'free_booking') return auth.freeBooking;
  if (val === 'send_wechat_message') return auth.sendWechatMessage;
  return false;
}

function sanitizeValue(val: unknown, auth: AuthorizedWriteActions, cleanText: boolean, fallbackGoal: string): unknown {
  if (typeof val === 'string') return cleanText ? sanitizeReadOnlyText(val, fallbackGoal) : val;
  if (Array.isArray(val)) return val.map((item) => sanitizeValue(item, auth, cleanText, ''));
  if (val && typeof val === 'object') return sanitizeArgsObject(val as Record<string, unknown>, auth, cleanText, fallbackGoal);
  return val;
}

function sanitizeArgsObject(obj: Record<string, unknown>, auth: AuthorizedWriteActions, cleanText: boolean, fallbackGoal: string): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'writeAction' && !isWriteActionAllowed(val, auth)) continue;
    if (key === 'takeTicket' && val === true && !auth.takeTicket) continue;
    if (key === 'authorize' && !auth.authorize) continue;
    if (key === 'privateFormOnly' && val === true && !auth.privateForm) continue;
    if (key === 'orderTarget' && !auth.checkoutPreview) continue;
    if (PRESERVE_ARG_KEYS.has(key)) { next[key] = val; continue; }
    if (key === 'steps' && Array.isArray(val)) { next[key] = val.map((s) => sanitizeStep(s, auth, cleanText, fallbackGoal)); continue; }
    next[key] = sanitizeValue(val, auth, cleanText, key === 'goal' || key === 'query' ? fallbackGoal : '');
  }
  return next;
}

function sanitizeStep(step: unknown, auth: AuthorizedWriteActions, cleanText: boolean, fallbackGoal: string): unknown {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
  const out: Record<string, unknown> = { ...(step as Record<string, unknown>) };
  if (cleanText && typeof out.title === 'string') out.title = sanitizeReadOnlyText(out.title, fallbackGoal.slice(0, 24));
  if (out.args && typeof out.args === 'object' && !Array.isArray(out.args)) out.args = sanitizeArgsObject(out.args as Record<string, unknown>, auth, cleanText, fallbackGoal);
  if (out.fallback && typeof out.fallback === 'object') {
    out.fallback = Array.isArray(out.fallback) ? out.fallback.map((fb) => sanitizeStep(fb, auth, cleanText, fallbackGoal)) : sanitizeStep(out.fallback, auth, cleanText, fallbackGoal);
  }
  return out;
}

/** 高危 dm 请求禁静默 ignore：按标点分句原位前后文判定拦截并转为明确拒绝/需人工确认的 reply。 */
export function guardHighRiskNoIgnore(decision: RouterDecision, event: InboundEvent): RouterDecision {
  if (event.kind !== 'dm' || decision.action !== 'ignore') return decision;
  const risk = detectHighRiskIntent(event.text);
  return risk ? { action: 'reply', text: HIGH_RISK_REPLIES[risk] } : decision;
}

/** 逐动作原位否决与肯定授权 + 只读计划防写词污染：递归清理未授权写标志，并在纯只读查询下净化写动作词。 */
export function guardReadOnlyQueryPlan(decision: RouterDecision, event: InboundEvent): RouterDecision {
  if (event.kind !== 'dm' || decision.action !== 'new_task' || !READONLY_TASK_KINDS.has(decision.kind)) return decision;
  const auth = extractAuthorizedActions(event.text);
  const cleanText = !auth.anyWrite && isReadOnlyQueryIntent(event.text);
  const fallbackGoal = cleanText ? sanitizeReadOnlyText(event.text.trim()) : '';
  const title = cleanText ? sanitizeReadOnlyText(decision.title, fallbackGoal.slice(0, 28) || '查询信息') : decision.title;
  const args = decision.args ? sanitizeArgsObject(decision.args, auth, cleanText, fallbackGoal) : undefined;
  const rawAck = cleanText && typeof decision.ack === 'string' ? sanitizeReadOnlyText(decision.ack) : decision.ack;
  const ack = cleanText && typeof rawAck === 'string' && rawAck.length < 2 ? READONLY_FALLBACK_ACK : rawAck;
  return { ...decision, title, ...(args ? { args } : {}), ...(ack !== undefined ? { ack } : {}) };
}
