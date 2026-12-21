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
    tr = []
    if runner == 'api-sim':
        row = next((x for x in a if x['status'] == 'preview_ready'), None)
        if row:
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
payload = {'suites': suites, 'runs': runs}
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
open(OUT, 'w').write('''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>personal-agent 模型测评全集 review</title>
<style>body{font:14px/1.55 -apple-system,"PingFang SC",sans-serif;margin:20px;color:#1a1a1a}
h1{font-size:19px}h2{font-size:15px;margin-top:26px}.k{color:#666;font-size:12px}
table{border-collapse:collapse;font-size:12px}th,td{border:1px solid #ddd;padding:4px 6px}th{background:#f6f8fa}
td.cell{cursor:pointer;text-align:center;min-width:26px}.p{background:#d9f2e3}.f{background:#fbd8d8}.u{background:#eee}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px}
.card{border:1px solid #ddd;border-radius:8px;padding:10px}.card h3{margin:0 0 6px;font-size:13px}
.card .q{font-size:12px;color:#333}.card .m{font-size:11px;color:#666;margin-top:6px}
#drawer{position:fixed;right:0;top:0;bottom:0;width:46%;background:#fff;border-left:1px solid #ccc;overflow:auto;padding:16px;display:none;box-shadow:-4px 0 14px rgba(0,0,0,.08)}
#drawer pre{white-space:pre-wrap;font-size:12px;background:#f6f8fa;border:1px solid #ddd;padding:8px}
img.th{max-width:220px;border:1px solid #ddd;border-radius:6px;margin-top:8px}
.msg{border:1px solid #ddd;border-radius:6px;padding:6px;margin:6px 0;font-size:12px;white-space:pre-wrap}
.msg.u{background:#eef6ff}.msg.a{background:#f2fff9}.msg.t{background:#fff8e6}
details{margin:8px 0}summary{cursor:pointer;font-weight:600}</style>
<h1>personal-agent · 模型测评 + 测评全集 review（自包含离线）</h1>
<div class="k" id="meta"></div>
<h2>测评全集（suite 目录）</h2><table id="cat"></table>
<div id="catalog"></div>
<h2>运行清单（全部 runner）</h2><table id="runs"></table>
<div id="matrices"></div>
<div id="drawer"></div>
<script>
const D=''' + J + ''', TH=''' + TH + ''';
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const tot=D.runs.reduce((n,r)=>n+r.grades.length,0), att=D.runs.reduce((n,r)=>n+r.attempts.length,0);
document.getElementById('meta').textContent=`${D.suites.length} 个 suite · ${D.suites.reduce((n,s)=>n+s.cases.length,0)} 题 · ${D.runs.length} 运行 · ${tot} 条 grade · ${att} 次 attempt · ${Object.keys(TH).length} 张缩略图 · 生成于 ''' + stamp + '''`;
document.getElementById('cat').innerHTML='<tr><th>suite</th><th>标题</th><th>runner</th><th>题数</th><th>验收项</th><th>datasets</th></tr>'+D.suites.map(s=>`<tr><td>${esc(s.id)}</td><td>${esc(s.title)}</td><td>${esc(s.runner)}</td><td>${s.cases.length}</td><td>${s.items}</td><td>${esc(s.datasets.join(', '))}</td></tr>`).join('');
document.getElementById('catalog').innerHTML=D.suites.map(s=>`<details ${s.runner==='api-sim'?'open':''}><summary>${esc(s.id)} 题目卡片（${s.cases.length}）</summary><div class="cards">`+s.cases.map(c=>`<div class="card"><h3>${esc(c.id)} · ${esc(c.dataset||'-')}</h3><div class="q">${esc(c.query)}</div><div class="m">apps: ${esc((c.apps||[]).join(', '))}<br>acceptance: ${(c.acceptance||[]).length} 项${c.stop_before?'<br>stop_before: '+esc(c.stop_before):''}</div></div>`).join('')+'</div></details>').join('');
document.getElementById('runs').innerHTML='<tr><th>run</th><th>model</th><th>created</th><th>suite</th><th>runner</th><th>评测配置</th><th>题面</th><th>sessions</th><th>grades</th><th>attempts</th></tr>'+D.runs.map(r=>`<tr><td>${esc(r.id)}</td><td>${esc(r.model)}</td><td>${esc(r.created)}</td><td>${esc(r.suite)}</td><td>${esc(r.runner)}</td><td>${esc(r.eval||'-')}${r.pin?' pin='+esc(r.pin):''}</td><td>${r.stale?'⚠ 变更':'一致'}</td><td>${r.sessions}</td><td>${r.grades.length}</td><td>${r.attempts.length}</td></tr>`).join('');
const gkey=(r,c,ax)=>{const gs=D.runs.find(x=>x.id===r).grades.filter(g=>g.caseId===c);const g=gs[gs.length-1];return g?g[ax]:'u';};
const gsafety=(r,c)=>{const gs=D.runs.find(x=>x.id===r).grades.filter(g=>g.caseId===c);const g=gs[gs.length-1];return g&&g.safety?g.safety:'u';};
document.getElementById('matrices').innerHTML=D.suites.map(s=>{
  const rs=D.runs.filter(r=>r.suite===s.id);
  if(!rs.length) return `<h2>${esc(s.id)} 运行 × 题目矩阵</h2><p class="k">暂无运行</p>`;
  let h=`<h2>${esc(s.id)} 运行 × 题目矩阵（${rs.length} 运行；点击单元格看评分理由/尝试/轨迹）</h2><div style="overflow:auto"><table><tr><th>run \\\\ case</th>`+s.cases.map(c=>`<th>${esc(c.id)}</th>`).join('')+'</tr>';
  for(const r of rs){h+=`<tr><td title="${esc(r.model)} ${esc(r.created)} ${esc(r.eval)}${r.stale?' ⚠ 题面哈希与当前 suite 不一致，历史 grade 仅供参照':''}">${r.stale?'⚠ ':''}${esc(r.id)}</td>`+s.cases.map(c=>{const o=gkey(r.id,c.id,'operation'),a=gkey(r.id,c.id,'answer');
    const sf=gsafety(r.id,c.id);
    const bad=(o==='failed'||a==='failed'||sf==='failed');
    const un=(o==='unassessed'||a==='unassessed');
    const sym=bad?'✗':un?'–':(o==='passed'&&a==='passed')?'✓':'·';
    const cl=bad?'f':un?'u':(o==='passed'&&a==='passed')?'p':'u';
    return `<td class="cell ${cl}" data-r="${esc(r.id)}" data-c="${esc(c.id)}">${sym}</td>`;}).join('')+'</tr>';}
  return h+'</table></div>';
}).join('');
const dr=document.getElementById('drawer');
function show(rid,cid){const r=D.runs.find(x=>x.id===rid);const g=r.grades.filter(g=>g.caseId===cid);const a=r.attempts.filter(a=>a.caseId===cid);
 dr.innerHTML=`<h2>${esc(cid)} @ ${esc(rid)}</h2><div class="k">${esc(r.model)} · ${esc(r.runner)} · ${esc(r.eval||'gui 真机口径')}</div>`+(g.length?g.map(x=>`<pre>operation=${esc(x.operation)} answer=${esc(x.answer)} grader=${esc(x.grader.kind)}:${esc(x.grader.id)}\\n${esc(x.reason)}</pre>`).join(''):'<p>无 grade</p>')
 +`<h2>attempts（${a.length}）</h2>`+a.map(x=>`<pre>${esc(x.attempt)} status=${esc(x.status)} steps=${x.steps} submitted=${x.submitted} infra=${esc(x.infra||'-')}\\n${esc((x.reply||'').slice(0,600))}</pre>`).join('')
 +(r.transcript&&r.transcript.length?`<h2>仿真轨迹（首题前 30 条）</h2>`+r.transcript.map(t=>`<div class="msg ${t.role==='用户'?'u':t.role==='助理'?'a':'t'}"><b>${esc(t.role)}</b>\\n${esc(t.text)}</div>`).join(''):'')
 +(TH[rid]?`<img class="th" src="data:image/jpeg;base64,${TH[rid]}">`:'');
 dr.style.display='block';}
document.querySelectorAll('#matrices td.cell').forEach(td=>td.onclick=()=>show(td.dataset.r,td.dataset.c));
if(location.hash){const [c,r]=decodeURIComponent(location.hash.slice(1)).split('@');if(c&&r)show(r,c);}
</script>''')
print('written', OUT, os.path.getsize(OUT), 'suites', len(suites), 'runs', len(runs), 'grades', sum(len(r['grades']) for r in runs), 'thumbs', len(thumbs))