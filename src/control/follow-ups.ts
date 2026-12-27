// 失败或未完成的任务之后可以做什么：按原方式重试，或换一种执行方式。
// 规则写死在这里，不调用模型：只看任务类型、结束状态、原指令里点名的 App 和发起人的权限。
import { isComplexNearbyRequest } from '../mobile/nearby.ts';
import type { RouterDecision } from '../core/types.ts';

export type FollowUpPath = 'retry' | 'computer' | 'phone' | 'lookup' | 'harness';
export interface FollowUpOption { path: FollowUpPath; label: string; slower?: boolean }

/** 同一条指令连续重试或换路径的次数上限，防止连点刷任务。 */
export const FOLLOW_UP_LIMIT = 3;

export interface FollowUpTask {
  kind: string;
  /** 工作台展示的状态：failed / incomplete / blocked / done … */
  state: string;
  title: string;
  args?: Record<string, unknown>;
  /** 任务是否因手机离线/暂停而降级执行；降级完成后的任务仍允许点「重试」改查实时价。 */
  degradedFrom?: 'mobile';
  degradedReason?: 'phoneOffline' | 'phonePaused';
  /** 任务已产生不确定或已发出的写操作，禁止通过重试重复提交。 */
  hasUncertainWrite?: boolean;
}
export interface FollowUpEnv {
  computer: boolean;
  mobile: boolean;
  harness: boolean;
  /** 已经从这个任务重试或换过路径。 */
  followedUp: boolean;
  /** 这条指令已经连续重试或换路径的次数。 */
  depth: number;
  /** 访客：只给他权限内的路径。 */
  guest?: { task: boolean; apps: readonly string[] };
}

// 原指令里点名的 App。只认明确的名字；同时点名了两个不同的 App 时不猜。
const PHONE_APPS: [RegExp, string, string][] = [
  [/12306|铁路12306/u, '12306', 'com.MobileTicket'],
  [/美团/u, '美团', 'com.sankuai.meituan'],
  [/大众点评|点评/u, '大众点评', 'com.dianping.v1'],
  [/淘宝/u, '淘宝', 'com.taobao.taobao'],
  [/携程/u, '携程', 'ctrip.android.view'],
  [/高德/u, '高德地图', 'com.autonavi.minimap'],
  [/京东/u, '京东', 'com.jingdong.app.mall'],
];
export function phoneAppFor(text: string): { name: string; pkg: string } | undefined {
  const hits = PHONE_APPS.filter(([pattern]) => pattern.test(text));
  return hits.length === 1 ? { name: hits[0][1], pkg: hits[0][2] } : undefined;
}

// 只读的手机场景，换成网页检索或云电脑查不会少做什么。取号、报名、填表、通用操作不在内。
const READ_ONLY_MOBILE = new Set(['nearby_restaurants', 'meituan_booking', 'dianping_booking', 'meituan_queue']);
const readOnlyMobile = (args?: Record<string, unknown>) =>
  READ_ONLY_MOBILE.has(String(args?.scenario ?? '')) && args?.takeTicket !== true;

const LABEL: Record<Exclude<FollowUpPath, 'phone'>, string> = {
  retry: '重试', computer: '用云电脑浏览器查', lookup: '改用公开网页检索', harness: '交给编程助手联网查',
};

export function followUpOptions(task: FollowUpTask, instruction: string, env: FollowUpEnv): FollowUpOption[] {
  if (task.hasUncertainWrite) return [];
  const degradedDone = task.state === 'done' && task.degradedFrom === 'mobile';
  // 只给失败、未完成或因手机离线/暂停降级完成的任务；被拦下的（交易、下单、越权）只能改了指令再发。
  if (!['failed', 'incomplete'].includes(task.state) && !degradedDone) return [];
  if (env.followedUp || env.depth >= FOLLOW_UP_LIMIT || !instruction.trim()) return [];
  const guest = env.guest;
  if (guest && !guest.task) return [];
  if (degradedDone) {
    return env.mobile ? [{ path: 'retry', label: LABEL.retry }] : [];
  }
  const args = task.args ?? {};
  const options: FollowUpOption[] = [];
  const add = (path: Exclude<FollowUpPath, 'phone'>, slower = false) => options.push({ path, label: LABEL[path], ...(slower ? { slower } : {}) });
  const phone = () => {
    const app = env.mobile ? phoneAppFor(instruction) : undefined;
    if (app && (!guest || guest.apps.includes(app.pkg))) options.push({ path: 'phone', label: `用手机上的${app.name}查`, slower: true });
  };
  // 访客的云电脑、本机 harness 任务都要管理员批准，不给访客当作可选路径。
  const admin = !guest;
  switch (task.kind) {
    case 'public_lookup':
      add('retry');
      if (admin && env.computer) add('computer', true);
      phone();
      if (admin && env.harness) add('harness', true);
      break;
    case 'computer_task':
      if (admin) add('retry');
      add('lookup');
      phone();
      break;
    case 'mobile_task':
      if (args.takeTicket === true) break;
      if (env.mobile) add('retry');
      if (readOnlyMobile(args)) {
        add('lookup');
        if (admin && env.computer) add('computer', true);
      }
      break;
    case 'run':
      if (admin) add('retry');
      break;
  }
  return options;
}

/** 选中的路径对应的任务。调用方先用 followUpOptions 确认这条路径可用。 */
export function followUpDecision(path: FollowUpPath, task: FollowUpTask, instruction: string): RouterDecision {
  const text = instruction.trim();
  const short = text.replace(/\s+/g, ' ').slice(0, 24);
  switch (path) {
    case 'retry': {
      const args = structuredClone(task.args ?? {});
      if (task.kind === 'mobile_task') {
        const fallbackGoal = text || task.title.trim();
        if (!String(args.goal ?? '').trim() && fallbackGoal) args.goal = fallbackGoal;
        if (args.scenario === 'nearby_restaurants' && isComplexNearbyRequest(args.nearbyQuery, text)) {
          const existingApp = typeof args.appName === 'string' ? args.appName.trim() : '';
          const appName = existingApp || (/大众点评|点评/u.test(text) && !/美团/u.test(text) ? '大众点评' : '美团');
          args.scenario = 'generic_mobile';
          args.appName = appName;
          delete args.nearbyQuery;
          if (!text.toLowerCase().includes(appName.toLowerCase())) args.privateViewOnly = true;
        }
      }
      return { action: 'new_task', kind: task.kind, title: task.title, args, ack: '好的，正在按当前状态重新判断执行方式并重试。' };
    }
    case 'computer':
      return { action: 'new_task', kind: 'computer_task', title: `云电脑：${short}`, args: { goal: text }, ack: '好的，改在云电脑的浏览器里查，完成后把结论和来源发给你。' };
    case 'phone': {
      const app = phoneAppFor(text);
      if (!app) throw new Error('原指令里没有可用的 App');
      return { action: 'new_task', kind: 'mobile_task', title: `手机：${app.name} · ${short}`.slice(0, 40),
        args: { goal: text, scenario: 'generic_mobile', appName: app.name, expectedPackage: app.pkg }, ack: `好的，改在手机上用${app.name}查，不会下单或提交。` };
    }
    case 'lookup':
      return { action: 'new_task', kind: 'public_lookup', title: `查询${short}`, args: { query: text }, ack: '好的，改用公开网页检索。' };
    case 'harness':
      return { action: 'new_task', kind: 'run', title: short || '联网查询', args: { prompt: `联网查询并给出带来源链接的结论，不要修改任何文件：${text}` },
        ack: '好的，交给编程助手联网查，需要你批准后开始。' };
  }
}

/** 对话里这次操作显示成一条你发出的指示。 */
export function followUpText(option: FollowUpOption, instruction: string): string {
  return `${option.label}：${instruction.trim()}`;
}
