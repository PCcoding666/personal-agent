// 真实 Chrome（无头）上的集成测试：本机或 CI 上找得到 Chrome 才运行。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { BrowserActionError, CdpBrowser } from '../src/computer/browser.ts';
import { buildChromeArgs, findChrome, launchChrome, type LaunchedChrome } from '../src/computer/chrome.ts';
import { runAgent } from '../src/computer/agent.ts';
import { Control } from '../src/computer/control.ts';
import { ScriptedModel } from '../src/computer/model.ts';
import type { PageSnapshot } from '../src/computer/types.ts';
import { FakeDesk, until } from './computer-helpers.ts';

const skip = findChrome() ? false : '这台机器上没有 Chrome';

const INDEX = `<!doctype html><meta charset="utf-8"><title>测试首页</title>
<h1>云电脑测试页</h1>
<form action="/result"><input name="q" placeholder="表单搜索"><button type="submit">提交搜索</button></form>
<a href="/doc">打开文档</a>
<a href="/doc" target="_blank">新标签打开文档</a>
<a href="/download">下载报告</a>
<button onclick="out.textContent='点了按钮'">点我</button>
<button onclick="alert('你好，弹窗')">弹个窗</button>
<button onclick="out.textContent = confirm('确认删除这条记录？') ? '点了确定' : '点了取消'">删除记录</button>
<button onclick="setTimeout(() => { out.textContent = confirm('稍后弹出的确认') ? '点了确定' : '点了取消' }, 1500)">延迟确认</button>
<input type="password" value="secret-value" aria-label="密码">
<label><input type="checkbox" id="agree"> 同意条款</label>
<select id="city" aria-label="城市"><option>广州</option><option>深圳</option><option>杭州</option></select>
<div id="host"></div>
<div style="position:relative;width:200px"><button onclick="out.textContent='被遮住的也点到了'">被遮住的按钮</button><div style="position:absolute;inset:0"></div></div>
<p id="out"></p><p id="picked"></p>
<div style="height:2600px"></div>
<a href="/doc?from=bottom">页面底部的链接</a>
<script>
  city.onchange = () => picked.textContent = '选了' + city.value;
  host.attachShadow({ mode: 'open' }).innerHTML = '<button>影子按钮</button>';
  host.shadowRoot.querySelector('button').onclick = (e) => { if (e.isTrusted) out.textContent = '影子按钮收到真实点击'; };
</script>`;

let server: Server;
let base: string;
let chrome: LaunchedChrome;
let browser: CdpBrowser;
let downloads: string;
/** 模拟控制权：false 表示用户正在手动接管 */
let agentTurn = true;

before(async () => {
  if (skip) return;
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const html = (body: string) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    if (url.pathname === '/') return html(INDEX);
    if (url.pathname === '/result') return html(`<!doctype html><meta charset="utf-8"><title>结果</title><p>你搜索了：${url.searchParams.get('q')}</p><a href="/">回首页</a>`);
    if (url.pathname === '/doc') return html(`<!doctype html><meta charset="utf-8"><title>文档</title><p>答案是 42。</p><p>${'很长的正文。'.repeat(1500)}</p><p>文末标记</p>`);
    if (url.pathname === '/download') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="report.csv"' });
      return res.end('a,b\n1,2\n');
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  downloads = mkdtempSync(join(tmpdir(), 'pa-dl-'));
  chrome = await launchChrome();
  browser = await CdpBrowser.connect(chrome.debugUrl, { downloadDir: downloads, allowPrivateHosts: ['127.0.0.1'], canAct: () => agentTurn });
});

after(async () => {
  if (skip) return;
  await browser?.close();
  await chrome?.close();
  server?.closeAllConnections();
  server?.close();
  rmSync(downloads, { recursive: true, force: true });
});

const find = (s: PageSnapshot, text: string) => {
  const el = s.elements.find((e) => e.text.includes(text) || e.placeholder?.includes(text));
  assert.ok(el, `页面上应该有「${text}」，实际：${s.elements.map((e) => e.text || e.placeholder).join(' | ')}`);
  return el;
};

test('真实浏览器：读页面得到编号元素和文字，密码不外露', { skip }, async () => {
  await browser.navigate(`${base}/`);
  const s = await browser.snapshot();
  assert.equal(s.title, '测试首页');
  assert.match(s.text, /云电脑测试页/);
  assert.deepEqual(s.elements.map((e) => e.index), s.elements.map((_, i) => i));
  assert.equal(find(s, '表单搜索').type, 'text');
  assert.equal(find(s, '打开文档').href, `${base}/doc`);
  assert.equal(find(s, '密码').value, '(已填，内容不显示)');
  assert.ok(!JSON.stringify(s).includes('secret-value'));
  assert.deepEqual(find(s, '城市').options, ['广州', '深圳', '杭州']);
  assert.equal(find(s, '同意条款').type, 'checkbox', '复选框的文字取自包住它的 label');
  assert.equal(find(s, '页面底部的链接').inViewport, false);
  assert.equal(find(s, '影子按钮').tag, 'button');
  assert.ok(s.scroll.pageHeight > 2600);
});

test('真实浏览器：输入中文并回车提交表单，返回上一页', { skip }, async () => {
  await browser.navigate(`${base}/`);
  let s = await browser.snapshot();
  await browser.input(find(s, '表单搜索').index, '广州 天气', { enter: true });
  s = await browser.snapshot();
  assert.equal(s.title, '结果');
  assert.match(s.text, /你搜索了：广州 天气/);
  await browser.back();
  assert.equal((await browser.snapshot()).title, '测试首页');
  // 再输一次会替换原有内容，不是追加。
  s = await browser.snapshot();
  const box = find(s, '表单搜索').index;
  await browser.input(box, '第一次');
  await browser.input(box, '第二次');
  assert.equal(find(await browser.snapshot(), '表单搜索').value, '第二次');
});

test('真实浏览器：点击按钮、复选框、下拉框、影子 DOM 和被遮住的元素', { skip }, async () => {
  await browser.navigate(`${base}/`);
  let s = await browser.snapshot();
  await browser.click(find(s, '点我').index);
  assert.match((await browser.snapshot()).text, /点了按钮/);

  s = await browser.snapshot();
  await browser.click(find(s, '影子按钮').index);
  assert.match((await browser.snapshot()).text, /影子按钮收到真实点击/, '走的是真实鼠标事件');

  s = await browser.snapshot();
  await browser.click(find(s, '被遮住的按钮').index);
  assert.match((await browser.snapshot()).text, /被遮住的也点到了/, '坐标被遮挡时退回脚本点击');

  s = await browser.snapshot();
  const city = find(s, '城市').index;
  await assert.rejects(browser.click(city), /browser_select_option/);
  await browser.selectOption(city, '深圳');
  s = await browser.snapshot();
  assert.match(s.text, /选了深圳/);
  assert.equal(find(s, '城市').value, '深圳');
  await assert.rejects(browser.selectOption(city, '北京'), /没有「北京」。可选项：广州、深圳、杭州/);

  const checkbox = s.elements.find((e) => e.type === 'checkbox')!;
  assert.equal(checkbox.checked, false);
  await browser.click(checkbox.index);
  assert.equal((await browser.snapshot()).elements.find((e) => e.type === 'checkbox')!.checked, true);
});

test('真实浏览器：屏幕外的元素先滚进来再点；页面变了之后旧编号被拒绝', { skip }, async () => {
  await browser.navigate(`${base}/`);
  const s = await browser.snapshot();
  const far = find(s, '页面底部的链接');
  await browser.click(far.index);
  const doc = await browser.snapshot();
  assert.equal(doc.url, `${base}/doc?from=bottom`);
  await assert.rejects(browser.click(far.index), (e: Error) => e instanceof BrowserActionError && /没有编号为|已经不在页面上/.test(e.message));
  await assert.rejects(browser.input(0, 'x'), BrowserActionError);
});

test('真实浏览器：长页面分段读取，滚动改变位置，截图是 JPEG 且不留下编号标记', { skip }, async () => {
  await browser.navigate(`${base}/doc`);
  const first = await browser.snapshot({ maxText: 500 });
  assert.equal(first.text.length, 500);
  assert.ok(first.textTotal > 9000);
  const rest = await browser.snapshot({ textOffset: first.textTotal - 20 });
  assert.match(rest.text, /文末标记$/);
  await browser.scroll('down', 2);
  const scrolled = await browser.snapshot();
  assert.ok(scrolled.scroll.y > 800, `应该滚动了，实际 y=${scrolled.scroll.y}`);
  await browser.scroll('top');
  assert.equal((await browser.snapshot()).scroll.y, 0);
  await browser.scroll('bottom');
  assert.ok((await browser.snapshot()).scroll.y > 1000);

  await browser.navigate(`${base}/`);
  await browser.snapshot();
  const plain = await browser.screenshot();
  const marked = await browser.screenshot({ marks: true });
  for (const image of [plain, marked]) assert.deepEqual([...image.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.notEqual(Buffer.compare(plain, marked), 0, '带编号的截图和原图不同');
  assert.ok(!(await browser.snapshot()).text.includes('__pa_marks'));
  assert.equal((await browser.snapshot()).elements.length, (await browser.snapshot()).elements.length);
});

test('真实浏览器：新标签页自动跟进，可切换和关闭；交还时以可见标签页为准', { skip }, async () => {
  await browser.navigate(`${base}/`);
  const s = await browser.snapshot();
  await browser.click(find(s, '新标签打开文档').index);
  const opened = await browser.snapshot();
  assert.equal(opened.title, '文档');
  assert.ok(opened.notices.some((n) => n.includes('新标签页')));
  assert.equal(opened.tabs.length, 2);
  assert.deepEqual(opened.tabs.map((t) => t.active), [false, true]);

  await browser.switchTab(0);
  assert.equal((await browser.snapshot()).title, '测试首页');
  await assert.rejects(browser.switchTab(7), /没有编号为 7 的标签页，当前共有 2 个/);
  await browser.closeTab(1);
  const left = await browser.snapshot();
  assert.equal(left.tabs.length, 1);
  assert.equal(left.title, '测试首页');

  // 之前的任务留下很多标签页时，只保留最近的几个；当前标签页不关。
  await browser.newTab(`${base}/doc`);
  await browser.newTab(`${base}/result?q=a`);
  await browser.newTab(`${base}/result?q=b`);
  assert.equal((await browser.snapshot()).tabs.length, 4);
  assert.equal(await browser.trimTabs(2), 2);
  const kept = await browser.snapshot();
  assert.equal(kept.tabs.length, 2);
  assert.match(kept.text, /你搜索了：b/, '当前标签页还在');
  assert.equal(await browser.trimTabs(2), 0);
  await browser.switchTab(0);
  await browser.closeTab(1);
  await browser.navigate(`${base}/`);

  await browser.newTab(`${base}/doc`);
  assert.equal((await browser.snapshot()).title, '文档');
  await browser.switchTab(0);
  await browser.adoptVisibleTab();
  assert.equal((await browser.snapshot()).title, '测试首页', '当前可见的是切换过去的那个标签页');
  await browser.closeTab(1);
});

test('真实浏览器：弹窗自动确认并告知，下载完成后告知文件位置', { skip }, async () => {
  await browser.navigate(`${base}/`);
  let s = await browser.snapshot();
  await browser.click(find(s, '弹个窗').index);
  s = await browser.snapshot();
  assert.ok(s.notices.some((n) => n.includes('你好，弹窗') && n.includes('已自动确认')), s.notices.join('|'));

  await browser.click(find(s, '下载报告').index);
  await until(() => existsSync(join(downloads, 'report.csv')), 8000);
  assert.equal(readFileSync(join(downloads, 'report.csv'), 'utf8'), 'a,b\n1,2\n');
  let notices: string[] = [];
  for (let i = 0; i < 20 && !notices.some((n) => n.includes('report.csv')); i++) {
    notices = notices.concat((await browser.snapshot()).notices);
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(notices.some((n) => n.includes(`文件已下载：${downloads}/report.csv`)), notices.join('|'));
  assert.equal((await browser.snapshot()).title, '测试首页', '下载不离开当前页面');
});

test('真实浏览器：确认框默认取消；用户接管期间的弹窗留给用户，交还后才处理', { skip }, async () => {
  await browser.navigate(`${base}/`);
  let s = await browser.snapshot();
  await browser.click(find(s, '删除记录').index);
  s = await browser.snapshot();
  assert.match(s.text, /点了取消/, '不替用户点确定');
  assert.ok(s.notices.some((n) => n.includes('确认框「确认删除这条记录？」') && n.includes('已自动取消')), s.notices.join('|'));

  // 点完之后用户接管，1.5 秒后页面才弹确认框：接管期间不处理。
  await browser.click(find(s, '延迟确认').index);
  agentTurn = false;
  try {
    await new Promise((r) => setTimeout(r, 2200));
  } finally {
    agentTurn = true;
  }
  // 交还后读页面：先把还开着的弹窗处理掉（否则页面是卡住的），再读。
  s = await browser.snapshot();
  assert.ok(s.notices.some((n) => n.includes('稍后弹出的确认') && n.includes('已自动取消')), s.notices.join('|'));
  assert.match((await browser.snapshot()).text, /点了取消/);
  browser.clearNotices();
  assert.deepEqual((await browser.snapshot()).notices, []);
});

test('真实浏览器：打不开的地址给出原因；不允许的协议被拒绝', { skip }, async () => {
  await assert.rejects(browser.navigate('http://127.0.0.1:1/'), /打不开 http:\/\/127\.0\.0\.1:1\/：net::ERR_/);
  await assert.rejects(browser.navigate('file:///etc/passwd'), /只能打开 http 或 https/);
});

test('真实浏览器：Agent 循环在真实页面上按编号完成搜索任务', { skip }, async () => {
  const control = new Control({ setInput: async () => {} });
  const events: { type: string; text: string; shot?: string }[] = [];
  let shots = 0;
  const r = await runAgent({
    goal: '在测试页搜索并读出文档里的答案',
    model: new ScriptedModel([
      { tool: 'browser_navigate', args: { url: `${base}/` } },
      { tool: 'browser_input', args: { index: { $find: '表单搜索' }, text: '答案', press_enter: true } },
      { tool: 'browser_click', args: { index: { $find: '回首页' } } },
      { tool: 'browser_click', args: { index: { $find: '"打开文档"' } } },
      { tool: 'finish', args: { result: '答案是 42。', success: true } },
    ]),
    browser, desk: new FakeDesk(), maxSteps: 10, timeoutSec: 60, signal: new AbortController().signal,
    hooks: {
      emit: (e) => void events.push(e),
      saveShot: () => `${++shots}.jpg`,
      gate: () => control.waitForAgent(),
      act: (version, fn) => control.act(version, fn),
      ask: async () => '',
    },
  });
  assert.equal(r.status, 'done', JSON.stringify(r));
  assert.equal(r.steps, 5);
  assert.equal((await browser.snapshot()).title, '文档');
  assert.ok(shots >= 5);
});

test('Chrome 启动参数默认启用 mock keychain，避免隔离 HOME 时触发 macOS 钥匙串弹窗', () => {
  const args = buildChromeArgs({ userDataDir: '/tmp/pa-chrome-test' });
  assert.ok(args.includes('--use-mock-keychain'));
  assert.ok(args.includes('--password-store=basic'));
});

test('真实浏览器：临时空 HOME 下启动 Chrome 仍可正常建立调试端口', { skip }, async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'pa-empty-home-'));
  const prevHome = process.env.HOME;
  let isolated: LaunchedChrome | undefined;
  try {
    process.env.HOME = fakeHome;
    isolated = await launchChrome();
    const res = await fetch(`${isolated.debugUrl}/json/version`);
    assert.equal(res.status, 200);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await isolated?.close();
    rmSync(fakeHome, { recursive: true, force: true, maxRetries: 3 });
  }
});
