// 内置小型执行器（千问）：没有任何 harness 命令时，也能在指定目录完成一个真实的小任务。
// 一个简单的观察-行动循环：模型每步输出一条 JSON 指令（shell / read / write / done），最多 maxSteps 步。
// 只能操作任务指定的工作目录；shell 命令有超时；写文件前确认路径在工作目录内。
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import type { ChatMessage, HarnessRunner, HarnessRunRequest, HarnessRunResult, ModelProvider, Plugin } from '../../core/plugin.ts';

const SYSTEM = `你是在用户本机某个目录下工作的编码助手。每一步只输出一个 JSON 对象，不要输出其他文字：
{"action":"shell","command":"<在工作目录执行的 shell 命令>","why":"<一句话>"}
{"action":"read","path":"<相对工作目录的文件路径>"}
{"action":"write","path":"<相对路径>","content":"<完整文件内容>"}
{"action":"done","summary":"<给用户看的结果说明，说明改了什么、怎么验证的>"}
规则：先观察（ls、cat、git status）再修改；改动尽量小；不要执行删除大量文件、网络下载、安装全局软件等高风险命令；
任务完成或无法完成时输出 done 并如实说明。`;

export interface QwenRunnerOptions {
  model: string;
  maxSteps?: number;
  shellTimeoutMs?: number;
}

export class QwenRunner implements HarnessRunner {
  name = 'qwen';
  private provider: ModelProvider;
  private opts: QwenRunnerOptions;
  constructor(provider: ModelProvider, opts: QwenRunnerOptions) {
    this.provider = provider;
    this.opts = opts;
  }

  setModel(model: string): void {
    this.opts.model = model;
  }

  async run(req: HarnessRunRequest): Promise<HarnessRunResult> {
    const cwd = resolve(req.cwd);
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `工作目录：${cwd}\n任务：${req.prompt}` },
    ];
    const log: string[] = [];
    const inside = (p: string) => {
      const abs = isAbsolute(p) ? p : resolve(cwd, p);
      const rel = relative(cwd, abs);
      return rel.startsWith('..') || isAbsolute(rel) ? undefined : abs;
    };
    for (let step = 0; step < (this.opts.maxSteps ?? 15); step++) {
      let raw: string;
      try {
        raw = await this.provider.chat(this.opts.model, messages, { json: true });
      } catch (err) {
        return { ok: false, output: log.join('\n'), error: `模型调用失败：${(err as Error).message}` };
      }
      let cmd: any;
      try {
        cmd = JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] ?? raw);
      } catch {
        messages.push({ role: 'assistant', content: raw }, { role: 'user', content: '输出不是合法 JSON，请只输出一个 JSON 对象。' });
        continue;
      }
      messages.push({ role: 'assistant', content: JSON.stringify(cmd) });
      let observation: string;
      switch (cmd.action) {
        case 'done':
          log.push(`完成：${cmd.summary ?? ''}`);
          return { ok: true, output: `${cmd.summary ?? '已完成'}\n\n执行记录：\n${log.join('\n')}` };
        case 'shell': {
          const c = String(cmd.command ?? '');
          if (/\brm\s+-rf\s+[/~]|\bsudo\b|\bmkfs\b|\bdd\s+if=/.test(c)) {
            observation = '拒绝执行：命令被判定为高风险。';
            break;
          }
          const r = spawnSync('/bin/sh', ['-c', c], { cwd, encoding: 'utf8', timeout: this.opts.shellTimeoutMs ?? 60_000, maxBuffer: 2_000_000 });
          observation = `退出码 ${r.status ?? 'timeout'}\n${(r.stdout ?? '').slice(-4000)}${r.stderr ? `\n[stderr]\n${r.stderr.slice(-2000)}` : ''}`;
          log.push(`$ ${c}\n${observation.slice(0, 400)}`);
          break;
        }
        case 'read': {
          const abs = inside(String(cmd.path ?? ''));
          if (!abs) {
            observation = '拒绝：路径不在工作目录内。';
            break;
          }
          try {
            observation = readFileSync(abs, 'utf8').slice(0, 20_000);
          } catch (e) {
            observation = `读取失败：${(e as Error).message}`;
          }
          log.push(`读取 ${cmd.path}`);
          break;
        }
        case 'write': {
          const abs = inside(String(cmd.path ?? ''));
          if (!abs) {
            observation = '拒绝：路径不在工作目录内。';
            break;
          }
          try {
            mkdirSync(dirname(abs), { recursive: true });
            writeFileSync(abs, String(cmd.content ?? ''));
            observation = `已写入 ${cmd.path}（${String(cmd.content ?? '').length} 字符）`;
          } catch (e) {
            observation = `写入失败：${(e as Error).message}`;
          }
          log.push(observation);
          break;
        }
        default:
          observation = '未知 action，只能用 shell / read / write / done。';
      }
      messages.push({ role: 'user', content: `观察结果：\n${observation}` });
    }
    return { ok: false, output: log.join('\n'), error: `超过最大步数 ${this.opts.maxSteps ?? 15} 仍未完成` };
  }
}

export function qwenRunnerPlugin(opts: { provider: string; model: string }): Plugin {
  return {
    name: 'runner-qwen',
    apply(ctx) {
      const p = ctx.models.get(opts.provider);
      if (!p) return; // 没有模型密钥时不注册
      ctx.runners.set('qwen', new QwenRunner(p, { model: opts.model }));
    },
  };
}
