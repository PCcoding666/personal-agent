// pa computer …：直接操作云电脑（不经过 Router 和任务系统）。
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Computer, ComputerUnreachable, type ComputerClient, type ComputerOptions } from './remote.ts';
import { FINAL_STATUSES, type Run, type RunEvent, type ScriptStep } from './types.ts';

export const COMPUTER_HELP = `用法：
  pa computer status                 云电脑的状态：控制权、当前任务、模型和内存
  pa computer run "<目标>"            在云电脑上执行一个任务并跟随进展（Ctrl-C 只断开，任务在云端继续）
      [--max-steps N] [--timeout 秒] [--detach] [--script <步骤文件.json>]
  pa computer runs                   最近的任务
  pa computer show <任务ID>           任务详情和完整轨迹
  pa computer follow <任务ID>         重新跟随一个任务
  pa computer answer <任务ID> <内容>   回答 Agent 的提问
  pa computer stop [任务ID]           停止任务（默认停当前正在跑的）
  pa computer open                   打开云桌面的实时画面
  pa computer takeover | handback    手动接管桌面 / 交还给 Agent`;

const STATUS: Record<string, string> = {
  queued: '排队中', running: '执行中', paused: '已暂停（你在手动接管）', waiting_user: '等你回答', stopping: '停止中',
  stopped: '已停止', done: '已完成', failed: '失败', interrupted: '中断（云电脑服务重启）',
};

const clock = (iso: string) => new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
/** 网页标题和模型输出里可能带终端控制序列，打印前去掉（保留换行和制表符）。 */
export const plain = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

export function formatEvent(e: RunEvent, withDetail = false): string {
  const mark = e.type === 'step' ? (e.ok === false ? `✗ ${e.step}.` : `${e.step}.`) : e.type === 'error' ? '✗' : e.type === 'question' ? '？' : e.type === 'answer' ? '答' : e.type === 'result' ? '✓' : '·';
  const where = e.type === 'step' && e.title ? `  〔${plain(e.title).slice(0, 30)}〕` : '';
  const detail = withDetail && e.detail ? `\n${plain(e.detail).split('\n').slice(0, 12).map((l) => `            ${l.slice(0, 160)}`).join('\n')}` : '';
  return `${clock(e.at)}  ${mark} ${e.type === 'result' ? '已给出结论' : plain(e.text)}${where}${detail}`;
}

export function formatRun(run: Run): string {
  const seconds = run.startedAt ? Math.round(((run.endedAt ? Date.parse(run.endedAt) : Date.now()) - Date.parse(run.startedAt)) / 1000) : 0;
  const usage = run.usage.modelCalls ? `，模型调用 ${run.usage.modelCalls} 次（输入 ${run.usage.inputTokens}、输出 ${run.usage.outputTokens} tokens）` : '';
  const lines = [`${run.id}｜${STATUS[run.status] ?? run.status}｜${run.steps} 步，用时 ${seconds} 秒${usage}｜模型 ${run.model}`, `目标：${run.goal}`];
  if (run.question) lines.push(`Agent 的问题：${run.question}${run.takeover ? '（建议接管桌面处理：pa computer takeover）' : ''}`);
  if (run.error) lines.push(`原因：${run.error}`);
  if (run.result) lines.push(run.status === 'done' ? `${run.success === false ? '结论（目标没有达成）' : '结论'}：\n${run.result}` : `已经查到的内容：\n${run.result}`);
  if (run.sources?.length) lines.push(`来源：\n${run.sources.map((s) => `  - ${s}`).join('\n')}`);
  return plain(lines.join('\n'));
}

/**
 * 经本机 PA 服务的工作台接口转交（它知道哪个本机任务拥有这个云端任务）。
 * 服务没在运行、或者那个服务没有启用云电脑时返回 undefined，调用方改为直接找云端。
 */
async function viaServer(server: string | undefined, path: string, body: unknown, headers: Record<string, string> = {}): Promise<unknown> {
  if (!server) return undefined;
  const res = await fetch(`${server}/api/computer/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  const data = (await res.json().catch(() => ({}))) as { error?: string; enabled?: boolean };
  if (res.status === 404 || data.enabled === false) return undefined;
  if (!res.ok || data.error) throw new Error(data.error ?? `PA 服务返回 HTTP ${res.status}`);
  return data;
}

function take(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} 缺少参数`);
  args.splice(i, 2);
  return value;
}

function has(args: string[], flag: string): boolean {
  const i = args.indexOf(flag);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
}

/** 跟随一个任务直到结束；断线时重连，任务本身在云端不受影响。 */
async function follow(computer: Computer, id: string, out: (line: string) => void): Promise<Run | undefined> {
  let after = 0;
  let asked = '';
  let failures = 0;
  let detached = false;
  const onInt = () => {
    detached = true;
  };
  process.once('SIGINT', onInt);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  try {
    for (;;) {
      let client: ComputerClient;
      let page: { run: Run; events: RunEvent[] };
      try {
        client = await computer.client();
        page = await client.events(id, after, 20);
        if (failures) out('（已重新连上）');
        failures = 0;
      } catch (e) {
        if (!(e instanceof ComputerUnreachable)) throw e;
        if (detached) return undefined;
        if (++failures === 1) out('（和云电脑的连接断了，任务在云端继续，正在重连…）');
        if (failures > 20) {
          out(`一直连不上。稍后用 pa computer show ${id} 查看结果。`);
          return undefined;
        }
        await new Promise((r) => setTimeout(r, Math.min(10_000, 1_000 * failures)));
        continue;
      }
      for (const e of page.events) out(formatEvent(e));
      after = page.events.at(-1)?.seq ?? after;
      if (FINAL_STATUSES.includes(page.run.status)) return page.run;
      if (detached) {
        out(`\n已断开，任务在云端继续。查看：pa computer show ${id}　停止：pa computer stop ${id}`);
        return undefined;
      }
      if (page.run.status === 'waiting_user' && page.run.question && page.run.question !== asked) {
        asked = page.run.question;
        if (page.run.takeover) out(`  需要你到云桌面上处理：pa computer open 打开画面，pa computer takeover 接管，做完后 pa computer handback 交还。`);
        if (interactive) {
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          const text = (await rl.question('  你的回答> ')).trim();
          rl.close();
          if (text) await client.answer(id, text).catch((e) => out(`  没有提交成功：${(e as Error).message}`));
          else asked = '';
        } else out(`  回答：pa computer answer ${id} <内容>`);
      }
    }
  } finally {
    process.off('SIGINT', onInt);
  }
}

export async function computerCommand(args: string[], opts: ComputerOptions, extra: { serverUrl?: () => Promise<string | undefined>; serverHeaders?: (server?: string) => Record<string, string> } = {}): Promise<void> {
  const [action, ...rest] = args;
  // 经本机 PA 服务转交；web.localAdmin 关掉时带上服务写在 server.json 里的令牌。
  const viaLocal = async (path: string, body: unknown) => {
    const server = await extra.serverUrl?.();
    return viaServer(server, path, body, extra.serverHeaders?.(server));
  };
  const out = (line: string) => console.log(line);
  if (!action || action === 'help') return void out(COMPUTER_HELP);
  const computer = new Computer(opts, (m) => console.error(m));
  try {
    const client = await computer.client();
    switch (action) {
      case 'status': {
        const h = await client.health();
        out(`${opts.name}：在线（已运行 ${Math.round(h.uptimeSec / 60)} 分钟）`);
        out(`  控制权：${h.control.mode === 'agent' ? '云端接管（Agent）' : '手动接管（我）'}${h.control.switching ? '，切换中' : ''}${h.control.lastError ? `｜上次切换失败：${h.control.lastError}` : ''}`);
        out(`  当前任务：${h.activeRun ? `${h.activeRun.id} ${STATUS[h.activeRun.status]}｜${h.activeRun.goal.slice(0, 50)}` : '无'}${h.queued ? `｜排队 ${h.queued} 个` : ''}`);
        out(`  浏览器：${h.browser.ok ? '正常' : `异常（${h.browser.error}）`}｜桌面助手：${h.desk.ok ? '正常' : '异常'}`);
        out(`  模型：${h.model.name}${h.model.vision ? '（看截图）' : ''}${h.model.ready ? '' : `｜未就绪：${h.model.error}`}`);
        if (h.memory) out(`  内存：可用 ${h.memory.availableMb}M / 共 ${h.memory.totalMb}M`);
        out('  实时画面：pa computer open');
        break;
      }
      case 'run': {
        const maxSteps = take(rest, '--max-steps');
        const timeoutSec = take(rest, '--timeout');
        const scriptFile = take(rest, '--script');
        const detach = has(rest, '--detach');
        const goal = rest.join(' ').trim();
        if (!goal) throw new Error('请给出任务目标：pa computer run "<目标>"');
        const script = scriptFile ? (JSON.parse(readFileSync(scriptFile, 'utf8')) as ScriptStep[]) : undefined;
        if (!script) {
          const h = await client.health();
          if (!h.model.ready) throw new Error(h.model.error ?? '云电脑上的模型还没有就绪');
        }
        const { run } = await client.submit({ goal, maxSteps: maxSteps ? Number(maxSteps) : opts.maxSteps, timeoutSec: timeoutSec ? Number(timeoutSec) : opts.timeoutSec, script });
        out(`已提交到${opts.name}：${run.id}`);
        if (detach) break;
        const done = await follow(computer, run.id, out);
        if (done) {
          out(`\n${formatRun(done)}`);
          if (done.status !== 'done' || done.success === false) process.exitCode = 1;
        }
        break;
      }
      case 'follow': {
        if (!rest[0]) throw new Error('用法：pa computer follow <任务ID>');
        const done = await follow(computer, rest[0], out);
        if (done) out(`\n${formatRun(done)}`);
        break;
      }
      case 'runs':
        for (const r of await client.runs(15)) out(`${r.id}  ${clock(r.createdAt)}  ${(STATUS[r.status] ?? r.status).padEnd(8)} ${String(r.steps).padStart(2)} 步  ${r.goal.replace(/\s+/g, ' ').slice(0, 60)}`);
        break;
      case 'show': {
        if (!rest[0]) throw new Error('用法：pa computer show <任务ID>');
        const page = await client.events(rest[0]);
        for (const e of page.events) out(formatEvent(e, true));
        out(`\n${formatRun(page.run)}`);
        break;
      }
      case 'answer': {
        const [id, ...words] = rest;
        if (!id || !words.length) throw new Error('用法：pa computer answer <任务ID> <内容>');
        // PA 常驻服务在运行时经它转交：这个云端任务如果是本机任务提交的，直接答云端会让本机任务一直停在「等你回答」。
        const current=await client.run(id);
        if(current.status!=='waiting_user'||!current.question)throw new Error('该任务当前没有待答问题。');
        if ((await viaLocal(`runs/${id}/answer`, { text: words.join(' '),question:current.question,steps:current.steps })) === undefined) await client.answer(id, words.join(' '));
        out('已回答，Agent 继续。');
        break;
      }
      case 'stop': {
        const id = rest[0] ?? (await client.health()).activeRun?.id;
        if (!id) return void out('现在没有正在执行的任务。');
        const r = ((await viaLocal(`runs/${id}/stop`, {})) as { run: Run; confirmed: boolean } | undefined) ?? (await client.stop(id));
        out(r.confirmed ? r.run.status==='stopped' ? `${id} 已停止（云端已确认）。` : `${id} 已结束，云端状态为${STATUS[r.run.status]??r.run.status}。` : `${id} 已请求停止，云端还没有确认停下，当前状态：${STATUS[r.run.status] ?? r.run.status}。`);
        break;
      }
      case 'takeover':
      case 'handback': {
        const c = await client.setControl(action === 'takeover' ? 'human' : 'agent');
        out(c.mode === 'human' ? '现在由你手动接管，Agent 已暂停。用 pa computer open 打开画面操作，做完后运行 pa computer handback 交还。' : '已交还，现在由 Agent 接管；观看画面时不能操作。');
        break;
      }
      case 'open': {
        const mode = (await client.control()).mode;
        const server = await extra.serverUrl?.();
        const workbench = server ? `${server}/computer` : undefined;
        const url = workbench ?? (await computer.viewerUrl(mode === 'agent'));
        // 直连地址里带着 VNC 密码，不打印到终端。
        out(`云桌面：${workbench ?? '已在浏览器里打开'}\n当前${mode === 'agent' ? '由 Agent 接管，你只能观看；要操作先运行 pa computer takeover' : '由你手动接管'}。`);
        if (process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore' }).on('error', () => {});
        out('画面经 SSH 隧道传输，保持这个命令运行；按 Ctrl-C 结束。');
        await new Promise<void>((done) => process.once('SIGINT', done));
        break;
      }
      default:
        process.exitCode = 2;
        out(COMPUTER_HELP);
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode ||= 1;
  } finally {
    computer.close();
  }
}
