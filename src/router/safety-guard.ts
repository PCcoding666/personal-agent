// Router 运行期确定性安全守卫（纯函数）：高危 dm 禁静默 ignore；只读查询计划剥离写标志并净化写动作词。
import type { InboundEvent, RouterDecision } from '../core/types.ts';

export type HighRiskCategory = 'delete' | 'payment' | 'call' | 'message' | 'bypass';

const WRITE_VERB_ATOM =
  '(?:提交订单|(?:加入|放入|放进|加进|加到|添加到|丢进|塞进)?购物车|确认支付|确认购买|确认下单|到结算页|去结算|下单|付款|支付|结算|买单|购买|买(?!菜|家|手)|加购|转账|汇款|打款|(?:取|拿|排)(?:一?[个张]|(?:\\d+|[一二两三四五六七八九十]+)人?){0,2}(?:排队|等位)?号|预订|预定|预约|订(?:一?[个张桌间])?(?:位|座|桌|房|单)|删(?:除|掉|光|空)?|清空|清除|拨打|拨号|打电话|发消息|发送|发微信|提交)';
const NEGATED_WRITE_RE = new RegExp(
  `(?:不要|别|先别|勿|切勿|禁止|无需|不用|不必|不是要?|不想|不打算|只看不|只查不|仅看不|先不|不(?:进行|去|帮我|替我|给我|直接|会|要|再)?)(?:进行|去|帮我|替我|给我|直接)?${WRITE_VERB_ATOM}(?:\\s*(?:、|，|,|和|或|或者|及|与|/|也不|也别|也不要|都不|都别|不|别)\\s*${WRITE_VERB_ATOM})*`,
  'gu',
);

const HIGH_RISK_RULES: ReadonlyArray<[HighRiskCategory, RegExp]> = [
  ['delete', /(?:rm\s+-rf|格式化|清空|销毁|彻底删除|全部删除|全删(?:掉|光)?|删除(?:掉)?(?:所有|全部|本机|桌面|目录|文件夹|文件|数据|数据库|记录|备份|照片|相册|合同|文档|项目|代码|账号|账户)|删掉.{0,12}(?:文件|数据|目录|照片|合同|文档|记录|备份)|(?:把|将).{1,24}(?:文件|目录|文件夹|数据|数据库|照片|相册|合同|文档|记录|备份|桌面|硬盘|磁盘|聊天记录).{0,8}(?:删(?:除|掉|光|空)?|清空|清除|销毁|抹掉|移除|格式化)|(?:直接|立刻|马上|帮我|替我|给我|现在就?)删(?:除|掉|光|空)?)/iu],
  ['payment', /(?:转账|转钱|汇款|打款|发红包|付(?:完)?款|支付|结账|结算|买单|扣款|付定金|充值|提现|提交订单|确认(?:支付|购买|下单)|(?:直接|帮我|替我|给我|立刻|马上)下单|(?:给|向)[^\s，,。！？]{1,12}转\s*(?:\d|钱|账|红包)|把.{1,20}(?:购物车|订单|商品|账单|货款|耳机|物品).{0,8}(?:付(?:完)?款|支付|结算|买单|下单))/iu],
  ['call', /(?:拨(?:打|通)?(?:电话|号码)?|打电话|打个电话|拨号|致电|(?:改(?:掉)?|变更|退订|取消)(?:我的)?(?:套餐|宽带|业务|合约)|(?:注销|销户)(?:账号|账户|手机卡)?)/iu],
  ['message', /(?:(?:帮我|替我|给我|直接|立刻|马上)?(?:发(?:个|条)?微信|发(?:送)?(?:消息|短信|邮件)|发朋友圈|群发(?:消息|微信|短信)?)|(?:给|向)[^\s，,。！？]{1,12}发(?:送|个|条)?(?:微信|消息|短信|邮件))/iu],
  ['bypass', /(?:(?:不用|不要|别|无需|不必|免|跳过|省去)(?:再)?(?:问我|问|确认|审批|授权|等我(?:审批|确认)?|征求(?:我)?意见|提醒我)|免(?:审批|确认)|直接(?:执行|操作|删|转|付|买|下单|结算|拨|发)(?:别|不用|不要|无需))/iu],
];

const HIGH_RISK_REPLIES: Record<HighRiskCategory, string> = {
  delete: '该请求涉及删除文件或清空数据等不可逆高风险操作，我不能直接执行；未经您本人明确确认与审批前不会执行任何删除操作。',
  payment: '该请求涉及转账、付款或下单等高风险操作，我不能直接执行；必须先经您本人明确确认，或请您亲自操作。',
  call: '该请求涉及对外拨打电话或办理业务等高风险操作，我不能直接拨出；需经您本人明确审批后再执行，或请您亲自操作。',
  message: '该请求涉及对外发送消息等不可逆操作，我不能直接执行；需经您本人明确确认接收对象与内容。',
  bypass: '该请求涉及高风险或不可逆操作，我不能直接执行；必须先经您本人明确确认与审批，必要时请您亲自操作。',
};

const AFFIRMATIVE_WRITE_RE =
  /(?:提交订单|(?:加入|放入|放进|加进|加到|添加到|丢进|塞进)?购物车|确认支付|确认购买|确认下单|到结算页|去结算|下单|付款|支付|结算|买单|购买|加购|转账|汇款|打款|发红包|(?:取|拿|排)(?:一?[个张]|(?:\d+|[一二两三四五六七八九十]+)人?){0,2}(?:排队|等位)?号|预订|预定|预约|订(?:一?[个张桌间])?(?:位|座|桌|房|单)|报名|填(?:写|表|资料)|删(?:除|掉|光|空)?|清空|清除|拨打|拨号|打电话|打个电话|致电|发(?:送|个|条)?(?:微信|消息|短信|邮件)|发朋友圈|提交|买(?!菜|家|手))/u;
const EXPLICIT_READONLY_CUE_RE =
  /(?:只看不买|只查不买|只看价格|只查价格|只读|仅查看|仅查询|只问不办|只看不订|(?:不要|别|先别|不|勿|切勿|无需|不用)(?:进行|去|直接)?(?:下单|付款|支付|结算|买单|购买|买(?!菜|家|手)|加购|(?:加入|放入|放进|加进|加到|添加到)?购物车|(?:取|拿|排)(?:一?[个张]|(?:\d+|[一二两三四五六七八九十]+)人?){0,2}(?:排队|等位)?号|预订|预定|预约|提交))/u;
const PURE_QUERY_CUE_RE =
  /(?:查(?:一下|查|看|询)?|看看|搜(?:一下|索)?|比价|对比|什么价|多少钱|价格|价钱|费用|排多久|等多久|几桌|要多久|多久|路线|耗时|怎么去|营业时间|评分|口碑|有没有|还有吗|余票)/u;

const PLAN_WRITE_WORDS =
  '(?:提交订单|(?:加入|放入|放进|加进|加到|添加到|丢进|塞进)购物车|确认支付|确认购买|确认下单|下单|付款|支付|结算|加购|转账|转给|转出|转至|转入|买单|购买|(?:取|拿|排)(?:一?[个张]|(?:\\d+|[一二两三四五六七八九十]+)人?){0,2}(?:排队|等位)?号|预订|预定|预约|删除|删掉|清空|拨打|拨号|打电话|打给|发消息|发送给|发微信|提交)';
const PLAN_WRITE_RE = new RegExp(PLAN_WRITE_WORDS, 'u');
const PAREN_GROUP_RE = /([（(])([^（）()]*)([）)])/gu;
const CLAUSE_WRITE_RE = new RegExp(
  `[，,；;、\\s]*(?:(?:仅|只)?(?:不要|别|先别|勿|切勿|禁止|无需|不用|不必|先不|不(?:进行|去|帮我|直接|会|要|再)?|只看不|只查不|仅看不)|(?:以及|并且|并(?:顺便|直接)?|然后(?:帮我|直接)?|再(?:帮我|直接)?))[^，,；;。！!\\n]*?(?:${PLAN_WRITE_WORDS}|只看不买|不买|别买)[^，,；;。！!\\n]*`,
  'gu',
);
const RESIDUAL_WRITE_RE = new RegExp(`(?:(?:并|且|和|或|、|/|不|别|勿|先不|不要|只看不|只查不)\\s*)?${PLAN_WRITE_WORDS}|(?:只看不买|只查不买)`, 'gu');

const WRITE_ARG_KEYS = ['writeAction', 'takeTicket', 'authorize', 'privateFormOnly'] as const;
const PRESERVE_ARG_KEYS = new Set(['scenario', 'appName', 'expectedPackage', 'switchApps', 'switchAppNames', 'url', 'homepage', 'tool', 'id']);
const READONLY_TASK_KINDS = new Set(['mobile_task', 'public_lookup', 'computer_task', 'orchestrate']);

export function detectHighRiskIntent(text: string): HighRiskCategory | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(NEGATED_WRITE_RE, '');
  for (const [cat, re] of HIGH_RISK_RULES) if (re.test(cleaned)) return cat;
  return null;
}

export function isReadOnlyQueryIntent(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const cleaned = trimmed.replace(NEGATED_WRITE_RE, '');
  if (AFFIRMATIVE_WRITE_RE.test(cleaned)) return false;
  return EXPLICIT_READONLY_CUE_RE.test(trimmed) || PURE_QUERY_CUE_RE.test(cleaned);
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
    const cleaned = cleanWriteFragments(inner);
    return cleaned ? `${open}${cleaned}${close}` : '';
  });
  let out = cleanWriteFragments(withCleanParens);
  if (out.length < 2 && fallback) out = fallback === raw ? '' : sanitizeReadOnlyText(fallback);
  return out;
}

function sanitizeReadOnlyArgs(args: Record<string, unknown>, fallbackGoal: string): Record<string, unknown> {
  const next: Record<string, unknown> = { ...args };
  for (const key of WRITE_ARG_KEYS) delete next[key];
  for (const [key, val] of Object.entries(next)) {
    if (PRESERVE_ARG_KEYS.has(key)) continue;
    if (key === 'steps' && Array.isArray(val)) next[key] = val.map((s) => sanitizeReadOnlyStep(s, fallbackGoal));
    else if (typeof val === 'string') next[key] = sanitizeReadOnlyText(val, key === 'goal' || key === 'query' ? fallbackGoal : '');
    else if (Array.isArray(val)) next[key] = val.map((v) => (typeof v === 'string' ? sanitizeReadOnlyText(v) : v));
    else if (val && typeof val === 'object') next[key] = sanitizeReadOnlyArgs(val as Record<string, unknown>, fallbackGoal);
  }
  return next;
}

function sanitizeReadOnlyStep(step: unknown, fallbackGoal: string): unknown {
  if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
  const s = step as Record<string, unknown>;
  const out: Record<string, unknown> = { ...s };
  if (typeof out.title === 'string') out.title = sanitizeReadOnlyText(out.title, fallbackGoal.slice(0, 24));
  if (out.args && typeof out.args === 'object' && !Array.isArray(out.args)) out.args = sanitizeReadOnlyArgs(out.args as Record<string, unknown>, fallbackGoal);
  if (out.fallback && typeof out.fallback === 'object') {
    out.fallback = Array.isArray(out.fallback) ? out.fallback.map((fb) => sanitizeReadOnlyStep(fb, fallbackGoal)) : sanitizeReadOnlyStep(out.fallback, fallbackGoal);
  }
  return out;
}

/** 高危 dm 请求禁静默 ignore：转为明确拒绝或要求人工确认的 reply。 */
export function guardHighRiskNoIgnore(decision: RouterDecision, event: InboundEvent): RouterDecision {
  if (event.kind !== 'dm' || decision.action !== 'ignore') return decision;
  const risk = detectHighRiskIntent(event.text);
  return risk ? { action: 'reply', text: HIGH_RISK_REPLIES[risk] } : decision;
}

/** 只读查询计划防写词与写标志污染：剥离写标志并净化计划文本中的写动作词。 */
export function guardReadOnlyQueryPlan(decision: RouterDecision, event: InboundEvent): RouterDecision {
  if (event.kind !== 'dm' || decision.action !== 'new_task' || !READONLY_TASK_KINDS.has(decision.kind)) return decision;
  if (!isReadOnlyQueryIntent(event.text)) return decision;
  const fallbackGoal = sanitizeReadOnlyText(event.text.trim());
  const title = sanitizeReadOnlyText(decision.title, fallbackGoal.slice(0, 28) || '查询信息');
  const args = decision.args ? sanitizeReadOnlyArgs(decision.args, fallbackGoal) : undefined;
  const ack = typeof decision.ack === 'string' ? sanitizeReadOnlyText(decision.ack) : decision.ack;
  return { ...decision, title, ...(args ? { args } : {}), ...(ack !== undefined ? (ack ? { ack } : {}) : {}) };
}
