// 消息渠道插件：控制台（同时在 macOS 上发系统通知）、组合渠道（同一条消息发往多个渠道）。微信渠道见 weixin.ts。
// 本地网页界面通过 ControlService.onMessage 订阅。
import { spawn } from 'node:child_process';
import type { ChannelProvider, OutboundMessage, Plugin } from '../../core/plugin.ts';

export class ConsoleChannel implements ChannelProvider {
  name = 'console';
  sent: { ownerId: string; msg: OutboundMessage }[] = [];
  private print: boolean;
  private notify: boolean;
  constructor(print = true, notify = process.platform === 'darwin' && process.env.PA_NOTIFY !== '0') {
    this.print = print;
    this.notify = notify;
  }
  async send(ownerId: string, msg: OutboundMessage): Promise<void> {
    this.sent.push({ ownerId, msg });
    if (this.print) {
      const tag = { text: '消息', approval_card: '待审批', question: '待回复' }[msg.type];
      const ref = [msg.taskId && `任务 ${msg.taskId}`, msg.approvalId && `审批 ${msg.approvalId}`].filter(Boolean).join('，');
      console.log(`\n📨 [${tag}] ${msg.text}${ref ? `\n   （${ref}）` : ''}`);
    }
    if (this.notify && msg.type !== 'text') macNotify('Personal Agent', msg.text);
  }
}

function macNotify(title: string, text: string): void {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').slice(0, 200);
  try {
    spawn('osascript', ['-e', `display notification "${esc(text)}" with title "${esc(title)}"`], { stdio: 'ignore' }).on('error', () => {});
  } catch {
    /* 通知失败不影响主流程 */
  }
}

export function consoleChannelPlugin(channel = new ConsoleChannel()): Plugin {
  return { name: 'channel-console', apply: (ctx) => void ctx.channels.set('console', channel) };
}

/** 组合渠道：一条消息发往多个渠道；全部尝试后若有失败再抛出，控制服务会重试。 */
export class CompositeChannel implements ChannelProvider {
  name: string;
  readonly members: ChannelProvider[];
  constructor(members: ChannelProvider[]) {
    this.members = members;
    this.name = members.map((m) => m.name).join('+');
  }
  async send(ownerId: string, msg: OutboundMessage): Promise<{status:'accepted'|'deferred'}> {
    const errors: string[] = [];
    let deferred=false;
    for (const m of this.members) {
      try {
        const receipt=await m.send(ownerId, msg);
        if(receipt?.status==='deferred') deferred=true;
      } catch (err) {
        errors.push(`${m.name}：${(err as Error).message}`);
      }
    }
    if (errors.length) throw new Error(errors.join('；'));
    return {status:deferred?'deferred':'accepted'};
  }
}
