// 云电脑测试用的假浏览器和假桌面：不启动 Chrome，按预设的页面表响应。
import type { BrowserLike, Desk, ElementInfo, ExecResult, PageSnapshot, ScrollDirection } from '../src/computer/types.ts';
import { BrowserActionError } from '../src/computer/browser.ts';

export interface FakePage {
  title: string;
  text?: string;
  elements?: (Partial<ElementInfo> & { goto?: string })[];
}

export class FakeBrowser implements BrowserLike {
  pages: Record<string, FakePage>;
  url = 'about:blank';
  calls: string[] = [];
  typed: Record<number, string> = {};
  screenshots = 0;
  adopted = 0;
  connected = true;
  /** 每个动作的人为延迟，用来测试接管要等动作结束 */
  delayMs = 0;

  constructor(pages: Record<string, FakePage>) {
    this.pages = { 'about:blank': { title: '' }, ...pages };
  }

  private get page(): FakePage {
    return this.pages[this.url] ?? { title: '打不开', text: '404' };
  }

  private async wait(): Promise<void> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
  }

  async snapshot(opts: { textOffset?: number } = {}): Promise<PageSnapshot> {
    this.calls.push('snapshot');
    const page = this.page;
    const text = page.text ?? '';
    const off = opts.textOffset ?? 0;
    return {
      url: this.url,
      title: page.title,
      elements: (page.elements ?? []).map((e, index) => ({ index, tag: 'a', text: '', inViewport: true, ...e })),
      moreElements: 0,
      text: text.slice(off, off + 6000),
      textOffset: off,
      textTotal: text.length,
      scroll: { y: 0, viewportHeight: 700, pageHeight: 700 },
      tabs: [{ index: 0, id: 't0', url: this.url, title: page.title, active: true }],
      notices: [],
    };
  }

  async screenshot(): Promise<Buffer> {
    this.screenshots++;
    return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  }

  async navigate(url: string): Promise<void> {
    await this.wait();
    this.calls.push(`navigate ${url}`);
    if (!this.pages[url]) throw new BrowserActionError(`打不开 ${url}：net::ERR_NAME_NOT_RESOLVED`);
    this.url = url;
  }

  async back(): Promise<void> {
    this.calls.push('back');
  }

  async click(index: number): Promise<void> {
    await this.wait();
    this.calls.push(`click ${index}`);
    const el = this.page.elements?.[index];
    if (!el) throw new BrowserActionError(`没有编号为 ${index} 的元素。请先用 browser_view 重新读取页面。`);
    if (el.goto) this.url = el.goto;
  }

  async clickAt(x: number, y: number): Promise<void> {
    this.calls.push(`clickAt ${x},${y}`);
  }

  async input(index: number, text: string, opts: { enter?: boolean } = {}): Promise<void> {
    await this.wait();
    this.calls.push(`input ${index} ${text}${opts.enter ? ' ⏎' : ''}`);
    const el = this.page.elements?.[index];
    if (!el) throw new BrowserActionError(`没有编号为 ${index} 的元素。请先用 browser_view 重新读取页面。`);
    this.typed[index] = text;
    if (opts.enter && el.goto) this.url = el.goto;
  }

  async pressKey(key: string): Promise<void> {
    this.calls.push(`key ${key}`);
  }

  async scroll(direction: ScrollDirection): Promise<void> {
    this.calls.push(`scroll ${direction}`);
  }

  async selectOption(index: number, option: string): Promise<void> {
    this.calls.push(`select ${index} ${option}`);
  }

  async newTab(url?: string): Promise<void> {
    this.calls.push(`newTab ${url ?? ''}`);
    if (url) this.url = url;
  }

  async switchTab(index: number): Promise<void> {
    this.calls.push(`switchTab ${index}`);
  }

  async closeTab(index: number): Promise<void> {
    this.calls.push(`closeTab ${index}`);
  }

  async adoptVisibleTab(): Promise<void> {
    this.adopted++;
  }

  async close(): Promise<void> {
    this.connected = false;
  }
}

export class FakeDesk implements Desk {
  commands: string[] = [];
  files: Record<string, string> = {};
  vncInput: boolean[] = [];
  failVncInput = false;

  exec: Desk['exec'] = async (command: string): Promise<ExecResult> => {
    this.commands.push(command);
    return { code: 0, stdout: `ran: ${command}`, stderr: '', timedOut: false };
  };

  async readFile(path: string) {
    if (!(path in this.files)) throw new Error(`ENOENT: ${path}`);
    return { path, content: this.files[path], size: this.files[path].length, truncated: false };
  }

  async writeFile(path: string, content: string, append = false) {
    this.files[path] = append ? (this.files[path] ?? '') + content : content;
    return { path, bytes: Buffer.byteLength(content) };
  }

  async setVncInput(enabled: boolean): Promise<void> {
    if (this.failVncInput) throw new Error('vncconfig: unable to open display');
    this.vncInput.push(enabled);
  }
}

export const SEARCH_PAGES: Record<string, FakePage> = {
  'https://search.example/': {
    title: '搜索',
    elements: [{ tag: 'input', type: 'search', placeholder: '输入关键词', goto: 'https://search.example/?q=x' }, { tag: 'button', text: '搜索一下' }],
  },
  'https://search.example/?q=x': {
    title: '搜索结果',
    text: '共 2 条结果。',
    elements: [{ text: '示例文档', href: 'https://docs.example/a', goto: 'https://docs.example/a' }, { text: '广告' }],
  },
  'https://docs.example/a': { title: '示例文档', text: '答案是 42。' },
};

export async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 5));
  }
}
