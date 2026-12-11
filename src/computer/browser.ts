// 用 CDP 操作一个真实的 Chrome：读页面（元素编号 + 文字）、点击、输入、按键、滚动、标签页、截图。
// 鼠标键盘走 Input 域，页面收到的是和真人操作一样的可信事件。
import { BLOCKED_NAVIGATION_PREFIX, neutralize } from './neutralize.ts';
import { CdpConnection, CdpError, browserWsUrl } from './cdp.ts';
import { FOCUS_JS, JS_CLICK, LOCATE_JS, MARK_JS, SELECT_JS, SNAPSHOT_JS, UNMARK_JS } from './page-scripts.ts';
import type { BrowserLike, PageSnapshot, ScrollDirection, TabInfo } from './types.ts';

/** 给模型看的操作错误：原因和下一步怎么做。 */
export class BrowserActionError extends Error {}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const KEYS: Record<string, KeyDef> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
};
const MODIFIERS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
// 经 CDP 发出的组合键不会自动触发浏览器的编辑命令，需要显式带上。
const EDIT_COMMANDS: Record<string, string> = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

/** 解析 "Enter"、"Control+A"、"Shift+Tab" 这类按键写法。 */
export function parseKey(spec: string): { def: KeyDef; modifiers: number; commands?: string[] } {
  const parts = spec.trim().split('+').map((p) => p.trim()).filter(Boolean);
  const name = parts.pop();
  if (!name) throw new BrowserActionError('没有给出按键');
  let modifiers = 0;
  for (const m of parts) {
    const bit = MODIFIERS[m.toLowerCase()];
    if (!bit) throw new BrowserActionError(`不认识的修饰键：${m}`);
    modifiers |= bit;
  }
  let def = KEYS[name.toLowerCase()];
  if (!def) {
    if ([...name].length !== 1) throw new BrowserActionError(`不认识的按键：${name}。可用：Enter、Tab、Escape、Backspace、Delete、Space、方向键、PageUp、PageDown、Home、End，或单个字符，可加 Control/Shift/Alt/Meta 前缀。`);
    const upper = name.toUpperCase();
    const letter = /^[a-z]$/i.test(name);
    def = {
      key: name,
      code: letter ? `Key${upper}` : /^\d$/.test(name) ? `Digit${name}` : '',
      keyCode: letter || /^\d$/.test(name) ? upper.charCodeAt(0) : 0,
      text: modifiers & ~MODIFIERS.shift ? undefined : name,
    };
  }
  const command = modifiers & (MODIFIERS.control | MODIFIERS.meta) ? EDIT_COMMANDS[name.toLowerCase()] : undefined;
  return { def, modifiers, commands: command ? [command] : undefined };
}

/** 只允许打开网页地址；没有协议时补 https。 */
export function normalizeUrl(raw: string): string {
  const text = raw.trim();
  if (!text) throw new BrowserActionError('没有给出网址');
  if (text === 'about:blank') return text;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/:]+:\d+(\/|$)/.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new BrowserActionError(`网址格式不对：${neutralize(text)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BrowserActionError(`只能打开 http 或 https 网址，不能打开 ${neutralize(url.protocol)}`);
  return url.href;
}

function isBlockedIpv4(parts: number[]): boolean {
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254)
  );
}

/** 仅按规范化主机名字面拦截本机回环、私网、tailnet（100.64.0.0/10）与链路本地/云元数据地址。 */
export function assertPublicBrowserUrl(raw: string, opts: { allowPrivateHosts?: string[] } = {}): string {
  const url = normalizeUrl(raw);
  if (url === 'about:blank') return url;
  const host = new URL(url).hostname.toLowerCase();
  const bare = host.replace(/^\[|\]$/g, '');
  let blocked =
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare === 'localhost.' ||
    bare.endsWith('.localhost.');

  if (/^\d+\.\d+\.\d+\.\d+$/.test(bare)) {
    blocked ||= isBlockedIpv4(bare.split('.').map(Number));
  } else if (bare.includes(':')) {
    const halves = bare.split('::');
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const fillCount = halves.length === 2 ? 8 - left.length - right.length : 0;
    if (halves.length > 2 || fillCount < 0) {
      blocked = true;
    } else {
      const words = [...left, ...Array(fillCount).fill('0'), ...right].map((x) => parseInt(x, 16));
      if (words.length !== 8 || words.some((w) => Number.isNaN(w) || w < 0 || w > 0xffff)) {
        blocked = true;
      } else {
        const first = words[0];
        blocked ||= words.slice(0, 7).every((n) => n === 0) && (words[7] === 0 || words[7] === 1);
        blocked ||= (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
        if (words.slice(0, 5).every((n) => n === 0) && (words[5] === 0xffff || (words[5] === 0 && (words[6] !== 0 || words[7] > 1)))) {
          blocked ||= isBlockedIpv4([words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff]);
        }
      }
    }
  }

  const allowed = opts.allowPrivateHosts?.some((h) => {
    const clean = h.trim().toLowerCase().replace(/^\[|\]$/g, '');
    return clean === bare || clean === host;
  });
  if (blocked && !allowed) {
    throw new BrowserActionError(`${BLOCKED_NAVIGATION_PREFIX}${neutralize(url)}`);
  }
  return url;
}

interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
  openerId?: string;
}

export interface CdpBrowserOptions {
  /** 浏览器下载文件的保存目录；不设置则不改浏览器的下载行为 */
  downloadDir?: string;
  /** 显式放行的本地/私网主机名（仅供受控本机测试启用） */
  allowPrivateHosts?: string[];
  /** 现在是不是轮到 Agent 操作。用户手动接管期间返回 false，这时页面弹窗留给用户自己处理 */
  canAct?: () => boolean;
}

const MAX_NOTICES = 20;

interface Dialog {
  type: string;
  message: string;
}

export class CdpBrowser implements BrowserLike {
  private cdp: CdpConnection;
  private opts: CdpBrowserOptions;
  private order: string[] = [];
  private sessions = new Map<string, string>();
  private current?: string;
  private notices: string[] = [];
  private opened: TargetInfo[] = [];
  private downloads = new Map<string, string>();
  /** 还开着、没有处理的页面弹窗（按会话） */
  private dialogs = new Map<string, Dialog>();

  private constructor(cdp: CdpConnection, opts: CdpBrowserOptions) {
    this.cdp = cdp;
    this.opts = opts;
  }

  static async connect(debugUrl: string, opts: CdpBrowserOptions = {}): Promise<CdpBrowser> {
    const cdp = await CdpConnection.connect(await browserWsUrl(debugUrl));
    const browser = new CdpBrowser(cdp, opts);
    await browser.init();
    return browser;
  }

  get connected(): boolean {
    return !this.cdp.closed;
  }

  get allowPrivateHosts(): string[] | undefined {
    return this.opts.allowPrivateHosts;
  }

  private async init(): Promise<void> {
    this.cdp.on('Target.targetCreated', ({ targetInfo }: { targetInfo: TargetInfo }) => {
      if (!isPage(targetInfo)) return;
      if (!this.order.includes(targetInfo.targetId)) this.order.push(targetInfo.targetId);
      if (targetInfo.openerId) this.opened.push(targetInfo);
    });
    this.cdp.on('Target.targetDestroyed', ({ targetId }: { targetId: string }) => {
      this.order = this.order.filter((id) => id !== targetId);
      this.sessions.delete(targetId);
      if (this.current === targetId) this.current = undefined;
    });
    this.cdp.on('Target.detachedFromTarget', ({ targetId }: { targetId?: string }) => {
      if (targetId) this.sessions.delete(targetId);
    });
    // 弹窗会卡住页面。轮到 Agent 时自动处理并把内容告诉模型；用户接管期间留给用户自己点。
    this.cdp.on('Page.javascriptDialogOpening', (p: Dialog, sessionId) => {
      if (!sessionId) return;
      this.dialogs.set(sessionId, { type: p.type, message: p.message });
      if (this.opts.canAct?.() ?? true) this.dismissDialog(sessionId);
    });
    this.cdp.on('Page.javascriptDialogClosed', (_p: unknown, sessionId) => void (sessionId && this.dialogs.delete(sessionId)));
    this.cdp.on('Browser.downloadWillBegin', (p: { guid: string; suggestedFilename: string }) => void this.downloads.set(p.guid, p.suggestedFilename));
    this.cdp.on('Browser.downloadProgress', (p: { guid: string; state: string }) => {
      const name = this.downloads.get(p.guid);
      if (!name || p.state === 'inProgress') return;
      this.downloads.delete(p.guid);
      this.notice(p.state === 'completed' ? `文件已下载：${this.opts.downloadDir ?? '下载目录'}/${name}` : `下载没有完成：${name}`);
    });
    await this.cdp.send('Target.setDiscoverTargets', { discover: true });
    if (this.opts.downloadDir) {
      await this.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: this.opts.downloadDir, eventsEnabled: true }).catch(() => {});
    }
    await this.page();
  }

  private notice(text: string): void {
    this.notices.push(text);
    if (this.notices.length > MAX_NOTICES) this.notices.splice(0, this.notices.length - MAX_NOTICES);
  }

  clearNotices(): void {
    this.notices = [];
  }

  /**
   * 处理一个页面弹窗。提示框点确定；确认框和输入框一律取消——点「确定」可能就是确认删除或付款，
   * 那种动作应该先问用户；离开页面的确认照常放行。
   */
  private dismissDialog(sessionId: string): void {
    const d = this.dialogs.get(sessionId);
    if (!d) return;
    this.dialogs.delete(sessionId);
    const accept = d.type === 'alert' || d.type === 'beforeunload';
    const kind = d.type === 'confirm' ? '确认框' : d.type === 'prompt' ? '输入框' : d.type === 'beforeunload' ? '离开页面的确认' : '提示框';
    this.notice(`页面弹出了${kind}「${d.message.slice(0, 200)}」，已自动${accept ? '确认' : '取消（需要点确定时先问用户）'}。`);
    void this.cdp.send('Page.handleJavaScriptDialog', { accept }, sessionId).catch(() => {});
  }

  private async targets(): Promise<TargetInfo[]> {
    const { targetInfos } = await this.cdp.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
    const pages = targetInfos.filter(isPage);
    const alive = new Set(pages.map((t) => t.targetId));
    this.order = this.order.filter((id) => alive.has(id));
    for (const t of pages) if (!this.order.includes(t.targetId)) this.order.push(t.targetId);
    return this.order.map((id) => pages.find((t) => t.targetId === id)!);
  }

  /** 当前标签页的会话；标签页不在了就换到最后一个，一个都没有就新开。 */
  private async page(): Promise<string> {
    const pages = await this.targets();
    if (!this.current || !pages.some((t) => t.targetId === this.current)) {
      this.current = pages.at(-1)?.targetId ?? (await this.cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId;
      if (!this.order.includes(this.current)) this.order.push(this.current);
    }
    return this.attach(this.current);
  }

  private async attach(targetId: string): Promise<string> {
    let sessionId = this.sessions.get(targetId);
    if (sessionId) return sessionId;
    ({ sessionId } = await this.cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true }));
    this.sessions.set(targetId, sessionId);
    await this.cdp.send('Page.enable', {}, sessionId);
    await this.cdp.send('Runtime.enable', {}, sessionId);
    return sessionId;
  }

  private async evaluate<T>(fn: string, args: unknown[] = [], sessionId?: string): Promise<T> {
    const session = sessionId ?? (await this.page());
    const expression = `(${fn})(${args.map((a) => JSON.stringify(a)).join(',')})`;
    const r = await this.cdp.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: true },
      session,
    );
    if (r.exceptionDetails) throw new CdpError(`页面脚本出错：${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }

  /** 动作之后等页面稳定：跟进新开的标签页，等待加载完成。 */
  private async settle(maxMs = 10_000): Promise<void> {
    await sleep(350);
    const opener = this.current;
    const popup = this.opened.filter((t) => t.openerId === opener).at(-1);
    this.opened = [];
    if (popup && this.order.includes(popup.targetId)) {
      this.current = popup.targetId;
      await this.cdp.send('Target.activateTarget', { targetId: popup.targetId }).catch(() => {});
      this.notice('这次操作打开了一个新标签页，已切换过去。');
    }
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      try {
        if ((await this.evaluate<string>('() => document.readyState')) === 'complete') break;
      } catch {
        /* 跳转途中执行上下文会被销毁，稍后重试 */
      }
      await sleep(250);
    }
    await sleep(250);
  }

  async snapshot(opts: { textOffset?: number; maxText?: number } = {}): Promise<PageSnapshot> {
    // 用户接管期间留下的弹窗还开着的话，页面是卡住的，先处理掉才读得了。
    for (const sessionId of [...this.dialogs.keys()]) this.dismissDialog(sessionId);
    let snap: Omit<PageSnapshot, 'tabs' | 'notices'> | undefined;
    for (let attempt = 0; attempt < 3 && !snap; attempt++) {
      try {
        snap = await this.evaluate(SNAPSHOT_JS, [{ textOffset: opts.textOffset ?? 0, maxText: opts.maxText ?? 6000 }]);
      } catch (error) {
        if (attempt === 2) throw error;
        await sleep(500);
      }
    }
    const tabs = await this.tabs();
    const notices = this.notices;
    this.notices = [];
    return { ...snap!, tabs, notices };
  }

  async tabs(): Promise<TabInfo[]> {
    const pages = await this.targets();
    return pages.map((t, index) => ({ index, id: t.targetId, url: t.url, title: t.title, active: t.targetId === this.current }));
  }

  async screenshot(opts: { marks?: boolean } = {}): Promise<Buffer> {
    const session = await this.page();
    await this.cdp.send('Page.bringToFront', {}, session).catch(() => {});
    if (opts.marks) await this.evaluate(MARK_JS, [], session).catch(() => {});
    try {
      const { data } = await this.cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 55 }, session);
      return Buffer.from(data, 'base64');
    } finally {
      if (opts.marks) await this.evaluate(UNMARK_JS, [], session).catch(() => {});
    }
  }

  async navigate(raw: string): Promise<void> {
    const url = assertPublicBrowserUrl(raw, { allowPrivateHosts: this.opts.allowPrivateHosts });
    const session = await this.page();
    const r = await this.cdp.send<{ errorText?: string }>('Page.navigate', { url }, session);
    // 下载链接会报 ERR_ABORTED，这不算打开失败。
    if (r.errorText && r.errorText !== 'net::ERR_ABORTED') throw new BrowserActionError(`打不开 ${neutralize(url)}：${neutralize(r.errorText)}`);
    await this.settle(15_000);
  }

  async back(): Promise<void> {
    const session = await this.page();
    const h = await this.cdp.send<{ currentIndex: number; entries: { id: number }[] }>('Page.getNavigationHistory', {}, session);
    if (h.currentIndex <= 0) throw new BrowserActionError('这个标签页没有上一页了');
    await this.cdp.send('Page.navigateToHistoryEntry', { entryId: h.entries[h.currentIndex - 1].id }, session);
    await this.settle();
  }

  private async mouseClick(x: number, y: number): Promise<void> {
    const session = await this.page();
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, session);
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, session);
    await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, session);
  }

  private stale(error: string | undefined, index: number): void {
    if (error === 'missing') throw new BrowserActionError(`没有编号为 ${index} 的元素。请先用 browser_view 重新读取页面。`);
    if (error === 'stale') throw new BrowserActionError(`编号 ${index} 的元素已经不在页面上了（页面发生了变化）。请按最新的页面内容重新选择。`);
  }

  async click(index: number): Promise<void> {
    const loc = await this.evaluate<{ error?: string; x: number; y: number; hit: boolean; tag: string; disabled: boolean }>(LOCATE_JS, [index]);
    this.stale(loc.error, index);
    if (loc.tag === 'select') throw new BrowserActionError('这是下拉框，请用 browser_select_option 选择其中一项。');
    if (loc.disabled) throw new BrowserActionError(`编号 ${index} 的元素当前不可用（disabled）。`);
    this.opened = [];
    if (loc.hit) await this.mouseClick(loc.x, loc.y);
    else if (!(await this.evaluate<boolean>(JS_CLICK, [index]))) this.stale('stale', index);
    await this.settle();
  }

  async clickAt(x: number, y: number): Promise<void> {
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) throw new BrowserActionError('坐标无效');
    this.opened = [];
    await this.mouseClick(x, y);
    await this.settle();
  }

  async input(index: number, text: string, opts: { enter?: boolean } = {}): Promise<void> {
    const session = await this.page();
    const f = await this.evaluate<{ error?: string; tag?: string; focused?: boolean; empty?: boolean }>(FOCUS_JS, [index], session);
    this.stale(f.error, index);
    if (f.error === 'not_editable') throw new BrowserActionError(`编号 ${index} 是 ${f.tag}，不是可输入的文本框。`);
    if (f.error === 'readonly') throw new BrowserActionError(`编号 ${index} 的输入框是只读或禁用的。`);
    if (!f.focused) {
      // 自定义组件要真的点一下才会聚焦。
      const loc = await this.evaluate<{ x: number; y: number }>(LOCATE_JS, [index], session);
      await this.mouseClick(loc.x, loc.y);
      await sleep(150);
      await this.evaluate(FOCUS_JS, [index], session);
    }
    if (text) await this.cdp.send('Input.insertText', { text }, session);
    else if (!f.empty) await this.key('Backspace', session);
    if (opts.enter) {
      this.opened = [];
      await this.key('Enter', session);
      await this.settle();
    } else await sleep(200);
  }

  private async key(spec: string, session: string): Promise<void> {
    const { def, modifiers, commands } = parseKey(spec);
    const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode, modifiers };
    await this.cdp.send('Input.dispatchKeyEvent', { ...base, type: def.text ? 'keyDown' : 'rawKeyDown', ...(def.text ? { text: def.text } : {}), ...(commands ? { commands } : {}) }, session);
    await this.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' }, session);
  }

  async pressKey(spec: string): Promise<void> {
    this.opened = [];
    await this.key(spec, await this.page());
    await this.settle(6_000);
  }

  async scroll(direction: ScrollDirection, pages = 1): Promise<void> {
    const session = await this.page();
    if (direction === 'top' || direction === 'bottom') {
      await this.evaluate(`(bottom) => scrollTo(0, bottom ? Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0) : 0)`, [direction === 'bottom'], session);
    } else {
      const { w, h } = await this.evaluate<{ w: number; h: number }>('() => ({ w: innerWidth, h: innerHeight })', [], session);
      const amount = Math.round(h * 0.85 * Math.min(Math.max(pages, 0.2), 10));
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(w / 2), y: Math.round(h / 2), deltaX: 0, deltaY: direction === 'down' ? amount : -amount }, session);
    }
    await sleep(600);
  }

  async selectOption(index: number, option: string): Promise<void> {
    const r = await this.evaluate<{ error?: string; options?: string[] }>(SELECT_JS, [index, option]);
    this.stale(r.error, index);
    if (r.error === 'not_select') throw new BrowserActionError(`编号 ${index} 不是下拉框，请用 browser_click。`);
    if (r.error === 'no_option') throw new BrowserActionError(`下拉框里没有「${option}」。可选项：${(r.options ?? []).join('、')}`);
    await this.settle(4_000);
  }

  async newTab(url?: string): Promise<void> {
    const targetUrl = url ? assertPublicBrowserUrl(url, { allowPrivateHosts: this.opts.allowPrivateHosts }) : undefined;
    const { targetId } = await this.cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    if (!this.order.includes(targetId)) this.order.push(targetId);
    this.current = targetId;
    this.opened = [];
    if (targetUrl) await this.navigate(targetUrl);
  }

  private async tabAt(index: number): Promise<TargetInfo> {
    const pages = await this.targets();
    const target = pages[index];
    if (!target) throw new BrowserActionError(`没有编号为 ${index} 的标签页，当前共有 ${pages.length} 个。`);
    return target;
  }

  async switchTab(index: number): Promise<void> {
    const target = await this.tabAt(index);
    this.current = target.targetId;
    await this.cdp.send('Target.activateTarget', { targetId: target.targetId });
    await sleep(200);
  }

  async closeTab(index: number): Promise<void> {
    const target = await this.tabAt(index);
    await this.cdp.send('Target.closeTarget', { targetId: target.targetId });
    if (this.current === target.targetId) this.current = undefined;
    await sleep(200);
    const session = await this.page();
    await this.cdp.send('Page.bringToFront', {}, session).catch(() => {});
  }

  async trimTabs(keep: number): Promise<number> {
    const pages = await this.targets();
    const extra = pages.filter((t) => t.targetId !== this.current).slice(0, Math.max(0, pages.length - Math.max(1, keep)));
    for (const t of extra) await this.cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    if (extra.length) await sleep(200);
    return extra.length;
  }

  async adoptVisibleTab(): Promise<void> {
    for (const t of await this.targets()) {
      try {
        const session = await this.attach(t.targetId);
        if ((await this.evaluate<string>('() => document.visibilityState', [], session)) === 'visible') {
          this.current = t.targetId;
          return;
        }
      } catch {
        /* 崩溃或正在关闭的标签页，跳过 */
      }
    }
  }

  async close(): Promise<void> {
    this.cdp.close();
  }
}

function isPage(t: TargetInfo): boolean {
  return t.type === 'page' && !t.url.startsWith('devtools://') && !t.url.startsWith('chrome-extension://');
}
