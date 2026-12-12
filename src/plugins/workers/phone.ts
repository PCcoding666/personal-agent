// 打电话任务（phone_call）：调用本地 voice-bot 电话桥接 HTTP 接口（POST /calls、GET /calls/:id）。
// 流程：整理拨打计划 → 审批（与计划绑定）→ 登记操作（重启后不重拨）→ POST /calls → 定时查 GET /calls/{id} → 回报结论。
import { createHash } from 'node:crypto';
import type { WorkerTools } from '../../core/plugin.ts';
import type { Task, WorkerOutcome } from '../../core/types.ts';

export interface PhoneOptions {
  baseUrl: string; // voice-bot bridge.py 的地址
  dialer?: string; // mock / redmi / sip；留空用服务端默认
  pollSec: number;
  maxMinutes: number; // 超过这个时间还没结果就放弃
  fetch?: typeof fetch;
}

export interface PhonePlan {
  phone: string;
  restaurant?: string;
  goal?: string;
  date?: string;
  time?: string;
  party_size?: number;
  extra?: string;
  callee?: string;
  context?: string;
  mode: 'inquire';
}

export interface PhoneCheckpoint {
  args?: Record<string, any>;
  plan?: PhonePlan;
  approvalId?: string;
  actionId?: string;
  callId?: string;
  startedAt?: string;
}

const PHONE_RE = /^\+?\d{3,15}$/;
const PHONE_IN_TEXT = /\+?\d[\d\s-]{6,}\d/;

/** 把用户对"还缺什么"的回答并入参数：号码 → phone；其余文字 → goal（还没有目的时）或 extra。参数变了就重建计划。 */
export function applyAnswers(cp: PhoneCheckpoint, answers: string[]): void {
  for (const a of answers) {
    const args = (cp.args ??= {});
    let rest = a.trim();
    const m = rest.match(PHONE_IN_TEXT);
    if (m) {
      args.phone = m[0].replace(/[\s-]/g, '');
      rest = rest.replace(m[0], '').replace(/(电话|号码|手机|是|：|:|，|,|。)/g, '').trim();
    }
    if (rest.length >= 2) {
      if (!args.restaurant && !args.goal) args.goal = rest;
      else args.extra = args.extra ? `${args.extra}；${rest}` : rest;
    }
    cp.plan = undefined; // 计划随参数重建，审批与新计划重新绑定
  }
}

export function buildPlan(args: Record<string, any>): { plan?: PhonePlan; missing?: string } {
  const phone = String(args.phone ?? '').replace(/[\s-]/g, '');
  if (!phone || !PHONE_RE.test(phone)) return { missing: '对方的电话号码' };
  if (!args.restaurant && !args.goal) return { missing: '要问什么（餐厅名，或这通电话的目的）' };
  const n = Number(args.party_size);
  return {
    plan: {
      phone,
      restaurant: args.restaurant || undefined,
      goal: args.goal || undefined,
      date: args.date || undefined,
      time: args.time || undefined,
      party_size: Number.isFinite(n) && n > 0 ? n : undefined,
      extra: args.extra || undefined,
      callee: args.callee || undefined,
      context: args.context || undefined,
      mode: 'inquire', // 只问不订：真下单需要服务端开 ALLOW_BOOK，当前不开放
    },
  };
}

export function describePlan(p: PhonePlan): string {
  if (p.restaurant) return `给「${p.restaurant}」（${p.phone}）打电话，问${p.date ?? '今天'} ${p.time ?? '18:00'} ${p.party_size ?? 2} 位有没有位子${p.extra ? `（${p.extra}）` : ''}。只问不订。`;
  return `给${p.callee ? `「${p.callee}」` : ''}${p.phone} 打电话：${p.goal}${p.context ? `（已知：${p.context}）` : ''}。只问不办。`;
}

const FAIL_HINT: Record<string, string> = {
  dial_failed: '没拨通：无人接听或对方拒接。可以稍后让我再打一次。',
  phone_locked: '线路手机锁屏了，没有拨出。请解锁手机或打开常亮后让我再打。',
  audio_failed: 'Mac 音频链路异常（BlackHole/scrcpy），一般重启音频服务可恢复。',
  dialer_unavailable: '所选线路没有配置。',
  timeout: '通话超时。',
  line_error: '线路脚本异常。',
};

export async function phoneCall(task: Task, cp: PhoneCheckpoint, answers: string[], tools: WorkerTools, opts: PhoneOptions): Promise<WorkerOutcome> {
  const f = opts.fetch ?? fetch;
  const base = opts.baseUrl.replace(/\/+$/, '');
  if (answers.length && !cp.callId) applyAnswers(cp, answers);

  // 1. 计划
  if (!cp.plan) {
    const { plan, missing } = buildPlan(cp.args ?? {});
    if (!plan) return { status: 'waiting_user', reason: 'question', prompt: `要打这通电话还缺：${missing}。请直接回复补充，我再发起审批。`, checkpoint: cp };
    cp.plan = plan;
  }
  const plan = cp.plan;

  // 2. 审批（与计划绑定，计划变了要重新审批）
  const auto = tools.autoApprove('phone_call', { ...plan, dialer: opts.dialer });
  if (!auto && (!cp.approvalId || !tools.isApproved(cp.approvalId, plan))) {
    cp.approvalId = tools.requestApproval(`打电话：${plan.restaurant ?? plan.callee ?? plan.phone}`, plan);
    return { status: 'waiting_user', reason: 'approval', prompt: `请审批：${describePlan(plan)}`, checkpoint: cp, approvalId: cp.approvalId };
  }
  if (auto && !cp.approvalId) {
    cp.approvalId = `auto_${createHash('sha1').update(JSON.stringify(plan)).digest('hex').slice(0, 12)}`;
    await tools.notify(`测试模式，跳过审批（mock 线路）：${describePlan(plan)}`);
  }

  // 3. 发起（登记操作，重启后不重拨）
  if (!cp.callId) {
    const act = tools.actions.prepare('phone_call', cp.approvalId!, plan);
    cp.actionId = act.id;
    if (act.state === 'committed' && act.result) cp.callId = act.result;
    else if (act.state === 'unknown') return { status:'failed', outcome:'unknown', traceStatus:'incomplete', error:'上次拨号结果不明。请先核对通话记录，不会再次拨打。' };
    else {
      tools.actions.markUnknown(act.id);
      let res: Response;
      try {
        res = await f(`${base}/calls`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...plan, dialer: opts.dialer }), signal: AbortSignal.timeout(15_000) });
      } catch {
        return { status:'failed', outcome:'unknown', traceStatus:'incomplete', error:'没有收到拨号回执。请先核对通话记录，不会再次拨打。' };
      }
      const body = (await res.json().catch(() => ({}))) as any;
      if (res.status === 409) {
        tools.actions.fail(act.id, 'line_busy');
        cp.actionId = undefined;
        return { status: 'waiting_event', checkpoint: cp, wakeAt: new Date(tools.now().getTime() + opts.pollSec * 2000).toISOString(), note: '线路忙，稍后再拨' };
      }
      if (res.status>=500 || (res.ok && !body.call_id)) {
        return { status:'failed', outcome:'unknown', traceStatus:'incomplete', error:'拨号回执不完整。请先核对通话记录，不会再次拨打。' };
      }
      if (!res.ok) {
        tools.actions.fail(act.id, `${res.status} ${body.error ?? ''}`);
        return { status: 'failed', error: `电话服务拒绝了请求：${body.error ?? res.status}${body.detail ? `（${body.detail}）` : ''}` };
      }
      cp.callId = body.call_id;
      cp.startedAt = tools.now().toISOString();
      tools.actions.commit(act.id, body.call_id);
      await tools.notify(`在打了：${describePlan(plan)}（线路 ${body.dialer ?? opts.dialer ?? '默认'}）`);
    }
  }

  // 4. 查结果
  let st: any;
  try {
    st = await (await f(`${base}/calls/${encodeURIComponent(cp.callId!)}`, { signal: AbortSignal.timeout(15_000) })).json();
  } catch (err) {
    tools.log(`查电话状态失败：${(err as Error).message}`);
    st = {};
  }
  const now = tools.now().getTime();
  if (st.status === 'done') {
    const r = st.result ?? {};
    const lines = [r.summary ?? '通话结束，但没有摘要。'];
    if (r.conditions) lines.push(`条件：${r.conditions}`);
    if (r.next_step) lines.push(`下一步：${r.next_step}`);
    if (Array.isArray(r.key_facts) && r.key_facts.length) lines.push(`要点：${r.key_facts.join('；')}`);
    if (r.duration_s) lines.push(`通话 ${Math.round(r.duration_s)} 秒${st.recording ? `，录音 ${st.recording}` : ''}`);
    return { status: 'done', summary: lines.join('\n') };
  }
  if (st.status === 'failed') {
    const code = st.error?.code ?? 'unknown';
    return { status: 'failed', error: `${FAIL_HINT[code] ?? `电话失败（${code}）`}${st.error?.detail ? `\n${String(st.error.detail).slice(-300)}` : ''}` };
  }
  const started = cp.startedAt ? new Date(cp.startedAt).getTime() : now;
  if (now - started > opts.maxMinutes * 60_000) return { status: 'failed', error: `电话 ${cp.callId} 超过 ${opts.maxMinutes} 分钟仍无结果（状态 ${st.status ?? '未知'}），已停止等待。` };
  return { status: 'waiting_event', checkpoint: cp, wakeAt: new Date(now + opts.pollSec * 1000).toISOString(), note: `电话进行中：${st.status ?? '未知'}` };
}
