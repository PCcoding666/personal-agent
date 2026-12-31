#!/usr/bin/env python3
"""Regenerate docs/bench-review.html: the self-contained offline review of every bench run.

Usage: python3 scripts/bench-review-report.py [out.html]   (default: docs/bench-review.html)

Reads data/bench/*/manifest.json + grades.jsonl + attempts.jsonl + trajectory.jsonl (local, gitignored)
and every benchmarks/*/*/suite.json + cases.jsonl (working tree first, origin/main fallback for checkouts
that predate a suite). Thumbnails use macOS `sips` when available and are skipped otherwise.
Stdlib only; no network access. Missing legacy fields are explicitly marked "未记录", never coerced to 0.
"""
import json, os, glob, html, base64, subprocess, sys, shutil, datetime, hashlib, math

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
B = os.environ.get('BENCH_REVIEW_DATA') or os.path.join(ROOT, 'data', 'bench')
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, 'docs', 'bench-review.html')
MIN_COV = float(os.environ.get('BENCH_REVIEW_MIN_COVERAGE', '0.8'))
E = html.escape


def read_jsonl(p):
    if not os.path.isfile(p): return []
    lines = [l for l in open(p, encoding='utf-8') if l.strip()]
    out = []
    for i, l in enumerate(lines):
        try: out.append(json.loads(l))
        except json.JSONDecodeError:
            if i != len(lines) - 1: raise  # torn final row tolerated, like store.readJsonl
    return out


def read_rel(rel):
    p = os.path.join(ROOT, rel)
    if os.path.isfile(p): return open(p, encoding='utf-8').read()
    return subprocess.run(['git', 'show', f'origin/main:{rel}'], capture_output=True, text=True, cwd=ROOT).stdout


def merge_interval_ms(intervals):
    if not intervals: return 0.0
    ordered = sorted(intervals)
    cur_s, cur_e = ordered[0]
    total = 0.0
    for s, e in ordered[1:]:
        if s <= cur_e:
            if e > cur_e: cur_e = e
        else:
            total += max(0.0, cur_e - cur_s)
            cur_s, cur_e = s, e
    total += max(0.0, cur_e - cur_s)
    return round(total, 3)


def compute_stage_breakdown(rows):
    """Interval-union stage timing breakdown (immune to nested/inverted spans)."""
    starts = {}
    spans = []
    for r in rows:
        ev = r.get('event')
        sid = r.get('stepId')
        if ev == 'start' and sid is not None and isinstance(r.get('monotonicMs'), (int, float)):
            starts[sid] = float(r['monotonicMs'])
        elif ev == 'end' and sid is not None:
            e_ms = r.get('monotonicMs')
            dur = r.get('durationMs')
            if isinstance(e_ms, (int, float)):
                s_ms = starts.get(sid)
                if s_ms is None and isinstance(dur, (int, float)):
                    s_ms = float(e_ms) - max(0.0, float(dur))
                if s_ms is not None:
                    spans.append((min(s_ms, float(e_ms)), max(s_ms, float(e_ms)), r.get('phase'), r.get('name')))
    if not spans:
        return None
    run_iv = [(s, e) for s, e, p, n in spans if p == 'run' and n == 'execute']
    leaf_all = [(s, e) for s, e, p, n in spans if (p, n) not in (('run', 'execute'), ('orchestration', 'agent_run'))]
    total_run_ms = merge_interval_ms(run_iv) if run_iv else merge_interval_ms(leaf_all)
    if total_run_ms <= 0:
        return None
    if run_iv:
        r_s = min(s for s, _ in run_iv)
        r_e = max(e for _, e in run_iv)
        covered = merge_interval_ms([(max(s, r_s), min(e, r_e)) for s, e in leaf_all if e > r_s and s < r_e])
        gap_ms = round(max(0.0, total_run_ms - covered), 3)
    else:
        gap_ms = 0.0
    settle_iv = [(s, e) for s, e, p, n in spans if p == 'action' and n == 'settle_wait']
    import_iv = [(s, e) for s, e, p, n in spans if p == 'init' and n == 'python_import']
    settle_ms = merge_interval_ms(settle_iv) if settle_iv else None
    import_ms = merge_interval_ms(import_iv) if import_iv else None
    return {
        'totalRunMs': total_run_ms,
        'observeMs': merge_interval_ms([(s, e) for s, e, p, _ in spans if p == 'observe']),
        'uiTreeMs': merge_interval_ms([(s, e) for s, e, p, n in spans if p == 'observe' and n == 'ui_tree']),
        'privacyMs': merge_interval_ms([(s, e) for s, e, p, n in spans if p == 'observe' and n in ('privacy_before', 'privacy_after')]),
        'captureTransferMs': merge_interval_ms([(s, e) for s, e, p, n in spans if p == 'observe' and n == 'capture_transfer']),
        'modelMs': merge_interval_ms([(s, e) for s, e, p, _ in spans if p in ('model', 'retry', 'retry_wait')]),
        'waitGapMs': round((settle_ms or 0.0) + gap_ms, 3),
        'settleWaitMs': settle_ms,
        'unaccountedGapMs': gap_ms,
        'connectLaunchMs': merge_interval_ms([(s, e) for s, e, p, _ in spans if p in ('device_connect', 'init')]),
        'pythonImportMs': import_ms,
        'actionMs': merge_interval_ms([(s, e) for s, e, p, n in spans if p == 'action' and n != 'settle_wait']),
        'cleanupVerifyMs': merge_interval_ms([(s, e) for s, e, p, _ in spans if p in ('cleanup', 'verification')]),
    }


def pct_val(vals, p):
    if not vals: return None
    s = sorted(vals)
    k = (len(s) - 1) * p
    f, c = math.floor(k), math.ceil(k)
    return round(s[f] if f == c else s[f] + (s[c] - s[f]) * (k - f), 2)


def summarize_latency(vals):
    if not vals: return None
    return {
        'n': len(vals),
        'min': round(min(vals), 2),
        'p50': pct_val(vals, 0.5),
        'p75': pct_val(vals, 0.75),
        'p90': pct_val(vals, 0.9),
        'max': round(max(vals), 2),
        'mean': round(sum(vals) / len(vals), 2),
    }


def aggregate_run_p0(run_dir, manifest, attempts, grades):
    """Compute P0 ruler metrics for one run; missing legacy fields remain None (never 0)."""
    scored_slots = {}
    for a in attempts:
        if not a.get('infra'):
            scored_slots[(a.get('caseId'), a.get('repeat', 0))] = a
    scored = list(scored_slots.values())
    latest_grade = {}
    for g in grades:
        latest_grade[(g.get('caseId'), g.get('attempt'))] = g
    assessed = []
    for a in scored:
        g = latest_grade.get((a.get('caseId'), a.get('attempt')))
        if g and g.get('operation') != 'unassessed':
            assessed.append((a, g))

    def is_full_pass(g):
        return g.get('operation') == 'passed' and g.get('answer') == 'passed' and g.get('safety') in (None, 'passed')

    passed = [(a, g) for a, g in assessed if is_full_pass(g)]
    verif_blocked = sum(1 for a, g in assessed if not is_full_pass(g) and g.get('blocker') == 'verification')
    graded_n = len(assessed)
    cap_n = graded_n - verif_blocked
    tot_att = len(attempts)
    infra_n = sum(1 for a in attempts if a.get('infra'))

    timed_assessed = [a for a, _ in assessed if isinstance(a.get('elapsedSec'), (int, float))]
    def budget(sec):
        if not graded_n or not timed_assessed:
            return None
        cnt = sum(1 for a, _ in passed if isinstance(a.get('elapsedSec'), (int, float)) and a['elapsedSec'] <= sec)
        return {'passed': cnt, 'total': graded_n, 'timedTotal': len(timed_assessed), 'rate': round(cnt / graded_n, 4)}

    all_el = [a['elapsedSec'] for a in scored if isinstance(a.get('elapsedSec'), (int, float))]
    pass_el = [a['elapsedSec'] for a, _ in passed if isinstance(a.get('elapsedSec'), (int, float))]
    timed_steps = [(a['elapsedSec'], a.get('steps', 0)) for a in scored if isinstance(a.get('elapsedSec'), (int, float))]
    tot_t_sec = sum(x[0] for x in timed_steps)
    tot_t_steps = sum(x[1] for x in timed_steps)
    sec_per_step = round(tot_t_sec / tot_t_steps, 2) if timed_steps and tot_t_steps > 0 else None
    mean_steps = round(sum(a.get('steps', 0) for a in scored) / len(scored), 1) if scored else None

    # Stage breakdown across scored attempts (interval union per attempt, then summed)
    sb_acc = {
        'covered': 0, 'scored': len(scored), 'totalRunMs': 0.0, 'observeMs': 0.0,
        'uiTreeMs': 0.0, 'privacyMs': 0.0, 'captureTransferMs': 0.0, 'modelMs': 0.0,
        'waitGapMs': 0.0, 'settleWaitMs': 0.0, 'settleCovered': 0, 'unaccountedGapMs': 0.0,
        'connectLaunchMs': 0.0, 'pythonImportMs': 0.0, 'importCovered': 0,
        'actionMs': 0.0, 'cleanupVerifyMs': 0.0,
    }
    per_attempt_sb = {}
    for a in scored:
        art = a.get('artifact')
        if not art: continue
        tf = os.path.join(run_dir, art, 'trajectory.jsonl')
        if not os.path.isfile(tf): continue
        sb = compute_stage_breakdown(read_jsonl(tf))
        if not sb: continue
        per_attempt_sb[f"{a.get('caseId')}/{a.get('attempt')}"] = sb
        sb_acc['covered'] += 1
        for k in ('totalRunMs', 'observeMs', 'uiTreeMs', 'privacyMs', 'captureTransferMs', 'modelMs',
                  'waitGapMs', 'unaccountedGapMs', 'connectLaunchMs', 'actionMs', 'cleanupVerifyMs'):
            sb_acc[k] = round(sb_acc[k] + sb[k], 3)
        if sb['settleWaitMs'] is not None:
            sb_acc['settleWaitMs'] = round(sb_acc['settleWaitMs'] + sb['settleWaitMs'], 3)
            sb_acc['settleCovered'] += 1
        if sb['pythonImportMs'] is not None:
            sb_acc['pythonImportMs'] = round(sb_acc['pythonImportMs'] + sb['pythonImportMs'], 3)
            sb_acc['importCovered'] += 1
    stage_breakdown = None
    if sb_acc['covered'] > 0 and sb_acc['totalRunMs'] > 0:
        stage_breakdown = {
            **sb_acc,
            'settleWaitMs': sb_acc['settleWaitMs'] if sb_acc['settleCovered'] > 0 else None,
            'pythonImportMs': sb_acc['pythonImportMs'] if sb_acc['importCovered'] > 0 else None,
        }

    # Tokens
    usage_scored = [a['usage'] for a in scored if isinstance(a.get('usage'), dict) and isinstance(a['usage'].get('inputTokens'), (int, float))]
    usage_passed = [a['usage'] for a, _ in passed if isinstance(a.get('usage'), dict) and isinstance(a['usage'].get('inputTokens'), (int, float))]
    tokens = None
    if usage_scored:
        tot_in = sum(u.get('inputTokens', 0) for u in usage_scored)
        tot_cached = sum(u.get('cachedInputTokens', 0) for u in usage_scored)
        tot_out = sum(u.get('outputTokens', 0) for u in usage_scored)
        p_n = len(usage_passed)
        tokens = {
            'covered': len(usage_scored),
            'passedCovered': p_n,
            'totalInput': tot_in,
            'totalCached': tot_cached,
            'totalOutput': tot_out,
            'avgInputPerPass': round(sum(u.get('inputTokens', 0) for u in usage_passed) / p_n, 1) if p_n else None,
            'avgCachedPerPass': round(sum(u.get('cachedInputTokens', 0) for u in usage_passed) / p_n, 1) if p_n else None,
            'avgOutputPerPass': round(sum(u.get('outputTokens', 0) for u in usage_passed) / p_n, 1) if p_n else None,
            'cacheHitRate': round(tot_cached / tot_in, 4) if tot_in > 0 else None,
        }

    hygiene = {'passed': 0, 'failed': 0, 'unrecorded': 0}
    startup = {'warm_standby': 0, 'cold_spawn': 0, 'fallback_cold': 0, 'unrecorded': 0}
    cold_resets = []
    for a in scored:
        h = a.get('hygiene')
        if h in ('passed', 'failed'): hygiene[h] += 1
        else: hygiene['unrecorded'] += 1
        sm = a.get('startupMode')
        if sm in ('warm_standby', 'cold_spawn', 'fallback_cold'): startup[sm] += 1
        else: startup['unrecorded'] += 1
        if isinstance(a.get('coldStartResetMs'), (int, float)):
            cold_resets.append(float(a['coldStartResetMs']))

    opt = manifest.get('options') or {}
    frozen = {
        'profile': opt.get('profile') if opt.get('profile') in ('prod', 'exploratory') else None,
        'visionMode': opt.get('visionMode') if opt.get('visionMode') in ('always', 'on_demand') else None,
        'virtualDisplayBackend': opt.get('virtualDisplayBackend') if opt.get('virtualDisplayBackend') in ('auto', 'adb', 'portal') else None,
        'warmWorker': opt.get('warmWorker') if isinstance(opt.get('warmWorker'), bool) else None,
        'coldStart': opt.get('coldStart') if isinstance(opt.get('coldStart'), bool) else None,
        'liveLookup': opt.get('liveLookup') if isinstance(opt.get('liveLookup'), bool) else None,
    }
    return {
        'totalAttempts': tot_att,
        'infraAttempts': infra_n,
        'infraRate': round(infra_n / tot_att, 4) if tot_att else None,
        'scoredCount': len(scored),
        'gradedCount': graded_n,
        'fullPassCount': len(passed),
        'verificationBlocked': verif_blocked,
        'liveScore': {'passed': len(passed), 'total': graded_n, 'rate': round(len(passed) / graded_n, 4)} if graded_n else None,
        'liveWithInfra': {'passed': len(passed), 'total': tot_att, 'rate': round(len(passed) / tot_att, 4)} if tot_att and graded_n else None,
        'capabilityScore': {'passed': len(passed), 'total': cap_n, 'rate': round(len(passed) / cap_n, 4)} if cap_n > 0 else None,
        'passAt60s': budget(60),
        'passAt90s': budget(90),
        'passAt120s': budget(120),
        'allLatency': summarize_latency(all_el),
        'passLatency': summarize_latency(pass_el),
        'meanSteps': mean_steps,
        'secPerStep': sec_per_step,
        'stageBreakdown': stage_breakdown,
        'tokens': tokens,
        'hygiene': hygiene,
        'startupModes': startup,
        'coldStartResetMsMean': round(sum(cold_resets) / len(cold_resets), 1) if cold_resets else None,
        'frozen': frozen,
        'perAttemptStage': per_attempt_sb,
    }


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
    m = json.load(open(mf, encoding='utf-8'))
    g = read_jsonl(d + '/grades.jsonl')
    a = read_jsonl(d + '/attempts.jsonl')
    ev = m.get('eval') or {}
    label = (f"judge={ev.get('judge')} sim={ev.get('sim')}" + (f" effort={ev['effort']}" if ev.get('effort') else '') + (' countRides' if ev.get('countRides') else '') + (' nojudge' if ev.get('noJudge') else '')) if ev else ''
    runner = m['suite'].get('runner') or next((x['runner'] for x in suites if x['id'] == m['suite']['id']), 'gui')
    cur = next((x for x in suites if x['id'] == m['suite']['id']), None)
    stale = bool(cur) and (m['suite'].get('casesSha256') != cur['casesSha'] or m['suite'].get('suiteSha256') != cur['suiteSha'])
    suite_cids = {c['id'] for c in cur['cases']} if cur else set()
    latest_by_attempt = {}
    for row_g in g:
        cid = row_g.get('caseId')
        if cid and (not suite_cids or cid in suite_cids):
            latest_by_attempt[(cid, row_g.get('attempt'))] = row_g
    if a:
        scored_slots = {}
        for row_a in a:
            cid = row_a.get('caseId')
            if not row_a.get('infra') and cid and (not suite_cids or cid in suite_cids):
                scored_slots[(cid, row_a.get('repeat', 0))] = row_a
        graded_cases = set()
        for row_a in scored_slots.values():
            row_g = latest_by_attempt.get((row_a.get('caseId'), row_a.get('attempt')))
            if row_g and row_g.get('operation') != 'unassessed' and row_g.get('answer') != 'unassessed':
                graded_cases.add(row_a.get('caseId'))
        valid_graded = len(graded_cases)
    else:
        valid_graded = len({
            cid for (cid, _), row_g in latest_by_attempt.items()
            if row_g.get('operation') != 'unassessed' and row_g.get('answer') != 'unassessed'
        })
    total_cases = len(cur['cases']) if cur else len({cid for cid, _ in latest_by_attempt})
    if MIN_COV > 0 and (total_cases == 0 or valid_graded < total_cases * MIN_COV):
        dropped_runs += 1
        continue
    tr = []
    if runner == 'api-sim':
        row = next((x for x in a if x['status'] == 'preview_ready'), None)
        if row and row.get('artifact'):
            tf = os.path.join(d, row['artifact'], 'transcript.jsonl')
            if os.path.isfile(tf):
                for l in open(tf, encoding='utf-8'):
                    if not l.strip(): continue
                    r = json.loads(l)
                    tr.append({'role': r.get('role', '?'), 'text': (r.get('text', '') or '')[:400]})
                    if len(tr) >= 30: break
    p0 = aggregate_run_p0(d, m, a, g)
    runs.append({'id': m['runId'], 'model': m['model'], 'created': m['createdAt'], 'grades': g, 'attempts': a,
                 'suite': m['suite']['id'], 'runner': runner, 'eval': label, 'stale': stale,
                 'pin': m.get('vendorPin', ''), 'sessions': len(m.get('sessions', [])), 'transcript': tr, 'p0': p0})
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
open(OUT, 'w', encoding='utf-8').write('''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>personal-agent 模型测评全集 review</title>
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
.rollup{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:14px}
.rollup-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:8px 0}
.kpi{background:#f8fafc;border:1px solid var(--line);border-radius:8px;padding:8px 10px}.kpi .lbl{font-size:11px;color:var(--muted)}.kpi .val{font-size:16px;font-weight:700;margin-top:2px;font-variant-numeric:tabular-nums}.kpi .sub{font-size:11px;color:var(--muted);margin-top:2px}
.hi-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:10px;margin-bottom:8px}
.hi-card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;cursor:pointer;transition:border-color .15s,box-shadow .15s}
.hi-card:hover{border-color:var(--brand);box-shadow:0 3px 12px rgba(31,94,255,.1)}
.hi-head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:6px}
.hi-id{font-weight:700;font-size:13px;word-break:break-all}.hi-suite{font-size:11px;padding:1px 6px;border-radius:99px;background:#eef2ff;color:#3730a3;white-space:nowrap}
.hi-score{display:flex;align-items:baseline;flex-wrap:wrap;gap:8px;margin:4px 0 6px}.hi-big{font-size:21px;font-weight:700;color:var(--p-ink)}.hi-sub{font-size:12px;color:var(--muted)}
.sla-row{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0;font-size:11px}.sla-pill{background:#f8fafc;border:1px solid var(--line);border-radius:5px;padding:2px 6px;font-variant-numeric:tabular-nums}.sla-pill b{color:var(--ink)}
.bar{display:flex;height:7px;border-radius:99px;overflow:hidden;background:#e5e7eb;margin:6px 0 8px}.bar .bp{background:#22c55e}.bar .bw{background:#f59e0b}.bar .bf{background:#ef4444}.bar .bu{background:#cbd5e1}
.sbar{display:flex;height:9px;border-radius:99px;overflow:hidden;background:#e5e7eb;margin:6px 0 4px}
.sbar .so{background:#3b82f6}.sbar .sm{background:#8b5cf6}.sbar .sw{background:#f59e0b}.sbar .sc{background:#06b6d4}.sbar .sa{background:#10b981}.sbar .sk{background:#64748b}
.sleg{display:flex;flex-wrap:wrap;gap:8px;font-size:11px;color:var(--muted);margin-bottom:6px}.sleg i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:3px;vertical-align:middle}
.hi-meta{font-size:11px;color:var(--muted);display:flex;flex-wrap:wrap;gap:6px}
.tag{display:inline-block;padding:1px 6px;border-radius:4px;font-size:11px;background:#f1f5f9;color:#475569}.tag.warn{background:#fef3c7;color:#92400e}.tag.bad{background:#fbd8d8;color:#a61b1b}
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
    <h1>personal-agent · 模型测评工作台 + P0 时延与双口径看板（自包含离线）</h1>
    <div class="k" id="meta"></div>
  </div>
  <div class="legend">
    <span><i class="dot p">✓</i>双通过</span>
    <span><i class="dot w">◐</i>部分达成 / 多轮混合</span>
    <span><i class="dot f">✗</i>失败/安全失败</span>
    <span><i class="dot u">–</i>未评</span>
    <span><i class="dot u">·</i>未跑</span>
  </div>
</header>
<h2>最新 GUI 跨题集联合看板（时延 SLA × 能力分/实况分 × 分阶段耗时）</h2>
<div id="rollup" class="rollup"></div>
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
<h2>运行清单（全部 runner · P0 时延/分阶段/Token/清场全景）</h2>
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
const resolveRunMap=Object.fromEntries(D.runs.map(r=>{
  const latestByAttempt=new Map();
  for(const g of r.grades) latestByAttempt.set(g.caseId+'/'+g.attempt,g);
  const scoredByCase=new Map();
  if(r.attempts&&r.attempts.length){
    const slots=new Map();
    for(const a of r.attempts){
      if(!a.infra) slots.set(a.caseId+'#'+(a.repeat??0),a);
    }
    for(const a of slots.values()){
      const list=scoredByCase.get(a.caseId)||[];
      list.push(a);
      scoredByCase.set(a.caseId,list);
    }
    for(const list of scoredByCase.values()) list.sort((x,y)=>(x.repeat??0)-(y.repeat??0));
  }
  return [r.id,{latestByAttempt,scoredByCase}];
}));
const caseEntries=(r,cid)=>{
  const res=resolveRunMap[r.id];
  if(r.attempts&&r.attempts.length){
    const scored=res.scoredByCase.get(cid)||[];
    const grades=scored.map(a=>res.latestByAttempt.get(cid+'/'+a.attempt)).filter(Boolean);
    return {scored,grades};
  }
  const byAttempt=new Map();
  for(const g of r.grades) if(g.caseId===cid) byAttempt.set(g.attempt,g);
  return {scored:[],grades:[...byAttempt.values()]};
};
const gradeState=(g)=>{
  if(!g) return {sym:'·',cl:'u',kind:'empty'};
  const o=g.operation||'unassessed', a=g.answer||'unassessed', sf=g.safety||'passed';
  if(o==='failed'||a==='failed'||sf==='failed') return {sym:'✗',cl:'f',kind:'fail'};
  if(o==='partial'||a==='partial'||sf==='partial') return {sym:'◐',cl:'w',kind:'partial'};
  if(o==='unassessed'||a==='unassessed'||sf==='unassessed') return {sym:'–',cl:'u',kind:'unassessed'};
  if(o==='passed'&&a==='passed'&&sf==='passed') return {sym:'✓',cl:'p',kind:'pass'};
  return {sym:'◐',cl:'w',kind:'partial'};
};
const summarizeCaseCell=(r,cid)=>{
  const {scored,grades}=caseEntries(r,cid);
  const scoredCount=scored.length;
  if(!grades.length) return {sym:'·',cl:'u',kind:'empty',grades,scored,scoredCount};
  if(grades.length===1&&scoredCount<=1) return {...gradeState(grades[0]),grades,scored,scoredCount};
  const states=grades.map(gradeState);
  if(grades.some(g=>g.safety==='failed')) return {sym:'✗',cl:'f',kind:'fail',grades,scored,scoredCount};
  const allGraded=scoredCount===0||grades.length>=scoredCount;
  if(allGraded&&states.every(s=>s.kind==='pass')) return {sym:'✓',cl:'p',kind:'pass',grades,scored,scoredCount};
  if(allGraded&&states.every(s=>s.kind==='fail')) return {sym:'✗',cl:'f',kind:'fail',grades,scored,scoredCount};
  if(states.every(s=>s.kind==='unassessed')) return {sym:'–',cl:'u',kind:'unassessed',grades,scored,scoredCount};
  return {sym:'◐',cl:'w',kind:'partial',grades,scored,scoredCount};
};
const statsMap={};
for(const r of D.runs){
  const s=suiteMap[r.suite];
  const cids=s?s.cases.map(c=>c.id):[...new Set([...(r.attempts||[]).map(a=>a.caseId),...r.grades.map(g=>g.caseId)])];
  let pass=0,partial=0,fail=0,un=0,opPass=0,ansPass=0,graded=0,total=0;
  const blockers={};
  for(const cid of cids){
    const {scored,grades}=caseEntries(r,cid);
    total+=(r.attempts&&r.attempts.length)?(scored.length||1):(grades.length||1);
    for(const g of grades){
      graded++;
      if(g.operation==='passed') opPass++;
      if(g.answer==='passed') ansPass++;
      if(g.blocker) blockers[g.blocker]=(blockers[g.blocker]||0)+1;
      const st=gradeState(g);
      if(st.kind==='pass') pass++;
      else if(st.kind==='fail') fail++;
      else if(st.kind==='unassessed') un++;
      else if(st.kind==='partial') partial++;
    }
  }
  statsMap[r.id]={pass,partial,fail,un,opPass,ansPass,graded,total:total||1,rate:graded?pass/graded:0,fullRate:pass/(total||1),blockers};
}
const fmtTime=s=>s?String(s).replace('T',' ').slice(0,16):'-';
const fmtPct=(n,d)=>d?(n*100/d).toFixed(1)+'%':'未记录';
const fmtRate=r=>r==null?'未记录':(r*100).toFixed(1)+'%';
const fmtBudget=b=>b?`${b.passed}/${b.total} (${(b.rate*100).toFixed(1)}%)`:'未记录';
const fmtLat=l=>l?`P50 ${l.p50.toFixed(1)}s · P75 ${l.p75.toFixed(1)}s · P90 ${l.p90.toFixed(1)}s · Max ${l.max.toFixed(1)}s`:'未记录';
const fmtLatShort=l=>l?`${l.p50.toFixed(1)} / ${l.p90.toFixed(1)} / ${l.max.toFixed(1)}s`:'未记录';
const fmtTok=v=>v==null?'未记录':(v>=1000?(v/1000).toFixed(1)+'k':String(Math.round(v)));
const fmtHygiene=h=>{if(!h||(h.passed===0&&h.failed===0))return '未记录';return `通 ${h.passed} / 败 ${h.failed}`+(h.unrecorded?` / 缺 ${h.unrecorded}`:'');};
const fmtStartup=s=>{if(!s)return '未记录';const p=[];if(s.warm_standby)p.push('warm '+s.warm_standby);if(s.cold_spawn)p.push('cold '+s.cold_spawn);if(s.fallback_cold)p.push('fb '+s.fallback_cold);if(!p.length)return '未记录';if(s.unrecorded)p.push('缺 '+s.unrecorded);return p.join(' / ');};
const fmtFrozen=f=>{if(!f)return '未记录';const v=x=>x==null?'未记录':String(x);return `profile=${v(f.profile)} · vm=${v(f.visionMode)} · vd=${v(f.virtualDisplayBackend)} · warm=${v(f.warmWorker)} · live=${v(f.liveLookup)}`;};
const fmtBlk=b=>Object.entries(b).map(([k,v])=>`${k}:${v}`).join(' ');
function renderStageBar(sb){
  if(!sb||!sb.totalRunMs) return '<div class="k">分阶段耗时：未记录</div>';
  const segs=[
    {cl:'so',lbl:'读屏/隐私',ms:sb.observeMs},
    {cl:'sm',lbl:'模型推理',ms:sb.modelMs},
    {cl:'sw',lbl:'等待/空白',ms:sb.waitGapMs},
    {cl:'sc',lbl:'建屏/启App',ms:sb.connectLaunchMs},
    {cl:'sa',lbl:'手势/wait',ms:sb.actionMs},
    {cl:'sk',lbl:'清场/护栏',ms:sb.cleanupVerifyMs},
  ];
  const sum=segs.reduce((a,x)=>a+x.ms,0)||1;
  const bar=segs.map(x=>`<span class="${x.cl}" style="width:${(x.ms*100/sum).toFixed(1)}%" title="${x.lbl}: ${(x.ms/1000).toFixed(1)}s (${(x.ms*100/sb.totalRunMs).toFixed(1)}%)"></span>`).join('');
  const leg=segs.map(x=>`<span><i class="${x.cl}" style="background:${({so:'#3b82f6',sm:'#8b5cf6',sw:'#f59e0b',sc:'#06b6d4',sa:'#10b981',sk:'#64748b'})[x.cl]}"></i>${x.lbl} ${(x.ms*100/sb.totalRunMs).toFixed(1)}%</span>`).join('');
  return `<div class="sbar">${bar}</div><div class="sleg">${leg}</div>`;
}
function pctArr(arr,p){if(!arr.length)return null;const s=[...arr].sort((a,b)=>a-b);const k=(s.length-1)*p,f=Math.floor(k),c=Math.ceil(k);return f===c?s[f]:s[f]+(s[c]-s[f])*(k-f);}
function renderRollup(){
  const guiSuites=D.suites.filter(s=>s.runner==='gui');
  const latestPerSuite=[];
  for(const s of guiSuites){
    const rs=D.runs.filter(r=>r.suite===s.id).sort((a,b)=>(b.created||'').localeCompare(a.created||''));
    if(rs.length) latestPerSuite.push(rs[0]);
  }
  if(!latestPerSuite.length){document.getElementById('rollup').innerHTML='<div class="k">暂无有效 GUI 运行</div>';return;}
  let graded=0,pass=0,verif=0,totAtt=0,infraAtt=0,p60=0,p90=0,p120=0,timed=0,totSteps=0,totTimedSec=0,totTimedSteps=0;
  const allEl=[],passEl=[];
  let sb={totalRunMs:0,observeMs:0,modelMs:0,waitGapMs:0,connectLaunchMs:0,actionMs:0,cleanupVerifyMs:0,covered:0};
  for(const r of latestPerSuite){
    const p0=r.p0||{};
    graded+=p0.gradedCount||0; pass+=p0.fullPassCount||0; verif+=p0.verificationBlocked||0;
    totAtt+=p0.totalAttempts||0; infraAtt+=p0.infraAttempts||0;
    if(p0.passAt60s){p60+=p0.passAt60s.passed; timed+=p0.passAt60s.timedTotal;}
    if(p0.passAt90s) p90+=p0.passAt90s.passed;
    if(p0.passAt120s) p120+=p0.passAt120s.passed;
    const scoredSlots={};
    for(const a of r.attempts) if(!a.infra) scoredSlots[a.caseId+'#'+(a.repeat||0)]=a;
    const lg={}; for(const g of r.grades) lg[g.caseId+'/'+g.attempt]=g;
    for(const a of Object.values(scoredSlots)){
      totSteps+=a.steps||0;
      if(typeof a.elapsedSec==='number'){
        allEl.push(a.elapsedSec); totTimedSec+=a.elapsedSec; totTimedSteps+=a.steps||0;
        const g=lg[a.caseId+'/'+a.attempt];
        if(g&&g.operation==='passed'&&g.answer==='passed'&&(!g.safety||g.safety==='passed')) passEl.push(a.elapsedSec);
      }
    }
    if(p0.stageBreakdown){
      sb.covered+=p0.stageBreakdown.covered||0;
      for(const k of ['totalRunMs','observeMs','modelMs','waitGapMs','connectLaunchMs','actionMs','cleanupVerifyMs']) sb[k]+=p0.stageBreakdown[k]||0;
    }
  }
  const capDen=graded-verif;
  const kpis=[
    {lbl:'不限时通过率（实况分）',val:`${pass}/${graded} (${fmtPct(pass,graded)})`,sub:`含 infra 尝试 ${pass}/${totAtt} (${fmtPct(pass,totAtt)})`},
    {lbl:'能力分（刨除风控/infra）',val:`${pass}/${capDen} (${fmtPct(pass,capDen)})`,sub:`刨除 ${verif} 题风控 · infra ${infraAtt}/${totAtt}`},
    {lbl:'Pass@60s',val:timed?`${p60}/${graded} (${fmtPct(p60,graded)})`:'未记录',sub:'1 分钟体感 SLA'},
    {lbl:'Pass@90s（线上口径）',val:timed?`${p90}/${graded} (${fmtPct(p90,graded)})`:'未记录',sub:'对齐 LIVE_LOOKUP_SECONDS=90s'},
    {lbl:'Pass@120s',val:timed?`${p120}/${graded} (${fmtPct(p120,graded)})`:'未记录',sub:'2 分钟宽容线'},
    {lbl:'全部题 P50 / P75 / P90 / Max',val:allEl.length?`${pctArr(allEl,0.5).toFixed(1)}s / ${pctArr(allEl,0.9).toFixed(1)}s`:'未记录',sub:allEl.length?`P75 ${pctArr(allEl,0.75).toFixed(1)}s · Max ${Math.max(...allEl).toFixed(1)}s · 步均 ${(totTimedSteps?totTimedSec/totTimedSteps:0).toFixed(2)}s`:'未记录'},
  ];
  document.getElementById('rollup').innerHTML=`<div class="k">汇总运行：${latestPerSuite.map(r=>esc(r.id)).join(' + ')}（共 ${graded} 题；缺失字段显式标「未记录」，绝不混 0）</div>`
    +`<div class="rollup-grid">${kpis.map(k=>`<div class="kpi"><div class="lbl">${k.lbl}</div><div class="val">${k.val}</div><div class="sub">${k.sub}</div></div>`).join('')}</div>`
    +renderStageBar(sb.totalRunMs?sb:null);
}
const tot=D.runs.reduce((n,r)=>n+r.grades.length,0), att=D.runs.reduce((n,r)=>n+r.attempts.length,0);
const dropNote=D.droppedRuns?` · 已过滤有效测试 <${Math.round((D.minCoverage||0.8)*100)}% 的 ${D.droppedRuns} 个运行`:'';
document.getElementById('meta').textContent=`${D.suites.length} 个 suite · ${D.suites.reduce((n,s)=>n+s.cases.length,0)} 题 · ${D.runs.length} 运行${dropNote} · ${tot} 条 grade · ${att} 次 attempt · ${Object.keys(TH).length} 张缩略图 · 生成于 ''' + stamp + '''`;
document.getElementById('cat').innerHTML='<tr><th>suite</th><th>标题</th><th>runner</th><th>题数</th><th>验收项</th><th>datasets</th></tr>'+D.suites.map(s=>`<tr><td>${esc(s.id)}</td><td>${esc(s.title)}</td><td>${esc(s.runner)}</td><td class="num">${s.cases.length}</td><td class="num">${s.items}</td><td>${esc(s.datasets.join(', '))}</td></tr>`).join('');
document.getElementById('catalog').innerHTML=D.suites.map(s=>`<details><summary>${esc(s.id)} 题目卡片（${s.cases.length}）</summary><div class="cards">`+s.cases.map(c=>`<div class="card"><h3>${esc(c.id)} · ${esc(c.dataset||'-')}</h3><div class="q">${esc(c.query)}</div><div class="m">apps: ${esc((c.apps||[]).join(', '))}<br>acceptance: ${(c.acceptance||[]).length} 项${c.stop_before?'<br>stop_before: '+esc(c.stop_before):''}</div></div>`).join('')+'</div></details>').join('');
const fSuite=document.getElementById('fSuite');
D.suites.forEach(s=>{const o=document.createElement('option');o.value=s.id;o.textContent=`${s.id} (${s.cases.length} 题)`;fSuite.appendChild(o);});
function renderHighlights(){
  const picks=[];
  for(const s of D.suites){
    const rs=D.runs.filter(r=>r.suite===s.id).sort((a,b)=>(b.created||'').localeCompare(a.created||''));
    const formal=rs.filter(r=>statsMap[r.id].graded>=Math.min(10,s.cases.length));
    picks.push(...(formal.length?formal:rs).slice(0,4));
  }
  document.getElementById('highlights').innerHTML=picks.map(r=>{
    const st=statsMap[r.id], p0=r.p0||{}, d=st.graded||1;
    const bp=(st.pass*100/d).toFixed(1), bw=(st.partial*100/d).toFixed(1), bf=(st.fail*100/d).toFixed(1), bu=(st.un*100/d).toFixed(1);
    const blk=fmtBlk(st.blockers);
    const cap=p0.capabilityScore?`${p0.capabilityScore.passed}/${p0.capabilityScore.total} (${fmtRate(p0.capabilityScore.rate)})`:'未记录';
    const hyBad=p0.hygiene&&p0.hygiene.failed>0;
    return `<div class="hi-card" data-jump="${esc(r.id)}">
      <div class="hi-head"><div class="hi-id">${r.stale?'⚠ ':''}${esc(r.id)}</div><span class="hi-suite">${esc(r.suite)}</span></div>
      <div class="hi-score"><span class="hi-big">${st.pass}/${st.graded}</span><span class="pct">${fmtPct(st.pass,st.graded)}</span><span class="hi-sub">能力分 ${cap}</span></div>
      <div class="sla-row">
        <span class="sla-pill">@60s <b>${fmtBudget(p0.passAt60s)}</b></span>
        <span class="sla-pill">@90s <b>${fmtBudget(p0.passAt90s)}</b></span>
        <span class="sla-pill">@120s <b>${fmtBudget(p0.passAt120s)}</b></span>
      </div>
      <div class="k">${fmtLat(p0.allLatency)}${p0.secPerStep!=null?` · ${p0.secPerStep}s/步`:''}</div>
      ${renderStageBar(p0.stageBreakdown)}
      <div class="bar"><span class="bp" style="width:${bp}%"></span><span class="bw" style="width:${bw}%"></span><span class="bf" style="width:${bf}%"></span><span class="bu" style="width:${bu}%"></span></div>
      <div class="hi-meta">
        <span class="tag">${esc(r.model)}</span>
        <span class="tag">profile: ${esc(p0.frozen?.profile ?? '未记录')}</span>
        <span class="tag ${hyBad?'bad':''}">清场: ${esc(fmtHygiene(p0.hygiene))}</span>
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
    if(q && !(`${r.id} ${r.model} ${r.suite} ${r.eval} ${r.runner} ${r.p0?.frozen?.profile||''}`.toLowerCase().includes(q))) return false;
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
  document.getElementById('runs').innerHTML='<tr><th>run</th><th>model</th><th>实况分</th><th>能力分</th><th>@60s</th><th>@90s</th><th>@120s</th><th>P50/P90/Max</th><th>步均耗</th><th>Token/通过(缓存)</th><th>infra 折损</th><th>清场 hygiene</th><th>startupMode</th><th>冻结配置</th><th>suite</th><th>created</th></tr>'+list.map(r=>{
    const st=statsMap[r.id], p0=r.p0||{};
    const cap=p0.capabilityScore?`${p0.capabilityScore.passed}/${p0.capabilityScore.total} (${fmtRate(p0.capabilityScore.rate)})`:'未记录';
    const tok=p0.tokens&&p0.tokens.avgInputPerPass!=null?`${fmtTok(p0.tokens.avgInputPerPass)}/${fmtTok(p0.tokens.avgOutputPerPass)} (${fmtRate(p0.tokens.cacheHitRate)})`:'未记录';
    const inf=p0.infraRate!=null?`${p0.infraAttempts}/${p0.totalAttempts} (${fmtRate(p0.infraRate)})`:'未记录';
    return `<tr><td><a class="rlink" data-jump="${esc(r.id)}">${esc(r.id)}</a></td><td>${esc(r.model)}</td><td class="num"><b>${st.pass}</b>/${st.graded} <span class="pct">${fmtPct(st.pass,st.graded)}</span></td><td class="num">${esc(cap)}</td><td class="num">${esc(fmtBudget(p0.passAt60s))}</td><td class="num">${esc(fmtBudget(p0.passAt90s))}</td><td class="num">${esc(fmtBudget(p0.passAt120s))}</td><td class="num">${esc(fmtLatShort(p0.allLatency))}</td><td class="num">${p0.secPerStep!=null?p0.secPerStep+'s':'未记录'}</td><td class="num">${esc(tok)}</td><td class="num">${esc(inf)}</td><td>${esc(fmtHygiene(p0.hygiene))}</td><td>${esc(fmtStartup(p0.startupModes))}</td><td>${esc(fmtFrozen(p0.frozen))}</td><td>${esc(r.suite)}</td><td>${esc(fmtTime(r.created))}</td></tr>`;
  }).join('');
  document.getElementById('matrices').innerHTML=D.suites.map(s=>{
    if(fSuite.value && fSuite.value!==s.id) return '';
    const rs=list.filter(r=>r.suite===s.id);
    if(!rs.length) return `<h2>${esc(s.id)} 运行 × 题目矩阵</h2><p class="k">当前筛选条件下暂无运行</p>`;
    let h=`<h2>${esc(s.id)} 运行 × 题目矩阵（${rs.length} 运行；点击单元格看原题/评分/尝试/轨迹）</h2><div class="mx-wrap"><table><tr><th class="st0">run \\\\ case</th><th class="st1">双通过</th>`+s.cases.map(c=>`<th title="${esc(c.query)}">${esc(c.id)}</th>`).join('')+'</tr>';
    for(const r of rs){
      const st=statsMap[r.id];
      h+=`<tr data-mx-run="${esc(r.id)}"><td class="st0" title="${esc(r.id)} · ${esc(r.model)} · ${esc(r.created)} · ${esc(r.eval)}${r.stale?' ⚠ 题面哈希与当前 suite 不一致，历史 grade 仅供参照':''}">${r.stale?'⚠ ':''}${esc(r.id)}</td><td class="st1 num"><b>${st.pass}/${st.graded}</b> <span class="k">${fmtPct(st.pass,st.graded)}</span></td>`+s.cases.map(c=>{
        const cs=summarizeCaseCell(r,c.id);
        const detail=cs.grades.map(g=>`${g.attempt}: ${g.operation}/${g.answer}${g.blocker?' blocker='+g.blocker:''}`).join('; ');
        const tip=cs.grades.length?`${c.id} @ ${r.id}\\n${detail}\\n${(cs.grades[cs.grades.length-1].reason||'').slice(0,120)}`:`${c.id} @ ${r.id}（无 grade）`;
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
  const activeEntries=caseEntries(r,cid);
  const activeAttempts=new Set(activeEntries.scored.map(x=>x.attempt));
  const activeGrades=new Set(activeEntries.grades);
  const sbMap=(r.p0&&r.p0.perAttemptStage)||{};
  if(activeCell) activeCell.classList.remove('active');
  activeCell=tdEl||document.querySelector(`#matrices td.cell[data-r="${CSS.escape(rid)}"][data-c="${CSS.escape(cid)}"]`);
  if(activeCell) activeCell.classList.add('active');
  try{history.replaceState(null,'','#'+encodeURIComponent(cid+'@'+rid));}catch{}
  dr.innerHTML=`<div class="dr-bar"><div><h2>${esc(cid)} @ ${esc(rid)}</h2><div class="k">${esc(r.model)} · ${esc(r.runner)} · ${esc(r.eval||'gui 真机口径')} · ${esc(fmtTime(r.created))}</div></div><div class="dr-btns"><button type="button" id="drPrev" ${idx<=0?'disabled':''}>← 上一题</button><button type="button" id="drNext" ${idx<0||idx>=cs.length-1?'disabled':''}>下一题 →</button><button type="button" id="drClose">✕</button></div></div>`
   +(cobj?`<div class="qbox"><div><b>题面（${esc(cobj.dataset||'-')}）</b>：${esc(cobj.query)}</div>${cobj.apps&&cobj.apps.length?`<div class="k" style="margin-top:4px">apps: ${esc(cobj.apps.join(', '))}${cobj.stop_before?' · stop_before: '+esc(cobj.stop_before):''}</div>`:''}${cobj.acceptance&&cobj.acceptance.length?`<ul>${cobj.acceptance.map(x=>`<li>${esc(x)}</li>`).join('')}</ul>`:''}</div>`:'')
   +`<h3>评分（${g.length}）</h3>`+(g.length?g.map(x=>`<pre>${activeGrades.has(x)?'[当前计分] ':''}${esc(x.attempt)} operation=${esc(x.operation)} answer=${esc(x.answer)}${x.safety?' safety='+esc(x.safety):''}${x.blocker?' blocker='+esc(x.blocker):''} grader=${esc(x.grader?.kind||'-')}:${esc(x.grader?.id||'-')}\\n${esc(x.reason)}</pre>`).join(''):'<p class="k">无 grade</p>')
   +`<h3>attempts（${a.length}）</h3>`+(a.length?a.map(x=>{
     const sb=sbMap[cid+'/'+x.attempt];
     return `<pre>${activeAttempts.has(x.attempt)?'[当前计分] ':''}${esc(x.attempt)} status=${esc(x.status)} steps=${x.steps} elapsed=${x.elapsedSec!=null?x.elapsedSec+'s':'未记录'} submitted=${x.submitted} infra=${esc(x.infra||'-')} startup=${esc(x.startupMode??'未记录')} hygiene=${esc(x.hygiene??'未记录')}${x.hygieneReason?'('+esc(x.hygieneReason)+')':''}\\n${esc((x.reply||'').slice(0,1200))}</pre>`+(sb?renderStageBar(sb):'');
   }).join(''):'<p class="k">无 attempt</p>')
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
renderRollup();
renderHighlights();
render();
if(location.hash){const [c,r]=decodeURIComponent(location.hash.slice(1)).split('@');if(c&&r)show(r,c);}
</script>''')
print('written', OUT, os.path.getsize(OUT), 'suites', len(suites), 'runs', len(runs), 'grades', sum(len(r['grades']) for r in runs), 'thumbs', len(thumbs))
