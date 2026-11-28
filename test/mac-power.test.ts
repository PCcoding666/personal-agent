import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWakeTime, watchMacWake } from '../src/mobile/mac-power.ts';

test('wake time is read from sysctl output', () => {
  assert.equal(parseWakeTime('{ sec = 1795405022, usec = 712014 } Mon Nov 23 11:37:02 2026'), 1795405022000);
  assert.equal(parseWakeTime(''), undefined);
});

test('网络调试在 Mac 每次醒来后只重连一次，手机任务进行中不动它', async () => {
  let wake = 1000, busy = false, reconnects = 0;
  const logs: string[] = [];
  const tick = watchMacWake({ lastWake: () => wake, busy: () => busy, reconnect: async () => { reconnects++; }, log: m => logs.push(m) });
  await tick();
  assert.equal(reconnects, 0, 'startup is not a wake');
  wake = 2000; busy = true;
  await tick();
  assert.equal(reconnects, 0, 'a running task keeps its link');
  busy = false;
  await tick(); await tick();
  assert.equal(reconnects, 1);
  assert.match(logs[0], /醒来/);
  wake = 3000;
  const failing = watchMacWake({ lastWake: () => wake, busy: () => false, reconnect: async () => { throw new Error('offline'); }, log: () => {} });
  await failing();
  wake = 4000;
  await assert.rejects(failing());
  await failing();  // the failed wake is not retried every tick
});
