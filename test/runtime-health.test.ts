import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseInstalledKnownApps, probePhoneSnapshot, watchPhoneHealth, healthStateFile } from '../src/mobile/phone-health.ts';
import { RuntimeHealthCache } from '../src/control/runtime-health.ts';
import { KeywordRouter, LlmRouter } from '../src/router/router.ts';
import { setup, dm } from './helpers.ts';

const M = '@@PA_HEALTH@@';
const PORTAL = 'com.mobilerun.portal/com.mobilerun.portal.service.MobilerunAccessibilityService';
const SAMPLE_OUT = [
  '1',
  PORTAL,
  '     Crashed services:{}',
  'user,com.sankuai.meituan,10290\nuser,com.mobilerun.portal,10385',
  [
    'package:com.mobilerun.portal',
    'package:com.sankuai.meituan',
    'package:com.meituan.retail.v.android',
    'package:com.taobao.taobao',
    'package:com.unknown.customapp',
  ].join('\n'),
].join(`\n${M}\n`);

test('parseInstalledKnownApps 与 probePhoneSnapshot 正确提取手机已安装常用 App 列表', async () => {
  const apps = parseInstalledKnownApps(SAMPLE_OUT);
  assert.deepEqual(apps.map(a => a.name).sort(), ['小象超市', '美团', '淘宝'].sort());

  const snap = await probePhoneSnapshot(
    { enabled: true, device: 'http://100.86.1.119:8080', python: 'python', model: '', apiBase: '', apiKeyEnv: '', maxSteps: 1, timeoutSec: 1, artifactsDir: '', adbSerial: '100.86.1.119:5555' },
    {
      run: async (cmd) => cmd === 'adb' ? { ok: true, stdout: SAMPLE_OUT } : { ok: true, stdout: '' },
      now: () => new Date('2026-12-08T01:00:00Z'),
    },
  );
  assert.equal(snap.portal, 'ok');
  assert.equal(snap.accessibility, 'on');
  assert.equal(snap.checkedAt, '2026-12-08T01:00:00.000Z');
  assert.deepEqual(snap.installedApps?.map(a => a.name).sort(), ['小象超市', '美团', '淘宝'].sort());
});

test('RuntimeHealthCache 兼容旧 phone-health.json、支持过期判断、被动刷新与访客过滤', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-health-cache-'));
  const file = join(dir, 'phone-health.json');
  try {
    writeFileSync(file, JSON.stringify({ active: { portal: 'unreachable', a11y: 'off' } }));
    let now = new Date('2026-12-08T01:00:00Z');
    const cache = new RuntimeHealthCache({ phoneHealthFile: file, now: () => now, staleMs: 10 * 60_000 });
    const initial = cache.snapshotForRouter({ mobileEnabled: true, computerEnabled: false });
    assert.equal(initial.phoneHealth?.online, false);

    // 巡检记录快照与已安装 App，并持久化到 healthStateFile
    const stateFile = healthStateFile(file);
    const watch = watchPhoneHealth({
      probe: async () => ({
        checkedAt: now.toISOString(),
        portal: 'ok',
        adb: 'ok',
        accessibility: 'on',
        restricted: [],
        installedApps: [
          { package: 'com.sankuai.meituan', name: '美团' },
          { package: 'com.taobao.taobao', name: '淘宝' },
        ],
      }),
      busy: () => false,
      notify: async () => {},
      log: () => {},
      intervalMs: 1000,
      state: stateFile,
      now: () => now.getTime(),
      onSample: (s) => cache.recordPhone(s),
    });
    await watch();

    const okSnap = cache.snapshotForRouter({ mobileEnabled: true, computerEnabled: true });
    assert.equal(okSnap.phoneHealth?.online, true);
    assert.equal(okSnap.phoneHealth?.stale, false);
    assert.deepEqual(okSnap.installedMobileApps, ['美团', '淘宝']);
    assert.equal(okSnap.computerHealth?.online, 'unknown');

    // 访客只能看到白名单内的已安装 App
    const guestSnap = cache.snapshotForRouter({ mobileEnabled: true, computerEnabled: false, guestApps: ['com.sankuai.meituan'] });
    assert.deepEqual(guestSnap.installedMobileApps, ['美团']);

    // 被动失败报告立即将手机置为 offline
    cache.reportPhoneFailure('portal_timeout: 连接超时');
    const offlineSnap = cache.snapshotForRouter({ mobileEnabled: true, computerEnabled: false });
    assert.equal(offlineSnap.phoneHealth?.online, false);
    assert.equal(offlineSnap.phoneHealth?.stale, false);

    // 超过 staleMs 后标记为 stale
    now = new Date(now.getTime() + 11 * 60_000);
    assert.equal(cache.snapshotForRouter({ mobileEnabled: true, computerEnabled: false }).phoneHealth?.stale, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('手机离线时 Router 停止盲派：只读查询自动切换云电脑/公开检索，手机专属动作直接告知离线原因', async () => {
  const app = await setup({ mobile: { enabled: true, device: 'fixture', vision: true } as any, computer: { enabled: true } as any });
  try {
    app.control.health.recordPhone({
      checkedAt: app.now().toISOString(),
      portal: 'unreachable',
      portalReason: 'TIMEOUT',
      adb: 'unreachable',
      installedApps: [{ package: 'com.sankuai.meituan', name: '美团' }],
    });
    app.control.health.recordComputer(true);

    // 1. 模型状态提问准确反映 mobile.vision=true
    const llm = new LlmRouter({ name: 'fixture', chat: async () => { throw new Error('unexpected'); } }, 'fixture');
    const modelReply = await llm.decide(dm('你现在手机用什么模型？'), [], app.control.routerContext());
    assert.equal(modelReply.action, 'reply');
    if (modelReply.action === 'reply') assert.match(modelReply.text, /已开启截图视觉输入/);

    // 2. 只读手机查询（如附近餐厅快捷规则）在手机离线时自动切到云电脑
    const kw = new KeywordRouter();
    const switched = await kw.decide(dm('帮我找一下附近的粤菜馆'), [], app.control.routerContext());
    assert.equal(switched.action, 'new_task');
    if (switched.action === 'new_task') {
      assert.equal(switched.kind, 'computer_task');
      assert.match(switched.ack ?? '', /手机当前不可用/);
    }

    // 3. 云电脑也不可用时退回公开检索
    app.control.health.recordComputer(false, 'ssh down');
    const fallbackLookup = await kw.decide(dm('帮我找一下附近的粤菜馆'), [], app.control.routerContext());
    assert.equal(fallbackLookup.action, 'new_task');
    if (fallbackLookup.action === 'new_task') {
      assert.equal(fallbackLookup.kind, 'public_lookup');
    }

    // 4. 必须用手机才能办的动作（取号 / 填当前表单）直接告知原因，不盲派
    const ticket = await kw.decide(dm('美团帮我取个号，门店：陶陶居'), [], app.control.routerContext());
    assert.equal(ticket.action, 'reply');
    if (ticket.action === 'reply') assert.match(ticket.text, /Mobilerun Portal 暂时连不上/);
  } finally {
    await app.close();
  }
});
