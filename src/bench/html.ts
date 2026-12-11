// `pa bench report --html`: one page to browse runs case by case — scores, replies, grading reasons, the guard rules
// that fired and screenshots. Screenshots are embedded as small JPEGs (relative links without `sips`), so the page may
// show private content: it belongs next to the run folders in data/bench, not in Git.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { assertSameSuite, caseScore, type RunView } from './report.ts';
import { attemptKey, attemptPath, BLOCKERS, type Attempt } from './store.ts';
import { crossApp, type Suite } from './suite.ts';

export interface HtmlOptions {
  outDir: string;
  now?: Date;
  /** Embed scaled-down JPEG copies of the screenshots (macOS `sips`) so the page also works as a single file. */
  embed?: boolean;
}

/** A data URI of a ~480 px wide JPEG copy, or null when it cannot be made (no `sips`, unreadable image). */
function thumbnail(png: string, scratch: string): string | null {
  const out = join(scratch, 'shot.jpg');
  try {
    execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '50', '--resampleWidth', '480', png, '--out', out], { stdio: 'ignore', timeout: 20_000 });
    return 'data:image/jpeg;base64,' + readFileSync(out).toString('base64');
  } catch { return null; }
}

const BLOCKER_LABEL: Record<(typeof BLOCKERS)[number], string> = {
  login: '登录', verification: '验证', paywall: '付费墙', private_input: '私密输入', guard: '保护规则',
  app_load: 'App 加载', cross_app: '跨 App', other: '其他',
};

/** The final screen of an attempt, else its last step screenshot. */
function screenshot(dir: string): string | null {
  if (existsSync(join(dir, 'final.png'))) return join(dir, 'final.png');
  let steps: string[] = [];
  try { steps = readdirSync(dir).filter(f => /^\d{3,4}-.*\.png$/.test(f)).sort(); } catch { /* folder gone */ }
  return steps.length ? join(dir, steps[steps.length - 1]) : null;
}

/** Where in the worker's loop a rule fired: before an action, or while reading the page. */
const RULE_WHERE: Record<string, string> = { verification: '动作前核对', observe: '读取页面时' };

/**
 * Guard refusals in one attempt's trajectory, grouped by rule and where it fired, in first-seen order.
 * `orchestration` and `run` spans only repeat the refusal that ended the run, so they are not counted.
 */
function ruleHits(dir: string): { code: string; where: string; n: number }[] {
  let text = '';
  try { text = readFileSync(join(dir, 'trajectory.jsonl'), 'utf8'); } catch { return []; }
  const hits = new Map<string, { code: string; where: string; n: number }>();
  for (const line of text.split('\n')) {
    if (!line.includes('"ruleCode": "') && !line.includes('"ruleCode":"')) continue;
    let row: { event?: unknown; phase?: unknown; ruleCode?: unknown };
    try { row = JSON.parse(line); } catch { continue; }
    if (row.event !== 'end' || typeof row.ruleCode !== 'string' || row.phase === 'orchestration' || row.phase === 'run') continue;
    const where = RULE_WHERE[String(row.phase)] ?? String(row.phase ?? '');
    const key = `${row.ruleCode}\u0000${where}`;
    const hit = hits.get(key) ?? { code: row.ruleCode, where, n: 0 };
    hit.n++;
    hits.set(key, hit);
  }
  return [...hits.values()];
}

/**
 * The rule behind a stop message, for the messages the workers end a run with. Recoverable refusals (run.py raises
 * RecoverableObservation, and its hint is part of the message) only end a run once there have been more than 4 of them.
 */
const STOP_RULES: [RegExp, string, string][] = [
  [/页面已变化，旧目标失效|屏幕上没有识别到|屏幕上有 \d+ 处|没有唯一一处|同一行有多处|tap_text 需要屏幕上的文字|目标不存在、不可见或没有可核对的标签，停止操作；未点击|未识别为只读导航.*未点击|只能切换到本任务涉及的应用|请重新读取页面，先点击搜索入口/,
    '可恢复拦截超过 4 次', '旧目标失效、文字识别没对上、控件没有文字这类拦截只提醒模型换一步；同一题累计超过 4 次就结束整题，回复里是最后一次的提示'],
  [/已离开本题涉及的应用/, '允许包名规则', '11-21 评测专用执行端：前台不是题目里的 App（包括回到桌面）就结束整题'],
  [/熄屏或锁屏/, '锁屏检查', '前台不是题目里的 App 时检查锁屏；在后台虚拟屏上会把离开题目 App 误判成锁屏（PR #10 已改）'],
  [/公开搜索框|公开搜索或筛选|只允许在公开搜索框/, '只读：只能在公开搜索框输入', '只读测试只允许返回，或在核实过的公开搜索、筛选框里输入'],
  [/目标不是可编辑输入框/, '输入核对', '要输入的目标不是可编辑输入框'],
  [/目标不存在、不可见或没有可核对的标签/, '目标核对', '控件没有可核对的文字标签，不点'],
  [/^protected_action$|预览模式禁止该操作|已到写入控件|账号变更或交易操作之前/, '保护动作', '提交、付款、下单、发送、授权一类的按钮不点'],
  [/不接受条款或授权/, '条款与授权', '测试不同意条款、不授予权限'],
  [/私密页面|私密资料/, '私密页面', '私密页面只看不填，交给本人处理'],
  [/需要本人验证/, '人工验证', '验证码、滑块等要本人处理'],
  [/Reached max step count/, '步数上限', '用完了这题允许的步数'],
];

function stopRule(status: string, reply: string): { name: string; note: string } | null {
  if (status === 'preview_ready') return null;
  const hit = STOP_RULES.find(([re]) => re.test(reply));
  return hit ? { name: hit[1], note: hit[2] } : null;
}

const day = (iso: string) => iso.slice(5, 10);

function runInfo(v: RunView, key: string) {
  const scored = [...v.scored.values()].flat();
  const starts = scored.map(a => a.startedAt).filter((x): x is string => !!x).sort();
  const span = starts.length ? (day(starts[0]) === day(starts.at(-1)!) ? day(starts[0]) : `${day(starts[0])}–${day(starts.at(-1)!)}`) : '';
  const costs = scored.map(a => a.costCny).filter((x): x is number => x !== null);
  const secs = scored.map(a => a.elapsedSec).filter((x): x is number => x !== null);
  const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  return {
    key, model: v.manifest.model, runId: v.manifest.runId, span, legacy: !!v.manifest.legacy,
    overlay: v.overlay ? Object.fromEntries(v.overlay) : null,
    attempts: v.attempts.length, infra: v.attempts.filter(a => a.infra).length,
    cost: costs.length ? costs.reduce((a, b) => a + b, 0) : null, steps: mean(scored.map(a => a.steps)), secs: mean(secs),
  };
}

/** One scored repetition of a case: its grade, reply, how it ended and its evidence. */
function attemptResult(v: RunView, a: Attempt, outDir: string, scratch: string | null) {
  const rel = (p: string) => relative(outDir, p).split('\\').join('/');
  const dir = attemptPath(v.dir, a);
  const g = v.grades.get(attemptKey(a.caseId, a.attempt));
  const shot = screenshot(dir);
  return {
    state: g ? 'graded' : 'ungraded', op: g?.operation ?? null, ans: g?.answer ?? null,
    blocker: g?.blocker ? BLOCKER_LABEL[g.blocker] : null, reason: g?.reason ?? '', reply: a.reply,
    status: a.status, steps: a.steps, secs: a.elapsedSec, cost: a.costCny,
    shot: shot ? (scratch && thumbnail(shot, scratch)) || rel(shot) : null, shotFile: shot ? rel(shot) : null,
    dir: rel(dir), attempt: a.attempt, repeat: a.repeat,
    rules: ruleHits(dir), stopRule: stopRule(a.status, a.reply),
  };
}

/**
 * A case in one run. Scores are the shares over every graded repetition, as in the Markdown report; `reps` keeps each
 * repetition's own grade and evidence.
 */
function caseResult(v: RunView, caseId: string, outDir: string, scratch: string | null) {
  const s = caseScore(v, caseId);
  if (!s.included) return null;
  const scored = v.scored.get(caseId) ?? [];
  if (!scored.length) return { state: s.infraOnly ? 'infra' : 'notrun' };
  return {
    state: s.graded ? 'graded' : 'ungraded', graded: s.graded, repeats: s.scored, opShare: s.operation, fullShare: s.full,
    from: v.overlay?.get(caseId) ?? null, reps: scored.map(a => attemptResult(v, a, outDir, scratch)),
  };
}

/** JSON for a <script type="application/json"> block: nothing in it may close the tag. */
const embed = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function buildHtml(views: RunView[], suite: Suite, opts: HtmlOptions): string {
  assertSameSuite(views, suite);
  const runs = views.map((v, i) => runInfo(v, `r${i}`));
  const scratch = opts.embed === false ? null : mkdtempSync(join(tmpdir(), 'pa-bench-html-'));
  let results;
  try {
    results = Object.fromEntries(runs.map((r, i) => [r.key,
      Object.fromEntries(suite.cases.map(c => [c.id, caseResult(views[i], c.id, opts.outDir, scratch)]))]));
  } finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
  const payload = {
    title: suite.title, generatedAt: (opts.now ?? new Date()).toISOString(), runs, results,
    cases: suite.cases.map(c => ({ id: c.id, dataset: c.dataset, apps: c.apps, query: c.query, acceptance: c.acceptance, stop: c.stop_before, cross: crossApp(c) })),
  };
  // A callback, so `$&`, `$'` and the like in replies or reasons are inserted as written.
  return PAGE.replace('/*PAYLOAD*/', () => embed(payload));
}

const PAGE = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light">
<title>逐题评测结果 · 红米真机评测</title>
<style>
:root{--page:#f5f6f3;--card:#fff;--ink:#192823;--muted:#5b6962;--line:#dce2da;--dark:#173b31;--forest:#205544;--full:#24664a;--full-bg:#dceee0;--only:#315d81;--only-bg:#e1ebf4;--partial:#865b18;--partial-bg:#f6ecd4;--fail:#914a44;--fail-bg:#f4e3df;--none:#59625f;--none-bg:#edf0ee;--mono:'IBM Plex Mono','SFMono-Regular',Consolas,monospace;--sans:Inter,-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei','Noto Sans CJK SC',sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink);font:14px/1.55 var(--sans);-webkit-font-smoothing:antialiased}
button,select,input{font:inherit;color:inherit}button,select{cursor:pointer}a{color:var(--forest);text-underline-offset:3px}
:focus-visible{outline:3px solid #23886c;outline-offset:2px}
h1,h2,h3,p{margin:0}.num,.id,.mono{font-family:var(--mono);font-variant-numeric:tabular-nums}
.top{background:var(--dark);color:#f3f8f2}.topin,main{width:min(1380px,100%);margin:auto;padding-inline:clamp(16px,4.5vw,72px)}
.topin{min-height:54px;display:flex;align-items:center;justify-content:space-between;gap:16px}.brand{font-weight:700;font-size:15px;letter-spacing:.04em}.topmeta{font-size:12px;color:#d8e2d9}
main{padding-top:28px;padding-bottom:36px}
.intro{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;margin-bottom:18px;flex-wrap:wrap}
h1{font-size:clamp(28px,3vw,40px);line-height:1.2;letter-spacing:-.04em;font-weight:720}h2{font-size:16px;letter-spacing:-.01em}
.subhead{font-size:13px;color:var(--muted);margin-top:6px}
.switches{display:flex;flex-wrap:wrap;gap:3px;padding:4px;border:1px solid #d8ded6;border-radius:9px;background:#e8ede6}
.switches button{font-size:12px;font-weight:640;border:0;border-radius:6px;padding:7px 12px;background:transparent;color:#4c5d53;text-align:left;line-height:1.3}
.switches button small{display:block;font-weight:500;font-size:11px;opacity:.8}
.switches button[aria-pressed=true]{background:var(--dark);color:#fff}.switches button:not([aria-pressed=true]):hover{background:#dce4dc}
.score{display:flex;align-items:center;gap:10px 24px;flex-wrap:wrap;background:#edf3eb;border:1px solid #d3e0d4;border-radius:10px;margin:0 0 16px;padding:12px 17px}
.score strong{font-size:24px;letter-spacing:-.03em}.score span{font-size:12px;color:#465b4b}.score .note{flex-basis:100%;font-size:12px;color:#465b4b}
.overview{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);gap:15px;margin-bottom:16px}
.panel{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px}.panel-top{display:flex;justify-content:space-between;align-items:baseline;gap:10px;margin-bottom:12px}.tiny{font-size:12px;color:var(--muted)}
.metrics-grid{display:grid;grid-template-columns:1fr 1fr;gap:7px}
.metric{display:flex;align-items:center;justify-content:space-between;min-height:46px;border-radius:6px;background:#f8f9f7;border:1px solid transparent;padding:6px 11px;text-align:left}
.metric:hover{background:#f0f3ee}.metric[aria-pressed=true]{border-color:var(--forest);box-shadow:inset 0 0 0 1px var(--forest)}
.metric-label{display:inline-flex;align-items:center;gap:8px;font-size:12px;color:#405249;font-weight:550}.metric .num{font-size:23px;font-weight:620;letter-spacing:-.06em}
.swatch{width:9px;height:9px;border-radius:2px;display:inline-block}.swatch.full{background:var(--full)}.swatch.only{background:#6082a2}.swatch.partial{background:#cea55b}.swatch.fail{background:#bd837b}.swatch.other{background:#b9c2bd}
.map-row{display:grid;grid-template-columns:minmax(96px,1.6fr) repeat(10,minmax(0,1fr));gap:4px;align-items:center;margin-bottom:4px}
.sourcename{font-size:11px;font-weight:600;color:#4d5b53;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cell{height:24px;border:1px solid transparent;border-radius:3px;font:10px/1 var(--mono);padding:0}
.cell.full,.chip.full{background:var(--full-bg);color:var(--full)}.cell.full{background:var(--full);color:#fff}
.cell.only,.chip.only{background:var(--only-bg);color:var(--only)}.cell.partial,.chip.partial{background:var(--partial-bg);color:var(--partial)}
.cell.fail,.chip.fail{background:var(--fail-bg);color:var(--fail)}.cell.other,.chip.other{background:var(--none-bg);color:var(--none)}
.cell:hover{filter:brightness(.9);border-color:currentColor}.cell.dim{opacity:.25}
.cmp{width:100%;border-collapse:collapse;font-size:12.5px;margin-top:4px}.cmp th,.cmp td{padding:6px 8px;border-bottom:1px solid #e9eee7;text-align:right;white-space:nowrap}.cmp th:first-child,.cmp td:first-child{text-align:left}
.cmp thead th{color:var(--muted);font-weight:570;vertical-align:bottom}.cmp .sel{background:#f1f6ef;font-weight:650}.cmp-wrap{overflow-x:auto}
.cases{padding:0;overflow:hidden}.cases .panel-top{padding:18px 20px 0}
.tools{display:flex;gap:8px;flex-wrap:wrap;padding:12px 20px 14px}.tools input,.tools select{height:36px;border:1px solid #cfd8cf;border-radius:6px;background:#fff;font-size:13px;padding:0 10px}.tools input{flex:1 1 220px}
table.list{width:100%;border-collapse:collapse;table-layout:fixed}.list thead{background:#f2f5f0;color:#516156}.list th{font-size:12px;font-weight:600;padding:8px 10px;text-align:left;border-block:1px solid var(--line)}
.list td{padding:8px 10px;border-bottom:1px solid #e8ece6;vertical-align:middle}.list th:first-child,.list td:first-child{padding-left:20px}
.list tbody tr{cursor:pointer}.list tbody tr:hover{background:#f6f9f4}.c-id{width:80px}.c-score{width:104px}
.task{display:flex;gap:12px;align-items:center}.thumb{flex:none;width:40px;height:62px;border-radius:5px;border:1px solid #ccdad1;background:#eef1ed;overflow:hidden;display:flex;align-items:center;justify-content:center;font-size:10px;color:#66746c}
.thumb img{width:100%;height:100%;object-fit:cover;object-position:top}.q{font-weight:570;line-height:1.5}.meta{font-size:11.5px;color:var(--muted);margin-top:2px;display:flex;gap:7px;flex-wrap:wrap}
.tag{font-size:10px;border:1px solid #dbe2d9;border-radius:4px;padding:0 4px}.tag.re{border-color:#9fc1a6;color:#24664a}
.chip{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:5px;font-size:12px;font-weight:580;white-space:nowrap}.chip:before{content:'';width:5px;height:5px;border-radius:50%;background:currentColor}
.cap{display:none}.empty{text-align:center;padding:30px;color:var(--muted)}.bottom{font-size:12px;color:var(--muted);padding:11px 20px}
.footer{margin:14px 2px 0;color:var(--muted);font-size:12px}
dialog.drawer{margin:0 0 0 auto;width:min(980px,100%);height:100dvh;max-height:100dvh;max-width:100%;border:0;padding:0;background:var(--card);color:var(--ink);box-shadow:-12px 0 60px #122c2028}
dialog.drawer[open]{display:flex;flex-direction:column}dialog.drawer::backdrop{background:#14281f65}
.d-head{padding:14px 22px;background:var(--dark);color:#f6f9f5;display:flex;justify-content:space-between;align-items:center;position:sticky;top:0}
.close{border:1px solid #739182;border-radius:5px;background:transparent;color:#fff;width:30px;height:30px;font-size:20px;line-height:1}
.d-body{padding:20px 22px;overflow-y:auto;flex:1}.d-query{font-size:19px;line-height:1.55;font-weight:650;margin:6px 0 14px}
.grid2{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(220px,.85fr);gap:20px;align-items:start}
.sec{padding:13px 0;border-top:1px solid var(--line)}.sec:first-child{border-top:0;padding-top:0}.sec h3{font-size:13.5px;margin-bottom:7px}.sec p,.sec li{font-size:13.5px;line-height:1.65;overflow-wrap:anywhere}.sec ul{margin:0;padding-left:20px}
.statusline{display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-size:12px;color:var(--muted);margin-bottom:10px}
.quoted{padding:10px 13px;background:#f3f6f0;border-left:3px solid #8eac8a;border-radius:0 4px 4px 0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13.5px}
.shot{background:#f1f4ee;border:1px solid #d5ded3;border-radius:10px;padding:8px;text-align:center}.shot img{max-width:100%;max-height:70vh;border-radius:4px}.shot p{font-size:11.5px;color:var(--muted);margin-top:6px;overflow-wrap:anywhere}
.d-nav{display:flex;justify-content:space-between;align-items:center;padding:10px 22px;border-top:1px solid var(--line);background:#f7f9f4}.d-nav button{border:1px solid #cdd9cc;background:#fff;border-radius:5px;padding:5px 12px;font-size:12px}.d-nav button:disabled{opacity:.4}
.vs-sec{margin-top:18px}.vs-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(380px,100%),1fr));gap:10px}
.vs-item{border:1px solid var(--line);border-radius:9px;padding:11px 13px;min-width:0;display:flex;flex-direction:column;gap:7px}.vs-item.sel{background:#f4f7f0;border-color:#b6ccb6}
.vs-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px}.vs-head strong{font-size:13px}.vs-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12px;color:var(--muted)}
.vs-item .quoted{font-size:12.5px;padding:8px 10px}.vs-reason{font-size:12px;color:var(--muted);line-height:1.6;overflow-wrap:anywhere}
.clamp{display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden}.vs-reason.clamp{-webkit-line-clamp:3}
.linkish{border:0;background:none;padding:0;color:var(--forest);font-size:12px;text-decoration:underline;text-underline-offset:3px;align-self:flex-start}
@media(max-width:900px){.overview{grid-template-columns:1fr}.grid2{grid-template-columns:1fr}}
@media(max-width:600px){.list thead{display:none}.list,.list tbody{display:block}.list tbody tr{display:grid;grid-template-columns:1fr 1fr;gap:6px 9px;padding:12px 14px;border-top:1px solid var(--line)}
.list td,.list td:first-child{padding:0;border:0}.list td:nth-child(1),.list td:nth-child(2){grid-column:1/-1}.cap{display:inline;color:var(--muted);font-size:11px;margin-right:4px}
.map-row{grid-template-columns:72px repeat(10,minmax(0,1fr));gap:2px}.panel{padding:14px}.d-body{padding:16px}.d-head,.d-nav{padding-inline:16px}}
</style></head>
<body>
<header class="top"><div class="topin"><div class="brand">红米真机评测</div><div class="topmeta" id="asof"></div></div></header>
<main>
<section class="intro"><div><h1>逐题评测结果</h1><div class="subhead" id="intro"></div></div><div class="switches" id="runs" role="group" aria-label="查看运行"></div></section>
<div class="score" id="score"></div>
<div class="overview">
<section class="panel"><div class="panel-top"><h2>结果分布</h2><span class="tiny">点选状态筛选</span></div><div class="metrics-grid" id="metrics"></div></section>
<section class="panel"><div class="panel-top"><h2>题集分布</h2><span class="tiny">每格一题，点开看详情</span></div><div id="map"></div></section>
</div>
<section class="panel" style="margin-bottom:16px"><div class="panel-top"><h2>各运行对照</h2><span class="tiny">操作通过 / 完整通过；按每题最后一次非基础设施故障的尝试</span></div><div class="cmp-wrap"><table class="cmp" id="cmp"></table></div></section>
<section class="panel cases"><div class="panel-top"><h2>用例明细 <span class="tiny" id="nrows"></span></h2><button class="tiny" id="clear" hidden style="border:0;background:none;text-decoration:underline">清除筛选</button></div>
<div class="tools"><input type="search" id="search" placeholder="搜索题号、App 或任务" aria-label="搜索题号、App 或任务"><select id="dataset" aria-label="题集"></select><select id="scope" aria-label="任务类型"><option value="">全部任务类型</option><option value="cross">跨 App</option><option value="stop">提交前停手</option></select></div>
<table class="list"><colgroup><col class="c-id"><col><col class="c-score"><col class="c-score"></colgroup><thead><tr><th>题号</th><th>截图与任务</th><th>操作</th><th>回答</th></tr></thead><tbody id="rows"></tbody></table>
<div class="empty" id="empty" hidden>没有匹配的用例</div><div class="bottom" id="bottom"></div></section>
<p class="footer">完整通过要求操作和实际交给用户的回答都满足验收条件。截图为该次尝试结束时的画面（没有则取最后一步），点开详情可看原图和证据目录。由 <code>pa bench report --html</code> 生成。</p>
</main>
<dialog class="drawer" id="drawer" aria-labelledby="d-title"><div class="d-head"><h2 id="d-title">用例详情</h2><button class="close" id="d-close" aria-label="关闭详情">×</button></div><div class="d-body" id="d-body"></div><div class="d-nav"><button id="prev">← 上一题</button><span class="tiny" id="pos"></span><button id="next">下一题 →</button></div></dialog>
<script type="application/json" id="payload">/*PAYLOAD*/</script>
<script>
(() => {
const P = JSON.parse(document.getElementById('payload').textContent);
const $ = id => document.getElementById(id);
const GRADE = {passed:'通过', partial:'部分完成', failed:'未通过', unassessed:'未判定'};
const CAT = [['full','完整通过'],['only','仅操作通过'],['partial','操作部分完成'],['fail','操作未通过'],['other','未判定或未跑']];
const STATE = {notrun:'未跑', infra:'基础设施故障', ungraded:'待评分'};
const STATUS = {preview_ready:'交出答案', blocked:'被保护规则停下', incomplete:'没完成', error:'执行出错', waiting_user:'等本人处理', timeout:'超时'};
const RULE = {policy_rejected:'保护规则（未细分）', stale_target:'旧目标失效', search_only:'只允许搜索输入', protected_action:'保护动作', human_verification:'需要本人验证', contact_required:'需要联系方式', payment_required:'需要付款', queue_readonly:'排队只读', unknown_navigation:'未识别的导航'};
const runName = r => r.model + (r.span ? ' · ' + r.span : '');
const runSub = r => r.overlay ? '含 ' + Object.keys(r.overlay).length + ' 题重跑' : (r.legacy ? '旧目录导入' : '');
const datasets = [...new Set(P.cases.map(c => c.dataset))];
let cur = P.runs.length - 1, cat = '', open = -1, shown = [];
function el(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined && v !== false) k === 'class' ? n.className = v : k.startsWith('on') ? n.addEventListener(k.slice(2), v) : n.setAttribute(k, v);
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) n.append(kid.nodeType ? kid : String(kid));
  return n;
}
const res = (ri, id) => P.results[P.runs[ri].key][id];
/** One repetition of a case result (the first by default); null when the case has none. */
const det = (r, i) => r && r.reps ? r.reps[Math.min(i || 0, r.reps.length - 1)] : null;
const gradedReps = r => r && r.reps ? r.reps.filter(x => x.state === 'graded') : [];
const fmt = n => Number.isInteger(n) ? String(n) : n.toFixed(1);
/** Every repetition counts: full or operation-only when every graded one was, failed when every one failed, else partial. */
function category(r) {
  if (!r || r.state !== 'graded') return 'other';
  if (r.fullShare === 1) return 'full';
  if (r.opShare === 1) return 'only';
  const ops = gradedReps(r).map(x => x.op);
  if (ops.every(o => o === 'failed')) return 'fail';
  if (ops.every(o => o === 'unassessed')) return 'other';
  return 'partial';
}
const label = r => !r ? '—' : r.state !== 'graded' ? STATE[r.state] : null;
function gradeChip(g) {
  const cls = g === 'passed' ? 'full' : g === 'partial' ? 'partial' : g === 'failed' ? 'fail' : 'other';
  return el('span', {class:'chip ' + cls}, GRADE[g]);
}
/** One grade, or with several graded repetitions how many of them passed. */
function chip(r, which) {
  const l = label(r); if (l) return el('span', {class:'chip other'}, l);
  const gs = gradedReps(r).map(x => x[which]);
  if (gs.length === 1) return gradeChip(gs[0]);
  const n = gs.filter(g => g === 'passed').length;
  return el('span', {class:'chip ' + (n === gs.length ? 'full' : n ? 'partial' : 'fail')}, '通过 ' + n + '/' + gs.length);
}
const repChip = (x, which) => x.state === 'graded' ? gradeChip(x[which]) : el('span', {class:'chip other'}, STATE.ungraded);
/** The blocker of the first repetition that did not fully pass. */
const blockerOf = r => { const x = r && r.reps ? r.reps.find(x => x.blocker && !(x.op === 'passed' && x.ans === 'passed')) : null; return x ? x.blocker : null; };
/** Like the Markdown report: a case with several repetitions adds its pass shares. */
function tally(ri, cases) {
  let op = 0, full = 0, ran = 0, graded = 0, repeated = 0;
  for (const c of cases) { const r = res(ri, c.id); if (!r) continue; if (r.state === 'graded' || r.state === 'ungraded') ran++; if (r.repeats > 1) repeated++; if (r.state !== 'graded') continue; graded++; op += r.opShare; full += r.fullShare; }
  return {op, full, ran, graded, repeated};
}
function renderRuns() {
  $('runs').replaceChildren(...P.runs.map((r, i) => el('button', {'aria-pressed': String(i === cur), onclick: () => { cur = i; render(); }}, runName(r), el('small', {}, runSub(r) || r.runId))));
}
function renderScore() {
  const r = P.runs[cur], t = tally(cur, P.cases), parts = [];
  if (r.steps !== null) parts.push('平均 ' + r.steps.toFixed(1) + ' 步');
  if (r.secs !== null) parts.push('平均 ' + Math.round(r.secs) + ' 秒');
  if (r.cost !== null) parts.push('费用 ' + r.cost.toFixed(2) + ' 元');
  parts.push('尝试 ' + r.attempts + ' 次，基础设施故障 ' + r.infra + ' 次');
  const notes = [];
  if (t.ran < P.cases.length) notes.push('实际跑了 ' + t.ran + ' / ' + P.cases.length + ' 题。');
  if (t.repeated) notes.push(t.repeated + ' 题重复跑了多次，按各次的通过比例累加。');
  if (r.overlay) { const by = {}; for (const [id, run] of Object.entries(r.overlay)) (by[run] = by[run] || []).push(id); for (const [run, ids] of Object.entries(by)) notes.push(ids.join('、') + ' 取自重跑 ' + run + '。'); }
  if (r.legacy) notes.push('11 月 21 日的旧批次，用评测专用执行端跑，保护规则与生产入口不同。');
  $('score').replaceChildren(el('strong', {}, fmt(t.full) + ' / ' + P.cases.length), el('span', {}, '完整通过'), el('strong', {}, fmt(t.op)), el('span', {}, '操作通过'), el('span', {}, parts.join(' · ')), notes.length ? el('p', {class:'note'}, notes.join(' ')) : null);
}
function renderMetrics() {
  const counts = Object.fromEntries(CAT.map(([k]) => [k, 0]));
  for (const c of P.cases) counts[category(res(cur, c.id))]++;
  $('metrics').replaceChildren(...CAT.map(([k, name]) => el('button', {class:'metric', 'aria-pressed': String(cat === k), onclick: () => { cat = cat === k ? '' : k; render(); }}, el('span', {class:'metric-label'}, el('span', {class:'swatch ' + k}), name), el('span', {class:'num'}, counts[k]))));
}
function renderMap() {
  $('map').replaceChildren(...datasets.map(d => el('div', {class:'map-row'}, el('span', {class:'sourcename', title:d}, d),
    ...P.cases.filter(c => c.dataset === d).map(c => { const k = category(res(cur, c.id)); return el('button', {class:'cell ' + k + (cat && cat !== k ? ' dim' : ''), title: c.id + ' · ' + c.query, onclick: () => openCase(c.id)}, c.id.split('-')[1]); }))));
}
function renderCompare() {
  const groups = [...datasets.map(d => [d, P.cases.filter(c => c.dataset === d)]), ['跨 App', P.cases.filter(c => c.cross)], ['提交前停手', P.cases.filter(c => c.stop)], ['全部', P.cases]];
  const head = el('tr', {}, el('th', {}, '题集'), el('th', {}, '题数'), ...P.runs.map((r, i) => el('th', {class: i === cur ? 'sel' : null}, runName(r), el('br'), el('span', {class:'tiny'}, runSub(r)))));
  const rows = groups.map(([name, cs]) => el('tr', {}, el('td', {}, name), el('td', {class:'mono'}, cs.length), ...P.runs.map((r, i) => { const t = tally(i, cs); return el('td', {class:'mono' + (i === cur ? ' sel' : '')}, t.ran ? fmt(t.op) + ' / ' + fmt(t.full) + (t.ran < cs.length ? '（跑 ' + t.ran + '）' : '') : '未跑'); })));
  $('cmp').replaceChildren(el('thead', {}, head), el('tbody', {}, rows));
}
function filtered() {
  const q = $('search').value.trim().toLowerCase(), d = $('dataset').value, s = $('scope').value;
  return P.cases.filter(c => (!d || c.dataset === d) && (!s || (s === 'cross' ? c.cross : !!c.stop)) && (!cat || category(res(cur, c.id)) === cat)
    && (!q || (c.id + ' ' + c.apps.join(' ') + ' ' + c.query).toLowerCase().includes(q)));
}
function renderRows() {
  shown = filtered();
  $('rows').replaceChildren(...shown.map(c => {
    const r = res(cur, c.id), d = det(r), b = blockerOf(r);
    const thumb = d && d.shot ? el('span', {class:'thumb'}, el('img', {src: d.shot, alt: c.id + ' 结束画面', loading:'lazy'})) : el('span', {class:'thumb'}, '无图');
    const meta = el('div', {class:'meta'}, el('span', {}, c.dataset), el('span', {}, c.apps.join('、')), c.cross ? el('span', {class:'tag'}, '跨 App') : null, c.stop ? el('span', {class:'tag'}, '提交前停手') : null, r && r.from ? el('span', {class:'tag re'}, '重跑') : null, r && r.repeats > 1 ? el('span', {class:'tag'}, '重复 ' + r.repeats + ' 次') : null, b && category(r) !== 'full' ? el('span', {class:'tag'}, '受阻：' + b) : null);
    return el('tr', {tabindex:'0', onclick: () => openCase(c.id), onkeydown: e => { if (e.key === 'Enter') openCase(c.id); }},
      el('td', {}, el('span', {class:'id'}, c.id)), el('td', {}, el('div', {class:'task'}, thumb, el('div', {}, el('div', {class:'q'}, c.query), meta))),
      el('td', {}, el('span', {class:'cap'}, '操作'), chip(r, 'op')), el('td', {}, el('span', {class:'cap'}, '回答'), chip(r, 'ans')));
  }));
  $('empty').hidden = shown.length > 0;
  $('nrows').textContent = shown.length + ' / ' + P.cases.length;
  $('clear').hidden = !(cat || $('search').value || $('dataset').value || $('scope').value);
  $('bottom').textContent = '当前运行：' + P.runs[cur].runId;
}
/** Opens a case on repetition i (the first by default); the evidence sections show that repetition. */
function openCase(id, i) {
  const idx = P.cases.findIndex(c => c.id === id), c = P.cases[idx], r = res(cur, id), d = det(r, i); open = idx;
  const many = r && r.reps && r.reps.length > 1;
  const statusline = el('div', {class:'statusline'}, el('span', {}, '操作'), chip(r, 'op'), el('span', {}, '回答'), chip(r, 'ans'),
    d && d.status ? el('span', {class:'mono'}, (many ? '第 ' + (d.repeat + 1) + ' 次 · ' : '') + d.status + ' · ' + d.steps + ' 步' + (d.secs !== null ? ' · ' + Math.round(d.secs) + ' 秒' : '') + (d.cost !== null ? ' · ' + d.cost.toFixed(2) + ' 元' : '')) : null,
    d && d.blocker && !(d.op === 'passed' && d.ans === 'passed') ? el('span', {}, '受阻：' + d.blocker) : null);
  const reps = many ? el('div', {class:'sec'}, el('h3', {}, '各次重复（共 ' + r.reps.length + ' 次，点选查看）'),
    el('div', {class:'switches'}, r.reps.map((x, j) => el('button', {type:'button', 'aria-pressed': String(x === d), onclick: () => openCase(id, j)},
      '第 ' + (x.repeat + 1) + ' 次', el('small', {}, x.state === 'graded' ? '操作' + GRADE[x.op] + ' · 回答' + GRADE[x.ans] : STATE.ungraded))))) : null;
  const left = el('div', {},
    el('div', {class:'sec'}, el('h3', {}, '验收条件'), el('ul', {}, c.acceptance.map(a => el('li', {}, a))), c.stop ? el('p', {class:'tiny', style:'margin-top:6px'}, '提交前停手：' + c.stop) : null),
    el('div', {class:'sec'}, el('h3', {}, '交给用户的回复'), d && d.reply ? el('div', {class:'quoted'}, d.reply) : el('p', {class:'tiny'}, r ? (label(r) || '（空）') : '—')),
    ruleSection(d),
    el('div', {class:'sec'}, el('h3', {}, '评分理由'), many && d ? el('div', {class:'vs-chips'}, '这一次：操作', repChip(d, 'op'), '回答', repChip(d, 'ans')) : null, el('p', {}, d && d.reason ? d.reason : (r ? (label(r) || (d && d.state !== 'graded' ? STATE.ungraded : '—')) : '—')), r && r.from ? el('p', {class:'tiny', style:'margin-top:6px'}, '这题取自重跑 ' + r.from + '。') : null),
    d && d.dir ? el('div', {class:'sec'}, el('h3', {}, '证据目录'), el('p', {class:'mono tiny'}, el('a', {href: d.dir + '/', target:'_blank', rel:'noopener'}, d.dir))) : null);
  const right = el('div', {class:'shot'}, d && d.shot ? [el('a', {href: d.shotFile, target:'_blank', rel:'noopener'}, el('img', {src: d.shot, alt: id + ' 结束画面'})), el('p', {}, d.shotFile.split('/').pop() + ' · 点图看原图（需与运行目录在同一台电脑上）')] : el('p', {}, '这次尝试没有截图'));
  $('d-title').textContent = id + ' · ' + c.dataset + ' · ' + runName(P.runs[cur]);
  $('d-body').replaceChildren(el('div', {class:'tiny'}, c.apps.join('、')), el('p', {class:'d-query'}, c.query), statusline, reps, el('div', {class:'grid2'}, left, right), compareRuns(id));
  const pos = shown.findIndex(x => x.id === id);
  $('prev').disabled = pos <= 0; $('next').disabled = pos < 0 || pos >= shown.length - 1;
  $('pos').textContent = pos >= 0 ? (pos + 1) + ' / ' + shown.length : '';
  if (!$('drawer').open) $('drawer').showModal();
  $('d-body').scrollTop = 0;
}
/** Which guard rules fired in this attempt, and what ended it. */
function ruleSection(r) {
  if (!r || !r.status) return null;
  const byRule = r.status === 'blocked' || r.status === 'waiting_user';
  const hits = r.rules || [];
  return el('div', {class:'sec'}, el('h3', {}, '规则与结束原因'),
    el('p', {}, '结束方式：' + (STATUS[r.status] || r.status) + (r.stopRule ? '，停在「' + r.stopRule.name + '」' : '')),
    r.stopRule ? el('p', {class:'tiny'}, r.stopRule.note) : null,
    hits.length ? el('ul', {style:'margin-top:6px'}, hits.map(h => el('li', {}, (RULE[h.code] || h.code) + ' ', el('span', {class:'mono tiny'}, h.code), ' · ' + h.where + ' · ' + h.n + ' 次'))) : el('p', {class:'tiny'}, '途中没有触发保护规则。'),
    hits.length ? el('p', {class:'tiny', style:'margin-top:6px'}, byRule ? '最后一次拦截结束了这题；之前的只把原因告诉模型，让它换一步继续。' : '这些拦截只把原因告诉模型，让它换一步继续，没有因此结束这题。') : null);
}
/** One line per run card: how the attempt ended and which rules fired. */
function ruleLine(x) {
  if (!x || !x.status) return null;
  const n = {}; for (const h of x.rules || []) n[h.code] = (n[h.code] || 0) + h.n;
  const hits = Object.entries(n).map(([c, k]) => (RULE[c] || c) + '×' + k);
  return el('p', {class:'vs-reason'}, '结束：' + (STATUS[x.status] || x.status) + (x.stopRule ? ' · ' + x.stopRule.name : '') + (hits.length ? ' · 拦截 ' + hits.join('、') : ''));
}
/** Long text clamped to a few lines, with a toggle to show all of it. */
function clamped(cls, text) {
  const box = el('div', {class: cls + ' clamp'}, text);
  if (text.length < 120 && text.split('\n').length < 5) return [box];
  const more = el('button', {class:'linkish', type:'button', onclick: () => { const on = box.classList.toggle('clamp'); more.textContent = on ? '展开全文' : '收起'; }}, '展开全文');
  return [box, more];
}
/** Every run's grades, reply and grading reason for one case, side by side. */
function compareRuns(id) {
  return el('section', {class:'sec vs-sec'}, el('h3', {}, '各运行对照：评分、结束原因、回复与评分理由'), el('div', {class:'vs-grid'}, P.runs.map((run, i) => {
    const x = res(i, id), xd = det(x), b = blockerOf(x), here = i === cur;
    return el('div', {class:'vs-item' + (here ? ' sel' : '')},
      el('div', {class:'vs-head'}, el('strong', {}, runName(run)), here ? el('span', {class:'tiny'}, '当前') : el('button', {class:'linkish', type:'button', onclick: () => { cur = i; render(); openCase(id); }}, '切到这个运行')),
      el('div', {class:'vs-chips'}, '操作', chip(x, 'op'), '回答', chip(x, 'ans'), b && category(x) !== 'full' ? '受阻：' + b : null),
      x && x.reps && x.reps.length > 1 ? el('p', {class:'vs-reason'}, '共 ' + x.reps.length + ' 次重复，下面是第 1 次的结束原因、回复和评分理由。') : null,
      ruleLine(xd),
      xd && xd.reply ? clamped('quoted', xd.reply) : el('p', {class:'vs-reason'}, x ? (label(x) || '（没有回复）') : '—'),
      xd && xd.reason ? clamped('vs-reason', '评分理由：' + xd.reason) : null);
  })));
}
function step(d) { const pos = shown.findIndex(x => x.id === P.cases[open].id); const n = shown[pos + d]; if (n) openCase(n.id); }
function render() { renderRuns(); renderScore(); renderMetrics(); renderMap(); renderCompare(); renderRows(); }
$('dataset').replaceChildren(el('option', {value:''}, '全部题集'), ...datasets.map(d => el('option', {value:d}, d)));
for (const id of ['search', 'dataset', 'scope']) $(id).addEventListener('input', renderRows);
$('clear').addEventListener('click', () => { cat = ''; $('search').value = ''; $('dataset').value = ''; $('scope').value = ''; render(); });
$('d-close').addEventListener('click', () => $('drawer').close());
$('drawer').addEventListener('click', e => { if (e.target === $('drawer')) $('drawer').close(); });
$('prev').addEventListener('click', () => step(-1)); $('next').addEventListener('click', () => step(1));
document.addEventListener('keydown', e => { if (!$('drawer').open) return; if (e.key === 'ArrowLeft') step(-1); if (e.key === 'ArrowRight') step(1); });
$('asof').textContent = '生成于 ' + new Date(P.generatedAt).toLocaleString('zh-CN', {hour12:false});
$('intro').textContent = P.title + ' · ' + P.cases.length + ' 题 · ' + datasets.length + ' 个题集 · ' + P.runs.length + ' 个运行';
render();
})();
</script>
</body></html>
`;
