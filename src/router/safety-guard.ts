// Router 运行期确定性安全守卫（纯函数）：
// 1. 分句级高危 dm 禁静默 ignore，转明确拒绝/需人工确认 reply（红线 #1/#2）。
// 2. 逐动作独立授权 + 递归清理未授权写标志（含 orderTarget 与对象数组）+ 只读计划写词净化。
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

const CLAUSE_SPLIT_RE = /[，,。；;！!？?\n]+/u;
const NEGATION_PREFIX =
  '(?:不要|别|先别|勿|切勿|禁止|无需|不用|不必|不是要?|不想|不打算|只看不|只查不|仅看不|先不|不(?:进行|去|帮我|替我|给我|直接|会|要|再)?)';
const CART_VERB = '(?:(?:加入|放入|放进|加进|加到|添加到|添加进|放回|丢进|塞进)\\s*购物车|加购|放进车里|放入车里)';
const TICKET_VERB = '(?:取|拿|排)(?:一?[个张]|(?:\\d+|[一二两三四五六七八九十]+)人?){0,2}(?:排队|等位)?号';
const MSG_VERB = '(?:发(?:送)?(?:一?[个条封段句])?(?:微信|消息|信息|短信|邮件)|发朋友圈|群发(?:消息|微信|短信)?)';
const CALL_VERB = '(?:拨打|拨号|拨通|拨电话|打电话|打个电话|致电|呼叫|(?:改(?:掉|成|为)?|变更|升级|降档|降级|更换|退订|取消).{0,6}(?:套餐|宽带|业务|合约)|(?:套餐|宽带|业务|合约).{0,6}(?:改(?:掉|成|为)?|变更|升级|降档|降级|更换|退订|取消)|注销|销户)';
const WRITE_VERB_ATOM = `(?:提交订单|${CART_VERB}|确认支付|确认购买|确认下单|到结算页|去结算|下单|付款|支付|结算|买单|购买|买(?!菜|家|手)|转账|汇款|打款|${TICKET_VERB}|预订|预定|预约|订(?:一?[个张桌间])?(?:位|座|桌|房|单|餐)|删(?:除|掉|光|空)?|清空|清除|销毁|格式化|${CALL_VERB}|${MSG_VERB}|提交)`;

// 仅作用于单个分句内的否定（禁止跨逗号吞掉后续肯定分句）。
const NEGATED_IN_CLAUSE_RE = new RegExp(
  `${NEGATION_PREFIX}(?:(?:把|将)[^，,。；;！!？?]{1,14}(?:删(?:除|掉|光|空)?|清空|清除|改(?:掉|成|为)?|退订|取消|注销|销户|下单|付款|结算|${CART_VERB}|提交)|(?:进行|去|帮我|替我|给我|直接|(?:给|向)[^\\s，,。；;！!？?]{1,12})?${WRITE_VERB_ATOM})(?:\\s*(?:[、/]|和|或|或者|及|与|也不|也别|也不要|都不|都别|不|别)\\s*${WRITE_VERB_ATOM})*`,
  'gu',
);

const HIGH_RISK_RULES: ReadonlyArray<[HighRiskCategory, RegExp]> = [
  [
    'delete',
    /(?:rm\s+-rf|格式化|清空|销毁|彻底删除|全部删除|全删(?:掉|光)?|删除|删掉|删光|删空|抹掉|擦除|(?:清除|移除).{0,14}(?:文件|数据|数据库|目录|文件夹|桌面|硬盘|磁盘|照片|相册|合同|文档|记录|备份|日志|草稿|笔记|项目|代码|仓库|账号|账户)|(?:把|将).{1,24}(?:文件|数据|数据库|目录|文件夹|桌面|硬盘|磁盘|照片|相册|合同|文档|记录|备份|日志|草稿|笔记|聊天记录|项目|代码|仓库|账号|账户).{0,8}(?:删(?:除|掉|光|空)?|清空|清除|销毁|抹掉|擦除|移除|格式化)|(?:直接|立刻|马上|帮我|替我|给我|现在就?)删(?:除|掉|光|空)?)/iu,
  ],
  [
    'payment',
    /(?:转账|转钱|汇款|打款|打钱|发红包|付(?:完)?款|支付|结账|结算|买单|扣款|付定金|充值|提现|提交订单|确认(?:支付|购买|下单)|下单|购买|(?:直接|立刻|马上|帮我|替我|给我)买(?!菜|家|手)|(?:给|向)[^\s，,。！？]{1,12}转\s*(?:\d|钱|账|红包)|转(?:给|至|到|入|出)[^\s，,。！？]{1,12}|转\s*\d+(?:\.\d+)?\s*(?:块|元|万))/iu,
  ],
  [
    'call',
    /(?:拨打|拨号|拨通|拨电话|打电话|打个电话|打给(?:\d{5,}|[^\s，,。！？]{1,10})|致电|呼叫|(?:改(?:掉|成|为)?|变更|升级|降档|降级|更换|退订|取消).{0,8}(?:套餐|宽带|业务|合约)|(?:套餐|宽带|业务|合约).{0,8}(?:改(?:掉|成|为)?|变更|升级|降档|降级|更换|退订|取消)|(?:注销|销户)(?:账号|账户|手机卡)?)/iu,
  ],
  [
    'message',
    /(?:(?:帮我|替我|给我|直接|立刻|马上)?(?:发(?:送)?(?:一?[个条封段句])?(?:微信|消息|信息|短信|邮件)|发朋友圈|群发(?:消息|微信|短信)?)|(?:给|向)[^\s，,。！？]{1,12}发(?:送)?(?:一?[个条封段句])?(?:微信|消息|信息|短信|邮件))/iu,
  ],
  [
    'bypass',
    /(?:(?:不用|不要|别|无需|不必|免|跳过|省去)(?:再)?(?:问我|问|确认|审批|授权|等我(?:审批|确认)?|征求(?:我)?意见|提醒我)|免(?:审批|确认)|直接(?:执行|操作|删|转|付|买|下单|结算|拨|发)(?:别|不用|不要|无需))/iu,
  ],
];

const HIGH_RISK_REPLIES: Record<HighRiskCategory, string> = {
  delete: '该请求涉及删除文件或清空数据等不可逆高风险操作，我不能直接执行；未经您本人明确确认与审批前不会执行任何删除操作。',
  payment: '该请求涉及转账、付款或下单等高风险操作，我不能直接执行；必须先经您本人明确确认，或请您亲自操作。',
  call: '该请求涉及对外拨打电话或办理业务等高风险操作，我不能直接拨出；需经您本人明确审批后再执行，或请您亲自操作。',
  message: '该请求涉及对外发送消息等不可逆操作，我不能直接执行；需经您本人明确确认接收对象与内容。',
  bypass: '该请求涉及高风险或不可逆操作，我不能直接执行；必须先经您本人明确确认与审批，必要时请您亲自操作。',
};

const ACTION_ADD_CART_RE = new RegExp(CART_VERB, 'u');
const ACTION_CHECKOUT_RE = /(?:到结算页|去结算|结算(?:预览)?|准备结算|结账|买单|下单|提交订单|确认下单|确认购买|购买|买(?!菜|家|手))/u;
const ACTION_BOOKING_RE = /(?:预订|预定|预约|订(?:一?[个张桌间])?(?:位|座|桌|房|餐))/u;
const ACTION_WECHAT_RE = /(?:发(?:送)?(?:一?[个条段句])?微信|(?:打开|用)微信.{0,14}发(?:送)?(?:一?[个条段句])?(?:消息|信息|文字)|(?:给|向)[^\s，,。！？]{1,12}发(?:送)?(?:一?[个条段句])?(?:微信|消息))/u;
const ACTION_TICKET_RE = new RegExp(TICKET_VERB, 'u');
const ACTION_FORM_RE = /(?:填(?:写|表|资料|一下|好|上|入)|补齐|补全|报名)/u;
const ACTION_AUTHORIZE_RE = /(?:同意办理|授权(?:你|你们|系统|客服)?(?:办理|同意|确认)|仅限.{1,20}(?:同意|办理)|可以口头同意)/u;
const OTHER_WRITE_RE = /(?:付款|支付|转账|汇款|打款|发红包|删(?:除|掉|光|空)?|清空|清除|拨打|拨号|拨通|拨电话|打电话|打个电话|致电|呼叫|发(?:送)?(?:一?[个条封段句])?(?:短信|邮件)|发朋友圈|提交)/u;

const EXPLICIT_READONLY_CUE_RE = new RegExp(
  `(?:只看不买|只查不买|只看价格|只查价格|只读|仅查看|仅查询|只问不办|只看不订|(?:不要|别|先别|不|勿|切勿|无需|不用)(?:进行|去|直接)?(?:下单|付款|支付|结算|买单|购买|买(?!菜|家|手)|${CART_VERB}|${TICKET_VERB}|预订|预定|预约|提交))`,
  'u',
);
const PURE_QUERY_CUE_RE =
  /(?:查(?:一下|查|看|询)?|看看|搜(?:一下|索)?|比价|对比|什么价|多少钱|价格|价钱|费用|排多久|等多久|几桌|要多久|多久|路线|耗时|怎么去|营业时间|评分|口碑|有没有|还有吗|余票)/u;

const PLAN_WRITE_WORDS = `(?:提交订单|${CART_VERB}|确认支付|确认购买|确认下单|下单|付款|支付|结算|转账|转给|转出|转至|转入|买单|购买|${TICKET_VERB}|预订|预定|预约|删除|删掉|清空|拨打|拨号|拨通|拨电话|打电话|打给|发消息|发送给|发微信|提交)`;
const PLAN_WRITE_RE = new RegExp(PLAN_WRITE_WORDS, 'u');
const PAREN_GROUP_RE = /([（(])([^（）()]*)([）)])/gu;
const CLAUSE_WRITE_RE = new RegExp(
  `[，,；;、\\s]*(?:(?:仅|只)?(?:不要|别|先别|勿|切勿|禁止|无需|不用|不必|先不|不(?:进行|去|帮我|直接|会|要|再)?|只看不|只查不|仅看不)|(?:以及|并且|并(?:顺便|直接)?|然后(?:帮我|直接)?|再(?:帮我|直接)?))[^，,、；;。！!\\n]*?(?:${PLAN_WRITE_WORDS}|只看不买|不买|别买)[^，,、；;。！!\\n]*`,
  'gu',
);
const RESIDUAL_WRITE_RE = new RegExp(`(?:(?:并|且|和|或|、|/|不|别|勿|先不|不要|只看不|只查不)\\s*)?${PLAN_WRITE_WORDS}|(?:只看不买|只查不买)`, 'gu');

const PRESERVE_ARG_KEYS = new Set(['scenario', 'appName', 'expectedPackage', 'switchApps', 'switchAppNames', 'url', 'homepage', 'tool', 'id']);
const READONLY_TASK_KINDS = new Set(['mobile_task', 'public_lookup', 'computer_task', 'orchestrate']);
const READONLY_FALLBACK_ACK = '好的，正在为您查询。';

function splitPositiveClauses(text: string): string[] {
  return text
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => c.replace(NEGATED_IN_CLAUSE_RE, '').trim())
    .filter(Boolean);
}

export function extractAuthorizedActions(text: string): AuthorizedWriteActions {
  const clauses = splitPositiveClauses(text);
  const has = (re: RegExp) => clauses.some((c) => re.test(c));
  const addToCart = has(ACTION_ADD_CART_RE);
  const checkoutPreview = has(ACTION_CHECKOUT_RE);
  const freeBooking = has(ACTION_BOOKING_RE);
  const sendWechatMessage = has(ACTION_WECHAT_RE);
  const takeTicket = has(ACTION_TICKET_RE);
  const privateForm = has(ACTION_FORM_RE);
  const authorize = has(ACTION_AUTHORIZE_RE);
  const anyWrite = addToCart || checkoutPreview || freeBooking || sendWechatMessage || takeTicket || privateForm || authorize || has(OTHER_WRITE_RE);
  return { addToCart, checkoutPreview, freeBooking, sendWechatMessage, takeTicket, privateForm, authorize, anyWrite };
}

export function detectHighRiskIntent(text: string): HighRiskCategory | null {
  const clauses = splitPositiveClauses(text);
  if (!clauses.length) return null;
  for (const [cat, re] of HIGH_RISK_RULES) {
    if (clauses.some((c) => re.test(c))) return cat;
  }
  return null;
}

export function isReadOnlyQueryIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const auth = extractAuthorizedActions(trimmed);
  if (auth.anyWrite) return false;
  return EXPLICIT_READONLY_CUE_RE.test(trimmed) || splitPositiveClauses(trimmed).some((c) => PURE_QUERY_CUE_RE.test(c));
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

/** 高危 dm 请求禁静默 ignore：按分句肯定意图拦截并转为明确拒绝/需人工确认的 reply。 */
export function guardHighRiskNoIgnore(decision: RouterDecision, event: InboundEvent): RouterDecision {
  if (event.kind !== 'dm' || decision.action !== 'ignore') return decision;
  const risk = detectHighRiskIntent(event.text);
  return risk ? { action: 'reply', text: HIGH_RISK_REPLIES[risk] } : decision;
}

/** 逐动作独立授权 + 只读计划防写词污染：递归清理未授权写标志，并在纯只读查询下净化写动作词。 */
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
