#!/usr/bin/env node
// Issue 8 acceptance helper for the isolated f022f3b test service on 127.0.0.1:8789.
// Read-only by default; mutating subcommands only touch the isolated test DB/data dir.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(ROOT, 'config.test.json'), 'utf8'));
let server = { url: `http://127.0.0.1:${config.web.port}` };
try {
  Object.assign(server, JSON.parse(readFileSync(join(dirname(config.dbPath), 'server.json'), 'utf8')));
} catch { /* service not running */ }
const base = server.url;
const headers = {
  'content-type': 'application/json',
  ...(server.adminToken ? { 'x-pa-admin': server.adminToken } : {}),
};

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let value;
  try { value = JSON.parse(text); } catch { value = { raw: text }; }
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${JSON.stringify(value).slice(0, 500)}`);
  return value;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TERMINAL = new Set(['done', 'failed', 'cancelled', 'rejected', 'stopped']);
const args = process.argv.slice(2);
const cmd = args.shift();

function takeFlag(name, fallback) {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
}

function summarizeDetail(d) {
  const t = d.task || {};
  return {
    query: d.query,
    matchedBy: d.matchedBy,
    requestId: d.requestId,
    traceId: d.traceId,
    traceCoverage: d.traceCoverage,
    task: t.id ? {
      id: t.id, title: t.title, kind: t.kind, state: t.state, waitingFor: t.waitingFor,
      createdAt: t.createdAt, updatedAt: t.updatedAt, elapsedMs: t.elapsedMs, result: t.result,
    } : null,
    trace: (d.trace || []).map((s) => ({
      name: s.name, phase: s.phase, status: s.status, reason: s.reason,
      durationMs: s.durationMs, at: s.at, endedAt: s.endedAt, requestId: s.requestId,
    })),
    routerDecisions: d.routerDecisions || [],
    runs: (d.runs || []).map((r) => ({
      id: r.id, status: r.status, elapsedSec: r.elapsedSec, processOutcome: r.processOutcome,
      summary: r.summary, evidence: r.evidence,
      steps: (r.steps || []).length,
      portalSteps: (r.steps || []).filter((s) => s.portalPath).map((s) => ({
        name: s.name, portalPath: s.portalPath, status: s.status, reason: s.reason,
        durationMs: s.durationMs, errorPhase: s.errorPhase, errorCause: s.errorCause,
        requestId: s.requestId, portalTimingMs: s.portalTimingMs,
      })),
    })),
    records: (d.records || []).map((r) => ({ name: r.name, status: r.status, at: r.at, text: r.text, requestId: r.requestId })),
    notices: d.notices || [],
  };
}

async function snapshot(sessionId) {
  return api('GET', `/api/lab/sessions/${sessionId}`);
}

async function findWaitToken(sessionId, taskId) {
  const s = await snapshot(sessionId);
  const candidates = [
    ...(s.inbox || []),
    ...((s.timeline || []).filter((e) => e.kind === 'task' && e.task?.id === taskId).map((e) => e.task)),
    ...((s.tasks || []).filter((t) => t.id === taskId)),
  ];
  return candidates.find((t) => t && t.id === taskId && t.waitToken)?.waitToken;
}

async function downloadEvidence(detail, outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'detail.json'), JSON.stringify(detail, null, 2));
  const urls = new Set();
  for (const r of detail.runs || []) {
    for (const u of r.evidence || []) if (typeof u === 'string' && u.startsWith('/api/')) urls.add(u);
    for (const s of r.steps || []) for (const u of s.artifacts || []) if (typeof u === 'string' && u.startsWith('/api/')) urls.add(u);
  }
  const saved = [];
  for (const u of urls) {
    const safe = u.split('/').slice(4).map(decodeURIComponent).join('__').replace(/[^A-Za-z0-9._-]/g, '_');
    const res = await fetch(base + u, { headers });
    if (!res.ok) continue;
    const bytes = Buffer.from(await res.arrayBuffer());
    const target = join(outDir, safe);
    writeFileSync(target, bytes);
    saved.push({ url: u, file: basename(target), bytes: bytes.length });
  }
  const raw = join(outDir, 'raw');
  for (const r of detail.runs || []) {
    const dir = join(config.mobile.artifactsDir, r.id);
    if (existsSync(dir)) {
      mkdirSync(raw, { recursive: true });
      cpSync(dir, join(raw, r.id), { recursive: true });
    }
  }
  return saved;
}

try {
  if (cmd === 'health') {
    const state = await api('GET', '/api/state');
    const adapter = await fetch('http://127.0.0.1:8792/health').then((r) => r.json());
    console.log(JSON.stringify({
      service: base,
      router: state.router,
      runners: state.runners,
      weixin: state.weixin,
      tasks: (state.tasks || []).length,
      approvals: (state.approvals || []).length,
      adapter,
    }, null, 2));
  } else if (cmd === 'state') {
    const state = await api('GET', '/api/state');
    console.log(JSON.stringify({
      router: state.router, runners: state.runners, runnerLabels: state.runnerLabels,
      weixin: state.weixin, tasks: (state.tasks || []).slice(0, 15), approvals: state.approvals,
    }, null, 2));
  } else if (cmd === 'tasks') {
    console.log(JSON.stringify(await api('GET', '/api/tasks?limit=25'), null, 2));
  } else if (cmd === 'session-new') {
    const s = await api('POST', '/api/lab/sessions', {});
    console.log(JSON.stringify(s));
  } else if (cmd === 'chat') {
    const [sessionId, ...words] = args;
    const text = words.join(' ');
    const clientId = takeFlag('--client-id', `issue8-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    if (!sessionId || !text) throw new Error('usage: chat <sessionId> <text> [--client-id id]');
    const r = await api('POST', `/api/lab/sessions/${sessionId}/chat`, { text, clientId });
    console.log(JSON.stringify({ ...r, sessionId, clientId }));
  } else if (cmd === 'chat-web') {
    const text = args.join(' ');
    if (!text) throw new Error('usage: chat-web <text>');
    console.log(JSON.stringify(await api('POST', '/api/chat', { text })));
  } else if (cmd === 'session') {
    const [sessionId] = args;
    const asJson = args.includes('--json');
    const s = await snapshot(sessionId);
    if (asJson) { console.log(JSON.stringify(s, null, 2)); }
    else {
      console.log(JSON.stringify({
        session: s.session, tasks: s.tasks, inbox: s.inbox,
        timeline: (s.timeline || []).map((e) => e.kind === 'task'
          ? { kind: e.kind, task: { id: e.task.id, title: e.task.title, state: e.task.state, waitingFor: e.task.waitingFor, waitReason: e.task.waitReason, waitToken: e.task.waitToken, canAnswer: e.task.canAnswer, result: e.task.result }, followUps: e.followUps }
          : { kind: e.kind, role: e.message?.role, text: e.message?.text, taskId: e.message?.taskId }),
        messages: s.messages?.slice(-20), phone: s.phone, approvals: s.approvals,
      }, null, 2));
    }
  } else if (cmd === 'task') {
    const [id] = args;
    const out = takeFlag('--out', undefined);
    const detail = await api('GET', `/api/requests/${encodeURIComponent(id)}`);
    const summary = summarizeDetail(detail);
    if (out) {
      const saved = await downloadEvidence(detail, out);
      summary.exported = { out, detail: join(out, 'detail.json'), evidence: saved };
    }
    console.log(JSON.stringify(summary, null, 2));
  } else if (cmd === 'wait') {
    const [id] = args;
    const timeoutSec = Number(takeFlag('--timeout', '180'));
    const intervalMs = Number(takeFlag('--interval', '1000'));
    const start = Date.now();
    let last = '';
    while (Date.now() - start < timeoutSec * 1000) {
      const detail = await api('GET', `/api/requests/${encodeURIComponent(id)}`);
      const t = detail.task || {};
      const line = `${t.state || 'missing'}${t.waitingFor ? '/' + t.waitingFor : ''}`;
      if (line !== last) {
        console.log(`${new Date().toISOString()} ${line}`);
        last = line;
      }
      if (t.state && TERMINAL.has(t.state)) {
        console.log(JSON.stringify(summarizeDetail(detail), null, 2));
        process.exit(0);
      }
      await sleep(intervalMs);
    }
    console.log(`timeout after ${timeoutSec}s; last=${last}`);
    process.exit(2);
  } else if (cmd === 'pause' || cmd === 'resume') {
    const [sessionId] = args;
    console.log(JSON.stringify(await api('POST', `/api/lab/sessions/${sessionId}/${cmd}`, {}), null, 2));
  } else if (cmd === 'answer') {
    const [sessionId, taskId, ...words] = args;
    const text = words.join(' ') || '好了';
    const waitToken = await findWaitToken(sessionId, taskId);
    const body = { taskId, text, ...(waitToken === undefined ? {} : { waitToken }) };
    console.log(JSON.stringify(await api('POST', `/api/lab/sessions/${sessionId}/answer`, body), null, 2));
  } else if (cmd === 'followup') {
    const [sessionId, taskId, path] = args;
    console.log(JSON.stringify(await api('POST', `/api/lab/sessions/${sessionId}/followup`, { taskId, path }), null, 2));
  } else if (cmd === 'approve') {
    const [sessionId, approvalId, decision] = args;
    console.log(JSON.stringify(await api('POST', `/api/lab/sessions/${sessionId}/approval`, { approvalId, approve: decision !== 'false' }), null, 2));
  } else if (cmd === 'cancel') {
    const [sessionId, taskId] = args;
    console.log(JSON.stringify(await api('POST', `/api/lab/sessions/${sessionId}/cancel`, { taskId }), null, 2));
  } else if (cmd === 'live-dispatch') {
    const [sessionId, ...words] = args;
    const appName = takeFlag('--app', '美团');
    const goal = words.join(' ');
    if (!sessionId || !goal) throw new Error('usage: live-dispatch <sessionId> <goal> [--app 美团]');
    const result = await api('POST', '/api/live/tool', {
      name: 'dispatch_task', sessionId, arguments: { goal, appName, target: 'mobile' },
    });
    console.log(JSON.stringify(result, null, 2));
  } else if (cmd === 'proxy-mode') {
    const [preset, ...rest] = args;
    let mode;
    if (preset === 'pass') mode = { mode: 'pass' };
    else if (preset === 'drop') mode = { mode: 'drop' };
    else if (preset === '503' || preset === 'http503') mode = { mode: 'http503' };
    else if (preset === 'hang') mode = { mode: 'hang', hangSec: Number(rest[0] || 75) };
    else if (preset === 'slow') mode = { mode: 'slow', slowSec: Number(rest[0] || 5) };
    else if (preset === 'rule') {
      const [pathPattern, action, skip] = rest;
      if (!pathPattern || !action) throw new Error('usage: proxy-mode rule <pathRegex> <action> [skip]');
      mode = { mode: 'pass', rules: [{ path: pathPattern, action, skip: Number(skip || 0) }] };
    } else if (preset === 'raw') mode = JSON.parse(rest.join(' '));
    else throw new Error('usage: proxy-mode pass|drop|503|hang [sec]|slow [sec]|rule <pathRegex> <action> [skip]|raw <json>');
    writeFileSync(join(ROOT, 'proxy_mode.json'), JSON.stringify(mode) + '\n');
    console.log(JSON.stringify(mode));
  } else if (cmd === 'adapter') {
    const path = join(ROOT, 'model-calls.jsonl');
    const rows = existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const bad = rows.filter((r) => r.requestedModel !== 'gpt-6.3-astra' || r.reasoningEffort !== 'persistent'
      || r.serviceTier?.id !== 'priority' || r.serviceTier?.name !== 'Fast' || r.error);
    console.log(JSON.stringify({
      calls: rows.length,
      requestedModel: [...new Set(rows.map((r) => r.requestedModel))],
      reasoningEffort: [...new Set(rows.map((r) => r.reasoningEffort))],
      serviceTier: [...new Set(rows.map((r) => JSON.stringify(r.serviceTier)))],
      errors: rows.filter((r) => r.error).map((r) => r.error),
      averageElapsedSec: rows.length ? +(rows.reduce((a, r) => a + (r.elapsedSec || 0), 0) / rows.length).toFixed(2) : 0,
      nonCompliant: bad.length,
      last: rows.at(-1),
    }, null, 2));
    if (bad.length) process.exitCode = 3;
  } else {
    console.error('usage: issue8_ctl.mjs health|state|tasks|session-new|chat|chat-web|session|task|wait|pause|resume|answer|followup|approve|cancel|live-dispatch|proxy-mode|adapter ...');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
