import { inspectReport } from './report-contract.ts';
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchChrome } from '../computer/chrome.ts';
import { CdpConnection } from '../computer/cdp.ts';

export type VisualStage = 'process' | 'interaction' | 'result' | 'trace' | 'evidence';

export interface VisualShot {
  id: string;
  scenario: string;
  phase: 'before' | 'after';
  stage: VisualStage;
  title: string;
  caption: string;
  url: string;
  capturedAt: string;
  dataUri: string;
}

export interface VisualAssertion {
  id: string;
  name: string;
  passed: boolean;
  detail?: string;
}

export interface VisualScenario {
  id: string;
  code: string;
  title: string;
  subtitle: string;
  beforePoints: string[];
  afterPoints: string[];
  beforeShots: VisualShot[];
  afterShots: VisualShot[];
  beforeTrace?: unknown;
  afterTrace?: unknown;
  beforeRaw?: unknown;
  afterRaw?: unknown;
}

export interface VisualReportPayload {
  title: string;
  subtitle: string;
  beforeCommit: string;
  afterCommit: string;
  generatedAt: string;
  boundaryNotes: string[];
  assertions: VisualAssertion[];
  scenarios: VisualScenario[];
  extraKpis?: { label: string; value: string; hint: string }[];
}

const SLEEP = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
export function compressScreenshot(rawPngPath: string, jpgOutPath: string): string {
  if (existsSync('/usr/bin/sips')) {
    execFileSync(
      '/usr/bin/sips',
      ['-s', 'format', 'jpeg', '-s', 'formatOptions', '72', '--resampleWidth', '1100', rawPngPath, '--out', jpgOutPath],
      { stdio: 'ignore', timeout: 20_000 },
    );
    return 'data:image/jpeg;base64,' + readFileSync(jpgOutPath).toString('base64');
  }
  return 'data:image/png;base64,' + readFileSync(rawPngPath).toString('base64');
}

/** 仓库级可复用无头 Chrome CDP 控制会话（Hands & Eyes）。 */
export class VisualBrowser {
  private cdp!: CdpConnection;
  private closeChrome!: () => Promise<void>;
  private tmpDir: string;
  private shotSeq = 0;
  readonly consoleErrors: string[] = [];
  readonly pageExceptions: string[] = [];

  constructor(tmpDir: string) {
    this.tmpDir = tmpDir;
  }

  async start(width = 1280, height = 880): Promise<void> {
    const chrome = await launchChrome();
    this.closeChrome = chrome.close;
    const targets = (await fetch(`${chrome.debugUrl}/json/list`).then(r => r.json())) as any[];
    let page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!page) page = await fetch(`${chrome.debugUrl}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
    this.cdp = await CdpConnection.connect(page.webSocketDebuggerUrl);
    await this.cdp.send('Page.enable');
    await this.cdp.send('Runtime.enable');
    this.cdp.on('Runtime.consoleAPICalled', (p: any) => {
      if (p.type === 'error') this.consoleErrors.push(JSON.stringify(p.args));
    });
    this.cdp.on('Runtime.exceptionThrown', (p: any) => {
      this.pageExceptions.push(JSON.stringify(p.exceptionDetails));
    });
    await this.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
  }

  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.cdp.send<any>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) throw new Error(`Chrome eval 失败：${JSON.stringify(res.exceptionDetails)}`);
    return res?.result?.value as T;
  }

  async waitFor(fnExpr: string | (() => boolean), timeoutMs = 15_000, desc = 'condition'): Promise<void> {
    const src = typeof fnExpr === 'string' ? fnExpr : fnExpr.toString();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ok = await this.eval<boolean>(`Boolean((${src})())`).catch(() => false);
      if (ok) return;
      await SLEEP(180);
    }
    throw new Error(`等待页面条件超时：${desc}`);
  }

  async goto(url: string, readyExpr: string | (() => boolean), desc: string): Promise<void> {
    await this.cdp.send('Page.navigate', { url });
    await this.waitFor(readyExpr, 15_000, desc);
    await SLEEP(300);
  }

  async sendLabPrompt(text: string): Promise<void> {
    await this.eval(`(() => {
      const input = document.getElementById('input');
      const send = document.getElementById('send');
      if (!input || !send) throw new Error('missing #input or #send');
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      send.click();
      return true;
    })()`);
  }

  async snap(
    scenario: string,
    phase: 'before' | 'after',
    stage: VisualStage,
    title: string,
    caption: string,
  ): Promise<VisualShot> {
    this.shotSeq++;
    const rawPng = join(this.tmpDir, `${phase}-${scenario}-${this.shotSeq}.png`);
    const jpgOut = join(this.tmpDir, `${phase}-${scenario}-${this.shotSeq}.jpg`);
    const { data } = await this.cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    writeFileSync(rawPng, Buffer.from(data, 'base64'));
    const dataUri = compressScreenshot(rawPng, jpgOut);
    const url = await this.eval<string>('location.href');
    return {
      id: `${phase}-${scenario}-${this.shotSeq}`,
      scenario,
      phase,
      stage,
      title,
      caption,
      url,
      capturedAt: new Date().toISOString(),
      dataUri,
    };
  }

  async close(): Promise<void> {
    try { this.cdp?.close(); } catch { /* ignore */ }
    try { await this.closeChrome?.(); } catch { /* ignore */ }
  }
}

export interface WorkbenchCaptureResult {
  phase: 'before' | 'after';
  commit: string;
  shots: VisualShot[];
  assertions: VisualAssertion[];
  traceDetail: unknown;
  consoleErrors: string[];
  pageExceptions: string[];
}

/** 在独立工作树启动真实 Web 服务与无头 Chrome，跑通两阶段工作台交互并抓取过程/结果/轨迹截图。 */
export async function captureWorkbenchScenario(
  targetRoot: string,
  phase: 'before' | 'after',
  scenarioId = 'workbench-two-phase',
): Promise<WorkbenchCaptureResult> {
  const root = resolve(targetRoot);
  const tmpRoot = mkdtempSync(join(tmpdir(), `pa-vis-wb-${phase}-`));
  const runsRoot = join(tmpRoot, 'runs');
  const runDirName = '2026-12-08T19-10-00-000Z-e2e5abcd';
  const artifactDir = join(runsRoot, runDirName);
  mkdirSync(artifactDir, { recursive: true });

  const imp = (rel: string) => import(pathToFileURL(join(root, rel)).href);
  const { createApp } = await imp('src/app.ts');
  const { DEFAULT_CONFIG } = await imp('src/core/config.ts');
  const { LlmRouter } = await imp('src/router/router.ts');
  const { ConsoleChannel, consoleChannelPlugin } = await imp('src/plugins/channels/index.ts');
  const { builtinWorkerPlugin } = await imp('src/plugins/workers/builtin.ts');
  const { startWeb } = await imp('src/web/server.ts');

  const commit = execSync('git rev-parse --short HEAD', { cwd: root, encoding: 'utf8' }).trim();
  const calls: any[] = [];
  // Keep the fake device in flight until the browser has captured the actual intermediate state.
  let releaseCommit!: () => void;
  const capturePending = new Promise<void>(resolve => { releaseCommit = resolve; });

  const cfg = {
    ...structuredClone(DEFAULT_CONFIG),
    dbPath: ':memory:',
    defaultCwd: tmpRoot,
    router: { provider: 'keyword', model: 'x' },
    channel: 'console',
    weixin: { enabled: false, tokenSource: 'own' },
    approval: { auto: true },
    mobile: { ...structuredClone(DEFAULT_CONFIG.mobile), enabled: true, device: 'redmi-fixture', artifactsDir: runsRoot },
  };
  cfg.context.harnesses = {
    'claude-code': { enabled: false, root: join(tmpRoot, '.claude') },
    codex: { enabled: false, root: join(tmpRoot, '.codex') },
  };

  const app = await createApp(cfg, { plugins: [consoleChannelPlugin(new ConsoleChannel(false, false))] });
  await app.ctx.use(
    builtinWorkerPlugin({
      defaultCwd: tmpRoot,
      handoffDir: tmpRoot,
      mobile: {
        ...cfg.mobile,
        run: async (req: any) => {
          calls.push(req);
          if (req.mode === 'commit_action') {
            await capturePending;
            return {
              status: 'action_completed',
              writeAction: req.writeAction,
              summary: '已加入购物车（5 条装一次性内裤 1 份），未结算未付款',
              artifactDir,
              steps: 2,
              device: 'redmi-fixture',
              model: 'fixture',
              submitted: true,
            };
          }
          return {
            status: 'preview_ready',
            summary: '小象超市找到 5 条装一次性内裤 ¥19.9，30 分钟送达',
            artifactDir,
            steps: 4,
            device: 'redmi-fixture',
            model: 'fixture',
            submitted: false,
          };
        },
      } as any,
    }),
  );
  app.ctx.router = new LlmRouter(
    {
      name: 'fixture',
      chat: async () =>
        JSON.stringify({
          action: 'new_task',
          kind: 'mobile_task',
          title: '小象超市加购一次性内裤',
          args: {
            scenario: 'generic_mobile',
            appName: '小象超市',
            writeAction: 'add_to_cart',
            goal: '搜索 5 条装一次性内裤并加入购物车',
          },
        }),
    },
    'fixture',
  );

  const web = await startWeb(app, 0, {
    deviceBusy: () => false,
    captureScreen: async () => { throw new Error('模拟环境没有真实手机'); },
  });
  const browser = new VisualBrowser(tmpRoot);
  await browser.start();
  const shots: VisualShot[] = [];
  let traceDetail: unknown = null;

  try {
    // A recognizable, synthetic preview lets reviewers verify the object and price on the card.
    const preview = await browser.eval<string>(`(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 720; canvas.height = 360;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#eff4ef'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#315943'; ctx.font = '24px sans-serif';
      ctx.fillText('小象超市  ·  测试商品预览', 38, 60);
      ctx.fillStyle = '#fff'; ctx.fillRect(30, 94, 660, 234);
      ctx.fillStyle = '#1f3025'; ctx.font = 'bold 34px sans-serif';
      ctx.fillText('一次性内裤  ·  5 条装', 56, 157);
      ctx.font = '27px sans-serif'; ctx.fillText('数量 1 份    ·    约 30 分钟送达', 56, 216);
      ctx.font = 'bold 38px sans-serif'; ctx.fillText('¥19.90', 56, 287);
      return canvas.toDataURL('image/png').split(',')[1];
    })()`);
    writeFileSync(join(artifactDir, 'final.png'), Buffer.from(preview, 'base64'));
    await browser.goto(
      `${web.url}/lab`,
      () => Boolean(document.getElementById('input') && document.getElementById('service-status')?.dataset.stale === 'false'),
      'lab ready',
    );
    await browser.sendLabPrompt('在小象超市帮我把 5 条一次性内裤加入购物车');
    const modern = await browser.eval<boolean>('!!document.getElementById("inquiry-dock")');
    // /lab shows running state, while the auto-consent notice may only appear in task events.
    const approvalSelector = modern
      ? '!!document.querySelector(".approval-approve:enabled")'
      : 'document.body.innerText.includes("同意这次动作")';
    let approvalShown = false;
    const deadline = Date.now() + 20_000;
    while (!(approvalShown = await browser.eval<boolean>(approvalSelector)) && !calls.some(c => c.mode === 'commit_action')) {
      if (Date.now() > deadline) throw new Error('等待审批卡或进入写入阶段超时');
      await SLEEP(120);
    }
    if (!approvalShown) await browser.waitFor(() =>
      Boolean(document.querySelector('button.task-detail')) && document.body.innerText.includes('正在执行'),
    10_000, 'in-flight task card');
    if (approvalShown && modern) {
      const allowed = await browser.eval<boolean>(`document.querySelector('.approval-approve').dispatchEvent(
        new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true}))`);
      if (allowed) throw new Error('单独按回车不能默认批准写入');
      if (await browser.eval('document.querySelectorAll(".inquiry-card img, .task-card img").length !== 1')) {
        throw new Error('审批必须只呈现一份本次预览');
      }
    }
    shots.push(
      await browser.snap(
        scenarioId,
        phase,
        'process',
        approvalShown ? '过程图 · 两阶段写入审批卡' : '过程图 · 主人非支付写入免审批告知即执行',
        approvalShown ? '预览核实后停在写入审批卡，须本人同意才执行' : 'writeAuto 默认 true：预览核实后告知即执行，不弹审批卡',
      ),
    );

    await browser.eval(`(() => {
      const btn = [...document.querySelectorAll('button.task-detail')].find(Boolean);
      if (btn) btn.click();
    })()`);
    await browser.waitFor(
      () => Boolean(document.getElementById('drawer')?.hasAttribute('open') && document.getElementById('detail-panel')?.innerText.includes('执行步骤')),
      10_000,
      'detail drawer open',
    );
    shots.push(
      await browser.snap(
        scenarioId,
        phase,
        'interaction',
        '过程图 · 执行详情抽屉',
        '右侧抽屉实时展示控制层步骤与等待状态',
      ),
    );

    await browser.eval(`document.getElementById('close-drawer')?.click()`);
    await SLEEP(200);
    releaseCommit();
    if (approvalShown) {
      await browser.eval(`(() => {
        const btn = document.querySelector('.approval-approve:enabled')
          || [...document.querySelectorAll('button')].find(b => b.textContent?.includes('同意这次动作'));
        if (!btn) throw new Error('missing approve button');
        btn.click();
      })()`);
    }
    await browser.waitFor(() => document.body.innerText.includes('已完成「加入购物车」'), 15_000, 'commit action completed');
    shots.push(
      await browser.snap(
        scenarioId,
        phase,
        'result',
        approvalShown ? '结果图 · 审批后受限写入完成' : '结果图 · 免审批受限写入完成',
        approvalShown ? '真实点击同意后触发 commit_action，完成加购且保留付款由本人操作' : '预览核实后告知即执行 commit_action，完成加购且保留付款由本人操作',
      ),
    );

    const listData = (await fetch(`${web.url}/api/tasks`).then(r => r.json())) as any;
    const taskId = listData.tasks?.[0]?.id;
    if (taskId) {
      traceDetail = await fetch(`${web.url}/api/tasks/${encodeURIComponent(taskId)}`).then(r => r.json());
      await browser.goto(
        `${web.url}/tasks#${encodeURIComponent(taskId)}`,
        () => document.querySelectorAll('.timeline .step').length >= 4,
        '/tasks trace rendered',
      );
      shots.push(
        await browser.snap(
          scenarioId,
          phase,
          'trace',
          '轨迹页 · /tasks 完整两阶段步骤时间线',
          '展示 receive → route → approval_policy → worker → result_send 完整记录',
        ),
      );
    }

    const commitCount = calls.filter(c => c.mode === 'commit_action').length;
    const assertions: VisualAssertion[] = [
      { id: `${scenarioId}-write-auto`, name: '主人非支付写入请求即授权免审批（不弹审批卡）', passed: !approvalShown && shots.some(s => s.stage === 'process') },
      { id: `${scenarioId}-commit-run`, name: '预览核实后触发一次 commit_action', passed: commitCount === 1 },
      { id: `${scenarioId}-trace`, name: '/tasks 记录完整轨迹步骤', passed: Boolean((traceDetail as any)?.trace?.length >= 4) },
      { id: `${scenarioId}-no-console-err`, name: '浏览器控制台零报错与异常', passed: browser.consoleErrors.length === 0 && browser.pageExceptions.length === 0 },
    ];

    return {
      phase,
      commit,
      shots,
      assertions,
      traceDetail,
      consoleErrors: [...browser.consoleErrors],
      pageExceptions: [...browser.pageExceptions],
    };
  } finally {
    releaseCommit();
    await browser.close();
    web.close();
    await app.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export interface HtmlCheckResult {
  ok: boolean;
  htmlPath: string;
  totalImgs: number;
  brokenImgs: string[];
  scenarios: number;
  lightboxOpen: boolean;
  assertionsTotal: number;
  assertionsFailed: string[];
  consoleErrors: string[];
  exceptions: string[];
}

/** 用真实无头 Chrome 打开归档 HTML 做自检：零破图、零控制台报错、灯箱可开、内嵌 assertions 全通过。 */
export async function verifyHtmlFile(htmlPath: string, single = false): Promise<HtmlCheckResult> {
  const abs = resolve(htmlPath);
  const expected = inspectReport(readFileSync(abs, 'utf8'), single);
  if (expected.errors.length) return {
    ok: false, htmlPath: abs, totalImgs: expected.images.length, brokenImgs: [],
    scenarios: expected.scenarios.size, lightboxOpen: false, assertionsTotal: expected.ids.size,
    assertionsFailed: expected.errors, consoleErrors: [], exceptions: [],
  };
  const tmpDir = mkdtempSync(join(tmpdir(), 'pa-html-chk-'));
  const browser = new VisualBrowser(tmpDir);
  await browser.start();
  try {
    await browser.goto(
      pathToFileURL(abs).href,
      () => document.readyState === 'complete' && document.querySelectorAll('.scenario').length > 0,
      'report HTML loaded',
    );
    await SLEEP(500);
    const imgCheck = await browser.eval<any>(`(() => {
      const imgs = [...document.querySelectorAll('img')].filter(i => i.id !== 'lb-img');
      const broken = imgs.filter(i => !i.complete || i.naturalWidth === 0).map(i => i.alt || 'unnamed');
      const scenarios = document.querySelectorAll('.scenario').length;
      const payloadEl = document.getElementById('payload');
      let assertions = [];
      try { assertions = JSON.parse(payloadEl?.textContent || '{}').assertions || []; } catch {}
      return { totalImgs: imgs.length, images: imgs.map(i => i.getAttribute('src')), broken, scenarios, assertions };
    })()`);

    const lbCheck = await browser.eval<any>(`(() => {
      const btn = document.querySelector('[data-shot-idx]');
      if (!btn) return { open: false };
      btn.click();
      return { open: Boolean(document.getElementById('lightbox')?.hasAttribute('open')) };
    })()`);

    const assertions = Array.isArray(imgCheck.assertions) ? imgCheck.assertions : [];
    const failedAssertions = assertions.filter((a: any) => a?.passed !== true).map((a: any) => String(a?.name ?? a?.id));

    const ok =
      imgCheck.broken.length === 0 &&
      imgCheck.scenarios === expected.scenarios.size &&
      JSON.stringify(imgCheck.images.sort()) === JSON.stringify(expected.images.sort()) &&
      Boolean(lbCheck.open) &&
      JSON.stringify(assertions.map((a: any) => a?.id)) === JSON.stringify([...expected.ids]) &&
      failedAssertions.length === 0 &&
      browser.consoleErrors.length === 0 &&
      browser.pageExceptions.length === 0;

    return {
      ok,
      htmlPath: abs,
      totalImgs: imgCheck.totalImgs,
      brokenImgs: imgCheck.broken,
      scenarios: imgCheck.scenarios,
      lightboxOpen: Boolean(lbCheck.open),
      assertionsTotal: assertions.length,
      assertionsFailed: failedAssertions,
      consoleErrors: [...browser.consoleErrors],
      exceptions: [...browser.pageExceptions],
    };
  } finally {
    await browser.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const STEP_NAMES: Record<string, string> = {
  receive: '接收指示',
  route: '理解与路由',
  approval_policy: '检查执行权限',
  approval_wait: '等待审批',
  answer_wait: '等待补充信息',
  worker: 'Worker 执行任务',
  result_send: '回传结果',
  device_queue: '等待设备队列',
};
const STATE_LABELS: Record<string, string> = {
  done: '已完成',
  failed: '未完成',
  waiting_user: '等待处理',
  success: '成功',
  error: '失败',
  approved: '已批准',
  explicit_approval_required: '需要明确批准',
  read_or_configured_auto: '按现有配置放行',
  read_preview_consent: '只读预览·请求即授权',
};
const STAGE_BADGE: Record<VisualStage, [string, string]> = {
  process: ['过程截图', 'stage-process'],
  interaction: ['交互抽屉', 'stage-inter'],
  result: ['结果截图', 'stage-result'],
  trace: ['轨迹页面', 'stage-trace'],
  evidence: ['实测渲染', 'stage-evid'],
};

function safeEmbed(val: unknown): string {
  return JSON.stringify(val)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escHtml(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c));
}

/** 渲染单文件高保真 Before/After 视觉回归 HTML，内嵌机器可读 assertions 与高清 Lightbox 灯箱。 */
export function renderRegressionHtml(report: VisualReportPayload, outPath: string): { path: string; bytes: number; totalShots: number } {
  const beforeCount = report.scenarios.reduce((n, s) => n + s.beforeShots.length, 0);
  const afterCount = report.scenarios.reduce((n, s) => n + s.afterShots.length, 0);
  const totalShots = beforeCount + afterCount;
  const passedAssertions = report.assertions.filter(a => a.passed).length;

  const clientPayload = {
    generatedAt: report.generatedAt,
    beforeMeta: { commit: report.beforeCommit, shotCount: beforeCount },
    afterMeta: { commit: report.afterCommit, shotCount: afterCount },
    assertions: report.assertions,
    stepNames: STEP_NAMES,
    stateLabels: STATE_LABELS,
    stageBadge: STAGE_BADGE,
    scenarios: report.scenarios,
  };

  const kpiCards = [
    { label: '回归对照场景', value: `${report.scenarios.length} / ${report.scenarios.length} 项`, hint: `Before ${report.beforeCommit} vs After ${report.afterCommit}` },
    { label: '实拍过程 / 结果 / 轨迹图', value: `${totalShots} 张`, hint: `Before ${beforeCount} 张 · After ${afterCount} 张` },
    { label: '自动化断言门禁', value: `${passedAssertions} / ${report.assertions.length}`, hint: passedAssertions === report.assertions.length ? '全部断言通过' : '存在未通过断言' },
    ...(report.extraKpis ?? []),
  ];

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escHtml(report.title)}</title>
<style>
:root{
  --page:#f5f6f3; --card:#ffffff; --ink:#192823; --muted:#5b6962; --line:#dce2da;
  --dark:#173b31; --forest:#205544; --soft:#edf3eb;
  --ok:#24664a; --ok-bg:#e3f1e7; --ok-bd:#a9cfb5;
  --bad:#914a44; --bad-bg:#f8e8e6; --bad-bd:#ddb2ad;
  --warn:#865b18; --warn-bg:#fbf1dc; --warn-bd:#e6cb93;
  --blue:#265b84; --blue-bg:#e5eef6;
  --mono:'IBM Plex Mono','SFMono-Regular',Consolas,monospace;
  --sans:Inter,-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;
}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:14px/1.58 var(--sans);-webkit-font-smoothing:antialiased}
h1,h2,h3,p{margin:0}button{font:inherit;color:inherit;cursor:pointer}
.mono{font-family:var(--mono);font-variant-numeric:tabular-nums}
.top{background:var(--dark);color:#f3f8f2}
.topin,main{width:min(1440px,100%);margin:auto;padding-inline:clamp(16px,4vw,56px)}
.topin{min-height:58px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;padding-block:10px}
.brand{font-weight:720;font-size:15px;letter-spacing:.03em;display:flex;align-items:center;gap:10px}
.brand-pill{font-size:11px;background:rgba(255,255,255,.14);padding:3px 9px;border-radius:999px;font-weight:600}
.topmeta{font-size:12px;color:#d6e3d8}
main{padding-top:26px;padding-bottom:60px}
.hero{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;flex-wrap:wrap;margin-bottom:18px}
.hero h1{font-size:clamp(24px,2.8vw,34px);line-height:1.22;letter-spacing:-.03em}
.sub{color:var(--muted);font-size:13.5px;margin-top:6px;max-width:900px}
.controls{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.btn-group{display:inline-flex;padding:3px;border:1px solid #cfd8cf;border-radius:8px;background:#e8ede6;gap:3px}
.btn-group button,.btn-outline{border:0;border-radius:6px;padding:7px 12px;font-size:12.5px;font-weight:600;background:transparent;color:#45574c}
.btn-group button[aria-pressed=true]{background:var(--dark);color:#fff}
.btn-outline{border:1px solid #cfd8cf;background:#fff}
.kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin-bottom:16px}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:15px 18px}
.kpi .label{font-size:12px;color:var(--muted)}.kpi .val{font-size:23px;font-weight:700;margin-top:4px;color:var(--dark)}.kpi .hint{font-size:11.5px;color:var(--muted);margin-top:4px}
.boundary{background:var(--warn-bg);border:1px solid var(--warn-bd);border-radius:12px;padding:14px 18px;margin-bottom:16px;font-size:13px;color:#543a0c}
.boundary strong{color:#6d4707}.boundary ul{margin:6px 0 0;padding-left:20px}
.assertions-panel{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin-bottom:20px}
.assertions-panel h3{font-size:14px;margin-bottom:10px;color:var(--dark)}
.as-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:8px}
.as-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:8px 12px;border-radius:8px;border:1px solid var(--line);font-size:12.5px;background:#f9faf8}
.as-row.pass{border-color:var(--ok-bd);background:var(--ok-bg)}
.as-row.fail{border-color:var(--bad-bd);background:var(--bad-bg)}
.toc{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:22px}
.toc a{text-decoration:none;background:var(--card);border:1px solid var(--line);padding:6px 12px;border-radius:8px;font-size:12.5px;font-weight:600;color:var(--ink)}
.toc a:hover{border-color:var(--forest);background:var(--soft)}
.scenario{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:22px;margin-bottom:24px}
.sc-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:6px}
.sc-code{background:var(--dark);color:#fff;font-size:12px;font-weight:700;padding:3px 9px;border-radius:6px}
.sc-head h2{font-size:19px}.sc-sub{color:var(--muted);font-size:13.5px;margin-bottom:16px}
.summary-grid,.film-grid,.trace-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
body.after-only .summary-grid,body.after-only .film-grid,body.after-only .trace-grid{grid-template-columns:1fr}
body.after-only .before-col{display:none}
.sum-card{border-radius:10px;padding:14px 16px;border:1px solid}.sum-card.before{background:var(--bad-bg);border-color:var(--bad-bd)}.sum-card.after{background:var(--ok-bg);border-color:var(--ok-bd)}
.sum-card h3{font-size:13px;font-weight:700;margin-bottom:8px;display:flex;justify-content:space-between}.sum-card.before h3{color:var(--bad)}.sum-card.after h3{color:var(--ok)}
.sum-card ul{margin:0;padding-left:18px;font-size:13px}.sum-card li{margin-bottom:5px}
.section-label{font-size:12.5px;font-weight:700;color:var(--muted);margin:18px 0 10px}
.film-col{background:#f9faf8;border:1px solid var(--line);border-radius:12px;padding:14px}
.film-col-head{font-size:12.5px;font-weight:700;margin-bottom:10px;display:flex;justify-content:space-between}
.film-col.before-col .film-col-head{color:var(--bad)}.film-col.after-col .film-col-head{color:var(--ok)}
.shot-list{display:grid;gap:12px}
.shot-card{background:#fff;border:1px solid var(--line);border-radius:10px;overflow:hidden}
.shot-thumb{display:block;width:100%;background:#eef1ed;border:0;border-bottom:1px solid var(--line);cursor:zoom-in;padding:0;text-align:left}
.shot-thumb img{display:block;width:100%;height:auto;max-height:360px;object-fit:contain;object-position:top;background:#e8ece7}
.shot-meta{padding:10px 12px}.shot-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px}
.badge{font-size:11px;font-weight:700;padding:2px 7px;border-radius:5px}
.stage-process{background:var(--warn-bg);color:var(--warn)}.stage-inter{background:var(--blue-bg);color:var(--blue)}.stage-result{background:var(--ok-bg);color:var(--ok)}.stage-trace{background:#e7ece7;color:var(--dark)}.stage-evid{background:#efe8f6;color:#5a3786}
.shot-title{font-size:13px;font-weight:650}.shot-cap{font-size:12.5px;color:var(--muted)}.shot-url{font-size:11px;color:#6c7971;margin-top:4px;overflow-wrap:anywhere}
.trace-box{background:#f9faf8;border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.trace-box h4{margin:0 0 8px;font-size:12.5px;color:var(--dark)}
.step-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 0;border-bottom:1px dashed #e1e6df;font-size:12px}.step-row:last-child{border-bottom:0}
.st-chip{font-size:11px;padding:1px 6px;border-radius:4px;background:#e9eee8;color:#3d4e44}.st-chip.done,.st-chip.success,.st-chip.approved{background:var(--ok-bg);color:var(--ok)}.st-chip.failed,.st-chip.error{background:var(--bad-bg);color:var(--bad)}.st-chip.waiting_user{background:var(--warn-bg);color:var(--warn)}
details.raw-json{margin-top:12px}details.raw-json summary{font-size:12px;color:var(--forest);cursor:pointer;font-weight:600}
pre{background:#15201c;color:#e4efe9;border-radius:8px;padding:12px;font-size:11.5px;overflow:auto;margin:8px 0 0;font-family:var(--mono);line-height:1.45}
dialog#lightbox{width:min(1320px,96vw);max-width:96vw;height:92vh;max-height:92vh;border:1px solid var(--line);border-radius:14px;padding:0;background:#101916;color:#f3f8f2}
dialog#lightbox::backdrop{background:rgba(10,18,15,.78)}dialog#lightbox[open]{display:flex;flex-direction:column}
.lb-head{padding:12px 18px;border-bottom:1px solid #263831;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.lb-tabs{display:flex;gap:6px;flex-wrap:wrap;padding:8px 18px;background:#14221d;border-bottom:1px solid #263831}
.lb-tabs button{border:1px solid #355046;background:#1a2d26;color:#d6e3d8;padding:4px 10px;border-radius:6px;font-size:12px}
.lb-tabs button[aria-current=true]{background:#f3f8f2;color:#173b31;font-weight:700;border-color:#f3f8f2}
.lb-body{flex:1;overflow:auto;display:flex;align-items:center;justify-content:center;padding:16px;background:#0b110f}
.lb-body img{max-width:100%;max-height:100%;object-fit:contain;border-radius:6px}
.lb-foot{padding:10px 18px;border-top:1px solid #263831;display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:12.5px}
.lb-nav{display:flex;gap:8px}.lb-nav button{border:1px solid #426155;background:#1d322a;color:#fff;padding:5px 12px;border-radius:6px;font-size:12px}
@media(max-width:900px){.summary-grid,.film-grid,.trace-grid{grid-template-columns:1fr}}
</style>
</head>
<body>
<header class="top">
  <div class="topin">
    <div class="brand">PERSONAL AGENT · 视觉回归观测台 <span class="brand-pill">Before vs After 自动化视觉验收</span></div>
    <div class="topmeta mono">Before ${escHtml(report.beforeCommit)} vs After ${escHtml(report.afterCommit)} · ${totalShots} 张实拍截图</div>
  </div>
</header>
<main>
  <section class="hero">
    <div>
      <h1>${escHtml(report.title)}</h1>
      <p class="sub">${escHtml(report.subtitle)}</p>
    </div>
    <div class="controls">
      <div class="btn-group" role="group">
        <button id="mode-both" type="button" aria-pressed="true">双栏 Before vs After</button>
        <button id="mode-after" type="button" aria-pressed="false">仅看 After 结果</button>
      </div>
      <button id="toggle-raw" class="btn-outline" type="button">展开/收起原始 JSON</button>
    </div>
  </section>

  <section class="kpi-grid">
    ${kpiCards.map(k => `<div class="kpi"><div class="label">${escHtml(k.label)}</div><div class="val">${escHtml(k.value)}</div><div class="hint">${escHtml(k.hint)}</div></div>`).join('')}
  </section>

  <section class="boundary">
    <strong>实测边界与可信度说明：</strong>
    <ul>${report.boundaryNotes.map(n => `<li>${escHtml(n)}</li>`).join('')}</ul>
  </section>

  <section class="assertions-panel">
    <h3>机器可读断言清单（由 CI 门禁 <code>pa verify pr-gate</code> 强制核验）</h3>
    <div class="as-grid">
      ${report.assertions.map(a => `<div class="as-row ${a.passed ? 'pass' : 'fail'}"><span>${escHtml(a.name)}</span><strong class="mono">${a.passed ? 'PASS' : 'FAIL'}</strong></div>`).join('')}
    </div>
  </section>

  <nav class="toc" id="toc"></nav>
  <div id="scenarios"></div>
</main>

<dialog id="lightbox" aria-labelledby="lb-title">
  <div class="lb-head">
    <div><strong id="lb-title"></strong> <span id="lb-meta" class="mono" style="font-size:12px;color:#9eb5a6;margin-left:8px"></span></div>
    <button id="lb-close" type="button" class="lb-nav" style="border:1px solid #426155;background:#1d322a;color:#fff;padding:5px 12px;border-radius:6px">关闭 (Esc)</button>
  </div>
  <div class="lb-tabs" id="lb-tabs"></div>
  <div class="lb-body"><img id="lb-img" alt="高清截图" /></div>
  <div class="lb-foot"><span id="lb-caption"></span><div class="lb-nav"><button id="lb-prev" type="button">← 上一张</button><button id="lb-next" type="button">下一张 →</button></div></div>
</dialog>

<script type="application/json" id="payload">${safeEmbed(clientPayload)}</script>
<script>
(() => {
  const P = JSON.parse(document.getElementById('payload').textContent);
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const allShots = [];
  $('toc').innerHTML = P.scenarios.map(s => '<a href="#' + esc(s.id) + '">' + esc(s.code) + ' · ' + esc(s.title.split('（')[0]) + '</a>').join('');

  function renderShotCard(shot) {
    const idx = allShots.length;
    allShots.push(shot);
    const [badgeText, badgeCls] = P.stageBadge[shot.stage] || [shot.stage, 'stage-trace'];
    const shortUrl = shot.url.replace(/^http:\\/\\/127\\.0\\.0\\.1:\\d+/, '');
    return '<article class="shot-card">' +
      '<button type="button" class="shot-thumb" data-shot-idx="' + idx + '"><img src="' + shot.dataUri + '" alt="' + esc(shot.title) + '" /></button>' +
      '<div class="shot-meta"><div class="shot-top"><span class="badge ' + badgeCls + '">' + esc(badgeText) + '</span><span class="shot-title">' + esc(shot.title) + '</span></div>' +
      '<div class="shot-cap">' + esc(shot.caption) + '</div><div class="shot-url mono">' + esc(shortUrl) + '</div></div></article>';
  }

  function renderTraceBox(label, detail) {
    if (!detail) return '<div class="trace-box"><h4>' + esc(label) + '</h4><div class="shot-cap">本项未涉及独立 /tasks 记录。</div></div>';
    const steps = (detail.trace || []).map(st =>
      '<div class="step-row"><span>' + esc(P.stepNames[st.name] || st.name) + '</span><span><span class="st-chip ' + esc(st.status) + '">' + esc(P.stateLabels[st.status] || st.status) + '</span> <span class="mono">' + (st.durationMs != null ? Math.round(st.durationMs) + 'ms' : '-') + '</span></span></div>'
    ).join('');
    return '<div class="trace-box"><h4>' + esc(label) + ' · 手机执行 ' + (detail.runs || []).length + ' 次</h4>' + (steps || '<div class="shot-cap">无细粒度步骤</div>') + '</div>';
  }

  $('scenarios').innerHTML = P.scenarios.map(sc => {
    const bCards = sc.beforeShots.map(s => renderShotCard({...s, scCode: sc.code})).join('');
    const aCards = sc.afterShots.map(s => renderShotCard({...s, scCode: sc.code})).join('');
    const hasTrace = Boolean(sc.beforeTrace || sc.afterTrace);
    return '<section class="scenario" id="' + esc(sc.id) + '">' +
      '<div class="sc-head"><span class="sc-code">' + esc(sc.code) + '</span><h2>' + esc(sc.title) + '</h2></div>' +
      '<p class="sc-sub">' + esc(sc.subtitle) + '</p>' +
      '<div class="summary-grid">' +
        '<div class="sum-card before before-col"><h3><span>BEFORE · ' + esc(P.beforeMeta.commit) + '</span><span>改造前</span></h3><ul>' + sc.beforePoints.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul></div>' +
        '<div class="sum-card after"><h3><span>AFTER · ' + esc(P.afterMeta.commit) + '</span><span>改造后</span></h3><ul>' + sc.afterPoints.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul></div>' +
      '</div>' +
      '<div class="section-label">真实浏览器过程 / 结果 / 轨迹截图对照（点击放大并在同场景秒切）</div>' +
      '<div class="film-grid">' +
        '<div class="film-col before-col"><div class="film-col-head"><span>BEFORE · ' + esc(P.beforeMeta.commit) + '</span><span>' + sc.beforeShots.length + ' 张</span></div><div class="shot-list">' + bCards + '</div></div>' +
        '<div class="film-col after-col"><div class="film-col-head"><span>AFTER · ' + esc(P.afterMeta.commit) + '</span><span>' + sc.afterShots.length + ' 张</span></div><div class="shot-list">' + aCards + '</div></div>' +
      '</div>' +
      (hasTrace ? '<div class="section-label">/api/tasks 真实执行轨迹步骤对比</div><div class="trace-grid"><div class="before-col">' + renderTraceBox('Before 轨迹', sc.beforeTrace) + '</div><div>' + renderTraceBox('After 轨迹', sc.afterTrace) + '</div></div>' : '') +
      '<details class="raw-json"><summary>查看 ' + esc(sc.code) + ' 实测 JSON 详情</summary><pre>' + esc(JSON.stringify({ before: sc.beforeRaw, after: sc.afterRaw }, null, 2)) + '</pre></details>' +
    '</section>';
  }).join('');

  $('mode-both').onclick = () => { document.body.classList.remove('after-only'); $('mode-both').setAttribute('aria-pressed', 'true'); $('mode-after').setAttribute('aria-pressed', 'false'); };
  $('mode-after').onclick = () => { document.body.classList.add('after-only'); $('mode-both').setAttribute('aria-pressed', 'false'); $('mode-after').setAttribute('aria-pressed', 'true'); };
  let allRawOpen = false;
  $('toggle-raw').onclick = () => { allRawOpen = !allRawOpen; document.querySelectorAll('details.raw-json').forEach(d => d.open = allRawOpen); };

  let curIdx = 0;
  function showShot(idx) {
    curIdx = (idx + allShots.length) % allShots.length;
    const s = allShots[curIdx];
    $('lb-img').src = s.dataUri;
    $('lb-title').textContent = s.scCode + ' · ' + s.title;
    $('lb-meta').textContent = s.phase.toUpperCase() + ' · ' + s.url.replace(/^http:\\/\\/127\\.0\\.0\\.1:\\d+/, '');
    $('lb-caption').textContent = s.caption;
    const siblings = allShots.map((item, i) => ({ item, i })).filter(x => x.item.scenario === s.scenario);
    $('lb-tabs').innerHTML = siblings.map(x =>
      '<button type="button" data-tab-idx="' + x.i + '" aria-current="' + (x.i === curIdx) + '">' + esc(x.item.phase.toUpperCase() + ' · ' + x.item.title) + '</button>'
    ).join('');
    if (!$('lightbox').open) $('lightbox').showModal();
  }
  document.addEventListener('click', e => {
    const thumb = e.target.closest('[data-shot-idx]'); if (thumb) { showShot(Number(thumb.dataset.shotIdx)); return; }
    const tab = e.target.closest('[data-tab-idx]'); if (tab) showShot(Number(tab.dataset.tabIdx));
  });
  $('lb-prev').onclick = () => showShot(curIdx - 1);
  $('lb-next').onclick = () => showShot(curIdx + 1);
  $('lb-close').onclick = () => $('lightbox').close();
  $('lightbox').addEventListener('click', e => { if (e.target === $('lightbox')) $('lightbox').close(); });
  document.addEventListener('keydown', e => {
    if (!$('lightbox').open) return;
    if (e.key === 'ArrowLeft') showShot(curIdx - 1);
    else if (e.key === 'ArrowRight') showShot(curIdx + 1);
  });
})();
</script>
</body>
</html>`;

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, html, 'utf8');
  return { path: outPath, bytes: Buffer.byteLength(html), totalShots };
}
