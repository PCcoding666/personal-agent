import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeHealth, parsePhoneState, probePhone, watchPhoneHealth, type PhoneHealth } from '../src/mobile/phone-health.ts';

const M = '@@PA_HEALTH@@';
const MENU = 'com.android.settings/com.android.settings.accessibility.accessibilitymenu.AccessibilityMenuService';
const PORTAL = 'com.mobilerun.portal/com.mobilerun.portal.service.MobilerunAccessibilityService';
const WHITELIST = [
  'system-excidle,com.android.providers.calendar,10080',
  'system,com.android.updater,6102',
  'user,com.sankuai.meituan,10290',
  'user,com.mobilerun.portal,10385',
  'user,com.autonavi.minimap,10283',
  'user,ctrip.android.view,10304',
].join('\n');
const PACKAGES = ['com.taobao.idlefish', 'com.mobilerun.portal', 'com.dianping.v1', 'com.taobao.taobao', 'com.sankuai.meituan',
  'com.autonavi.minimap', 'ctrip.android.view'].map(p => `package:${p}`).join('\n');

function phoneOutput(o: { flag?: string; services?: string; crashed?: string; whitelist?: string; packages?: string } = {}): string {
  return [o.flag ?? '1', o.services ?? `${MENU}:${PORTAL}`, `     Crashed services:{${o.crashed ?? ''}}`, o.whitelist ?? WHITELIST, o.packages ?? PACKAGES]
    .join(`\n${M}\n`);
}

test('读出 Redmi 上的实际状态：Portal 无障碍开着，大众点评和淘宝不在省电白名单里', () => {
  assert.deepEqual(parsePhoneState(phoneOutput()), { accessibility: 'on', restricted: ['大众点评', '淘宝'] });
});

test('无障碍关掉、只开了菜单、或 Portal 崩溃都算出问题；简写的组件名也认', () => {
  assert.equal(parsePhoneState(phoneOutput({ flag: '0' }))?.accessibility, 'off');
  assert.equal(parsePhoneState(phoneOutput({ services: MENU }))?.accessibility, 'off');
  assert.equal(parsePhoneState(phoneOutput({ services: 'null' }))?.accessibility, 'off');
  assert.equal(parsePhoneState(phoneOutput({ crashed: `{${PORTAL}}` }))?.accessibility, 'crashed');
  assert.equal(parsePhoneState(phoneOutput({ services: 'com.mobilerun.portal/.service.MobilerunAccessibilityService' }))?.accessibility, 'on');
});

test('Portal 不在白名单时也点名；没装的 App 不提', () => {
  const state = parsePhoneState(phoneOutput({ whitelist: 'user,com.sankuai.meituan,10290', packages: 'package:com.mobilerun.portal\npackage:com.sankuai.meituan' }));
  assert.deepEqual(state?.restricted, ['Mobilerun Portal']);
});

test('输出被截断或连错手机时不下结论', () => {
  assert.equal(parsePhoneState(''), undefined);
  assert.equal(parsePhoneState(phoneOutput().split(M).slice(0, 3).join(M)), undefined);
  assert.equal(parsePhoneState(phoneOutput({ packages: 'package:com.sankuai.meituan' })), undefined);
});

const mobile = { enabled: true, device: 'http://100.86.1.119:8080', python: 'python', model: '', apiBase: '', apiKeyEnv: '', maxSteps: 1,
  timeoutSec: 1, artifactsDir: '', adbSerial: '100.86.1.119:5555' };

test('网络调试第一次读不到时先重拨一次再下结论', async () => {
  let adbCalls = 0, reconnects = 0;
  const h = await probePhone(mobile, {
    run: async (cmd) => cmd === 'adb'
      ? (++adbCalls === 1 ? { ok: false, stdout: '' } : { ok: true, stdout: phoneOutput() })
      : { ok: false, stdout: 'ConnectError\n' },
    reconnect: async () => { reconnects++; },
  });
  assert.equal(reconnects, 1);
  assert.deepEqual(h, { portal: 'unreachable', portalReason: 'ConnectError', adb: 'ok', accessibility: 'on', restricted: ['大众点评', '淘宝'] });
  const down = await probePhone(mobile, { run: async () => ({ ok: false, stdout: '', code: 'TIMEOUT' }), reconnect: async () => {} });
  assert.deepEqual(down, { portal: 'unreachable', portalReason: 'TIMEOUT', adb: 'unreachable' });
  const noAdb = await probePhone({ ...mobile, adbSerial: undefined }, { run: async () => ({ ok: true, stdout: '' }) });
  assert.deepEqual(noAdb, { portal: 'ok', adb: 'not_configured' });
});

function harness(first: PhoneHealth) {
  let health = first, busy = false, clock = 0;
  const sent: string[] = [];
  const saved: Record<string, string>[] = [];
  let stored: Record<string, string> = {};
  const state = { load: () => ({ ...stored }), save: (a: Record<string, string>) => { stored = { ...a }; saved.push(stored); } };
  const make = () => watchPhoneHealth({
    probe: async () => health, busy: () => busy, notify: async t => { sent.push(t); }, log: () => {},
    intervalMs: 1000, serial: '100.86.1.119:5555', state, now: () => clock,
  });
  return {
    sent, saved, make,
    set: (h: PhoneHealth) => { health = h; },
    busy: (b: boolean) => { busy = b; },
    advance: (ms: number) => { clock += ms; },
  };
}

const OK: PhoneHealth = { portal: 'ok', adb: 'ok', accessibility: 'on', restricted: [] };

test('无障碍被关掉立刻发一次微信，不重复；恢复后再发一条', async () => {
  const h = harness(OK);
  const tick = h.make();
  await tick();
  assert.deepEqual(h.sent, []);
  h.set({ ...OK, accessibility: 'off' });
  h.advance(1000); await tick();
  h.advance(1000); await tick();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0], /^手机巡检：Mobilerun Portal 的无障碍服务被关掉了.*已下载的应用/);
  h.set(OK);
  h.advance(1000); await tick();
  assert.equal(h.sent[1], '手机巡检：Mobilerun Portal 的无障碍服务已恢复。');
});

test('连不上要连续两次才报；手机整个离线时只报 Portal，不另报网络调试', async () => {
  const h = harness(OK);
  const tick = h.make();
  await tick();
  h.set({ portal: 'unreachable', adb: 'unreachable' });
  h.advance(1000); await tick();
  assert.deepEqual(h.sent, []);
  h.advance(1000); await tick();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0], /连不上手机上的 Mobilerun Portal/);
  h.set(OK);
  h.advance(1000); await tick();
  assert.equal(h.sent[1], '手机巡检：手机上的 Portal 已重新连上。');
  assert.equal(h.sent.length, 2, 'adb was never reported, so it has no recovery line');
});

test('只有网络调试断了时，提示会退回主屏和重启后的处理办法', async () => {
  const h = harness(OK);
  const tick = h.make();
  h.set({ portal: 'ok', adb: 'unreachable' });
  await tick(); h.advance(1000); await tick();
  assert.match(h.sent[0], /网络调试（100\.86\.1\.119:5555）连不上.*主屏.*adb tcpip 5555/);
});

test('Mac 睡了很久：睡前那次失败不算“连续”', async () => {
  const h = harness({ portal: 'unreachable', adb: 'unreachable' });
  const tick = h.make();
  await tick();
  h.advance(60 * 60 * 1000);  // slept an hour
  await tick();
  assert.deepEqual(h.sent, []);
  h.advance(1000); await tick();
  assert.equal(h.sent.length, 1);
});

test('读不到手机设置时，保留上次的结论，不误报恢复', async () => {
  const h = harness({ ...OK, accessibility: 'off' });
  const tick = h.make();
  await tick();
  h.set({ portal: 'ok', adb: 'unreachable' });
  h.advance(1000); await tick();
  assert.equal(h.sent.length, 1, 'only the accessibility alert so far');
  assert.doesNotMatch(h.sent.join('\n'), /已恢复/);
});

test('手机任务进行中不巡检', async () => {
  const h = harness({ ...OK, accessibility: 'off' });
  h.busy(true);
  const tick = h.make();
  await tick();
  assert.deepEqual(h.sent, []);
});

test('省电白名单：同一批 App 只提醒一次，服务重启后也不重复；都设好后确认一次', async () => {
  const h = harness({ ...OK, restricted: ['大众点评', '淘宝'] });
  await h.make()();
  assert.match(h.sent[0], /未列入 Android 待机白名单：大众点评、淘宝/);
  await h.make()();  // a restarted service reads the saved state
  assert.equal(h.sent.length, 1);
  h.set({ ...OK, restricted: ['淘宝'] });
  await h.make()();
  assert.match(h.sent[1], /：淘宝。/);
  h.set(OK);
  await h.make()();
  assert.equal(h.sent[2], '手机巡检：已巡检的任务应用均在 Android 待机白名单内。');
});

test('同一轮的多个问题合成一条消息', async () => {
  const h = harness({ ...OK, accessibility: 'off', restricted: ['淘宝'] });
  await h.make()();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0], /^手机巡检：\n- .*无障碍.*\n- .*淘宝/);
});

test('pa mobile health 的输出', () => {
  assert.equal(describeHealth({ portal: 'ok', adb: 'ok', accessibility: 'on', restricted: ['大众点评'] }, '100.86.1.119:5555'),
    'Portal：连得上\n网络调试：连得上（100.86.1.119:5555）\nPortal 无障碍服务：已开启\n未列入 Android 待机白名单：大众点评');
  assert.equal(describeHealth({ portal: 'unreachable', portalReason: 'TIMEOUT', adb: 'not_configured' }),
    'Portal：连不上（TIMEOUT）\n网络调试：未配置 mobile.adbSerial');
});

test('工作台快速检查同时读取 HTTP 和 ADB，失败不重拨，USB 不发 HTTP',async()=>{
  const calls:{cmd:string;timeout:number}[]=[];
  const h=await probePhone(mobile,{
    quick:true,
    run:async(cmd,_args,timeout)=>{
      calls.push({cmd,timeout});
      return cmd==='adb'?{ok:false,stdout:''}:{ok:true,stdout:''};
    },
    reconnect:async()=>assert.fail('重试检查不应重拨'),
  });
  assert.deepEqual(h,{portal:'ok',adb:'unreachable'});
  assert.equal(calls.length,2);
  assert.equal(calls.filter(c=>c.cmd==='adb').length,1);
  assert.ok(calls.every(c=>c.timeout<=5000));
  const usb=await probePhone({...mobile,device:'test-device'},{
    quick:true,
    run:async(cmd,args)=>{
      assert.equal(cmd,'adb');
      assert.equal(args[1],'test-device');
      return {ok:true,stdout:phoneOutput()};
    },
  });
  assert.equal(usb.adb,'ok');
  assert.equal(usb.accessibility,'on');
});

test('免电脑 pa5 Portal 虚拟屏模式不调 adb，直接通过 Portal 巡检无障碍、虚拟屏底座与已安装应用', async () => {
  const { probePhoneSnapshot } = await import('../src/mobile/phone-health.ts');
  const { RuntimeHealthCache } = await import('../src/control/runtime-health.ts');
  const { usesPortalVirtualDisplay, automaticTransport } = await import('../src/mobile/transport.ts');

  const pa5Mobile = {
    enabled: true,
    device: 'http://198.51.100.10:8080',
    python: 'python',
    model: 'qwen4-max',
    apiBase: '',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    maxSteps: 35,
    timeoutSec: 600,
    artifactsDir: '',
    virtualDisplay: true,
    virtualDisplayBackend: 'portal' as const,
  };
  assert.equal(usesPortalVirtualDisplay(pa5Mobile), true);
  assert.equal(automaticTransport({ ...pa5Mobile, usbSerial: '74061835' }), false);
  // 老 ADB 配置（有 adbSerial 且未指定 backend=portal）保持走 ADB
  assert.equal(usesPortalVirtualDisplay({ ...pa5Mobile, virtualDisplayBackend: undefined, adbSerial: '203.0.113.10:5555' }), false);

  const commands: string[] = [];
  let stdinPayload = '';
  const snap = await probePhoneSnapshot(pa5Mobile, {
    run: async (cmd, _args, _timeout, input) => {
      commands.push(cmd);
      stdinPayload = input ?? '';
      return {
        ok: true,
        stdout: JSON.stringify({
          portal: 'ok',
          accessibility: 'on',
          portalVirtualDisplay: 'ok',
          packages: ['com.autonavi.minimap', 'com.dianping.v1', 'com.mobilerun.portal'],
        }),
      };
    },
    now: () => new Date('2026-12-27T12:00:00Z'),
  });
  assert.equal(commands.includes('adb'), false, 'portal virtualDisplay 模式绝不调用 adb');
  assert.equal(JSON.parse(stdinPayload).inspect, true);
  assert.equal(JSON.parse(stdinPayload).includeApps, true);
  assert.equal(snap.portal, 'ok');
  assert.equal(snap.adb, 'not_configured');
  assert.equal(snap.portalVirtualDisplay, 'ok');
  assert.equal(snap.accessibility, 'on');
  assert.deepEqual(snap.installedApps?.map(a => a.name), ['高德地图', '大众点评']);
  assert.match(describeHealth(snap), /Portal 虚拟屏：就绪（免电脑单 APK）/);
  assert.doesNotMatch(describeHealth(snap), /未配置 mobile\.adbSerial/);

  // RuntimeHealthCache.refreshForRetry 在 portalVirtualDisplay=ok 时不因 adb=not_configured 阻断重试
  const cache = new RuntimeHealthCache();
  cache.recordPhone(snap);
  assert.equal(cache.phoneOfflineReason(), undefined);
  assert.equal(cache.snapshotForRouter({ mobileEnabled: true, computerEnabled: false }).phoneHealth?.portalVirtualDisplay, 'ok');
});

test('portalSupportsFastRead 兼容 pa4/pa5/pa6 及显式能力声明，低版本安全走通用通道', async () => {
  const { portalSupportsFastRead } = await import('../src/mobile/phone-health.ts');
  for (const v of ['0.7.28-pa4', '0.7.28-pa5', '0.7.28-pa6', '0.7.28-pa10', 'pa5', 'versionName=0.8.0-pa5-shell', '  versionName=0.7.28-pa5\n']) {
    assert.equal(portalSupportsFastRead(v), true, v);
  }
  for (const v of ['0.7.28-pa3', '0.7.28-pa1', '0.7.28-pa', '0.7.28', '', '   ', 'null', null, undefined, '0.7.28-pa５', '0.7.28-pa٥', 'pa５', 'pa٥', 'xversionName=pa5', 'xversionName=0.7.28-pa5', 'notpa5']) {
    assert.equal(portalSupportsFastRead(v as any), false, String(v));
  }
  assert.equal(portalSupportsFastRead('0.7.28-pa3', ['core', 'live_state']), true);
  assert.equal(portalSupportsFastRead('0.7.28', ['fast_read']), true);
  assert.equal(portalSupportsFastRead(null, { live_state: true }), true);
  assert.equal(portalSupportsFastRead(null, { live_state: false }), false);
  assert.equal(portalSupportsFastRead(null, { live_state: 'true' as any }), false);
  assert.equal(portalSupportsFastRead(null, { live_state: 1 as any }), false);
});
