import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveInputPacer } from '../src/web/live-input.ts';

const browserModule = '../src/web/live-voice.js';
const { LiveVoiceMonitor, checkDelivery, latencyText, clipOpenAiCommentary, condenseForVoice, formatOpenAiAnnouncement, geminiNoticeText } = await import(browserModule);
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

test('clipOpenAiCommentary keeps text within 500-token ceiling and preserves short messages', () => {
  const shortText = '已在京东查到追觅洗地机 T60 Ultra 国补价 ¥2221。';
  assert.equal(clipOpenAiCommentary(shortText), shortText);

  const longZh = '追觅洗地机型号与价格明细：' + '追觅洗地机国补到手价两千二百元支持自动清洗除臭泡沫'.repeat(30);
  assert.ok(longZh.length > 600);
  const clipped = clipOpenAiCommentary(longZh);
  assert.ok(clipped.endsWith('……完整结果请看任务卡。'));
  let estTokens = 0;
  for (const ch of clipped) estTokens += ch.codePointAt(0)! <= 0x7f ? 0.5 : 2;
  assert.ok(estTokens <= 440, `estimated tokens ${estTokens} should stay below 440`);
});

test('rejected commentary error clears pending receipt instead of tearing down healthy connection', () => {
  let now = 0;
  const m = new LiveVoiceMonitor(() => now);
  m.readyAt = 0;
  m.audio(100);
  const row: any = { received: 0, enabled: true };
  m.sent([row]);
  now = 1000;
  const affected = m.reject('语音通知超限或参数被拒绝');
  assert.equal(affected.length, 1);
  assert.equal(row.ended, true);
  assert.equal(row.warning, '语音通知超限或参数被拒绝');
  assert.equal(checkDelivery(row, 6000), false);
  for (let t = 1100; t <= 15000; t += 100) {
    now = t;
    m.audio(100);
    assert.equal(m.problem(), '');
  }
});

test('voice announcements align strictly with real taskState to prevent hallucinations across all states', () => {
  const task = { id: 'task_1', goal: '高德地图：查去广州南站最快路线', localOnly: false };
  // Done preserves exact concise format
  const doneMsg = formatOpenAiAnnouncement(
    { kind: 'pa_message', taskState: 'done', taskId: 'task_1', title: 'PA 后台任务回复', detail: '打车22分钟，地铁50分钟' },
    task,
  );
  assert.equal(doneMsg, '「高德地图：查去广州南站最快路线」PA 后台任务回复：打车22分钟，地铁50分钟');

  // Non-terminal / error states must carry unmissable anti-hallucination tags
  const runningMsg = formatOpenAiAnnouncement(
    { kind: 'task_progress', taskState: 'running', taskId: 'task_1', title: '后台任务阶段进展', detail: '已用 30 秒，正在读取界面' },
    task,
  );
  assert.match(runningMsg, /后台执行中，尚未完成/);
  const waitUserMsg = formatOpenAiAnnouncement(
    { kind: 'task_wait', taskState: 'waiting_user', taskId: 'task_1', title: 'PA 需要人工确认或介入', detail: '请处理验证码' },
    task,
  );
  assert.match(waitUserMsg, /已暂停等待用户处理，尚未完成/);
  const waitAprMsg = formatOpenAiAnnouncement(
    { kind: 'task_wait', taskState: 'waiting_approval', taskId: 'task_1', title: 'PA 需要高风险写入审批', detail: '确认取号' },
    task,
  );
  assert.match(waitAprMsg, /待高风险审批，尚未执行，不可口头放行/);
  const failedMsg = formatOpenAiAnnouncement(
    { kind: 'pa_message', taskState: 'failed', taskId: 'task_1', title: 'PA 后台任务执行失败', detail: '设备连接断开' },
    task,
  );
  assert.match(failedMsg, /执行失败，未完成，严禁声称已完成/);

  // Gemini local notice alignment
  assert.match(geminiNoticeText({ kind: 'task_progress', taskState: 'running', detail: '已用 30 秒：正在查价' }), /尚未完成/);
  assert.match(geminiNoticeText({ kind: 'task_wait', taskState: 'waiting_approval', detail: '确认取号' }), /手动确认审批.*不能口头放行/);
  assert.match(geminiNoticeText({ kind: 'pa_message', taskState: 'failed', detail: '连接断开' }), /执行失败，没有完成/);

  // Long markdown essay + raw URLs are condensed into listenable speech while keeping key facts
  const longEssay = [
    '### 去广州南站最快方案对比',
    '- **打车（最快）**：预计 **23分钟**，费用约 **20.1-26元**，详情见 https://amap.com/route/very/long/path/with/query?from=a&to=b&mode=taxi',
    '- **地铁（2号线）**：预计 **49分钟**，票价 **6元**，从市二宫进站直达广州南站，中途无需换乘。',
    '- **备选说明**：' + '附带大量冗长换乘细节与沿途站点说明。'.repeat(25),
  ].join('\n');
  const spoken = condenseForVoice(longEssay, 160);
  assert.ok(!spoken.includes('###') && !spoken.includes('**') && !spoken.includes('https://'), 'must strip markdown and raw URLs for speech');
  assert.match(spoken, /23分钟/);
  assert.match(spoken, /20\.1-26元/);
  assert.match(spoken, /完整细节请看任务卡/);
  assert.ok(spoken.length <= 190, `condensed speech must stay concise, got ${spoken.length}`);
});
