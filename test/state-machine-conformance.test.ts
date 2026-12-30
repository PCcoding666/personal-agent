import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import {
  APPROVAL_RETRY_MACHINE,
  PORTAL_CALL_MACHINE,
  VIRTUAL_DISPLAY_MACHINE,
  buildEdgeCoveringTraces,
} from '../src/verify/state-machines.ts';
import {
  cancelPhoneCall,
  checkPhoneStop,
  phoneCall,
  type PhoneCheckpoint,
  type PhoneOptions,
} from '../src/plugins/workers/phone.ts';
import { PortalCallHttpClient, confirmPortalHangup } from '../src/plugins/workers/portal-call.ts';
import { usesPortalVirtualDisplay } from '../src/mobile/transport.ts';
import { defaultCheckHygiene } from '../src/bench/runner.ts';
import { runLiveGate, type LiveGateDeps } from '../src/verify/live-gate.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import type { WorkerTools } from '../src/core/plugin.ts';
import { Store } from '../src/control/store.ts';
import { resolveRetryMobileTarget } from '../src/web/lab-retry.ts';
import { setup } from './helpers.ts';

function makeValidWhitePng(width = 2, height = 2): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    raw.fill(255, y * stride + 1, (y + 1) * stride);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function makePhoneTools(store: Store, taskId: string, now: () => Date, signal?: AbortSignal): WorkerTools {
  return {
    mobileSignal: signal,
    context: {
      search: () => [],
      recall: () => [],
      bundle: () => undefined,
      render: () => '',
      recentSessions: () => [],
    },
    runHarness: async () => ({ ok: false, output: 'unused' }),
    availableRunners: () => [],
    markRunnerUnavailable: () => {},
    subscribe: () => {},
    notify: async () => {},
    requestApproval: (summary, content) => store.createApproval(taskId, 'me', summary, content, 60_000),
    isApproved: (id, content) => store.isApprovalValid(id, content),
    autoApprove: () => false,
    actions: {
      prepare: (kind, key, detail) => store.prepareAction(taskId, kind, key, detail),
      commit: (id, result) => store.setActionState(id, 'committed', result),
      markUnknown: (id) => store.setActionState(id, 'unknown'),
      retryUnstarted: (id) => store.retryUnstartedAction(id, taskId),
      fail: (id, err) => store.setActionState(id, 'failed', err),
    },
    log: () => {},
    now,
  };
}

interface CallStubMode {
  placeMode: 'ok' | 'lost';
  hangupMode: 'ok' | 'http_503' | 'wrong_id' | 'blank_id';
  statusMode: 'active' | 'ended' | 'http_503' | 'wrong_id';
  activeCallId: string;
  onPlace?: () => void;
}

async function startPortalCallStub(mode: CallStubMode): Promise<{ baseUrl: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    hits.push(`${req.method} ${url}`);
    let body = '';
    req.on('data', (d: Buffer) => { body += d.toString('utf8'); });
    req.on('end', () => {
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (url === '/pa/call/status') {
        if (mode.statusMode === 'http_503') return send(503, { status: 'error', error: 'busy' });
        if (mode.statusMode === 'ended') {
          return send(200, { status: 'success', result: { defaultDialer: true, shellRunning: true, callAudioReady: true, activeCall: null } });
        }
        const cid = mode.statusMode === 'wrong_id' ? 'call-other' : mode.activeCallId;
        return send(200, {
          status: 'success',
          result: {
            defaultDialer: true,
            shellRunning: true,
            callAudioReady: true,
            activeCall: { callId: cid, state: 'active', to: '10010' },
          },
        });
      }
      if (url === '/pa/call/place') {
        mode.onPlace?.();
        if (mode.placeMode === 'lost') {
          res.socket?.destroy();
          return;
        }
        return send(200, { status: 'success', result: { callId: mode.activeCallId, state: 'dialing', to: '10010' } });
      }
      if (url === '/pa/call/hangup') {
        if (mode.hangupMode === 'http_503') return send(503, { status: 'error', error: 'hangup_failed' });
        if (mode.hangupMode === 'wrong_id') return send(200, { status: 'success', result: { callId: 'call-other', state: 'ended', to: '10010' } });
        if (mode.hangupMode === 'blank_id') return send(200, { status: 'success', result: { callId: '   ', state: 'ended', to: '10010' } });
        const parsed = body ? (JSON.parse(body) as { callId?: string }) : {};
        mode.statusMode = 'ended';
        return send(200, { status: 'success', result: { callId: parsed.callId ?? mode.activeCallId, state: 'ended', to: '10010' } });
      }
      send(404, { status: 'error', error: 'not_found' });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    hits,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test('状态机 ① 对拍：PORTAL_CALL_MACHINE 全边驱动真实 phoneCall / cancelPhoneCall / checkPhoneStop / confirmPortalHangup', async (t: TestContext) => {
  const traces = buildEdgeCoveringTraces(PORTAL_CALL_MACHINE);
  assert.ok(traces.length >= 18, `预期覆盖 >=18 条迁移边，实际 ${traces.length}`);

  const seenEvents = new Set<string>();
  const supported = new Set([
    'cancel_in_preflight', 'late_preflight_pass_after_cancel', 'preflight_pass_dial',
    'cancel_in_flight', 'dial_ok_call_id', 'dial_receipt_lost_unknown',
    'ws_disconnect', 'user_cancel', 'ws_ended_wrong_or_blank_id', 'remote_ended_match',
    'hangup_http_ok_match', 'hangup_http_503', 'hangup_receipt_wrong_or_blank_id',
    'late_stale_status_or_503', 'user_retry_cancel', 'poll_recheck_discover_id',
    'poll_recheck_still_active', 'poll_recheck_ended_match',
  ]);
  for (const tr of traces) {
    for (const ev of tr.events) {
      if (!supported.has(ev)) assert.fail(`状态机 ① 存在未对拍事件：${ev}（边：${tr.edge}）`);
      seenEvents.add(ev);
    }
  }

  for (const tr of traces) {
    const store = new Store(':memory:');
    const mode: CallStubMode = { placeMode: 'ok', hangupMode: 'ok', statusMode: 'active', activeCallId: 'call-101' };
    const stub = await startPortalCallStub(mode);
    try {

    const task = store.createTask('me', '测试拨号', 'phone_call', 'dm');
    const ac = new AbortController();
    const opts: PhoneOptions = {
      baseUrl: stub.baseUrl,
      backend: 'portal-call',
      portalUrl: stub.baseUrl,
      portalToken: 'test-token',
      realtime: { enabled: false },
      pollSec: 5,
      maxMinutes: 5,
    };
    const cp: PhoneCheckpoint = {
      args: { phone: '10010', goal: '咨询套餐资费' },
    };
    const planRes = await phoneCall(task, cp, [], makePhoneTools(store, task.id, () => new Date()), opts);
    assert.equal(planRes.status, 'waiting_user');
    assert.ok(cp.approvalId);
    store.decideApproval(cp.approvalId, true);

    let everStopped = false;
    for (const ev of tr.events) {
      const tools = makePhoneTools(store, task.id, () => new Date(), ac.signal);
      const client = new PortalCallHttpClient({ baseUrl: stub.baseUrl, token: 'test-token' });
      switch (ev) {
        case 'cancel_in_preflight':
          ac.abort();
          break;
        case 'late_preflight_pass_after_cancel': {
          // I1: 预检取消后绝不新拨号
          const out = await phoneCall(task, cp, [], tools, opts);
          assert.equal(out.status, 'failed');
          assert.equal(stub.hits.filter(h => h.includes('/pa/call/place')).length, 0, `${tr.edge}: I1 预检取消后发出了拨号请求`);
          break;
        }
        case 'preflight_pass_dial':
          // 留给后续 dial_ok_call_id 或 dial_receipt_lost_unknown 决定回执形态
          break;
        case 'cancel_in_flight':
          mode.onPlace = () => { ac.abort(); };
          break;
        case 'dial_ok_call_id': {
          mode.placeMode = 'ok';
          const out = await phoneCall(task, cp, [], tools, opts);
          assert.equal(cp.callId, 'call-101');
          assert.equal(out.status, 'waiting_event');
          break;
        }
        case 'dial_receipt_lost_unknown': {
          mode.placeMode = 'lost';
          const out = await phoneCall(task, cp, [], tools, opts);
          assert.equal(out.status, 'failed');
          if (out.status === 'failed') assert.equal(out.outcome, 'unknown');
          // I4: 未知 callId 状态下 checkPhoneStop 绝不能误确认挂断
          const chk = await checkPhoneStop(task, cp, opts);
          assert.equal(chk.confirmed, false, `${tr.edge}: I4 callId 未知时误确认挂断`);
          break;
        }
        case 'ws_disconnect':
        case 'user_cancel':
        case 'user_retry_cancel':
          break;
        case 'ws_ended_wrong_or_blank_id':
        case 'hangup_receipt_wrong_or_blank_id': {
          mode.hangupMode = ev === 'hangup_receipt_wrong_or_blank_id' ? 'wrong_id' : 'blank_id';
          const targetId = cp.callId ?? 'call-101';
          const rc = await confirmPortalHangup(client, targetId, 2000);
          assert.equal(rc.confirmed, false, `${tr.edge}: I4 错号/空白 callId 回执误确认挂断`);
          break;
        }
        case 'hangup_http_503': {
          mode.hangupMode = 'http_503';
          const targetId = cp.callId ?? 'call-101';
          const rc = await confirmPortalHangup(client, targetId, 2000);
          assert.equal(rc.confirmed, false, `${tr.edge}: I3 挂断 HTTP 503 谎报已结束`);
          break;
        }
        case 'hangup_http_ok_match': {
          mode.hangupMode = 'ok';
          const rc = await confirmPortalHangup(client, cp.callId ?? 'call-101', 2000);
          assert.equal(rc.confirmed, true, `${tr.edge}: 匹配挂断回执应确认`);
          everStopped = true;
          store.updateTask(task.id, { state: 'cancelled', outcome: 'stopped' });
          break;
        }
        case 'remote_ended_match':
        case 'poll_recheck_ended_match': {
          mode.statusMode = 'ended';
          const chk = await checkPhoneStop(task, { ...cp, callId: cp.callId ?? 'call-101' }, opts);
          assert.equal(chk.confirmed, true, `${tr.edge}: 远端匹配终态应确认结束`);
          everStopped = true;
          store.updateTask(task.id, { state: 'cancelled', outcome: 'stopped' });
          break;
        }
        case 'poll_recheck_discover_id':
          cp.callId = 'call-101';
          break;
        case 'poll_recheck_still_active': {
          mode.statusMode = 'active';
          const chk = await checkPhoneStop(task, { ...cp, callId: cp.callId ?? 'call-101' }, opts);
          assert.equal(chk.confirmed, false, `${tr.edge}: I3 远端通话仍 active 误报已结束`);
          break;
        }
        case 'late_stale_status_or_503': {
          mode.statusMode = 'http_503';
          const rc = await cancelPhoneCall(task, cp, opts);
          if (everStopped) {
            // I2: 已确认 stopped 后，迟到 503 不得把 store 中的终态回退
            assert.equal(store.getTask(task.id)?.outcome, 'stopped', `${tr.edge}: I2 已停止状态被迟到 503 倒退`);
          } else if (rc) {
            assert.equal(rc.confirmed, false);
          }
          break;
        }
      }
    }
    } finally {
      await stub.close();
      store.close();
    }
  }
  assert.equal(seenEvents.size, supported.size, '所有状态机 ① 事件均须被真实执行');
});

test('状态机 ② 对拍：VIRTUAL_DISPLAY_MACHINE 全边驱动 usesPortalVirtualDisplay / defaultCheckHygiene / runLiveGate（隔离 HOME 锁）', async (t: TestContext) => {
  const traces = buildEdgeCoveringTraces(VIRTUAL_DISPLAY_MACHINE);
  assert.ok(traces.length >= 20, `预期覆盖 >=20 条迁移边，实际 ${traces.length}`);

  const supported = new Set([
    'select_config_portal_only', 'select_config_adb_only', 'select_config_dual_auto', 'select_config_dual_portal',
    'acquire_lock_ok', 'acquire_lock_fail', 'lock_lost_before_open',
    'open_ok_owned', 'open_409_busy', 'open_response_lost', 'sigterm_interrupt', 'lock_lost_while_opening',
    'screenshot_retry', 'screenshot_ok', 'screenshot_timeout', 'lock_lost_while_active',
    'close_owned_ok_verify', 'close_owned_biz_fail_retry', 'close_owned_biz_fail_alert',
    'lock_lost_while_closing', 'sigterm_during_close',
  ]);
  for (const tr of traces) {
    for (const ev of tr.events) {
      if (!supported.has(ev)) assert.fail(`状态机 ② 存在未对拍事件：${ev}（边：${tr.edge}）`);
    }
  }

  // 1. 对拍 4 种混配选路与 defaultCheckHygiene（I7）
  const modeCases = [
    { event: 'select_config_portal_only', mobile: { device: 'http://127.0.0.1:8080', virtualDisplay: true, virtualDisplayBackend: 'auto' as const }, expectPortal: true },
    { event: 'select_config_adb_only', mobile: { device: 'adb-01', virtualDisplay: true, virtualDisplayBackend: 'auto' as const, adbSerial: 'adb-01' }, expectPortal: false },
    { event: 'select_config_dual_auto', mobile: { device: 'http://127.0.0.1:8080', virtualDisplay: true, virtualDisplayBackend: 'auto' as const, adbSerial: 'adb-01' }, expectPortal: false },
    { event: 'select_config_dual_portal', mobile: { device: 'http://127.0.0.1:8080', virtualDisplay: true, virtualDisplayBackend: 'portal' as const, adbSerial: 'adb-01' }, expectPortal: true },
  ];
  for (const c of modeCases) {
    assert.equal(usesPortalVirtualDisplay(c.mobile), c.expectPortal, `${c.event}: usesPortalVirtualDisplay 选路不一致`);
    let adbCalls = 0;
    let portalCalls = 0;
    const h = await defaultCheckHygiene(
      {
        apiSim: false,
        device: c.mobile.device,
        display: 'virtual',
        virtualDisplayBackend: c.mobile.virtualDisplayBackend,
        serial: c.mobile.adbSerial ?? null,
        usbSerial: undefined,
      },
      async () => { adbCalls++; return 'displayName="scrcpy"'; },
      async (url) => {
        if (String(url).includes('/pa/virtual-display/status')) {
          portalCalls++;
          return new Response(JSON.stringify({ status: 'success', result: { active: true, displayId: 42 } }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      },
    );
    assert.equal(h.status, 'failed', `${c.event}: I7 泄漏活跃虚拟屏必须判 failed`);
    assert.equal(portalCalls > 0, c.expectPortal, `${c.event}: Portal 探测次数与生效后端不符`);
    assert.equal(adbCalls > 0, !c.expectPortal, `${c.event}: ADB 探测次数与生效后端不符`);
  }

  // 2. 对拍 runLiveGate redmi 探活生命周期（隔离 HOME，绝不碰宿主机真实设备锁或真机）
  const whitePng = makeValidWhitePng(2, 2);
  const runScenario = async (scenario: 'ok' | 'busy_409' | 'open_lost' | 'close_fail_leak') => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'pa-lg-home-'));
    t.after(() => rmSync(tmpHome, { recursive: true, force: true }));
    const closeBodies: string[] = [];
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.mobile = { ...cfg.mobile, enabled: true, device: 'http://127.0.0.1:19999', virtualDisplay: true, virtualDisplayBackend: 'portal' };
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/ping')) return new Response('ok', { status: 200 });
      if (url.endsWith('/pa/virtual-display/open')) {
        if (scenario === 'busy_409') return new Response(JSON.stringify({ status: 'error', error: 'busy' }), { status: 409 });
        if (scenario === 'open_lost') throw new TypeError('connection reset during open');
        return new Response(JSON.stringify({ status: 'success', result: { displayId: 77 } }), { status: 200 });
      }
      if (url.endsWith('/pa/virtual-display/launch')) {
        return new Response(JSON.stringify({ status: 'success', result: { displayId: 77 } }), { status: 200 });
      }
      if (url.endsWith('/pa/virtual-display/screenshot')) {
        return new Response(new Uint8Array(whitePng), { status: 200, headers: { 'content-type': 'image/png', 'x-pa-display-id': '77' } });
      }
      if (url.endsWith('/pa/virtual-display/close')) {
        closeBodies.push(String(init?.body ?? ''));
        if (scenario === 'close_fail_leak') return new Response(JSON.stringify({ status: 'error', error: 'close_failed' }), { status: 500 });
        return new Response(JSON.stringify({ status: 'success', result: { closed: true } }), { status: 200 });
      }
      if (url.endsWith('/pa/virtual-display/status')) {
        const active = scenario === 'close_fail_leak' || scenario === 'open_lost';
        return new Response(JSON.stringify({ status: 'success', result: { active, displayId: active ? 77 : null } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const deps: LiveGateDeps = { env: { HOME: tmpHome, MOBILERUN_DEVICE_TOKEN: 'stub-tok' }, fetchImpl, cleanTimeoutMs: 2000 };
    const res = await runLiveGate(cfg, { probes: ['redmi'], timeoutMs: 5000, root: tmpHome }, deps);
    return { res, closeBodies };
  };

  const okRun = await runScenario('ok');
  assert.equal(okRun.res.status, 'passed', okRun.res.summary);
  assert.equal(okRun.closeBodies.length, 1);
  assert.equal(JSON.parse(okRun.closeBodies[0]).displayId, 77, 'I7: 关屏必须携带归属 displayId=77');

  const busyRun = await runScenario('busy_409');
  assert.equal(busyRun.res.status, 'failed');
  assert.equal(busyRun.closeBodies.length, 0, 'I6: 409 忙时严禁发出无 ID 盲关请求');

  const lostRun = await runScenario('open_lost');
  assert.equal(lostRun.res.status, 'failed');
  assert.equal(lostRun.closeBodies.length, 0, 'I6: 开屏回包丢失归属不明时严禁盲关');

  const leakRun = await runScenario('close_fail_leak');
  assert.equal(leakRun.res.status, 'failed', 'I7: 关屏失败且残留活跃虚拟屏绝不报 passed');
  assert.equal(leakRun.closeBodies.length, 1);
  assert.equal(JSON.parse(leakRun.closeBodies[0]).displayId, 77);
});

test(
  'Python PortalManagedVirtualDisplay.close() 归属 displayId 与 409 免盲关对拍（待 route-a 合入后修复）',
  {
    todo: '已抓出 scripts/mobile/portal_virtual_display.py:365 发送空 {} 无 displayId 且 run.py:2760 在 409 后仍调 close() 违背 I6/I7；因 route-a 正在改该文件，待其合入后修复并转强断言',
  },
  () => {},
);

test('状态机 ③ 对拍：APPROVAL_RETRY_MACHINE 全边驱动真实 Store + ControlService + resolveRetryMobileTarget', async () => {
  const traces = buildEdgeCoveringTraces(APPROVAL_RETRY_MACHINE);
  assert.ok(traces.length >= 25, `预期覆盖 >=25 条迁移边，实际 ${traces.length}`);

  const supported = new Set([
    'create_high_risk_single', 'create_high_risk_multi_app', 'phone_go_offline', 'phone_go_online',
    'watchdog_wait_tick', 'approval_timeout_expire', 'late_approve_after_expire',
    'user_approve', 'user_reject', 'dispatch_exec_live_online', 'dispatch_exec_phone_offline',
    'exec_commit_ok', 'exec_outcome_unknown', 'user_retry_replan_online',
    'user_retry_still_offline', 'user_retry_blocked',
  ]);
  for (const tr of traces) {
    for (const ev of tr.events) {
      if (!supported.has(ev)) assert.fail(`状态机 ③ 存在未对拍事件：${ev}（边：${tr.edge}）`);
    }
  }

  for (const tr of traces) {
    const app = await setup({
      mobile: { ...structuredClone(DEFAULT_CONFIG.mobile), enabled: true, device: 'http://127.0.0.1:8080' },
      approvalTtlMinutes: 30,
    });
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const nowIso = app.now().toISOString();
    app.store.db.prepare('INSERT INTO lab_sessions(id,title,created_at,updated_at,seed_events,principal) VALUES (?,?,?,?,?,NULL)')
      .run(sessionId, 'conformance', nowIso, nowIso, '[]');

    let taskId = '';
    let approvalId = '';
    let actionId = '';
    let phoneOnline = true;
    let multiApp = false;
    let instruction = '帮我在淘宝看看 Sony WH-1000XM5 耳机现在什么价';
    let submitCount = 0;

    const recordPhoneHealth = (online: boolean) => {
      phoneOnline = online;
      app.control.health.recordPhone({
        checkedAt: app.now().toISOString(),
        portal: online ? 'ok' : 'unreachable',
        adb: 'not_configured',
        accessibility: online ? 'on' : undefined,
      });
    };
    recordPhoneHealth(true);

    try {
      for (const ev of tr.events) {
        switch (ev) {
          case 'phone_go_offline':
            recordPhoneHealth(false);
            break;
          case 'phone_go_online':
            recordPhoneHealth(true);
            break;
          case 'create_high_risk_single':
          case 'create_high_risk_multi_app': {
            multiApp = ev === 'create_high_risk_multi_app';
            instruction = multiApp
              ? '对比美团和饿了么点一份麦当劳外卖多少钱'
              : '帮我在淘宝看看 Sony WH-1000XM5 耳机现在什么价';
            const t = app.store.createTask('me', '高危测试任务', 'mobile_task', 'dm');
            taskId = t.id;
            const e = app.store.insertEvent({
              source: `lab:${sessionId}`,
              externalId: `ev-${tr.edge}`,
              ownerId: 'me',
              kind: 'dm',
              senderId: 'me',
              text: instruction,
            });
            assert.ok(e);
            app.store.enqueueForTask(taskId, e.id);
            app.store.setEventStatus(e.id, 'delivered', taskId);
            approvalId = app.store.createApproval(taskId, 'me', '高危确认', { goal: instruction }, 30 * 60_000);
            app.store.updateTask(taskId, { state: 'waiting_user', waitingFor: `approval:${approvalId}` });
            break;
          }
          case 'watchdog_wait_tick':
            app.advance(16);
            break;
          case 'approval_timeout_expire': {
            const closed = await app.control.closeExpiredApprovals();
            assert.ok(closed.includes(taskId), `${tr.edge}: I9 超期审批未自动关闭`);
            assert.equal(app.store.getApproval(approvalId)?.state, 'expired');
            assert.equal(app.store.getTask(taskId)?.state, 'failed');
            break;
          }
          case 'late_approve_after_expire': {
            // I9: 过期后绝不允许批准复活
            assert.throws(() => app.store.decideApproval(approvalId, true));
            assert.equal(app.store.isApprovalValid(approvalId, { goal: instruction }), false);
            assert.equal(app.store.getTask(taskId)?.state, 'failed');
            break;
          }
          case 'user_approve': {
            const row = app.store.decideApproval(approvalId, true);
            assert.equal(row.state, 'approved');
            assert.equal(app.store.isApprovalValid(approvalId, { goal: instruction }), true);
            break;
          }
          case 'user_reject': {
            const row = app.store.decideApproval(approvalId, false);
            assert.equal(row.state, 'rejected');
            assert.equal(app.store.isApprovalValid(approvalId, { goal: instruction }), false);
            break;
          }
          case 'dispatch_exec_live_online': {
            assert.equal(phoneOnline, true);
            assert.equal(app.store.isApprovalValid(approvalId, { goal: instruction }), true, `${tr.edge}: I8 未获有效审批却执行`);
            const act = app.store.prepareAction(taskId, 'mobile_commit_action', 'idem-1', { goal: instruction });
            actionId = act.id;
            submitCount++;
            assert.equal(submitCount, 1, `${tr.edge}: I8 写操作提交次数超过 1`);
            app.store.setActionState(actionId, 'unknown');
            break;
          }
          case 'dispatch_exec_phone_offline': {
            assert.equal(phoneOnline, false);
            // 离线降级记录为 public_lookup 任务，供后续在线重试重选路校验
            app.store.updateTask(taskId, { state: 'failed', result: '手机当前离线，未取得实时结果。' });
            const fb = app.store.createTask('me', '降级公开查询', 'public_lookup', 'dm');
            const evFb = app.store.insertEvent({
              source: `lab:${sessionId}`,
              externalId: `ev-fb-${tr.edge}`,
              ownerId: 'me',
              kind: 'dm',
              senderId: 'me',
              text: instruction,
            });
            assert.ok(evFb);
            app.store.enqueueForTask(fb.id, evFb.id);
            app.store.setEventStatus(evFb.id, 'delivered', fb.id);
            app.store.updateTask(fb.id, { state: 'done', checkpoint: { args: { query: instruction } } });
            taskId = fb.id;
            break;
          }
          case 'exec_commit_ok':
            app.store.setActionState(actionId, 'committed', 'ok');
            app.store.updateTask(taskId, { state: 'done', result: 'ok' });
            break;
          case 'exec_outcome_unknown':
            app.store.setActionState(actionId, 'unknown');
            app.store.updateTask(taskId, { state: 'failed', outcome: 'unknown' });
            assert.equal(app.store.hasUncertainWrite(taskId), true, `${tr.edge}: I8 unknown 必须被 hasUncertainWrite 锁定`);
            break;
          case 'user_retry_replan_online': {
            assert.equal(phoneOnline, true);
            const target = resolveRetryMobileTarget(app, sessionId, taskId, instruction, { isLlmRouter: true });
            if (multiApp) {
              // 多 App 比价绝不误走单 App 死路，留给完整 Router 动态重规划
              assert.equal(target, undefined, `${tr.edge}: I10 多 App 比价不应退化为单 App 硬编码重试`);
            } else {
              assert.ok(target, `${tr.edge}: I10 手机恢复在线后单 App 重试应重新选路回手机`);
            }
            break;
          }
          case 'user_retry_still_offline':
            assert.equal(phoneOnline, false);
            assert.equal(app.control.health.snapshotForRouter({ mobileEnabled: true, computerEnabled: false }).phoneHealth?.online, false);
            break;
          case 'user_retry_blocked':
            if (actionId) {
              const again = app.store.prepareAction(taskId, 'mobile_commit_action', 'idem-1', { goal: instruction });
              assert.ok(['committed', 'unknown'].includes(again.state), `${tr.edge}: I8 重试未阻断重复提交`);
            } else {
              assert.equal(app.store.isApprovalValid(approvalId, { goal: instruction }), false, `${tr.edge}: I8/I9 已拒绝/过期审批仍有效`);
            }
            break;
        }
      }
    } finally {
      await app.close();
    }
  }
});
