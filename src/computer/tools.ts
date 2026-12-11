// Agent 能用的工具：浏览器、shell、文件、向用户提问、结束任务。命名参照常见的云电脑 Agent（browser_* / shell_* / file_*）。
import { assertPublicBrowserUrl, BrowserActionError } from './browser.ts';
import { neutralize } from './neutralize.ts';
import { clip } from './desk.ts';
import type { ToolDef } from './model.ts';
import type { BrowserLike, Desk, ElementInfo, PageSnapshot, ScrollDirection } from './types.ts';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const index = { type: 'integer', description: '页面内容里元素前面方括号中的编号' };

export function toolDefs(opts: { vision: boolean }): ToolDef[] {
  return [
    { name: 'browser_navigate', description: '在当前标签页打开一个网址。', parameters: obj({ url: { type: 'string' } }, ['url']) },
    { name: 'browser_view', description: '重新读取当前页面。页面文字很长时用 offset 接着往后读。', parameters: obj({ offset: { type: 'integer', description: '从第几个字开始读页面文字，默认 0' } }) },
    { name: 'browser_click', description: '点击一个元素。', parameters: obj({ index }, ['index']) },
    { name: 'browser_input', description: '在输入框里填写文字，会替换原有内容。press_enter 为 true 时填完按回车（搜索框常用）。', parameters: obj({ index, text: { type: 'string' }, press_enter: { type: 'boolean' } }, ['index', 'text']) },
    { name: 'browser_press_key', description: '按一个键，例如 Enter、Escape、Tab、PageDown、ArrowDown、Control+A。', parameters: obj({ key: { type: 'string' } }, ['key']) },
    { name: 'browser_scroll', description: '滚动页面。up/down 按屏滚动，top/bottom 到顶或到底。', parameters: obj({ direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] }, pages: { type: 'number', description: '滚动几屏，默认 1' } }, ['direction']) },
    { name: 'browser_select_option', description: '在下拉框里选一项。', parameters: obj({ index, option: { type: 'string', description: '选项的文字' } }, ['index', 'option']) },
    { name: 'browser_back', description: '回到上一页。', parameters: obj({}) },
    { name: 'browser_tab', description: '管理标签页：new 新开（可带 url），switch 切换，close 关闭。', parameters: obj({ action: { type: 'string', enum: ['new', 'switch', 'close'] }, index: { type: 'integer', description: '标签页编号（switch、close 时需要）' }, url: { type: 'string' } }, ['action']) },
    ...(opts.vision ? [{ name: 'browser_click_at', description: '按截图上的像素坐标点击。只在目标没有编号（画布、图片验证之外的自绘控件）时使用。', parameters: obj({ x: { type: 'number' }, y: { type: 'number' } }, ['x', 'y']) }] : []),
    { name: 'shell_exec', description: '在云电脑的终端里执行一条命令（bash，普通用户，工作目录 ~/work）。', parameters: obj({ command: { type: 'string' }, timeout_sec: { type: 'integer', description: '默认 60，最长 600' } }, ['command']) },
    { name: 'file_read', description: '读取云电脑上的文本文件。相对路径以 ~/work 为准。', parameters: obj({ path: { type: 'string' } }, ['path']) },
    { name: 'file_write', description: '写文本文件（覆盖；append 为 true 时追加）。', parameters: obj({ path: { type: 'string' }, content: { type: 'string' }, append: { type: 'boolean' } }, ['path', 'content']) },
    { name: 'ask_user', description: '向用户提问并等待回答。遇到登录、验证码、需要用户本人确认的提交/付款/发送，或目标不清楚时使用。需要用户亲自在桌面上操作时把 takeover 设为 true。', parameters: obj({ question: { type: 'string' }, takeover: { type: 'boolean' } }, ['question']) },
    { name: 'finish', description: '任务结束时调用，给出最终结论。', parameters: obj({ result: { type: 'string', description: '给用户的完整结论' }, sources: { type: 'array', items: { type: 'string' }, description: '结论依据的网页地址' }, success: { type: 'boolean', description: '目标是否达成' } }, ['result', 'success']) },
  ];
}

const KIND: Record<string, string> = { a: '链接', button: '按钮', textarea: '多行输入框', select: '下拉框', summary: '折叠项', label: '标签' };

function describeElement(e: ElementInfo): string {
  let kind = KIND[e.tag] ?? (e.role ? e.role : e.tag);
  if (e.tag === 'input') kind = e.type === 'checkbox' ? '复选框' : e.type === 'radio' ? '单选框' : ['submit', 'button', 'reset'].includes(e.type ?? '') ? '按钮' : `输入框(${e.type})`;
  const parts = [`[${e.index}] ${kind}`];
  if (e.text) parts.push(`"${e.text}"`);
  if (e.placeholder) parts.push(`提示="${e.placeholder}"`);
  if (e.value !== undefined && e.tag !== 'a') parts.push(`当前值="${e.value}"`);
  if (e.checked !== undefined) parts.push(e.checked ? '已选中' : '未选中');
  if (e.options?.length) parts.push(`选项=${e.options.join('|')}`);
  if (e.href) parts.push(`→ ${e.href}`);
  if (e.disabled) parts.push('（不可用）');
  if (!e.inViewport) parts.push('（屏幕外）');
  return parts.join(' ');
}

export { neutralize };

/**
 * 把页面观察结果写成给模型看的文字。凡是网页能控制的内容（标题、网址、弹窗文字、下载文件名、
 * 元素和正文）都放在 page 标签里面，提示词说明这里面只是资料；标签外面只有我们自己生成的说明。
 */
export function renderSnapshot(s: PageSnapshot): string {
  const screens = Math.max(1, Math.ceil(s.scroll.pageHeight / Math.max(1, s.scroll.viewportHeight)));
  const at = Math.min(screens, Math.floor(s.scroll.y / Math.max(1, s.scroll.viewportHeight)) + 1);
  const inside = [
    `页面标题：${s.title || '（无标题）'}`,
    `网址：${s.url}`,
    s.tabs.length > 1 ? `标签页：${s.tabs.map((t) => `[${t.index}]${t.active ? '（当前）' : ''}${(t.title || t.url).slice(0, 30)}`).join('  ')}` : '',
    ...s.notices.map((n) => `浏览器提示：${n}`),
    s.elements.length ? '可交互元素：' : '（没有找到可交互元素）',
    ...s.elements.map(describeElement),
    s.text ? `页面文字（第 ${s.textOffset}–${s.textOffset + s.text.length} 字，共 ${s.textTotal} 字）：` : '（页面没有文字）',
    s.text,
  ];
  const lines = [
    `滚动位置：第 ${at} / ${screens} 屏`,
    '<page>',
    neutralize(inside.filter(Boolean).join('\n')),
    '</page>',
    s.moreElements > 0 ? `另有 ${s.moreElements} 个元素没有列出，滚动后再读取。` : '',
    s.textOffset + s.text.length < s.textTotal ? `页面文字还没读完，可用 browser_view 的 offset=${s.textOffset + s.text.length} 继续。` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

export interface ToolContext {
  browser: BrowserLike;
  desk: Desk;
  vision: boolean;
  allowPrivateHosts?: string[];
  signal?: AbortSignal;
  /** 用户请求接管、而当前动作迟迟不结束时触发：终端命令据此提前结束 */
  interrupt?: AbortSignal;
}

export type ToolOutcome =
  | { kind: 'text'; text: string; ok: boolean }
  /** 浏览器动作：做完后需要重新观察页面 */
  | { kind: 'observe'; note: string; textOffset?: number }
  | { kind: 'ask'; question: string; takeover: boolean }
  | { kind: 'finish'; result: string; sources: string[]; success: boolean };

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new BrowserActionError(`缺少参数 ${name}`);
  return v;
};
const int = (v: unknown, name: string): number => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new BrowserActionError(`参数 ${name} 必须是非负整数`);
  return n;
};

/** 执行一次工具调用。操作类错误（元素过期、打不开）作为结果文字返回给模型，由它调整。 */
export async function executeTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const { browser, desk } = ctx;
  const urlPolicy = { allowPrivateHosts: ctx.allowPrivateHosts ?? browser.allowPrivateHosts };
  try {
    switch (name) {
      case 'browser_navigate':
        await browser.navigate(assertPublicBrowserUrl(str(args.url, 'url'), urlPolicy));
        return { kind: 'observe', note: '已打开。' };
      case 'browser_view':
        return { kind: 'observe', note: '', textOffset: args.offset === undefined ? 0 : int(args.offset, 'offset') };
      case 'browser_click':
        await browser.click(int(args.index, 'index'));
        return { kind: 'observe', note: '已点击。' };
      case 'browser_click_at':
        if (!ctx.vision) return { kind: 'text', ok: false, text: '当前没有开启截图，不能按坐标点击。' };
        await browser.clickAt(Number(args.x), Number(args.y));
        return { kind: 'observe', note: '已点击。' };
      case 'browser_input':
        await browser.input(int(args.index, 'index'), typeof args.text === 'string' ? args.text : '', { enter: args.press_enter === true });
        return { kind: 'observe', note: args.press_enter === true ? '已填写并按回车。' : '已填写。' };
      case 'browser_press_key':
        await browser.pressKey(str(args.key, 'key'));
        return { kind: 'observe', note: '已按键。' };
      case 'browser_scroll': {
        const direction = str(args.direction, 'direction') as ScrollDirection;
        if (!['up', 'down', 'top', 'bottom'].includes(direction)) throw new BrowserActionError('direction 只能是 up、down、top、bottom');
        await browser.scroll(direction, typeof args.pages === 'number' ? args.pages : 1);
        return { kind: 'observe', note: '已滚动。' };
      }
      case 'browser_select_option':
        await browser.selectOption(int(args.index, 'index'), str(args.option, 'option'));
        return { kind: 'observe', note: '已选择。' };
      case 'browser_back':
        await browser.back();
        return { kind: 'observe', note: '已返回上一页。' };
      case 'browser_tab': {
        const action = str(args.action, 'action');
        if (action === 'new') {
          const tabUrl = typeof args.url === 'string' && args.url.trim() ? assertPublicBrowserUrl(args.url, urlPolicy) : undefined;
          await browser.newTab(tabUrl);
        }
        else if (action === 'switch') await browser.switchTab(int(args.index, 'index'));
        else if (action === 'close') await browser.closeTab(int(args.index, 'index'));
        else throw new BrowserActionError('action 只能是 new、switch、close');
        return { kind: 'observe', note: action === 'new' ? '已新开标签页。' : action === 'switch' ? '已切换标签页。' : '已关闭标签页。' };
      }
      case 'shell_exec': {
        const seconds = Math.min(600, Math.max(1, typeof args.timeout_sec === 'number' ? args.timeout_sec : 60));
        const signals = [ctx.signal, ctx.interrupt].filter((s): s is AbortSignal => !!s);
        let r;
        try {
          r = await desk.exec(str(args.command, 'command'), { timeoutMs: seconds * 1000, signal: signals.length ? AbortSignal.any(signals) : undefined });
        } catch (error) {
          if (!ctx.interrupt?.aborted || ctx.signal?.aborted) throw error;
          r = undefined;
        }
        if (ctx.interrupt?.aborted && !ctx.signal?.aborted) {
          return { kind: 'text', ok: false, text: '命令被打断：用户接管了桌面。它可能只执行了一部分，需要的话先检查结果再决定是否重跑。' };
        }
        if (!r) throw new Error('命令没有返回结果');
        const out = [r.stdout.trim() && `输出：\n${clip(r.stdout.trim(), 5000)}`, r.stderr.trim() && `错误输出：\n${clip(r.stderr.trim(), 2000)}`].filter(Boolean).join('\n');
        const status = r.timedOut ? `命令超过 ${seconds} 秒，已终止。` : `退出码 ${r.code}。`;
        return { kind: 'text', ok: r.code === 0 && !r.timedOut, text: `${status}\n${out || '（没有输出）'}` };
      }
      case 'file_read': {
        const f = await desk.readFile(str(args.path, 'path'));
        return { kind: 'text', ok: true, text: `${f.path}（${f.size} 字节${f.truncated ? '，只显示开头部分' : ''}）：\n${clip(f.content, 8000)}` };
      }
      case 'file_write': {
        const f = await desk.writeFile(str(args.path, 'path'), typeof args.content === 'string' ? args.content : '', args.append === true);
        return { kind: 'text', ok: true, text: `已写入 ${f.path}（${f.bytes} 字节）。` };
      }
      case 'ask_user':
        return { kind: 'ask', question: str(args.question, 'question'), takeover: args.takeover === true };
      case 'finish':
        return {
          kind: 'finish',
          result: str(args.result, 'result'),
          sources: Array.isArray(args.sources) ? args.sources.filter((s): s is string => typeof s === 'string').slice(0, 20) : [],
          success: args.success !== false,
        };
      default:
        return { kind: 'text', ok: false, text: `没有 ${name} 这个工具。` };
    }
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
    const prefix = error instanceof BrowserActionError ? '' : '操作出错：';
    return { kind: 'text', ok: false, text: neutralize(`${prefix}${(error as Error).message}`) };
  }
}
