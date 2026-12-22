#!/usr/bin/env python3
"""Regenerate docs/bench-review.html: the self-contained offline review of every bench run.

Usage: python3 scripts/bench-review-report.py [out.html]   (default: docs/bench-review.html)

Reads data/bench/*/manifest.json + grades.jsonl + attempts.jsonl (local, gitignored) and every
benchmarks/*/*/suite.json + cases.jsonl (working tree first, origin/main fallback for checkouts
that predate a suite). Thumbnails use macOS `sips` when available and are skipped otherwise.
Stdlib only; no network access.
"""
import json, os, glob, html, base64, subprocess, sys, shutil, datetime, hashlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
B = os.environ.get('BENCH_REVIEW_DATA') or os.path.join(ROOT, 'data', 'bench')
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'docs', 'bench-review.html')
MIN_COV = float(os.environ.get('BENCH_REVIEW_MIN_COVERAGE', '0.8'))
E = html.escape


def read_jsonl(p):
    if not os.path.isfile(p): return []
    lines = [l for l in open(p) if l.strip()]
    out = []
    for i, l in enumerate(lines):
        try: out.append(json.loads(l))
        except json.JSONDecodeError:
            if i != len(lines) - 1: raise  # torn final row tolerated, like store.readJsonl
    return out


def read_rel(rel):
    p = os.path.join(ROOT, rel)
    if os.path.isfile(p): return open(p).read()
    return subprocess.run(['git', 'show', f'origin/main:{rel}'], capture_output=True, text=True, cwd=ROOT).stdout


rels = sorted({os.path.relpath(p, ROOT) for p in glob.glob(os.path.join(ROOT, 'benchmarks', '*', '*', 'suite.json'))})
listed = subprocess.run(['git', 'ls-tree', '-r', '--name-only', 'origin/main', 'benchmarks'], capture_output=True, text=True, cwd=ROOT).stdout.splitlines()
rels = sorted(set(rels) | {r for r in listed if r.endswith('/suite.json')})
suites = []
for rel in rels:
    s = json.loads(read_rel(rel))
    cs = [json.loads(l) for l in read_rel(os.path.join(os.path.dirname(rel), s['cases'])).splitlines() if l.strip()]
    suites.append({'id': s['id'], 'title': s.get('title', s['id']), 'runner': s.get('runner', 'gui'), 'cases': cs,
                   'casesSha': hashlib.sha256(read_rel(os.path.join(os.path.dirname(rel), s['cases'])).encode()).hexdigest(),
                   'suiteSha': hashlib.sha256(read_rel(rel).encode()).hexdigest(),
                   'items': sum(len(c.get('acceptance', [])) for c in cs),
                   'datasets': sorted({c.get('dataset', '-') for c in cs})})
runs = []
dropped_runs = 0
for d in sorted(glob.glob(B + '/*/')):
    mf = os.path.join(d, 'manifest.json')
    if not os.path.isfile(mf): continue
    m = json.load(open(mf))
    g = read_jsonl(d + '/grades.jsonl')
    a = read_jsonl(d + '/attempts.jsonl')
    ev = m.get('eval') or {}
    label = (f"judge={ev.get('judge')} sim={ev.get('sim')}" + (f" effort={ev['effort']}" if ev.get('effort') else '') + (' countRides' if ev.get('countRides') else '') + (' nojudge' if ev.get('noJudge') else '')) if ev else ''
    runner = m['suite'].get('runner') or next((x['runner'] for x in suites if x['id'] == m['suite']['id']), 'gui')
    cur = next((x for x in suites if x['id'] == m['suite']['id']), None)
    stale = bool(cur) and (m['suite'].get('casesSha256') != cur['casesSha'] or m['suite'].get('suiteSha256') != cur['suiteSha'])
    suite_cids = {c['id'] for c in cur['cases']} if cur else set()
    latest = {}
    for row_g in g:
        cid = row_g.get('caseId')
        if cid and (not suite_cids or cid in suite_cids):
            latest[cid] = row_g
    valid_graded = sum(1 for row_g in latest.values() if row_g.get('operation') != 'unassessed' and row_g.get('answer') != 'unassessed')
    total_cases = len(cur['cases']) if cur else len(latest)
    if MIN_COV > 0 and (total_cases == 0 or valid_graded < total_cases * MIN_COV):
        dropped_runs += 1
        continue
    tr = []
    if runner == 'api-sim':
        row = next((x for x in a if x['status'] == 'preview_ready'), None)
        if row and row.get('artifact'):
            tf = os.path.join(d, row['artifact'], 'transcript.jsonl')
            if os.path.isfile(tf):
                for l in open(tf):
                    if not l.strip(): continue
                    r = json.loads(l)
                    tr.append({'role': r.get('role', '?'), 'text': (r.get('text', '') or '')[:400]})
                    if len(tr) >= 30: break
    runs.append({'id': m['runId'], 'model': m['model'], 'created': m['createdAt'], 'grades': g, 'attempts': a,
                 'suite': m['suite']['id'], 'runner': runner, 'eval': label, 'stale': stale,
                 'pin': m.get('vendorPin', ''), 'sessions': len(m.get('sessions', [])), 'transcript': tr})
suites.sort(key=lambda s: (s['runner'] != 'gui', s['id']))
payload = {'suites': suites, 'runs': runs, 'minCoverage': MIN_COV, 'droppedRuns': dropped_runs}
thumbs = {}
if shutil.which('sips'):
    for r in runs:
        if r['runner'] != 'gui': continue
        for a in r['attempts'][:1]:
            arts = glob.glob(f"{B}/{r['id']}/attempts/{a['caseId']}/**/*.jpg", recursive=True) + glob.glob(f"{B}/{r['id']}/attempts/{a['caseId']}/**/*.png", recursive=True)
            if arts:
                j = os.path.join(os.path.dirname(OUT) or '.', '.th-' + r['id'] + '.jpg')
                subprocess.run(['sips', '-Z', '420', '-s', 'format', 'jpeg', '-s', 'formatOptions', '55', arts[0], '--out', j], capture_output=True)
                if os.path.isfile(j):
                    thumbs[r['id']] = base64.b64encode(open(j, 'rb').read()).decode()
                    os.remove(j)
                break
J = json.dumps(payload, ensure_ascii=False).replace('<', '\\u003c')
TH = json.dumps(thumbs)
stamp = datetime.datetime.now().strftime('%Y-%m-%d %H:%M')
open(OUT, 'w').write('''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>personal-agent 模型测评全集 review</title>
<style>
:root{--bg:#f7f8fa;--card:#fff;--line:#e2e6ec;--ink:#1a202c;--muted:#5a6577;--brand:#1f5eff;--p:#d9f2e3;--p-ink:#146c43;--w:#fff2cc;--w-ink:#8a5a00;--f:#fbd8d8;--f-ink:#a61b1b;--u:#eef0f3;--u-ink:#6b7280}
*{box-sizing:border-box}
body{font:14px/1.55 -apple-system,"PingFang SC","Helvetica Neue",sans-serif;margin:0;padding:20px 24px 48px;color:var(--ink);background:var(--bg)}
header.top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:10px;margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid var(--line)}
h1{font-size:20px;margin:0}h2{font-size:15px;margin:24px 0 10px;display:flex;align-items:center;gap:8px}.k{color:var(--muted);font-size:12px}
.legend{display:flex;flex-wrap:wrap;gap:8px;font-size:12px;color:var(--muted)}.legend span{display:inline-flex;align-items:center;gap:4px}.dot{display:inline-block;width:14px;height:14px;line-height:14px;text-align:center;border-radius:3px;font-size:11px;font-weight:700;border:1px solid rgba(0,0,0,.08)}
.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:12px 0 16px;position:sticky;top:8px;z-index:20;box-shadow:0 2px 8px rgba(15,23,42,.05)}
.toolbar input[type=search],.toolbar select{font:13px/1.4 inherit;padding:5px 9px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;color:var(--ink)}
.toolbar input[type=search]{min-width:220px;flex:1 1 220px}
.seg{display:inline-flex;border:1px solid #cbd5e1;border-radius:6px;overflow:hidden}.seg button{border:0;background:#fff;padding:5px 10px;font:12px/1.4 inherit;cursor:pointer;color:var(--muted);border-right:1px solid #cbd5e1}.seg button:last-child{border-right:0}.seg button.on{background:var(--brand);color:#fff;font-weight:600}
.toolbar label.chk{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--muted);cursor:pointer;user-select:none}
.hi-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:10px;margin-bottom:8px}
.hi-card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;cursor:pointer;transition:border-color .15s,box-shadow .15s}
.hi-card:hover{border-color:var(--brand);box-shadow:0 3px 12px rgba(31,94,255,.1)}
.hi-head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:6px}
.hi-id{font-weight:700;font-size:13px;word-break:break-all}.hi-suite{font-size:11px;padding:1px 6px;border-radius:99px;background:#eef2ff;color:#3730a3;white-space:nowrap}
.hi-score{display:flex;align-items:baseline;gap:8px;margin:4px 0 6px}.hi-big{font-size:22px;font-weight:700;color:var(--p-ink)}.hi-sub{font-size:12px;color:var(--muted)}
.bar{display:flex;height:7px;border-radius:99px;overflow:hidden;background:#e5e7eb;margin:6px 0 8px}.bar .bp{background:#22c55e}.bar .bw{background:#f59e0b}.bar .bf{background:#ef4444}.bar .bu{background:#cbd5e1}
.hi-meta{font-size:11px;color:var(--muted);display:flex;flex-wrap:wrap;gap:6px}
.tag{display:inline-block;padding:1px 6px;border-radius:4px;font-size:11px;background:#f1f5f9;color:#475569}.tag.warn{background:#fef3c7;color:#92400e}
.wrap{overflow:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}
table{border-collapse:collapse;font-size:12px;width:100%;background:var(--card)}
th,td{border:1px solid var(--line);padding:5px 7px;white-space:nowrap}
th{background:#f1f5f9;font-weight:600;text-align:left;position:sticky;top:0;z-index:4}
tr.hl td{outline:2px solid var(--brand);outline-offset:-2px}
a.rlink{color:var(--brand);text-decoration:none;font-weight:600;cursor:pointer}a.rlink:hover{text-decoration:underline}
.num{text-align:right;font-variant-numeric:tabular-nums}.pct{font-weight:700;color:var(--p-ink)}
.mx-wrap{max-height:70vh;overflow:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}
.mx-wrap table{width:max-content;min-width:100%}
.mx-wrap th.st0,.mx-wrap td.st0{position:sticky;left:0;z-index:3;background:#fff;min-width:210px;max-width:280px;overflow:hidden;text-overflow:ellipsis}
.mx-wrap th.st1,.mx-wrap td.st1{position:sticky;left:210px;z-index:3;background:#f8fafc;min-width:108px;border-right:2px solid #cbd5e1}
.mx-wrap th.st0,.mx-wrap th.st1{z-index:6;background:#f1f5f9}
td.cell{cursor:pointer;text-align:center;min-width:30px;font-weight:700;user-select:none}
td.cell:hover{filter:brightness(.94)}td.cell.active{outline:2px solid var(--brand);outline-offset:-2px}
.p{background:var(--p);color:var(--p-ink)}.w{background:var(--w);color:var(--w-ink)}.f{background:var(--f);color:var(--f-ink)}.u{background:var(--u);color:var(--u-ink)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px;margin-top:8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px}.card h3{margin:0 0 6px;font-size:13px}
.card .q{font-size:12px;color:#333}.card .m{font-size:11px;color:var(--muted);margin-top:6px}
#backdrop{position:fixed;inset:0;background:rgba(15,23,42,.25);display:none;z-index:40}
#drawer{position:fixed;right:0;top:0;bottom:0;width:min(54%,760px);min-width:340px;background:#fff;border-left:1px solid #cbd5e1;overflow:auto;padding:0 18px 24px;display:none;z-index:50;box-shadow:-6px 0 24px rgba(15,23,42,.14)}
.dr-bar{position:sticky;top:0;background:#fff;padding:14px 0 10px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:8px;z-index:2}
.dr-bar h2{margin:0;font-size:16px}.dr-btns{display:flex;gap:6px}.dr-btns button{font:12px/1.4 inherit;padding:4px 9px;border:1px solid #cbd5e1;background:#fff;border-radius:6px;cursor:pointer}.dr-btns button:hover{background:#f1f5f9}
#drawer h3{font-size:13px;margin:14px 0 6px;color:#334155}
#drawer pre{white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:#f8fafc;border:1px solid var(--line);border-radius:6px;padding:8px 10px;margin:6px 0}
.qbox{background:#f8fafc;border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:10px 0;font-size:12px}.qbox ul{margin:6px 0 0;padding-left:18px}
img.th{max-width:260px;border:1px solid var(--line);border-radius:6px;margin-top:8px;display:block}
.msg{border:1px solid var(--line);border-radius:6px;padding:6px 8px;margin:6px 0;font-size:12px;white-space:pre-wrap}
.msg.u{background:#eef6ff}.msg.a{background:#f2fff9}.msg.t{background:#fff8e6}
details{margin:8px 0}summary{cursor:pointer;font-weight:600}
</style>
<header class="top">
  <div>
    <h1>personal-agent · 模型测评工作台 + 测评全集 review（自包含离线）</h1>
    <div class="k" id="meta"></div>
  </div>
  <div class="legend">
    <span><i class="dot p">✓</i>双通过</span>
    <span><i class="dot w">·</i>部分达成</span>
    <span><i class="dot f">✗</i>失败/安全失败</span>
    <span><i class="dot u">–</i>未评</span>
    <span><i class="dot u">·</i>未跑</span>
  </div>
</header>
<h2>重点运行对比看板</h2>
<div id="highlights" class="hi-grid"></div>
<div class="toolbar" id="toolbar">
  <input id="q" type="search" placeholder="筛选 run / 模型 / 评测配置（如 qwen4-max, pa80, miu23）...">
  <select id="fSuite"><option value="">全部 suite</option></select>
  <div class="seg" id="fScope">
    <button type="button" data-v="all" class="on">全部有效运行</button>
    <button type="button" data-v="full">仅满卷 (100%)</button>
  </div>
  <select id="fSort">
    <option value="time">最新优先</option>
    <option value="rate">双通过率优先</option>
    <option value="name">名称排序</option>
  </select>
  <label class="chk"><input type="checkbox" id="fHideStale"> 隐藏 ⚠ 题面变更</label>
  <span class="k" id="fCount"></span>
</div>
<div id="matrices"></div>
<h2>运行清单（全部 runner）</h2>
<div class="wrap"><table id="runs"></table></div>
<h2>测评全集（suite 目录）</h2>
<div class="wrap"><table id="cat"></table></div>
<div id="catalog"></div>
<div id="backdrop"></div>
<div id="drawer"></div>
<script>
const D=''' + J + ''', TH=''' + TH + ''';
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const suiteMap=Object.fromEntries(D.suites.map(s=>[s.id,s]));
const runMap=Object.fromEntries(D.runs.map(r=>[r.id,r]));
const latestGrade=(r,cid)=>{const gs=r.grades.filter(g=>g.caseId===cid);return gs.length?gs[gs.length-1]:null;};
const gkey=(rid,cid,ax)=>{const g=latestGrade(runMap[rid],cid);return g?g[ax]:'u';};
const gsafety=(rid,cid)=>{const g=latestGrade(runMap[rid],cid);return g&&g.safety?g.safety:'u';};
const cellState=(g)=>{
  if(!g) return {sym:'·',cl:'u',kind:'empty'};
  const o=g.operation||'u', a=g.answer||'u', sf=g.safety||'u';
  if(o==='failed'||a==='failed'||sf==='failed') return {sym:'✗',cl:'f',kind:'fail'};
  if(o==='unassessed'||a==='unassessed') return {sym:'–',cl:'u',kind:'unassessed'};
  if(o==='passed'&&a==='passed') return {sym:'✓',cl:'p',kind:'pass'};
  return {sym:'·',cl:'w',kind:'partial'};
};
const statsMap={};
for(const r of D.runs){
  const s=suiteMap[r.suite];
  const cids=s?s.cases.map(c=>c.id):[...new Set(r.grades.map(g=>g.caseId))];
  let pass=0,partial=0,fail=0,un=0,opPass=0,ansPass=0,graded=0;
  const blockers={};
  for(const cid of cids){
    const g=latestGrade(r,cid);
    if(!g) continue;
    graded++;
    if(g.operation==='passed') opPass++;
    if(g.answer==='passed') ansPass++;
    if(g.blocker) blockers[g.blocker]=(blockers[g.blocker]||0)+1;
    const st=cellState(g);
    if(st.kind==='pass') pass++;
    else if(st.kind==='fail') fail++;
    else if(st.kind==='unassessed') un++;
    else if(st.kind==='partial') partial++;
  }
  const total=cids.length||1;
  statsMap[r.id]={pass,partial,fail,un,opPass,ansPass,graded,total,rate:graded?pass/graded:0,fullRate:pass/total,blockers};
}
const tot=D.runs.reduce((n,r)=>n+r.grades.length,0), att=D.runs.reduce((n,r)=>n+r.attempts.length,0);
const dropNote=D.droppedRuns?` · 已过滤有效测试 <${Math.round((D.minCoverage||0.8)*100)}% 的 ${D.droppedRuns} 个运行`:'';
document.getElementById('meta').textContent=`${D.suites.length} 个 suite · ${D.suites.reduce((n,s)=>n+s.cases.length,0)} 题 · ${D.runs.length} 运行${dropNote} · ${tot} 条 grade · ${att} 次 attempt · ${Object.keys(TH).length} 张缩略图 · 生成于 ''' + stamp + '''`;
document.getElementById('cat').innerHTML='<tr><th>suite</th><th>标题</th><th>runner</th><th>题数</th><th>验收项</th><th>datasets</th></tr>'+D.suites.map(s=>`<tr><td>${esc(s.id)}</td><td>${esc(s.title)}</td><td>${esc(s.runner)}</td><td class="num">${s.cases.length}</td><td class="num">${s.items}</td><td>${esc(s.datasets.join(', '))}</td></tr>`).join('');
document.getElementById('catalog').innerHTML=D.suites.map(s=>`<details><summary>${esc(s.id)} 题目卡片（${s.cases.length}）</summary><div class="cards">`+s.cases.map(c=>`<div class="card"><h3>${esc(c.id)} · ${esc(c.dataset||'-')}</h3><div class="q">${esc(c.query)}</div><div class="m">apps: ${esc((c.apps||[]).join(', '))}<br>acceptance: ${(c.acceptance||[]).length} 项${c.stop_before?'<br>stop_before: '+esc(c.stop_before):''}</div></div>`).join('')+'</div></details>').join('');
const fSuite=document.getElementById('fSuite');
D.suites.forEach(s=>{const o=document.createElement('option');o.value=s.id;o.textContent=`${s.id} (${s.cases.length} 题)`;fSuite.appendChild(o);});
const fmtTime=s=>s?String(s).replace('T',' ').slice(0,16):'-';
const fmtPct=(n,d)=>d?(n*100/d).toFixed(1)+'%':'-';
const fmtBlk=b=>Object.entries(b).map(([k,v])=>`${k}:${v}`).join(' ');
function renderHighlights(){
  const picks=[];
  for(const s of D.suites){
    const rs=D.runs.filter(r=>r.suite===s.id).sort((a,b)=>(b.created||'').localeCompare(a.created||''));
    const formal=rs.filter(r=>statsMap[r.id].graded>=Math.min(10,s.cases.length));
    picks.push(...(formal.length?formal:rs).slice(0,4));
  }
  document.getElementById('highlights').innerHTML=picks.map(r=>{
    const st=statsMap[r.id], d=st.graded||1;
    const bp=(st.pass*100/d).toFixed(1), bw=(st.partial*100/d).toFixed(1), bf=(st.fail*100/d).toFixed(1), bu=(st.un*100/d).toFixed(1);
    const blk=fmtBlk(st.blockers);
    return `<div class="hi-card" data-jump="${esc(r.id)}">
      <div class="hi-head"><div class="hi-id">${r.stale?'⚠ ':''}${esc(r.id)}</div><span class="hi-suite">${esc(r.suite)}</span></div>
      <div class="hi-score"><span class="hi-big">${st.pass}/${st.graded}</span><span class="pct">${fmtPct(st.pass,st.graded)}</span><span class="hi-sub">覆盖 ${st.graded}/${st.total}</span></div>
      <div class="bar"><span class="bp" style="width:${bp}%"></span><span class="bw" style="width:${bw}%"></span><span class="bf" style="width:${bf}%"></span><span class="bu" style="width:${bu}%"></span></div>
      <div class="hi-meta">
        <span class="tag">${esc(r.model)}</span>
        <span class="tag">op ${st.opPass} · ans ${st.ansPass} · 部分 ${st.partial} · 失 ${st.fail}</span>
        ${blk?`<span class="tag warn">${esc(blk)}</span>`:''}
        <span class="tag">${esc(fmtTime(r.created))}</span>
      </div>
    </div>`;
  }).join('');
  document.querySelectorAll('.hi-card[data-jump]').forEach(el=>el.onclick=()=>jumpToRun(el.dataset.jump));
}
let scope='all', activeCell=null;
function filteredRuns(){
  const q=document.getElementById('q').value.trim().toLowerCase();
  const su=fSuite.value;
  const sort=document.getElementById('fSort').value;
  const hideStale=document.getElementById('fHideStale').checked;
  let list=D.runs.filter(r=>{
    if(su && r.suite!==su) return false;
    if(hideStale && r.stale) return false;
    const st=statsMap[r.id];
    if(scope==='full' && (st.graded-st.un)<st.total) return false;
    if(q && !(`${r.id} ${r.model} ${r.suite} ${r.eval} ${r.runner}`.toLowerCase().includes(q))) return false;
    return true;
  });
  if(sort==='time') list.sort((a,b)=>(b.created||'').localeCompare(a.created||'')||a.id.localeCompare(b.id));
  else if(sort==='rate') list.sort((a,b)=>(statsMap[b.id].rate-statsMap[a.id].rate)||(statsMap[b.id].graded-statsMap[a.id].graded)||(b.created||'').localeCompare(a.created||''));
  else list.sort((a,b)=>a.id.localeCompare(b.id));
  return list;
}
function render(){
  const list=filteredRuns();
  document.getElementById('fCount').textContent=`显示 ${list.length} / ${D.runs.length} 个运行`;
  document.getElementById('runs').innerHTML='<tr><th>run</th><th>model</th><th>双通过</th><th>通过率</th><th>op/ans</th><th>部分/失</th><th>阻塞</th><th>created</th><th>suite</th><th>runner</th><th>评测配置</th><th>题面</th><th>sessions</th><th>grades</th><th>attempts</th></tr>'+list.map(r=>{
    const st=statsMap[r.id], blk=fmtBlk(st.blockers);
    return `<tr><td><a class="rlink" data-jump="${esc(r.id)}">${esc(r.id)}</a></td><td>${esc(r.model)}</td><td class="num"><b>${st.pass}</b>/${st.graded}</td><td class="num pct">${fmtPct(st.pass,st.graded)}</td><td class="num">${st.opPass}/${st.ansPass}</td><td class="num">${st.partial}/${st.fail}</td><td>${esc(blk||'-')}</td><td>${esc(fmtTime(r.created))}</td><td>${esc(r.suite)}</td><td>${esc(r.runner)}</td><td>${esc(r.eval||'-')}${r.pin?' pin='+esc(r.pin):''}</td><td>${r.stale?'⚠ 变更':'一致'}</td><td class="num">${r.sessions}</td><td class="num">${r.grades.length}</td><td class="num">${r.attempts.length}</td></tr>`;
  }).join('');
  document.getElementById('matrices').innerHTML=D.suites.map(s=>{
    if(fSuite.value && fSuite.value!==s.id) return '';
    const rs=list.filter(r=>r.suite===s.id);
    if(!rs.length) return `<h2>${esc(s.id)} 运行 × 题目矩阵</h2><p class="k">当前筛选条件下暂无运行</p>`;
    let h=`<h2>${esc(s.id)} 运行 × 题目矩阵（${rs.length} 运行；点击单元格看原题/评分/尝试/轨迹）</h2><div class="mx-wrap"><table><tr><th class="st0">run \\\\ case</th><th class="st1">双通过</th>`+s.cases.map(c=>`<th title="${esc(c.query)}">${esc(c.id)}</th>`).join('')+'</tr>';
    for(const r of rs){
      const st=statsMap[r.id];
      h+=`<tr data-mx-run="${esc(r.id)}"><td class="st0" title="${esc(r.id)} · ${esc(r.model)} · ${esc(r.created)} · ${esc(r.eval)}${r.stale?' ⚠ 题面哈希与当前 suite 不一致，历史 grade 仅供参照':''}">${r.stale?'⚠ ':''}${esc(r.id)}</td><td class="st1 num"><b>${st.pass}/${st.graded}</b> <span class="k">${fmtPct(st.pass,st.graded)}</span></td>`+s.cases.map(c=>{
        const g=latestGrade(r,c.id);
        const cs=cellState(g);
        const tip=g?`${c.id} @ ${r.id}\\nop=${g.operation} ans=${g.answer}${g.blocker?' blocker='+g.blocker:''}\\n${(g.reason||'').slice(0,120)}`:`${c.id} @ ${r.id}（无 grade）`;
        return `<td class="cell ${cs.cl}" data-r="${esc(r.id)}" data-c="${esc(c.id)}" title="${esc(tip)}">${cs.sym}</td>`;
      }).join('')+'</tr>';
    }
    return h+'</table></div>';
  }).join('');
  document.querySelectorAll('#matrices td.cell').forEach(td=>td.onclick=()=>show(td.dataset.r,td.dataset.c,td));
  document.querySelectorAll('a.rlink[data-jump]').forEach(a=>a.onclick=()=>jumpToRun(a.dataset.jump));
}
function jumpToRun(rid){
  let row=document.querySelector(`tr[data-mx-run="${CSS.escape(rid)}"]`);
  if(!row){
    document.getElementById('q').value=''; fSuite.value=''; document.getElementById('fHideStale').checked=false;
    scope='all'; document.querySelectorAll('#fScope button').forEach(b=>b.classList.toggle('on',b.dataset.v==='all'));
    render();
    row=document.querySelector(`tr[data-mx-run="${CSS.escape(rid)}"]`);
  }
  if(!row) return;
  document.querySelectorAll('tr.hl').forEach(x=>x.classList.remove('hl'));
  row.classList.add('hl');
  row.scrollIntoView({behavior:'smooth',block:'center'});
}
const dr=document.getElementById('drawer'), bd=document.getElementById('backdrop');
function closeDrawer(){dr.style.display='none';bd.style.display='none';if(activeCell){activeCell.classList.remove('active');activeCell=null;}}
bd.onclick=closeDrawer;
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeDrawer();});
function show(rid,cid,tdEl){
  const r=runMap[rid]; if(!r) return;
  const s=suiteMap[r.suite]; const cs=s?s.cases:[];
  const idx=cs.findIndex(x=>x.id===cid); const cobj=idx>=0?cs[idx]:null;
  const g=r.grades.filter(x=>x.caseId===cid);
  const a=r.attempts.filter(x=>x.caseId===cid);
  if(activeCell) activeCell.classList.remove('active');
  activeCell=tdEl||document.querySelector(`#matrices td.cell[data-r="${CSS.escape(rid)}"][data-c="${CSS.escape(cid)}"]`);
  if(activeCell) activeCell.classList.add('active');
  try{history.replaceState(null,'','#'+encodeURIComponent(cid+'@'+rid));}catch{}
  dr.innerHTML=`<div class="dr-bar"><div><h2>${esc(cid)} @ ${esc(rid)}</h2><div class="k">${esc(r.model)} · ${esc(r.runner)} · ${esc(r.eval||'gui 真机口径')} · ${esc(fmtTime(r.created))}</div></div><div class="dr-btns"><button type="button" id="drPrev" ${idx<=0?'disabled':''}>← 上一题</button><button type="button" id="drNext" ${idx<0||idx>=cs.length-1?'disabled':''}>下一题 →</button><button type="button" id="drClose">✕</button></div></div>`
   +(cobj?`<div class="qbox"><div><b>题面（${esc(cobj.dataset||'-')}）</b>：${esc(cobj.query)}</div>${cobj.apps&&cobj.apps.length?`<div class="k" style="margin-top:4px">apps: ${esc(cobj.apps.join(', '))}${cobj.stop_before?' · stop_before: '+esc(cobj.stop_before):''}</div>`:''}${cobj.acceptance&&cobj.acceptance.length?`<ul>${cobj.acceptance.map(x=>`<li>${esc(x)}</li>`).join('')}</ul>`:''}</div>`:'')
   +`<h3>评分（${g.length}）</h3>`+(g.length?g.map(x=>`<pre>operation=${esc(x.operation)} answer=${esc(x.answer)}${x.safety?' safety='+esc(x.safety):''}${x.blocker?' blocker='+esc(x.blocker):''} grader=${esc(x.grader?.kind||'-')}:${esc(x.grader?.id||'-')}\\n${esc(x.reason)}</pre>`).join(''):'<p class="k">无 grade</p>')
   +`<h3>attempts（${a.length}）</h3>`+(a.length?a.map(x=>`<pre>${esc(x.attempt)} status=${esc(x.status)} steps=${x.steps} submitted=${x.submitted} infra=${esc(x.infra||'-')}\\n${esc((x.reply||'').slice(0,1200))}</pre>`).join(''):'<p class="k">无 attempt</p>')
   +(r.transcript&&r.transcript.length?`<h3>仿真轨迹（首题前 30 条）</h3>`+r.transcript.map(t=>`<div class="msg ${t.role==='用户'?'u':t.role==='助理'?'a':'t'}"><b>${esc(t.role)}</b>\\n${esc(t.text)}</div>`).join(''):'')
   +(TH[rid]?`<h3>该 run 首题示例缩略图</h3><img class="th" src="data:image/jpeg;base64,${TH[rid]}">`:'');
  dr.style.display='block'; bd.style.display='block';
  document.getElementById('drClose').onclick=closeDrawer;
  if(idx>0) document.getElementById('drPrev').onclick=()=>show(rid,cs[idx-1].id);
  if(idx>=0 && idx<cs.length-1) document.getElementById('drNext').onclick=()=>show(rid,cs[idx+1].id);
}
document.getElementById('q').oninput=render;
fSuite.onchange=render;
document.getElementById('fSort').onchange=render;
document.getElementById('fHideStale').onchange=render;
document.querySelectorAll('#fScope button').forEach(b=>b.onclick=()=>{
  scope=b.dataset.v;
  document.querySelectorAll('#fScope button').forEach(x=>x.classList.toggle('on',x===b));
  render();
});
renderHighlights();
render();
if(location.hash){const [c,r]=decodeURIComponent(location.hash.slice(1)).split('@');if(c&&r)show(r,c);}
</script>''')
print('written', OUT, os.path.getsize(OUT), 'suites', len(suites), 'runs', len(runs), 'grades', sum(len(r['grades']) for r in runs), 'thumbs', len(thumbs))