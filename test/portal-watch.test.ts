import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startPortalWatch } from '../src/mobile/portal-watch.ts';

test('reports one outage after three consecutive failures and one recovery', () => {
  const samples = [true, false, false, true, false, false, false, false, true, true];
  const messages: string[] = [];
  let tick!: () => void;
  startPortalWatch(() => samples.shift()!, message => messages.push(message), callback => { tick = callback; });
  while (samples.length) tick();
  assert.deepEqual(messages, ['Portal 已连通', 'Portal 已连续 3 次连接失败', 'Portal 连接已恢复']);
});
