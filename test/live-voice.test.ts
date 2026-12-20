import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveInputPacer } from '../src/web/live-input.ts';

const browserModule = '../src/web/live-voice.js';
const { LiveVoiceMonitor, checkDelivery, latencyText } = await import(browserModule);
const pcm100 = Buffer.alloc(4800).toString('base64');

test('GPT audio pacer holds only fresh PCM and never flushes after a timer stall', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent: string[] = [], dropped: string[] = [];
  let now = 0, buffered = 0;
  const pacer = new LiveInputPacer((raw) => sent.push(raw), () => buffered, (why) => dropped.push(why), () => now);
  for (let i = 0; i < 20; i++) pacer.push(String(i), pcm100);
  assert.deepEqual(sent, ['0']);
  assert.equal(dropped.filter((r) => r === 'overflow').length, 16);
  now = 100;
  t.mock.timers.tick(100);
  assert.deepEqual(sent, ['0', '17']);
  now += 5000;
  t.mock.timers.tick(5000);
  assert.deepEqual(sent, ['0', '17']);
  assert.deepEqual(dropped.slice(-2), ['stale', 'stale']);
  pacer.push('late', pcm100, now - 400);
  buffered = 25600;
  pacer.push('blocked', pcm100);
  buffered = 0;
  pacer.push('oversize', pcm100.repeat(4));
  assert.deepEqual(dropped.slice(-3), ['stale', 'backpressure', 'invalid']);
  pacer.push('fresh', pcm100);
  pacer.push('discard', pcm100);
  pacer.close();
  now += 150;
  t.mock.timers.tick(150);
  assert.deepEqual(sent, ['0', '17', 'fresh']);
});

test('normal 100 ms source tolerates callback jitter but cannot spend idle time in a burst', () => {
  let now = 0;
  const m = new LiveVoiceMonitor(() => now);
  for (let n = 0; n < 1800; n++) {
    now = Math.ceil(n * 100 / 85.33) * 85.33;
    assert.ok(m.capture(0, 0));
  }
  now += 30000;
  assert.equal(Array.from({length: 50}, () => m.capture(0, 0)).filter(Boolean).length, 2);
  now += 1000;
  assert.ok(!m.capture(21000, 1));
  assert.ok(!m.capture(0, 500));
  assert.ok(!m.rateLimited());
  assert.ok(!m.capture(0, 0));
  now += 501;
  assert.ok(m.capture(0, 0));
  assert.ok(m.rateLimited());
});

test('PA result is distinct from dispatch ack and silence, handles subtitle arriving 122 ms before receipt', () => {
  let now = 100;
  const m = new LiveVoiceMonitor(() => now);
  m.readyAt = now;
  const result: any = { received: now, enabled: true, transfer: 8 };
  m.sent();
  m.sent([result]);
  now = 500;
  m.receipt({start_ms: 100});
  m.audio(100);
  assert.equal(result.ack, undefined);
  assert.equal(result.subtitle, undefined);
  now = 990;
  m.subtitle({start_ms: 161400});
  now += 122;
  m.receipt({start_ms: 161200});
  assert.equal(result.subtitle, 990);
  assert.equal(result.ack, 1112);
  assert.match(latencyText(result, now), /结果回传 8 ms · 回执 1.0 s · 语音首字幕 890 ms/);
  assert.ok(!checkDelivery(result, 10000));
});

test('replay 20 seconds of output over 72.144 seconds with missing receipts, without reconnecting on ordinary jitter', () => {
  let now = 0;
  const m = new LiveVoiceMonitor(() => now);
  m.readyAt = 0;
  for (let n = 0; n <= 200; n++) {
    now = n * 100 + (n === 85 ? 1100 : 0);
    m.audio(100);
    assert.equal(m.problem(), '');
  }
  const row = { received: now, enabled: true };
  m.sent([row]);
  let fallbacks = 0;
  let stall = '';
  for (let n = 1; n <= 200; n++) {
    now = 20000 + n * 72144 / 200;
    m.audio(100);
    if (checkDelivery(row, now)) fallbacks++;
    stall = m.problem();
    if (stall) break;
  }
  assert.equal(fallbacks, 1);
  assert.match(stall, /回执超时|语音流滞后/);
  assert.ok(now < 31000);
  assert.ok(!checkDelivery({ enabled: false, received: 0 }, now));
});

test('progress, missing and late acknowledgements are distinct from first subtitle', () => {
  let now = 0;
  const m = new LiveVoiceMonitor(() => now);
  m.readyAt = 0;
  const row: any = {received: 0, enabled: true};
  m.sent([row]);
  m.receipt({ start_ms: 2000 });
  m.subtitle({ start_ms: 1000 });
  assert.equal(row.subtitle, undefined);
  assert.ok(!checkDelivery(row, 4999));
  assert.ok(checkDelivery(row, 5000));
  assert.match(row.warning, /字幕/);
  assert.ok(!checkDelivery(row, 6000));
  now = 6100;
  m.subtitle({ start_ms: 2100 });
  assert.match(latencyText(row, now), /首字幕 6.1 s/);
  m.sent();
  now = 16101;
  assert.match(m.problem(), /回执超时/);
});

test('continuous stream stall, never ready and silent connection have bounded timeouts', () => {
  let now = 0;
  const m = new LiveVoiceMonitor(() => now);
  now = 12000;
  assert.match(m.problem(), /建连超时/);
  m.readyAt = now;
  now += 12000;
  assert.match(m.problem(), /未收到语音流/);
  m.audio(100);
  now += 8010;
  assert.match(m.problem(), /滞后/);
});
