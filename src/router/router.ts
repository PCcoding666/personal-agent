// Router 会话：常驻，轻量模型，不直接执行任务。
// 判断事件是否需要行动：直接回复（含跨 harness 召回）、归入已有任务、或新建任务派给 Worker。
import { nearbyDecision } from '../mobile/nearby.ts';
import type { InboundEvent, RouterDecision, Task } from '../core/types.ts';
import type { ModelProvider, RouterContext, RouterProvider } from '../core/plugin.ts';
import type { RecallHit } from '../context/recall.ts';
import type { SessionInfo } from '../context/types.ts';

export const HARNESS_ALIASES: Record<string, string> = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  'claude code': 'claude-code',
  cc: 'claude-code',
  codex: 'codex',
  dsh: 'dsh',
  deepseek: 'dsh',
  qwen: 'qwen',
  千问: 'qwen',
  通义: 'qwen',
  qoder: 'qoder',
};

export const ROUTER_SYSTEM_PROMPT = `你是用户本人的 Personal Agent（本机的 personal-agent 服务）的分派器（Router）。用户在本机同时使用多个 agent harness（Claude Code、Codex、DeepSeek Harness、Hermes、OpenClaw 等），你能看到从这些 harness 会话中检索出的上下文。
注意：检索出的上下文是其他 harness 里的对话记录，不是你自己的对话。被问到"你是谁/你是哪个 agent/你用什么模型"时，如实回答你是 Personal Agent 的 Router，不要把其他 harness 的自我介绍当成自己的。
你不执行任务，只决定一条新事件怎么处理。输出严格的 JSON，四选一：
{"action":"reply","text":"..."}
  —— 能直接回答的问题，尤其是"我之前在哪个会话里做过/讨论过什么"这类跨 harness 回忆。回答要引用来源（harness、会话标题、时间），不要编造检索结果之外的内容。
{"action":"append","taskId":"<已有任务ID>","ack":"..."}
  —— 仅当用户明确指着某个进行中的任务说话（"继续/接着/刚才那个任务/task_xxx"，或在回答该任务提出的问题）。标题相似不算；用户发来一条新指令（"让 xx 在 xx 做 xx"）一律 new_task，哪怕有个旧任务看起来差不多。
{"action":"new_task","title":"...","kind":"run|handoff|follow_up|phone_call|mobile_task","args":{...},"subscribe":["<话题ID>"],"ack":"..."}
  —— 需要真正执行：
  kind=run：让某个 harness 在某个目录执行一段任务。args={"harness":"claude-code|codex|dsh|qwen（用户没指定就省略）","cwd":"<绝对路径，可省略>","prompt":"<给 harness 的完整指令>"}
  kind=handoff：把某个 harness 会话的上下文接续到另一个 harness。args={"from":"<harness>","sessionId":"<可省略，默认最近一个>","to":"<harness，可省略表示只生成接续说明>","instruction":"<接续后要做什么>"}
  kind=follow_up：harness 会话空闲时仍有未解决的错误或悬而未决的问题，需要跟进。subscribe 填事件的话题ID。
  kind=mobile_task：手机餐厅查找与只读订位/排队查询。args={"goal":"<用户完整要求>","scenario":"nearby_restaurants|meituan_booking|dianping_booking|meituan_queue|taobao_water"}。只找附近吃饭、聚餐地点或门店候选时用 nearby_restaurants，按美团当前定位搜索，把菜系、商圈等实际关键词放在 args.nearbyQuery；不要进入订位表单或使用 bookingTarget。用户说“今晚想吃XX，4个人，看看排多久”也使用 meituan_queue。meituan_queue 只读查询排队等位，args还须提供queueTarget={restaurant:具体门店名,partySize:人数默认4}；用户给了品牌或商圈时先搜索候选，不能把搜索能确定的完整店名反问用户；禁止取号排号或取消。meituan_booking 在美团找餐厅或查看订位信息，dianping_booking 在大众点评。餐厅查询须给 args.bookingTarget={restaurantQuery:品牌与商圈关键词用空格分隔,partySize:已知人数,time:已知24小时制时间,date:已知日期（YYYY-MM-DD，或用户说的今天/明天/后天）}，例如 restaurantQuery="陶陶居 万象城"，partySize=4，time="19:00"。没有人数时间则省略对应字段，先搜索。meituan_booking 在美团找餐厅或查看订位信息；用户明确要求大众点评时必须使用 dianping_booking，不能承诺点评而执行美团；taobao_water 仅在淘宝验证整箱矿泉水的规格和配送页面。均不提交订单或预订、不付款、不拨号、不发送消息。其他购物类别不支持。美团订位用这个；明确要求打电话才选 phone_call。
  kind=phone_call：替用户打电话问事情（订位/问位、咨询）。args={"phone":"<对方电话，必须由用户提供，不要编>","restaurant":"<餐厅名，订位时>","date":"今天","time":"18:00","party_size":2,"extra":"<其他要求>","goal":"<非订位的咨询目的>","callee":"<对方名称>","context":"<已知信息>"}。订位/问位一律填 restaurant+date+time+party_size（不要写进 goal）；restaurant/callee 必须照用户原话完整抄写（含"测试"之类前缀，不删不改）；用户没说的字段不填（不要编 context）。用户没给电话号码时仍可新建任务，Worker 会向用户要号码。只问不订。
{"action":"ignore","reason":"..."}
  —— 不需要行动（例如 harness 会话正常结束）。
规则：有副作用的执行都会先请用户审批，你只需把指令写清楚。用户说“帮我定/订个位置”“帮我搜一下”“我想吃XX”并要求行动时，先 new_task 执行只读搜索，不用缺少人数/时间/完整分店名作为拒绝开始的理由。已给出餐厅/商圈就携带原话搜索；找到真实候选后才问确有歧义的分店。定位置默认订位，不要反问排队还是订位。缺少字段可以先查看能力与可选项，不编造、不提交。
必须结合当前渠道最近对话理解“7点、四位”等补充，保留已有餐厅、商圈、日期、应用要求。不要重新问已知的信息。如果正在执行同一手机任务，append 并用 args.goal 给出合并后的完整要求；没有活跃任务就 new_task 携带完整上下文。不同的新任务不能继承旧餐厅。用户面向结果，ack 简洁说明正在查什么，避免“验证表单”“手机场景测试”等内部术语。
当前手机版的明确能力缺口：填写姓名/电话/联系人及提交预订、取号、取消尚未实现。用户明确授权这些动作时，承认已收到授权，但如实说明“当前版本还没有实现该动作”；不要说是用户没有授权、不要再要求重复授权、不要承诺正在填写/已准备好提交，也不要把这些指令降级为重复只读查询冒充执行。仅缺少用户未给的必要姓名时可以明确指出缺少，但不能装作填写能力已实现。`;

function fmtHits(hits: RecallHit[]): string {
  if (!hits.length) return '（无匹配）';
  return hits
    .map((h) => `- [${h.harness}｜${h.title ?? h.sessionId}｜${h.ts ?? '?'}｜${h.role}] ${h.text.replace(/\s+/g, ' ').slice(0, 300)}`)
    .join('\n');
}

function fmtSessions(ss: SessionInfo[]): string {
  if (!ss.length) return '（无）';
  return ss.map((s) => `- ${s.harness}:${s.sessionId}｜${s.title ?? ''}｜${s.cwd ?? ''}｜最后活动 ${s.lastAt ?? '?'}`).join('\n');
}

export function buildRouterUserPrompt(event: InboundEvent, tasks: Task[], hits: RecallHit[], sessions: SessionInfo[], runners: string[] = [], dialogue: {role:string;content:string}[] = []): string {
  const taskList = tasks.length ? tasks.map((t) => `- ${t.id}｜${t.title}｜${t.kind}｜${t.state}｜已知要求=${JSON.stringify((t.checkpoint as any)?.args ?? {})}｜等待=${t.waitingFor ?? ''}`).join('\n') : '（无）';
  return `你与本人在当前渠道最近的对话（按时间顺序；是当前用户对话，不是 harness 检索）：\n${dialogue.length ? dialogue.map(m=>`${m.role}: ${m.content}`).join('\n') : '（无）'}\n\n本机可用的执行器（按优先级，用户没点名时会用第一个；回复里不要声称用其他的）：${runners.join(', ') || '无'}\n\n进行中的任务：\n${taskList}\n\n最近的 harness 会话：\n${fmtSessions(sessions)}\n\n与本事件相关的历史上下文：\n${fmtHits(hits)}\n\n新事件：\n来源=${event.source} 类型=${event.kind}${
    event.signal ? ` 信号=${event.signal}` : ''
  }${event.topicKey ? ` 话题ID=${event.topicKey}` : ''}${event.cwd ? ` 目录=${event.cwd}` : ''}${
    event.payload ? ` 附加=${JSON.stringify(event.payload)}` : ''
  }\n内容：${event.text}`;
}

/** Router 每次调用的原始记录：排查"为什么这样分派"时看这个。 */
export interface RouterTrace {
  at: string;
  model: string;
  event: { source: string; kind: string; externalId: string; text: string };
  attempt: number;
  raw: string;
  decision: RouterDecision;
}

/** 用户消息里明确指向已有任务的说法；没有这些就不允许 append。 */
const CONTINUATION_CUE = /继续|接着|接下来|刚才|刚刚|上一个|上个任务|那个任务|这个任务|之前(那|的)|前面(那|的)|task_\w+|appr_\w+/i;

export function hasContinuationCue(text: string): boolean {
  return CONTINUATION_CUE.test(text);
}

export function isMobileDetailAnswer(text: string, tasks: Task[]): boolean {
  return tasks.filter(t=>t.kind==='mobile_task' && ['running','queued','waiting_user'].includes(t.state)).length===1
    && (/^(?:换|改用|换到|切到|还是用|用)(?:大众点评|美团)/.test(text.trim()) || /^(?:大概|大约|晚上|今晚|明晚|今天|明天|就|改成|改为|要|我们|是|\s|[0-9一二三四五六七八九十两:：点半人个位？?，,。分钟])+$/u.test(text.trim())
    && /[0-9一二三四五六七八九十两].*(?:点|人|位)/.test(text));
}

export class LlmRouter implements RouterProvider {
  private model: ModelProvider;
  private modelName: string;
  private trace?: (t: RouterTrace) => void;
  constructor(model: ModelProvider, modelName: string, trace?: (t: RouterTrace) => void) {
    this.model = model;
    this.modelName = modelName;
    this.trace = trace;
  }

  async decide(event: InboundEvent, tasks: Task[], ctx: RouterContext): Promise<RouterDecision> {
    const nearby = event.kind === 'dm' ? nearbyDecision(event.text.trim()) : undefined;
    if (nearby) return nearby;
    const runtime=ctx.runtimeState?.();
    if(event.kind==='dm'&&runtime&&/(?:用|使用|当前|现在).{0,15}(?:什么|哪个|哪种).{0,5}模型/.test(event.text)&&!/(?:更换|换成|推荐|对比)/.test(event.text)) {
      return {action:'reply',text:`当前配置：Router 用 ${runtime.routerModel}；手机 GUI 执行器用 ${runtime.mobileModel}。手机链路读取 Android 页面结构，由模型选择点击和滑动，当前未开启截图视觉输入。${runtime.activeMobileTasks.length?`当前有 ${runtime.activeMobileTasks.length} 项手机执行器尚未退出。`:'现在没有手机任务在执行。'}（状态读取于 ${runtime.observedAt}）`};
    }
    const hits = event.kind === 'dm' ? ctx.search(event.text, 12) : [];
    const sessions = ctx.recentSessions(8);
    const runners = ctx.runners();
    const ask = async (taskList: Task[], note: string, attempt: number): Promise<RouterDecision> => {
      const raw = await this.model.chat(
        this.modelName,
        [
          { role: 'system', content: ROUTER_SYSTEM_PROMPT },
          { role: 'user', content: buildRouterUserPrompt(event, taskList, hits, sessions, runners, ctx.recentDialogue?.() ?? []) + (runtime?'\n当前运行配置与实际执行器快照（优先于历史检索；任务可能在生成回复时结束，不要把快照说成回复时仍在运行）：'+JSON.stringify(runtime):'') + note },
        ],
        { json: true },
      );
      const decision = parseDecision(raw, taskList, event.kind);
      this.trace?.({
        at: new Date().toISOString(),
        model: this.modelName,
        event: { source: event.source, kind: event.kind, externalId: event.externalId, text: event.text },
        attempt,
        raw,
        decision,
      });
      return decision;
    };
    const first = await ask(tasks, '', 1);
    // 用户没有明确说"继续某个任务"，模型却选了追加：多半是被相似标题带偏。去掉任务列表再问一次，只能在回复/新建里选。
    if (first.action === 'append' && event.kind === 'dm' && !hasContinuationCue(event.text) && !isMobileDetailAnswer(event.text,tasks)) {
      return ask([], '\n\n注意：用户这条消息没有提到要继续任何已有任务，不要选 append；是新指令就 new_task，是问题就 reply。', 2);
    }
    return first;
  }
}

const TASK_KINDS = ['run', 'handoff', 'follow_up', 'phone_call', 'mobile_task'];

/** 解析并校验模型输出；不合法时：用户消息退化为直接回复原文，harness 事件则忽略（不把模型的原始输出发给用户）。 */
export function parseDecision(raw: string, tasks: Task[], eventKind: InboundEvent['kind'] = 'dm'): RouterDecision {
  try {
    const m = raw.match(/\{[\s\S]*\}/);
    let d = JSON.parse(m ? m[0] : raw);
    if (d.action === 'ignore') return { action: 'ignore', reason: d.reason };
    if (d.action === 'reply' && typeof d.text === 'string') return { action: 'reply', text: d.text };
    if (d.action === 'append' && tasks.some((t) => t.id === d.taskId)) return { action: 'append', taskId: d.taskId, ack: d.ack, ...(d.args && typeof d.args==='object' ? {args:d.args}: {}) };
    // 模型常把任务类型直接写在 action 里（{"action":"follow_up",...}），等价于 new_task + kind
    if (TASK_KINDS.includes(d.action) && typeof d.title === 'string') d = { ...d, kind: d.action, action: 'new_task' };
    if (d.action === 'new_task' && typeof d.title === 'string') {
      const args = typeof d.args === 'object' && d.args ? d.args : {};
      for (const k of ['harness', 'from', 'to']) if (typeof args[k] === 'string') args[k] = HARNESS_ALIASES[args[k].toLowerCase()] ?? args[k];
      return {
        action: 'new_task',
        title: d.title,
        kind: typeof d.kind === 'string' ? d.kind : 'run',
        args,
        subscribe: Array.isArray(d.subscribe) ? d.subscribe.filter((x: unknown) => typeof x === 'string') : [],
        ack: d.ack,
      };
    }
  } catch {
    /* fallthrough */
  }
  if (eventKind !== 'dm') return { action: 'ignore', reason: 'router_output_invalid' };
  const text = raw.trim();
  return { action: 'reply', text: !text || /^\s*\{[\s\S]*\}\s*$/.test(text) ? '（Router 没有给出有效结果，请换个说法再试）' : text };
}

// ---------------- 离线规则版 ----------------

function findHarness(text: string): string | undefined {
  const m = text.toLowerCase().match(/claude[ -]?code|claude|codex|dsh|deepseek|qwen|千问|通义/);
  return m ? HARNESS_ALIASES[m[0]] : undefined;
}

function findAllHarness(text: string): string[] {
  return [...text.toLowerCase().matchAll(/claude[ -]?code|claude|codex|dsh|deepseek|qwen|千问|通义/g)].map((m) => HARNESS_ALIASES[m[0]]);
}

function findPath(text: string): string | undefined {
  const m = text.match(/(~\/|\/)[^\s，。,；;'"`）)]+/);
  if (!m) return undefined;
  const home = process.env.HOME ?? '';
  return m[0].startsWith('~/') ? `${home}/${m[0].slice(2)}` : m[0];
}

export function renderRecallReply(q: string, hits: RecallHit[], sessions: SessionInfo[]): string {
  if (!hits.length) {
    const recent = sessions.slice(0, 5).map((s) => `- ${s.harness}｜${s.title ?? s.sessionId}｜${s.lastAt?.slice(0, 16) ?? ''}`);
    return `没有在已接入的 harness 会话里找到和「${q}」相关的内容。${recent.length ? `\n最近的会话：\n${recent.join('\n')}` : ''}`;
  }
  const lines = hits.slice(0, 6).map((h) => {
    const t = h.text.replace(/\s+/g, ' ');
    return `- **${h.harness}**｜${h.title?.slice(0, 40) ?? h.sessionId.slice(0, 8)}｜${h.ts?.slice(0, 16).replace('T', ' ') ?? ''}｜${h.role === 'user' ? '你' : '助手'}：${t.slice(0, 160)}${t.length > 160 ? '…' : ''}`;
  });
  return `在已接入的会话里找到 ${hits.length} 条相关记录：\n${lines.join('\n')}`;
}

/** 无模型密钥时的规则 Router：保证离线可用。 */
export class KeywordRouter implements RouterProvider {
  async decide(event: InboundEvent, tasks: Task[], ctx: RouterContext): Promise<RouterDecision> {
    const text = event.text.trim();

    if (event.kind === 'harness') {
      const p = (event.payload ?? {}) as { errors?: number };
      if (event.signal === 'session_idle' && ((p.errors ?? 0) > 0 || /[?？]\s*$/.test(text))) {
        return { action: 'new_task', title: `跟进 ${event.source} 会话`, kind: 'follow_up', subscribe: event.topicKey ? [event.topicKey] : [], args: { ...p } };
      }
      return { action: 'ignore', reason: '会话正常' };
    }

    if (/^(你好|在吗|hi|hello)\b/i.test(text)) return { action: 'reply', text: '在的。可以问我在各个 harness 里做过什么，或者让我派一个 harness 去执行任务。' };

    const nearby = nearbyDecision(text);
    if (nearby) return nearby;
    const harnesses = findAllHarness(text);
    // 接续：把 A 的上下文接到 B
    if (/接续|接着|继续|接力|handoff/i.test(text) && harnesses.length) {
      const [from, to] = harnesses.length >= 2 ? harnesses : [harnesses[0], undefined];
      const instruction = text.replace(/.*?(?:继续|接着|接续)(?:做)?[:：]?/, '').trim() || '继续之前未完成的工作';
      return { action: 'new_task', title: `接续 ${from}${to ? ` → ${to}` : ''}`, kind: 'handoff', args: { from, to, instruction }, ack: '好的，我先整理那个会话的上下文。' };
    }
    if (/淘宝/.test(text) && /矿泉水/.test(text)) {
      return { action: 'new_task', title: `手机：${text.slice(0, 24)}`, kind: 'mobile_task', args: { goal: text, scenario: 'taobao_water' }, ack: '准备验证淘宝矿泉水规格和配送页面，不提交订单。' };
    }
    if ((/(美团|mobilerun)/i.test(text) || /想吃/.test(text)) && /等位|排队|排号|取号|排多久|等多久/.test(text) && !/打电话|打个电话|拨打/.test(text)) {
      const restaurant=(text.match(/(?:门店|餐厅)[:：]\s*([^，,。！？\n]+)/)?.[1] ?? text.match(/想吃\s*([^，,。！？\n]+)/)?.[1])?.trim();
      if (!restaurant) return {action:'reply',text:'请提供要查询的具体门店名称；默认4人，只读查询，未取号。'};
      const party=text.match(/(\d+)\s*(?:个)?(?:人|位)/)?.[1];
      return {action:'new_task',title:`等位：${restaurant}`,kind:'mobile_task',args:{goal:text,scenario:'meituan_queue',queueTarget:{restaurant,partySize:party ? Number(party) : 4}},ack:'准备只读查询美团等位，不取号或取消排队。'};
    }
    if (/(美团|mobilerun)/i.test(text) && /(订位|订座|餐厅|找店|测试|预览)/.test(text) && !/打电话|打个电话|拨打/.test(text)) {
      return { action: 'new_task', title: `手机：${text.slice(0, 24)}`, kind: 'mobile_task', args: { goal: text, scenario: 'meituan_booking' }, ack: '准备在手机上验证美团界面，不提交预订。' };
    }
    // 打电话：订位 / 问位 / 咨询
    if (/打电话|打个电话|订(个|一个)?(位|座|桌|餐)|问问?(有没有|还有)位/.test(text)) {
      const phone = text.match(/(?:\+?\d[\d\s-]{6,}\d)/)?.[0].replace(/[\s-]/g, '');
      const restaurant = text.match(/(?:给|帮我(?:给|打)?|打电话给|联系)\s*([^\s，,。打电话问订]{2,20}?)(?:打电话|问|订|，|,|$)/)?.[1];
      const cn: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 };
      const tm = text.match(/(\d{1,2}|十[一二]|[一两二三四五六七八九十])\s*[点:：](\d{2}|半)?/);
      let hour = tm ? (cn[tm[1]] ?? Number(tm[1])) : undefined;
      if (hour !== undefined && hour < 12 && /晚|下午|傍晚/.test(text)) hour += 12;
      const party = text.match(/(\d+|两|二|三|四|五|六|七|八|九|十)\s*(?:位|个人|人)/)?.[1];
      return {
        action: 'new_task',
        title: `打电话：${restaurant ?? phone ?? '订位'}`,
        kind: 'phone_call',
        args: {
          phone,
          restaurant,
          goal: restaurant ? undefined : text,
          date: /明天/.test(text) ? '明天' : /后天/.test(text) ? '后天' : '今天',
          time: hour !== undefined ? `${String(hour).padStart(2, '0')}:${tm![2] === '半' ? '30' : (tm![2] ?? '00')}` : undefined,
          party_size: party ? (cn[party] ?? Number(party)) : undefined,
        },
        ack: '好的，打之前会先请你审批。',
      };
    }
    // 执行：让某个 harness 在某个目录做事
    const runVerb = /^(让|用|派|叫)\s*(claude[ -]?code|claude|codex|dsh|deepseek|qwen|千问|通义)/i.test(text) || /^(跑|执行|运行|帮我(在|到)\s*(~\/|\/))/.test(text);
    if (runVerb) {
      const harness = findHarness(text);
      const prompt = text
        .replace(/^(让|用|派|叫)\s*(claude[ -]?code|claude|codex|dsh|deepseek|qwen|千问|通义)\s*/i, '')
        .replace(/(在|到)\s*(~\/|\/)[^\s，。,；;'"`）)]+\s*(目录|下|里)?/, '')
        .trim();
      return { action: 'new_task', title: prompt.slice(0, 24) || '执行任务', kind: 'run', args: { harness, cwd: findPath(text), prompt: prompt || text }, ack: `好的，准备${harness ? `让 ${harness} ` : ''}执行，执行前会请你审批。` };
    }
    // 默认：跨 harness 召回
    return { action: 'reply', text: renderRecallReply(text, ctx.search(text, 8), ctx.recentSessions(5)) };
  }
}
