// 启动入口：
//   pa                 常驻服务：采集本机各 harness 会话 → 统一上下文库；本地网页界面 + 命令行；Router / Worker / Watchdog
//   pa ask "问题"      向运行中的服务提问（服务没开时在本进程里一次性回答）
//   pa status          显示已接入的 harness、会话数、可用执行器
//   pa approve <审批ID> / pa reject <审批ID>
//   pa weixin login    扫码把「微信 ClawBot」绑定到本服务（凭证存 data/weixin/）；weixin status / logout
//   pa computer …      云电脑：在云端 Linux 桌面执行任务、看实时画面、手动接管（deploy/computer/deploy.sh）
// 可选参数：--config <路径>（默认 config/config.json，不存在则用内置默认值）
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadEnvFiles, type AppConfig } from './core/config.ts';
import { PreferencesStore, defaultPreferencesPath } from './core/preferences.ts';
import { createApp, type App } from './app.ts';
import { Store } from './control/store.ts';
import { newRequestId } from './control/trace.ts';
import { TaskTraces } from './web/tasks.ts';
import { DatabaseSync } from 'node:sqlite';
import { Access, parseApps } from './control/access.ts';
import {REVIEW_INTERVAL_MS} from './events/cases.ts';
import { startWeb, serverInfoPath, recordedServerAlive } from './web/server.ts';
import { resolveHarnesses } from './plugins/harness/index.ts';
import type { OutboundMessage } from './core/plugin.ts';
import { WeixinState, loginWithQr } from './plugins/channels/weixin.ts';
import { createStandaloneMobilePrivateContext, looksLikePrivateIdentity, privateInputNotice } from './private/inbox.ts';
import { reconcileStandaloneGenericHold } from './private/broker.ts';
import { watchPortal } from './mobile/portal-watch.ts';
import { lastMacWake, reconnectAdb, watchMacWake } from './mobile/mac-power.ts';
import { HEALTH_INTERVAL_MS, describeHealth, healthStateFile, probePhone, probePhoneSnapshot, watchPhoneHealth } from './mobile/phone-health.ts';
import { usesPortalVirtualDisplay } from './mobile/transport.ts';
import { runMobile, formatMobileResult, parseQueueArgs, MEITUAN_PREVIEW_GOAL, TAOBAO_WATER_GOAL } from './mobile/runtime.ts';
import { prewarmMobileWorker, shutdownMobileWarmPool } from './mobile/warm-worker.ts';
import { benchCommand } from './bench/cli.ts';
import { verifyCommand } from './verify/cli.ts';
import { computerCommand } from './computer/cli.ts';
import { wakeAnsweredComputerTasks } from './plugins/workers/computer.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);

const argv = process.argv.slice(2);
const cfgIdx = argv.indexOf('--config');
const configPath = cfgIdx >= 0 ? argv.splice(cfgIdx, 2)[1] : existsSync('config/config.json') ? 'config/config.json' : undefined;
const config = loadConfig(configPath);
const envLoaded = loadEnvFiles(config.envFiles);
const [sub, ...rest] = argv;

if (sub === 'ask') await askCommand(rest.join(' '));
else if (sub === 'status') await statusCommand();
else if (sub === 'approve' || sub === 'reject') await approveCommand(sub === 'approve', rest[0]);
else if (sub === 'weixin') await weixinCommand(rest[0]);
else if (sub === 'events'){
  const app=await createApp(config);
  try{
    if(rest[0]==='track'&&rest[1])app.control.cases.trackRegistration(rest[1]);
    else if(rest[0]==='stop'&&rest[1])app.control.cases.stop(rest[1]);
    else if(rest.length&&rest[0]!=='list')throw new Error('用法：pa events list | track <任务ID> | stop <任务ID>');
    console.log(JSON.stringify(app.control.cases.list(),null,2));
  }finally{await app.close();}
}
else if (sub === 'invite') await inviteCommand(rest);
else if (sub === 'prefs') await prefsCommand(rest);
else if (sub === 'mobile' && rest[0] === 'watch-portal') watchPortal(config.mobile);
else if (sub === 'mobile' && rest[0] === 'health') await healthCommand();
else if (sub === 'mobile') await mobileCommand(rest);
else if (sub === 'computer') await computerCommand(rest, config.computer, { serverUrl: findServer, serverHeaders: adminHeaders });
else if (sub === 'bench') {
  try { await benchCommand(rest, config); }
  catch (e) { console.error((e as Error).message); process.exitCode ||= 1; }
}
else if (sub === 'trace') await traceCommand(rest);
else if (sub === 'verify') {
  try { await verifyCommand(rest, config, ROOT, configPath); }
  catch (e) { console.error((e as Error).message); process.exitCode ||= 1; }
}
else if (sub === 'help' || sub === '-h' || sub === '--help') console.log(HELP_CLI());
else if (!sub || sub === 'serve') await serve();
else { console.error('未知命令，请运行 pa help'); process.exitCode = 2; }

// ---------------------------------------------------------------------------

function HELP_CLI(): string {
  return `用法：
  pa                       启动常驻服务（网页界面 + 命令行）
  pa ask "<问题或任务>"      提问 / 派任务（服务运行中则转发给它）
  pa status                已接入的 harness、会话数、可用执行器
  pa approve <审批ID>       批准执行     pa reject <审批ID>  拒绝
  pa weixin login          扫码绑定微信 ClawBot（之后微信里发给它的消息直达本服务）
  pa weixin status|logout  查看 / 解除微信绑定
  pa events list|track|stop  查看跟踪事项，或按报名任务 ID 开始和停止跟踪
  pa prefs [show|init|path|add <内容>|set <全文>]  查看或编辑个人生活与工具偏好（与私密凭据隔离）
  pa invite create <备注名> [--days N] [--context] [--no-screen] [--apps 美团,淘宝]  生成访客邀请码（只显示一次）
  pa invite list | revoke <邀请ID>  查看 / 吊销邀请码（吊销后该访客立即掉线，进行中的任务一并取消）
  pa invite apps <邀请ID> <应用,应用>  改这位访客的手机任务可以打开哪些应用（默认 美团、大众点评、淘宝）
  pa mobile doctor        检查已配置的手机连接
  pa mobile watch-portal  每分钟检查无线 Portal，记录断线和恢复
  pa mobile health        检查一次手机：Portal、网络调试、无障碍服务、省电策略（常驻服务每 3 分钟自动查，出问题发微信）
  pa mobile queue "<目标>" --restaurant "<门店>" [--party-size 4]  只读查等位
  pa mobile meituan       美团订位流程测试（不提交预订）
  pa mobile taobao-water  淘宝整箱矿泉水流程测试（不提交订单）
  pa mobile form           填写手机当前表单；可用 --app "<应用名称>" 指定 App
  pa mobile run "<目标>"   默认使用美团；加 --app "<应用名称>" 或 --current 可操作其他 App
  pa bench run|pending|grade|report|import|list  手机评测：跑题、评分、对照（pa bench help 查看参数）
  pa trace <ID> [--json] | --recent [N] [--json]  按 requestId / taskId / traceId / 手机运行目录只读查轨迹
  pa verify guards|pr-gate|smoke|visual|html-check  仓库验证管道：静态护栏、PR 门禁、冒烟、视觉回归
  pa computer status|run|show|open|takeover|handback|stop  云电脑：在云端桌面执行任务、看画面、接管（pa computer help 查看参数）
  --config <路径>           指定配置文件`;
}

/** 命令行里的应用名单：none 表示一个都不给；漏写名单直接报错，不当成空名单。 */
function appList(value: string | undefined): string[] {
  if (!value?.trim() || value.startsWith('--')) throw new Error('--apps 后面要写应用名单，例如 美团,淘宝；一个都不给写 none');
  return value.trim() === 'none' ? [] : parseApps(value);
}

async function prefsCommand(args: string[]): Promise<void> {
  const [action, ...words] = args;
  const prefs = new PreferencesStore(defaultPreferencesPath(config.dbPath, config.preferencesFile));
  try {
    if (!action || action === 'show') {
      const raw = prefs.loadRaw();
      console.log(raw || `还没有偏好文件（${prefs.path ?? '未配置路径'}）。可用 pa prefs init 初始化。`);
      return;
    }
    if (action === 'path') {
      console.log(prefs.path ?? '（内存模式，未配置 preferencesFile）');
      return;
    }
    if (action === 'init') {
      const res = prefs.initIfMissing();
      console.log(`${res.created ? '已初始化' : '已存在'}：${res.path}\n${res.content}`);
      return;
    }
    if (action === 'add') {
      const updated = prefs.append(words.join(' '));
      console.log(`已追加到 ${prefs.path}：\n${updated}`);
      return;
    }
    if (action === 'set') {
      const text = words.join(' ');
      if (!text.trim()) throw new Error('用法：pa prefs set <全文>');
      const updated = prefs.save(text);
      console.log(`已保存 ${prefs.path}：\n${updated}`);
      return;
    }
    console.error('用法：pa prefs [show|init|path|add <偏好>|set <全文>]');
    process.exitCode = 2;
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode ||= 1;
  }
}

async function inviteCommand(args: string[]): Promise<void> {
  const [action, ...words] = args;
  const store = new Store(config.dbPath);
  try {
    const access = new Access(store.db);
    if (action === 'create') {
      const flag = (name: string) => { const i = words.indexOf(name); if (i < 0) return false; words.splice(i, 1); return true; };
      const context = flag('--context'), noScreen = flag('--no-screen');
      const at = words.indexOf('--days');
      const days = at >= 0 ? Number(words.splice(at, 2)[1]) : undefined;
      const appsAt = words.indexOf('--apps');
      const apps = appsAt >= 0 ? appList(words.splice(appsAt, 2)[1]) : undefined;
      const made = access.createInvite({ label: words.join(' '), days, perms: { context, screen: !noScreen, apps } });
      console.log(`邀请码（只显示这一次）：${made.code}\n邀请 ID：${made.id}\n权限：发起任务、${noScreen ? '不可看画面' : '看自己任务的画面'}、${context ? '可使用你的会话上下文' : '不可使用你的会话上下文'}\n手机可用应用：${access.listInvites().find((r) => r.id === made.id)!.perms.apps.join('、') || '无'}${days ? `\n有效期：${days} 天` : ''}`);
    } else if (action === 'apps' && words[0] && words[1]) {
      const apps = appList(words.slice(1).join(','));
      console.log(access.setApps(words[0], apps) ? `${words[0]} 现在可用：${apps.join('、')}` : `没有这个邀请：${words[0]}`);
    } else if (action === 'revoke' && words[0]) {
      // 服务在运行时交给它吊销：只有运行中的服务能中止该访客正在执行的任务。
      const server = await findServer();
      if (server) {
        const r = await fetch(`${server}/api/invite/revoke`, { method: 'POST', headers: adminHeaders(server), body: JSON.stringify({ id: words[0] }) });
        const data = await r.json().catch(() => ({})) as { revoked?: boolean; cancelled?: string[]; error?: string };
        if (!r.ok || data.error) { console.error(data.error ?? '吊销失败'); process.exitCode = 1; }
        else console.log(data.revoked ? `已吊销 ${words[0]}${data.cancelled?.length ? `，并取消 ${data.cancelled.length} 个进行中的访客任务` : ''}` : `没有可吊销的邀请：${words[0]}`);
      } else if (recordedServerAlive(config.dbPath)) {
        // 服务进程在跑但 HTTP 探测失败（例如历史回灌占住事件循环）：本地吊销只会失效登录，
        // 不会中止该访客正在执行的任务，还会谎报成功。宁可让管理员稍后重试。
        console.error('服务进程在跑但暂时无响应，请稍后重试');
        process.exitCode = 1;
      } else {
        console.log(access.revokeInvite(words[0]) ? `已吊销 ${words[0]}` : `没有可吊销的邀请：${words[0]}`);
      }
    } else if (!action || action === 'list') {
      const rows = access.listInvites();
      if (!rows.length) console.log('还没有邀请码。用 pa invite create <备注名> 生成。');
      for (const r of rows) console.log(`${r.id}  ${r.active ? '有效' : r.revokedAt ? '已吊销' : '已过期'}  ${r.label}  ${[r.perms.task && '任务', r.perms.screen && '画面', r.perms.context && '上下文'].filter(Boolean).join('/')}  应用 ${r.perms.apps.join(',') || '无'}${r.expiresAt ? `  到期 ${r.expiresAt.slice(0, 10)}` : ''}`);
    } else {
      console.error('用法：pa invite create <备注名> [--days N] [--context] [--no-screen] [--apps 美团,淘宝] | list | apps <邀请ID> <应用,应用> | revoke <邀请ID>'); process.exitCode = 2;
    }
  } catch (e) { console.error((e as Error).message); process.exitCode ||= 1; }
  finally { store.close(); }
}

function phoneHealthEnabled(): boolean {
  return config.mobile.enabled && /^https?:\/\//.test(config.mobile.device) && config.mobile.healthCheck !== false;
}

async function healthCommand(): Promise<void> {
  if (!config.mobile.enabled || !/^https?:\/\//.test(config.mobile.device)) {
    console.error('请先启用手机任务并配置无线 Portal 地址'); process.exitCode = 2; return;
  }
  const h = await probePhone(config.mobile);
  console.log(describeHealth(h, config.mobile.adbSerial));
  const broken = h.portal !== 'ok' || h.adb === 'unreachable' || h.portalVirtualDisplay === 'unavailable' || (h.accessibility && h.accessibility !== 'on');
  if (broken) process.exitCode = 1;
}

async function mobileCommand(args: string[]): Promise<void> {
  const [action, ...words] = args;
  if (!['doctor', 'run', 'form', 'meituan', 'taobao-water', 'queue'].includes(action)) {
    console.error('用法：pa mobile doctor|meituan|taobao-water|queue|run|form'); process.exitCode = 2; return;
  }
  const cancellation=new AbortController();
  let signalExitCode:number|undefined;
  const interrupt=()=>{signalExitCode??=130;cancellation.abort();};
  const terminate=()=>{signalExitCode??=143;cancellation.abort();};
  process.on('SIGINT',interrupt);
  process.on('SIGTERM',terminate);
  try {
    const option = (flag: string) => {
      const i = words.indexOf(flag);
      if (i < 0) return undefined;
      const value = words[i+1];
      if (!value || value.startsWith('--')) throw Error(flag + ' 缺少参数');
      words.splice(i, 2);
      return value;
    };
    const device = option('--device') ?? config.mobile.device;
    const appName = option('--app');
    const expectedPackage = option('--package');
    const currentIndex = words.indexOf('--current');
    const currentApp = currentIndex >= 0 || (action === 'form' && !appName && !expectedPackage);
    if (currentIndex >= 0) words.splice(currentIndex,1);
    const generic = Boolean(appName || expectedPackage || currentApp);
    if (generic && (!['run','form'].includes(action) || [appName,expectedPackage,currentApp].filter(Boolean).length !== 1)) {
      throw Error('请为 run 或 form 选择一个目标应用。');
    }
    const goal = action === 'meituan' ? MEITUAN_PREVIEW_GOAL : action === 'taobao-water' ? TAOBAO_WATER_GOAL :
      action === 'form' ? '填写当前页面的私密字段' : words.join(' ');
    if (action === 'run' && !goal.trim()) throw Error('请提供手机任务目标');
    if (looksLikePrivateIdentity(goal)) throw Error(privateInputNotice);
    const queue = action === 'queue' ? parseQueueArgs(words) : undefined;
    const privateContext=createStandaloneMobilePrivateContext(config);
    await reconcileStandaloneGenericHold(config.mobile,privateContext.owner,cancellation.signal);
    const result = await runMobile({ ...config.mobile, ...queue, device, model: config.mobile.model || config.worker.model,
      privateContext,signal:cancellation.signal,goal:queue?.goal ?? goal,
      scenario:generic ? 'generic_mobile' : action === 'queue' ? 'meituan_queue' : action === 'taobao-water' ? 'taobao_water' : 'meituan_booking',
      ...(generic ? {appName,expectedPackage} : {}), ...(currentApp ? {currentApp:true} : {}),
      ...(action === 'form' ? {privateFormOnly:true} : {}),
      mode: action === 'doctor' ? 'doctor' : 'preview' }, (s) => console.log(s));
    console.log(formatMobileResult(result));
    if (result.requestId) console.log(`请求 ID：${result.requestId}（排查：pa trace ${result.requestId}）`);
    if (!['ready', 'preview_ready'].includes(result.status)) process.exitCode = 1;
  } catch (e) {
    console.error(cancellation.signal.aborted?'手机任务已取消':(e as Error).message);
    process.exitCode=signalExitCode??1;
  } finally {
    process.off('SIGINT',interrupt);
    process.off('SIGTERM',terminate);
  }
}

/** 服务每次启动写进 data/server.json 的本机管理令牌；web.localAdmin 关掉后命令行靠它访问服务。 */
function adminHeaders(server?: string): Record<string, string> {
  try {
    const info = JSON.parse(readFileSync(serverInfoPath(config.dbPath), 'utf8'));
    // 令牌只发给写下它的那个地址；探测相邻端口时不带，免得交给恰好监听在那里的别的程序。
    return typeof info.adminToken === 'string' && info.url === server ? { 'x-pa-admin': info.adminToken } : {};
  } catch { return {}; }
}

/** 找到正在运行的服务地址：先看服务写下的 data/server.json，再并行探测端口。 */
async function findServer(): Promise<string | undefined> {
  // 服务首次回灌大量历史时事件循环会被占住几秒，对记录在册的地址放宽超时
  const probe = async (url: string, timeoutMs = 1500) => {
    try {
      const r = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(timeoutMs), headers: adminHeaders(url) });
      const j = r.ok ? await r.json() : undefined;
      return j && typeof j.router === 'string' ? url : undefined;
    } catch {
      return undefined;
    }
  };
  try {
    const info = JSON.parse(readFileSync(serverInfoPath(config.dbPath), 'utf8'));
    if (typeof info.url === 'string' && (await probe(info.url, 8000))) return info.url;
  } catch {
    /* 没有记录 */
  }
  const urls = Array.from({ length: 10 }, (_, i) => `http://127.0.0.1:${config.web.port + i}`);
  const found = await Promise.all(urls.map(probe));
  return found.find(Boolean);
}

function printMsg(m: OutboundMessage): void {
  const tag = { text: '', approval_card: '【待审批】', question: '【待回复】' }[m.type];
  const ref = [m.taskId && `任务 ${m.taskId}`, m.approvalId && `审批 ${m.approvalId}（pa approve ${m.approvalId}）`].filter(Boolean).join('，');
  console.log(`${tag}${m.text}${ref ? `\n（${ref}）` : ''}\n`);
}

async function askCommand(text: string): Promise<void> {
  if (!text.trim()) {
    console.error('用法：pa ask "<问题或任务>"');
    process.exit(2);
  }
  const server = await findServer();
  if (server) {
    const r = await fetch(`${server}/api/ask`, { method: 'POST', headers: adminHeaders(server), body: JSON.stringify({ text }) });
    if (!r.ok) {
      const body = await r.json().catch(() => ({})) as {error?:string};
      console.error(body.error ?? 'PA 请求失败');
      process.exitCode = 1;
      return;
    }
    const data = (await r.json()) as { requestId?: string; messages: OutboundMessage[] };
    for (const m of data.messages) printMsg(m);
    if (!data.messages.length) console.log('（没有回复：事件被过滤或 Router 判断无需行动）');
    const reqId = data.requestId ?? r.headers.get('x-pa-request-id') ?? undefined;
    if (reqId) console.log(`请求 ID：${reqId}（排查：pa trace ${reqId}）`);
    return;
  }
  // 服务没开：本进程一次性回答（用已有的上下文库，不重新采集）
  const app = await createApp(config);
  const requestId = newRequestId();
  const got: OutboundMessage[] = [];
  app.control.onMessage((_o, m) => void got.push(m));
  await app.control.ingest({ source: 'cli', externalId: randomUUID(), ownerId: config.owner.id, kind: 'dm', senderId: config.owner.id, text: text.trim(), requestId });
  await app.control.idle();
  for (const m of got) printMsg(m);
  if (!got.length) console.log('（没有回复）');
  console.log(`请求 ID：${requestId}（排查：pa trace ${requestId}）`);
  console.log('提示：服务未在运行，这次回答基于上次采集的数据。用 `pa` 启动常驻服务可以持续采集并执行任务。');
  await app.close();
}

async function traceCommand(args: string[]): Promise<void> {
  const words = [...args];
  const takeFlag = (name: string) => { const i = words.indexOf(name); if (i < 0) return false; words.splice(i, 1); return true; };
  const asJson = takeFlag('--json');
  const includeAll = takeFlag('--all');
  const recentIdx = words.indexOf('--recent');
  const recent = recentIdx >= 0;
  let limit = 10;
  if (recentIdx >= 0) {
    const next = words[recentIdx + 1];
    if (next && /^\d+$/.test(next)) {
      limit = Math.min(100, Math.max(1, Number(next)));
      words.splice(recentIdx, 2);
    } else {
      words.splice(recentIdx, 1);
    }
  }
  if ((recent && words.length) || (!recent && (words.length !== 1 || words[0].startsWith('-')))) {
    console.error('用法：pa trace <requestId|taskId|traceId|runDir> [--json] | pa trace --recent [N] [--all] [--json]');
    process.exitCode = 2;
    return;
  }
  const dbFile = config.dbPath !== ':memory:' ? resolve(config.dbPath) : undefined;
  const db = dbFile && existsSync(dbFile) ? new DatabaseSync(dbFile, { readOnly: true }) : new DatabaseSync(':memory:');
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=3000;');
  try {
    const viewer = new TaskTraces({ store: { db }, config });
    if (recent) {
      const res = viewer.listRequests({ limit, offset: 0, all: includeAll });
      if (asJson) { console.log(JSON.stringify(res, null, 2)); return; }
      if (!res.requests.length) { console.log('没有可展示的请求记录。'); return; }
      console.log(`最近 ${res.requests.length} 条请求（共 ${res.total} 条）：`);
      for (const r of res.requests) {
        const line = [r.requestId ?? `event:${r.eventId}`, String(r.receivedAt).slice(0, 19).replace('T', ' '), r.source, r.status, r.taskId ?? '-', String(r.text ?? '').replace(/\s+/g, ' ').slice(0, 60)].join('  ');
        console.log(`  ${line}`);
      }
      return;
    }
    const res = viewer.lookupById(words[0]);
    if (asJson) { console.log(JSON.stringify(res, null, 2)); return; }
    console.log(`查询：${res.query}（匹配方式：${res.matchedBy}）`);
    if (res.requestId) console.log(`请求 ID：${res.requestId}`);
    if (res.traceId) console.log(`轨迹 ID：${res.traceId}（覆盖：${res.traceCoverage}）`);
    if (res.request) console.log(`入站事件：#${res.request.eventId}  来源=${res.request.source}  状态=${res.request.status}  时间=${res.request.receivedAt}\n  原文：${res.request.text}`);
    if (res.task) console.log(`关联任务：${res.task.id}  状态=${res.task.state}  类型=${res.task.kind}  标题=${res.task.title}${res.task.result ? `\n  结果：${res.task.result}` : ''}`);
    if (res.relatedRequests?.length > 1) console.log(`同轨迹关联请求（${res.relatedRequests.length}）：${res.relatedRequests.map((r: any) => r.requestId ?? `event:${r.eventId}`).join(', ')}`);
    if (res.routerDecisions?.length) {
      console.log(`Router 分派记录（${res.routerDecisions.length}）：`);
      for (const d of res.routerDecisions) console.log(`  ${d.at}  ${d.requestId ?? '-'}  ${d.model ?? '-'}  #${d.attempt}  -> ${d.action}${d.taskId ? `(${d.taskId})` : ''}${d.reason ? ` (${d.reason})` : ''}`);
    }
    if (res.trace?.length) {
      console.log(`执行步骤（${res.trace.length}）：`);
      for (const s of res.trace) console.log(`  ${s.at}  ${s.name}  ${s.status}${s.durationMs !== undefined ? `  ${Math.round(s.durationMs)}ms` : ''}${s.requestId ? `  [${s.requestId}]` : ''}${s.reason ? `  (${s.reason})` : ''}`);
    }
    if (res.runs?.length) {
      console.log(`手机执行（${res.runs.length}）：`);
      for (const run of res.runs) console.log(`  ${run.id}  状态=${run.status}${run.requestId ? `  [${run.requestId}]` : ''}  步骤=${run.steps?.length ?? 0}`);
    }
    if (res.records?.length) {
      console.log(`持久化记录（${res.records.length}）：`);
      for (const rec of res.records) console.log(`  ${rec.at ?? '-'}  ${rec.name}  ${rec.status}${rec.requestId ? `  [${rec.requestId}]` : ''}${rec.text ? `  ${String(rec.text).replace(/\s+/g, ' ').slice(0, 80)}` : ''}`);
    }
    for (const n of res.notices ?? []) console.log(`提示：${n}`);
  } catch (e) {
    console.error((e as Error).message === 'invalid_query' ? '无效的查询 ID 格式' : '未找到匹配的请求或任务轨迹');
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

async function statusCommand(): Promise<void> {
  const server = await findServer();
  if (server) {
    const s = (await (await fetch(`${server}/api/state`, { headers: adminHeaders(server) })).json()) as any;
    console.log(`服务：${server}\nRouter：${s.router}\n可执行 harness：${(s.runnerLabels ?? s.runners).join(', ') || '无'}`);
    printStats(s.harnesses);
    if (s.active?.length) console.log(`活跃会话：${s.active.map((a: any) => `${a.harness}:${a.sessionId.slice(0, 8)}`).join(', ')}`);
    return;
  }
  const app = await createApp(config);
  console.log(`服务：未运行（以下为上次采集的数据）\nRouter：${app.routerName}\n可执行 harness：${app.control.runnerLabels().join(', ') || '无'}`);
  printStats(app.control.context.stats());
  await app.close();
}

function printStats(stats: { harness: string; sessions: number; records: number; lastAt: string | null }[]): void {
  if (!stats.length) return void console.log('还没有采集到任何会话');
  for (const h of stats) console.log(`  ${h.harness.padEnd(14)} ${String(h.sessions).padStart(5)} 个会话 ${String(h.records).padStart(8)} 条记录  最后活动 ${(h.lastAt ?? '').slice(0, 16).replace('T', ' ')}`);
}

async function approveCommand(approve: boolean, id?: string): Promise<void> {
  if (!id) {
    console.error('用法：pa approve <审批ID>');
    process.exit(2);
  }
  const server = await findServer();
  if (!server) {
    console.error('服务未在运行，审批需要在运行中的服务里处理（先执行 pa）。');
    process.exit(1);
  }
  const r = await fetch(`${server}/api/approval`, { method: 'POST', headers: adminHeaders(server), body: JSON.stringify({ approvalId: id, approve }) });
  console.log(await r.json());
}

function weixinStateDir(): string {
  return join(dirname(resolve(config.dbPath)), 'weixin');
}

async function weixinCommand(action?: string): Promise<void> {
  const state = new WeixinState(weixinStateDir());
  if (action === 'status') {
    const a = state.account();
    if (!a) return void console.log('微信：未绑定。运行 pa weixin login 扫码绑定。');
    console.log(`微信：已绑定（${a.savedAt.slice(0, 16).replace('T', ' ')}）\n  机器人 ${a.botId ?? '?'}\n  微信用户 ${a.userId ?? '?'}\n  凭证文件 ${join(weixinStateDir(), 'account.json')}`);
    const server = await findServer();
    if (server) {
      const s = (await (await fetch(`${server}/api/state`, { headers: adminHeaders(server) })).json()) as any;
      if (s.weixin) console.log(`  服务状态 ${s.weixin.status}${s.weixin.lastPollAt ? `，最近轮询 ${s.weixin.lastPollAt.slice(11, 19)}` : ''}${s.weixin.lastError ? `，错误：${s.weixin.lastError}` : ''}`);
    } else console.log('  服务未运行：启动 pa 后才会收微信消息');
    return;
  }
  if (action === 'logout') {
    state.clearAccount();
    console.log('已删除本地微信凭证（微信侧的绑定要在微信里解除）。');
    return;
  }
  if (action !== 'login') {
    console.error('用法：pa weixin login | status | logout');
    process.exit(2);
  }
  if (state.account()) console.log('已有绑定，重新扫码会覆盖旧凭证。');
  console.log('正在获取二维码…');
  const account = await loginWithQr({
    onQr: (url) => {
      console.log(`\n请用微信扫描这个链接打开后显示的二维码（已尝试用浏览器打开）：\n${url}\n`);
      if (process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore' }).on('error', () => {});
    },
    onScanned: () => console.log('已扫码，请在手机上确认…'),
  });
  state.saveAccount(account);
  console.log(`✅ 绑定成功：微信用户 ${account.userId ?? '?'}，机器人 ${account.botId ?? '?'}。凭证已存到 ${join(weixinStateDir(), 'account.json')}`);
  console.log((await findServer()) ? '服务正在运行，会在 30 秒内自动开始收微信消息。' : '启动 pa 后即开始收微信消息。先在微信里给 ClawBot 发一句话，之后通知和审批卡才能发到微信。');
}

// ---------------------------------------------------------------------------

async function serve(): Promise<void> {
  const app = await createApp(config);
  const { control, ingestor, watchdog, store } = app;
  const owner = config.owner;

  console.log('Personal Agent 启动中…');
  console.log(`  配置：${configPath ?? '内置默认'}｜环境变量文件：${envLoaded.join(', ') || '无'}`);
  console.log(`  Router：${app.routerName}${app.routerName === '离线规则版' ? '（未读到 DASHSCOPE_API_KEY；放到 .env 后重启即切换为千问）' : ''}`);
  for (const h of resolveHarnesses(config.context.harnesses)) console.log(`  ${h.connector ? '✓' : '·'} ${h.name.padEnd(14)} ${h.reason}  ${h.root}`);
  console.log(`  可执行 harness：${control.runnerLabels().join(', ') || '无（未找到 claude / codex / dsh 命令，也没有模型密钥启用内置执行器）'}`);
  console.log(`  消息渠道：${app.config.channel}${app.ctx.sources.has('weixin') ? '（微信 ClawBot 已绑定）' : '（微信未绑定：pa weixin login 可绑定）'}`);
  for (const src of app.ctx.sources.values()) await src.start(control);

  await control.recover();
  // 常驻服务启动后后台预热一个干净的单次待命手机执行进程（不碰真机、不持锁、用完即退）。
  if (config.mobile.enabled && config.mobile.warmWorker !== false) {
    prewarmMobileWorker(config.mobile, { autoReplenish: true });
  }
  const t0 = Date.now();
  const first = await ingestor.scan();
  console.log(`  首次采集：${first.records} 条记录，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s${first.pending.length ? `（${first.pending.join(', ')} 数据量大，后台继续分批接入）` : ''}`);
  printStats(control.context.stats());

  let busy = false;
  const scanTimer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await ingestor.scan();
      if (r.records && process.env.PA_DEBUG) console.error(`采集 +${r.records}`);
      await ingestor.checkIdle();
      control.wakeDue();
    } catch (err) {
      console.error('采集出错：', (err as Error).message);
    } finally {
      busy = false;
    }
  }, config.context.scanIntervalSec * 1000);
  const unlockTimer = setInterval(() => {
    void control.refreshScreenUnlock().catch(() => control.log('手机解锁检查暂时不可用'));
  }, 10_000);
  // After the Mac wakes, redial network adb so the next phone task does not start on a dead link.
  const adbSerial = config.mobile.adbSerial;
  const wakeTick = config.mobile.enabled && !usesPortalVirtualDisplay(config.mobile) && adbSerial?.includes(':')
    ? watchMacWake({ lastWake: lastMacWake, busy: () => control.mobileTaskRunning(), reconnect: () => reconnectAdb(adbSerial), log: m => control.log(m) })
    : undefined;
  const wakeTimer = wakeTick ? setInterval(() => void wakeTick().catch(() => {}), 20_000) : undefined;
  // Phone health: tell the owner on WeChat when Portal, network adb, accessibility or a battery setting breaks.
  const healthTick = phoneHealthEnabled() ? watchPhoneHealth({
    probe: () => probePhoneSnapshot(config.mobile, { now: app.now }),
    busy: () => control.mobileTaskRunning(),
    notify: text => control.send(owner.id, { type: 'text', text }),
    log: m => control.warn(m),
    intervalMs: HEALTH_INTERVAL_MS,
    serial: config.mobile.adbSerial,
    state: healthStateFile(join(dirname(resolve(config.dbPath)), 'phone-health.json')),
    onSample: (snapshot) => control.health.recordPhone(snapshot),
  }) : undefined;
  const runHealth = () => void healthTick?.().catch(err => control.warn(`手机巡检出错：${(err as Error).message}`));
  runHealth();
  const healthTimer = healthTick ? setInterval(runHealth, HEALTH_INTERVAL_MS) : undefined;
  const wdTimer = setInterval(() => void watchdog.check().catch(() => {}), config.watchdog.intervalSec * 1000);
  // 云电脑上的提问可能在别处被回答（命令行直连、别的设备）：定期看一眼，把还停在「等你回答」的本机任务唤醒。
  const computer = app.computer;
  const probeComputerHealth = () => {
    if (!computer) return;
    void computer.client()
      .then(c => c.health())
      .then(h => control.health.recordComputer(h.ok, h.ok ? undefined : '云电脑健康检查未就绪'))
      .catch(err => control.health.recordComputer(false, (err as Error).message));
  };
  probeComputerHealth();
  const computerHealthTimer = computer ? setInterval(probeComputerHealth, HEALTH_INTERVAL_MS) : undefined;
  const computerTimer = computer
    ? setInterval(() => void wakeAnsweredComputerTasks(store.activeTasks(owner.id), { computer }, (id) => control.resumeTask(id)).catch(() => {}), 30_000)
    : undefined;
  const checkCases=()=>void control.cases.tick().catch(()=>control.log('跟踪事项检查暂时失败，将在下一轮重试'));
  checkCases();
  const caseTimer=setInterval(checkCases,REVIEW_INTERVAL_MS);
  // 发件箱重试：没送达的消息按退避自行补发，不再依赖下一条新消息来触发。
  const outboxTimer = setInterval(() => void control.flushMessages().catch((err) => control.warn(`发件箱重试失败：${(err as Error).message}`)), 30_000);

  let web: { url: string; publicUrl?: string; close(): void } | undefined;
  const occupied: number[] = [];
  for (let p = config.web.port; p < config.web.port + 10 && !web; p++) {
    try {
      web = await startWeb(app, p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
      occupied.push(p);
    }
  }
  console.log(`\n✅ 已就绪。网页界面：${web?.url ?? '（端口均被占用，未启动）'}${occupied.length ? `（端口 ${occupied.join(', ')} 被其他程序占用，已顺延）` : ''}`);
  if (config.web.public) console.log(web?.publicUrl ? `   公网入口：${web.publicUrl}（只接受网关连接，访客凭邀请码登录）` : '   公网入口：暂未监听，稍后自动重试（见日志）');
  console.log('   命令行：直接输入问题或任务；/help 查看命令\n');

  const HELP = `命令：
  <任意文字>             向 Router 提问或派任务
  /approve <审批ID>      批准    /reject <审批ID>  拒绝
  /answer <任务ID> <内容> 回复任务的问题
  /cancel <任务ID>       取消任务
  /tasks                 进行中的任务
  /sessions [harness]    最近的 harness 会话
  /search <关键词>       在所有 harness 会话里检索
  /scan                  立即采集一次
  /quit`;

  // 只有前台终端才读命令行；后台运行（nohup、输出重定向）时不碰 stdin，否则会被 SIGTTIN 挂起、整个服务停摆
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' }) : null;
  if (!interactive) console.log('  后台模式：不读取终端输入（微信 / 网页照常可用）');
  rl?.prompt();
  let queue = Promise.resolve();
  rl?.on('line', (line) => {
    queue = queue.then(() => handle(line));
  });

  async function handle(line: string): Promise<void> {
    const [cmd, ...restArgs] = line.trim().split(/\s+/);
    const cmdId = randomUUID();
    try {
      switch (cmd) {
        case '':
          break;
        case '/help':
          console.log(HELP);
          break;
        case '/approve':
        case '/reject':
          console.log(await control.command(owner.id, { type: 'approval', approvalId: restArgs[0], approve: cmd === '/approve', cmdId }));
          break;
        case '/answer':
          await control.command(owner.id, { type: 'answer', taskId: restArgs[0], text: restArgs.slice(1).join(' '), cmdId });
          break;
        case '/cancel':
          await control.command(owner.id, { type: 'cancel', taskId: restArgs[0], cmdId });
          break;
        case '/tasks':
          for (const t of store.activeTasks(owner.id)) console.log(`${t.id}  ${t.state.padEnd(13)} ${t.title}  ${t.waitingFor ?? ''}`);
          break;
        case '/sessions':
          for (const s of control.context.recentSessions({ harness: restArgs[0], limit: 15 }))
            console.log(`${s.harness.padEnd(14)} ${(s.lastAt ?? '').slice(0, 16)}  ${(s.title ?? s.sessionId).slice(0, 50)}  ${s.cwd ?? ''}`);
          break;
        case '/search':
          for (const h of control.context.recall(restArgs.join(' '), { limit: 10 })) console.log(`[${h.harness}｜${h.title?.slice(0, 30) ?? h.sessionId.slice(0, 8)}｜${h.ts?.slice(0, 16) ?? ''}｜${h.role}] ${h.text.replace(/\s+/g, ' ').slice(0, 160)}`);
          break;
        case '/scan':
          console.log(await ingestor.scan());
          break;
        case '/quit':
          await shutdown();
          return;
        default:
          await control.ingest({ source: 'cli', externalId: cmdId, ownerId: owner.id, kind: 'dm', senderId: owner.id, text: line.trim() });
      }
      await control.idle();
    } catch (err) {
      console.error('错误：', (err as Error).message);
    }
    rl?.prompt();
  }

  async function shutdown(): Promise<void> {
    clearInterval(scanTimer);
    clearInterval(wdTimer);
    if (computerTimer) clearInterval(computerTimer);
    if (computerHealthTimer) clearInterval(computerHealthTimer);
    clearInterval(unlockTimer);
    if (wakeTimer) clearInterval(wakeTimer);
    if (healthTimer) clearInterval(healthTimer);
    clearInterval(caseTimer);
    clearInterval(outboxTimer);
    shutdownMobileWarmPool();
    web?.close();
    await app.close();
    process.exit(0);
  }
  rl?.on('close', () => {
    queue = queue.then(shutdown);
  });
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

export type { App, AppConfig };
