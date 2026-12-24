// 旁路确定性工具路由器（Sidecar Intent & Tool Router）：
// 监听用户转写流，不依赖端到端语音模型的 Function Calling 稳定性：
// 1. 确定性快轨（0ms）：截屏/看手机画面、取消任务、查进度直接确定性命中；
// 2. 轻量文本模型轨（qwen3.8-flash JSON）：汇总多句碎片口语为结构化意图草稿（draft）或在条件齐全时确定性派发（dispatch）。
import type { ModelProvider } from '../core/plugin.ts';

export type SidecarAction = 'none' | 'draft' | 'dispatch' | 'revise' | 'resume' | 'recall' | 'screenshot' | 'status' | 'cancel' | 'message_draft';

export interface SidecarUtterance {
  at: number;
  text: string;
}

export interface SidecarTaskSpec {
  goal: string;
  target: 'auto' | 'mobile' | 'computer' | 'harness';
}

export interface SidecarDraft {
  goal: string;
  target: 'auto' | 'mobile' | 'computer' | 'harness';
  missing?: string;
  updatedAt: string;
}

export interface SidecarWaitingTask {
  id: string;
  goal: string;
  waitingFor?: string;
  needsChoice?: boolean;
}

export interface SidecarDecision {
  action: SidecarAction;
  source: 'fast_rule' | 'llm_flash' | 'ignored';
  goal?: string;
  target?: 'auto' | 'mobile' | 'computer' | 'harness';
  tasks?: SidecarTaskSpec[];
  taskId?: string;
  answerText?: string;
  query?: string;
  missing?: string;
  reason?: string;
  durationMs: number;
}

const NOISE_ONLY_RE = /^[嗯哦啊呃唉哈呵好的行行吧对是的嗯嗯哦哦啊哈哈\s，。！？,.!?~～]+$/u;
const FAST_SCREENSHOT_RE = /(?:(?:截个?图|截一下图|截个?屏|截屏)|(?:抓一眼|看一眼|拍一下|发一张).{0,10}(?:手机|屏幕|主屏|画面|照片)|(?:手机|屏幕|主屏|画面).{0,8}(?:什么状态|状态截图))/u;
const FAST_ACTION_RE = /(?:美团|点评|淘宝|京东|微信|抖音|小红书|高德|携程|搜索|搜一下|查一下|查找|点餐|加购|购物车|下单|取号|排队|订座|点击|打开|填写|推荐)/u;
const FAST_NEW_QUERY_RE = /(?:搜一下|查一下|帮我查|帮我搜|查查|搜搜|找一家|找一个|对比一下|怎么走|路线|天气|价格|评分|点评一下)/u;
const FAST_RESUME_RE = /(?:解锁好了|解好了|解完了|验证好了|验证完了|验证码好了|验证码过了|滑块过了|登录好了|登好了|操作好了|弄好了|搞定了|处理好了|已完成|完成了|已验证|ok了|继续原任务|可以继续|继续吧|继续查|接着查|好了|^(?:继续|正确的|正确|对的|是的|没错|确认|确认了|没问题|可以发了|继续发|继续发送|发吧)[。！!，,\s]*$)/iu;
const SHORT_CONFIRM_RESUME_RE = /^(?:解锁好了|解好了|解完了|验证好了|验证完了|验证码好了|验证码过了|滑块过了|登录好了|登好了|操作好了|弄好了|搞定了|处理好了|已完成|完成了|已验证|ok了|继续|继续原任务|可以继续|继续吧|继续查|接着查|好了|正确的|正确|对的|是的|没错|确认|确认了|没问题|可以发了|继续发|继续发送|发吧)[。！!，,\s]*$/iu;
const FAST_CANCEL_RE = /(?:取消|停止|别查了|别跑了|别弄了|算了别).{0,8}(?:刚才|那个|这个)?(?:任务|排队|点餐|搜索|操作)?/u;
const FAST_STATUS_RE = /(?:现在是什么情况|状态好了吗|跑完了吗|查完了吗|做好了吗|完成了吗|进度(?:怎么样|如何|到哪|怎样|呢)|现在到哪一步|好了没有)/u;
const APPROVAL_CONFIRM_RE = /^(?:同意|批准|通过|确认执行|同意执行|批准执行|可以取号|可以下单|可以发送|可以打|就这样发)[。！!，,\s]*$/iu;

export function isApprovalConfirmation(input: string): boolean {
  const text = input.trim();
  if (!text || FAST_NEW_QUERY_RE.test(text) || isWeChatSendRequest(text)) return false;
  return APPROVAL_CONFIRM_RE.test(text);
}

export function isResumeConfirmation(input: string): boolean {
  const text = input.trim();
  if (!text || FAST_NEW_QUERY_RE.test(text) || isWeChatSendRequest(text)) return false;
  return SHORT_CONFIRM_RESUME_RE.test(text) || (text.length <= 16 && FAST_RESUME_RE.test(text));
}

const REFINEMENT_APP_MAP: Array<[RegExp, string]> = [
  [/高德|百度地图|地图|路线|导航|通勤|怎么走|怎么去|地铁|打车|公共交通/u, 'map'],
  [/美团|大众点评|点评|餐厅|餐馆|酒家|粤菜|川菜|湘菜|火锅|美食|招牌菜/u, 'dining'],
  [/淘宝|京东|拼多多|商品|鼠标|中性笔|购物车/u, 'shop'],
  [/微信/u, 'wechat'],
  [/携程|飞猪|12306/u, 'travel'],
  [/抖音|小红书|哔哩哔哩|b站|微博|头条/u, 'content'],
  [/天气|气温|降雨/u, 'weather'],
];
const REFINEMENT_CUE_RE = /(?:既要.{1,16}也要|不仅要|还要看|也要看|顺便(?:帮我)?看|补充一下|补充|再加上|加上|改成|换成|改查|算了(?:换|改|只)|只要|只看|不用看|别看|不要只看|同时看|同时对比|分别(?:看|的)?(?:耗时|时间|费用|经费|价格|多少钱)|(?:耗时|时间).{0,6}(?:费用|经费|价格)|(?:费用|经费|价格).{0,6}(?:耗时|时间)|(?:打车|公共交通|地铁).{0,10}(?:打车|公共交通|地铁)|差评|低分评价|招牌菜)/u;

/** 识别用户对正在运行/排队中的活跃任务的补充修正（避免重复建第二条同类任务）。 */
export function looksLikeTaskRefinement(input: string, activeGoal: string): boolean {
  const text = input.trim();
  if (!text || !activeGoal.trim()) return false;
  if (isTaskStatusQuery(text) || isWeChatSendRequest(text) || isResumeConfirmation(text)) return false;
  if (!REFINEMENT_CUE_RE.test(text)) return false;
  const newDomains = new Set(REFINEMENT_APP_MAP.filter(([re]) => re.test(text)).map(([, d]) => d));
  const oldDomains = new Set(REFINEMENT_APP_MAP.filter(([re]) => re.test(activeGoal)).map(([, d]) => d));
  // 明确切到了另一个不同 App/领域（例如正在查高德，用户突然说查天气或发微信）→ 独立新任务，不是修正
  if (newDomains.size > 0 && (oldDomains.size === 0 || ![...newDomains].some((d) => oldDomains.has(d)))) {
    return false;
  }
  return true;
}
// 先区分“发一条消息”和“消息发了吗”。前者不能交给只读手机任务，后者只看原任务。
export function isSendStatusQuery(input: string): boolean {
  const text = input.replace(/[\s，,。；;—]/gu, '');
  return /发(?:送)?(?:出去|出来|出|完|好|成功|失败|过去|给.{1,16})?了?(?:没|吗|么|嘛)|(?:发出|发送)(?:的)?(?:结果|状态|进度)/u.test(text)
    || /(?:有没有|是否|怎么还没|为什么没)(?:帮我)?发(?:送|出|给|微信|消息|[?？]|$)/u.test(text)
    || /(?:微信|消息).{0,16}(?:发没发|发.{0,6}(?:怎么样了|如何了|成功[了没]?|失败了))/u.test(text)
    || /发(?:送)?(?:的|过的|一条)?(?:微信|消息).{0,16}(?:怎么样了|失败|进度|结果|状态|了吗|了没|呢[?？]?$)/u.test(text);
}

export function isWeChatSendRequest(input: string, appName = ''): boolean {
  const text = input.replace(/\s+/gu, '');
  if (!/(?:微信|wechat|com\.tencent\.mm)/iu.test(appName + text)) return false;
  // 已收到的消息、聊天记录查询仍允许走原路径。
  const command = text.split(/(?:然后说|内容是|内容为|就说|[，,。；;]说|说[：:]|[“"])/u, 1)[0];
  if (isSendStatusQuery(command)) return false;
  const intent = command.replace(/(?:发|发送|转发)给我的|(?:给我发|我发给.{1,20})的/gu, '');
  return /(?:发(?:送)?|转发|回(?:复)?)(?:一?[条个封份段句])?(?:微信|消息|信息|短信|语音|图片|照片|文本|文字|文件)/u.test(intent)
    || /(?:发(?:送)?|转发)给|(?:给|向).{1,32}(?:发送|转发|发[一条个句：:]|说一声|留言)|(?:微信|wechat).{0,16}(?:发送|转发|回复|留言)/iu.test(intent);
}

export function hasWeChatSendDetails(input: string): boolean {
  const text = input.replace(/\s+/gu, '');
  const hasRecipient = /(?:发(?:送)?|转发|回(?:复)?)(?:一?[条个封份段句])?(?:微信|消息|信息)?给[^，,。；;：:]{1,28}|(?:给|向)[^，,。；;：:]{1,28}(?:发(?:送)?|转发|说一声|留言)/u.test(text);
  const hasBody = /(?:然后说|就说|说一声|内容(?:是|为)|[，,。；;]说|说[：:]|[“"]).{2,}/u.test(text);
  return hasRecipient && hasBody && !TRAILING_CONTINUE_RE.test(input.trim());
}
export function isTaskStatusQuery(input: string): boolean {
  const text = input.replace(/[\s，,。；;—]/gu, '');
  if (/(?:重新|再帮我|再)(?:查|跑|试|搜|执行)|(?:取消|停止|别查了).{0,6}任务/u.test(text)) return false;
  if (isWeChatSendRequest(input)) return false;
  return FAST_STATUS_RE.test(text) || isSendStatusQuery(text) ||
    /(?:任务|刚才那个|刚刚那个|这个查询|微信).{0,20}(?:遇到|碰到|出了|卡在|停在).{0,8}(?:问题|情况|哪一步|哪里|什么环节)/u.test(text) ||
    /^(?:它|他|现在|到底|是不是){0,4}(?:遇到|碰到|出了)了?什么(?:问题|情况)(?:了|吗|呢|啊|呀|[?？!！])*$/u.test(text) ||
    /(?:卡(?:住)?了(?:吗|么|没|嘛)|是不是卡(?:住)?了|(?:能|可以)看到(?:任务的?)?状态吗|任务(?:是|现在)?卡在)/u.test(text) ||
    /(?:任务|前面那个|刚才那个|美团|高德|淘宝|微信).{0,26}(?:失败|fail|超时|卡住|没反应|还在排队|跑到哪|还在跑|还在查|在执行|到哪一步|什么状态|怎么样了)/iu.test(text) ||
    /(?:失败|fail(?:掉了|了)?|超时)(?:的)?(?:原因|为什么|咋回事)|(?:为啥|为什么|怎么).{0,12}(?:失败|超时|fail|还没好|这么慢)|(?:那个任务|任务|查询)(?:的)?(?:状态|进度|结果)(?:呢|怎么样|如何|吗|是什么|$)|还在跑(?:吗|对吗|的嘛|$)|轮到.{0,8}了[没吗]/iu.test(text);
}

export function isLookupReply(text: string): boolean {
  if (/帮我|搜索|搜一下|查一下|打开|帮忙|新任务|另一个|附近|推荐|改查|换个应用/u.test(text)) return false;
  return /^(?:重新查询|(?:仅看|先看|只看)(?:已有|当前|部分)(?:结果|列表)|(?:我选|就选|选第|继续查|接着查|只查|优先查|换成|我要看|筛选条件是|目的地是|完整群名是|群名是).{1,100}|[\w一-龥·（）() ]{2,30}(?:热销榜|人气榜|好评榜|鼠标榜|分店|餐厅|酒家))[。！!，,\s]*$/u.test(text.trim());
}

const CONFIRM_DRAFT_RE = /^(?:好|好的|行|可以|对|没错|就这些|就这样|开始吧|派发吧|去吧|帮我弄吧|确认|发吧)[，。！？!.,\s]*$/u;
const TRAILING_CONTINUE_RE = /(?:然后|并且|还有|另外|顺便|看看|再|呃|嗯|和|或者|就是|那个)[，。,.、\s]*$/u;
const IMPLICIT_MOBILE_RE = /(?:微信|美团|大众点评|点评|高德|百度地图|淘宝|京东|拼多多|小红书|哔哩哔哩|b站|bilibili|抖音|微博|今日头条|携程|12306|飞猪|饿了么|盒马|路线|导航|通勤|从.{0,12}(?:当前|现在).{0,6}位置|怎么去|交通方式|地铁.{0,8}打车|打车.{0,8}地铁|耗时.{0,6}费用|附近.{0,10}(?:餐厅|菜|美食|火锅|评分)|招牌菜|差评|人均\s*\d+|评分\s*\d)/iu;

function inferImplicitTarget(goal: string | undefined, rawTarget: SidecarDraft['target']): SidecarDraft['target'] {
  if (rawTarget !== 'auto') return rawTarget;
  if (goal && IMPLICIT_MOBILE_RE.test(goal)) return 'mobile';
  return 'auto';
}

const VALID_ACTIONS = new Set<string>(['none', 'draft', 'dispatch', 'revise', 'resume', 'recall', 'screenshot', 'status', 'cancel']);
const VALID_TARGETS = new Set<string>(['auto', 'mobile', 'computer', 'harness']);

function extractJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? trimmed;
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(fenced.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export class LiveSidecarRouter {
  private utterances: SidecarUtterance[] = [];
  private draft?: SidecarDraft;
  private now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  getDraft(): SidecarDraft | undefined {
    return this.draft;
  }

  clearDraft(): void {
    this.draft = undefined;
  }

  reset(): void {
    this.utterances = [];
    this.draft = undefined;
  }

  /** 任务一旦真实派发或恢复，立即截断口语滑窗，防止已派发的旧需求滚雪球粘连进下一条新任务。 */
  markDispatched(): void {
    this.utterances = [];
    this.draft = undefined;
  }

  private pushUtterance(text: string): SidecarUtterance[] {
    const nowMs = this.now().getTime();
    this.utterances = this.utterances.filter((u) => nowMs - u.at <= 45_000).slice(-4);
    this.utterances.push({ at: nowMs, text });
    return this.utterances;
  }

  async classify(
    rawText: string,
    opts: {
      hasActiveTask: boolean;
      hasPendingApproval?: boolean;
      activeTaskSummary: string;
      waitingTask?: SidecarWaitingTask;
      soleRunningTask?: { id: string; goal: string; target?: SidecarDraft['target'] };
      model?: ModelProvider;
      modelName?: string;
    },
  ): Promise<SidecarDecision> {
    const started = Date.now();
    const text = rawText.trim();
    if (!text || text.length < 2) {
      return { action: 'none', source: 'ignored', reason: 'empty', durationMs: Date.now() - started };
    }

    if (isWeChatSendRequest(text) && hasWeChatSendDetails(text)) {
      this.markDispatched();
      return {
        action: 'dispatch',
        goal: text,
        target: 'mobile',
        tasks: [{ goal: text, target: 'mobile' }],
        source: 'fast_rule',
        reason: 'wechat_send_request',
        durationMs: 0,
      };
    }
    if (isTaskStatusQuery(text)) {
      return {action:'status', query:text, source:'fast_rule', reason:'task_followup', durationMs:0};
    }
    if (opts.waitingTask?.needsChoice && isLookupReply(text)) {
      return { action:'resume', taskId:opts.waitingTask.id, answerText:text,
        source:'fast_rule', reason:'lookup_reply', durationMs:0 };
    }
    // 0. 最高优先级：本事件有 waiting_user（如验证码/人工解锁）任务，且用户口语明确回复已完成/解锁好了 → 0ms 确定性恢复原任务
    if (opts.waitingTask && !opts.waitingTask.needsChoice && FAST_RESUME_RE.test(text) && !FAST_NEW_QUERY_RE.test(text)) {
      this.utterances = [];
      return {
        action: 'resume',
        source: 'fast_rule',
        taskId: opts.waitingTask.id,
        answerText: text,
        reason: 'matched_resume_rule',
        durationMs: Date.now() - started,
      };
    }

    // 若当前已有未派发草稿且用户口头明确确认，直接确定性派发草稿
    if (this.draft && CONFIRM_DRAFT_RE.test(text)) {
      const confirmed = this.draft;
      this.markDispatched();
      return {
        action: 'dispatch',
        source: 'fast_rule',
        goal: confirmed.goal,
        target: confirmed.target,
        tasks: [{ goal: confirmed.goal, target: confirmed.target }],
        reason: 'confirmed_draft',
        durationMs: Date.now() - started,
      };
    }

    if (NOISE_ONLY_RE.test(text)) {
      return { action: 'none', source: 'ignored', reason: 'filler_noise', durationMs: Date.now() - started };
    }
    if (!opts.waitingTask && !this.draft && !FAST_ACTION_RE.test(text)) {
      if (opts.hasPendingApproval && (isResumeConfirmation(text) || isApprovalConfirmation(text))) {
        return { action: 'none', source: 'ignored', reason: 'approval_requires_manual_confirm', durationMs: Date.now() - started };
      }
      if (isResumeConfirmation(text)) {
        return { action: 'none', source: 'ignored', reason: 'unmatched_confirmation', durationMs: Date.now() - started };
      }
    }

    // 1. 确定性快轨（0ms，绝不看模型脸色）
    if (FAST_SCREENSHOT_RE.test(text) && !FAST_ACTION_RE.test(text)) {
      return { action: 'screenshot', source: 'fast_rule', reason: 'matched_screenshot_rule', durationMs: Date.now() - started };
    }
    if (opts.hasActiveTask && FAST_CANCEL_RE.test(text)) {
      return { action: 'cancel', source: 'fast_rule', reason: 'matched_cancel_rule', durationMs: Date.now() - started };
    }
    if (opts.soleRunningTask && !this.draft && this.utterances.length === 0 && !TRAILING_CONTINUE_RE.test(text)
        && looksLikeTaskRefinement(text, opts.soleRunningTask.goal)) {
      this.markDispatched();
      const base = opts.soleRunningTask.goal.trim();
      const mergedGoal = base && !text.includes(base.slice(0, Math.min(8, base.length)))
        ? `${base}；补充要求：${text}`
        : text;
      return {
        action: 'revise',
        source: 'fast_rule',
        taskId: opts.soleRunningTask.id,
        goal: mergedGoal,
        target: opts.soleRunningTask.target ?? inferImplicitTarget(mergedGoal, 'auto'),
        reason: 'matched_refinement_rule',
        durationMs: Date.now() - started,
      };
    }

    const history = this.pushUtterance(text);

    // 2. 轻量文本模型轨（qwen3.8-flash JSON）
    if (!opts.model || !opts.modelName) {
      return { action: 'none', source: 'ignored', reason: 'no_sidecar_model', durationMs: Date.now() - started };
    }

    const prompt = [
      '你是 Personal Agent 的「旁路意图与工具路由判定器」。你会看到用户本轮尚未派发的最近几句语音转写，需要严格判断是否应该由后端确定性触发工具。',
      '严格输出一个 JSON 对象，不要有任何多余文字：',
      '{"action":"none|draft|dispatch|revise|resume|recall|screenshot|status|cancel","goal":"...","target":"auto|mobile|computer|harness","tasks":[{"goal":"...","target":"auto|mobile|computer|harness"}],"taskId":"...","query":"...","missing":"...","reason":"..."}',
      '判定原则（极其重要）：',
      '1. 普通闲聊、感叹、背景杂音、未表达做事意图 → action="none"。',
      '2. 仅当 waitingTask 非空且用户是在回复“好了/验证完了/解锁好了/正确的/对的/确认/可以发了/继续处理原任务”时才允许输出 action="resume", taskId=waitingTask.id；当 waitingTask 为 null 时严禁输出 action="resume"！',
      '3. 【区分独立新任务 vs 修正活跃任务（revise）】',
      '   - 若 activeTasks 中已有正在运行/排队的任务，而用户的新话是在**补充或修正刚才那个同类任务的条件**（例如原任务在查去广州南站路线，用户补充“既要看打车也要看公共交通，还要看分别的耗时和费用”；或原任务在查餐厅，用户补充“还要看两条差评”/“换成地铁优先”），严禁重复建第二条任务！必须输出 action="revise", taskId=<对应活跃任务id>, goal=<将原任务目标与新补充条件合并后的完整目标>, target=<原任务通道>！',
      '   - 只有当用户提出**不同 App 或完全独立的新主题**（如正在查高德，用户另问广州天气或发微信）时，才输出 action="dispatch"，且严禁把旧任务内容粘连进新任务！',
      '4. 【独立多任务必须拆单】如果用户新说了多个相互独立的任务（例如既要查明天广州天气，又要在高德查去中山三院的路线），必须输出 action="dispatch" 并填 tasks 数组拆成多条独立任务（最多 3 条），严禁把不相关的两件事揉进同一个 goal！（仅当任务 B 依赖任务 A 的结果时才合并为一条。）',
      '5. 【隐式通道归属 target】凡涉及微信发消息（必须合并保留“微信”、收件人和消息正文；未说完收件人或正文时先 draft 暂存，严禁丢掉前面的“微信”）→ target 必须为 "mobile"；凡涉及路线/通勤/从当前位置去某地/地铁与打车对比（哪怕用户没挑明“高德”二字）→ target 必须为 "mobile"，并在 goal 中明确使用高德地图；凡涉及附近餐厅/评分/人均/招牌菜/差评（哪怕没挑明“美团”）→ target 必须为 "mobile"；纯查天气/新闻/汇率/公开事实 → target="auto"。',
      '6. 【防抢跑，保留深层条件】如果 latestUtterance 结尾明显没说完（例如“然后”“看看”“和”“还有”），或者用户正在陆续补充筛选/深层条件（如挑高分店、看招牌菜、看两条差评），先输出 action="draft" 暂存，不要抢跑派单；待条件说完整后，把所有深层条件（特别是“两条真实差评”“地铁与打车耗时及费用对比”等）一字不漏写进 goal 再 dispatch！',
      '7. 用户明确要查本机历史会话/记忆（“我刚才在改什么”“之前怎么讨论的”） → action="recall", query="关键词"。',
      '8. 用户明确要看手机当前画面/截屏/手机什么状态 → action="screenshot"。',
      '9. 用户明确说取消正在运行的后台任务 → action="cancel"；问任务进度 → action="status"。',
    ].join('\n');

    const userContent = JSON.stringify({
      recentUtterances: history.map((u) => u.text),
      latestUtterance: text,
      existingDraft: this.draft ?? null,
      waitingTask: opts.waitingTask ?? null,
      activeTasks: opts.activeTaskSummary || '无',
    });

    try {
      const raw = await opts.model.chat(
        opts.modelName,
        [
          { role: 'system', content: prompt },
          { role: 'user', content: userContent },
        ],
        { json: true, timeoutMs: 10_000, noThinking: true },
      );
      const parsed = extractJsonObject(raw);
      if (!parsed || typeof parsed.action !== 'string' || !VALID_ACTIONS.has(parsed.action)) {
        return { action: 'none', source: 'llm_flash', reason: 'invalid_json', durationMs: Date.now() - started };
      }
      let action = parsed.action as SidecarAction;
      const rawTarget = typeof parsed.target === 'string' && VALID_TARGETS.has(parsed.target)
        ? (parsed.target as SidecarDraft['target'])
        : 'auto';
      const goal = typeof parsed.goal === 'string' ? parsed.goal.trim() : undefined;
      const query = typeof parsed.query === 'string' ? parsed.query.trim() : undefined;
      const missing = typeof parsed.missing === 'string' ? parsed.missing.trim() : undefined;
      const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : undefined;
      const parsedTaskId = typeof parsed.taskId === 'string' && parsed.taskId.trim()
        ? parsed.taskId.trim()
        : opts.waitingTask?.id;

      // 护栏 1：没有 waitingTask 时，硬性禁止模型误输出 action="resume"（例如把 existingDraft 错当 waitingTask）
      if (action === 'resume' && (!opts.waitingTask || opts.waitingTask.needsChoice)) {
        action = goal ? 'draft' : 'none';
      }
      // 护栏 1b：没有活跃任务时，不能 revise，降级为 dispatch/none
      if (action === 'revise' && !opts.hasActiveTask) {
        action = goal ? 'dispatch' : 'none';
      }
      // 护栏 2：最新一句明显以连接词收尾（“然后/看看/和/还有”），强制保持 draft 防抢跑截断后半句（如漏掉“两条差评”）
      if ((action === 'dispatch' || action === 'revise') && TRAILING_CONTINUE_RE.test(text) && !CONFIRM_DRAFT_RE.test(text)) {
        action = 'draft';
      }

      let tasks: SidecarTaskSpec[] | undefined;
      if (Array.isArray(parsed.tasks)) {
        const cleanTasks: SidecarTaskSpec[] = [];
        for (const item of parsed.tasks.slice(0, 3)) {
          if (!item || typeof item !== 'object') continue;
          const g = typeof (item as Record<string, unknown>).goal === 'string'
            ? String((item as Record<string, unknown>).goal).trim()
            : '';
          if (!g) continue;
          const tRaw = (item as Record<string, unknown>).target;
          const baseT: SidecarTaskSpec['target'] = typeof tRaw === 'string' && VALID_TARGETS.has(tRaw)
            ? (tRaw as SidecarTaskSpec['target'])
            : rawTarget;
          cleanTasks.push({ goal: g, target: inferImplicitTarget(g, baseT) });
        }
        if (cleanTasks.length) tasks = cleanTasks;
      }

      const primaryGoal = goal || tasks?.[0]?.goal;
      const target = inferImplicitTarget(primaryGoal, rawTarget);

      if (action === 'draft' && primaryGoal) {
        this.draft = { goal: primaryGoal, target, ...(missing ? { missing } : {}), updatedAt: this.now().toISOString() };
      } else if (action === 'dispatch' || action === 'revise' || action === 'resume') {
        this.markDispatched();
      }

      return {
        action,
        source: 'llm_flash',
        ...(primaryGoal ? { goal: primaryGoal } : {}),
        target,
        ...(tasks ? { tasks } : {}),
        ...(action === 'resume' && parsedTaskId ? { taskId: parsedTaskId, answerText: text } : {}),
        ...(action === 'revise' && typeof parsed.taskId === 'string' && parsed.taskId.trim() ? { taskId: parsed.taskId.trim() } : {}),
        ...(query ? { query } : {}),
        ...(missing ? { missing } : {}),
        ...(reason ? { reason } : {}),
        durationMs: Date.now() - started,
      };
    } catch (err) {
      return {
        action: 'none',
        source: 'llm_flash',
        reason: `sidecar_error:${err instanceof Error ? err.message : String(err)}`.slice(0, 120),
        durationMs: Date.now() - started,
      };
    }
  }
}
