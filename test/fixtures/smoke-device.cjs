#!/usr/bin/env node
// Offline substitute for the mobile executable. The actual CLI, benchmark and report store stay intact.
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');

const request = JSON.parse(readFileSync(0, 'utf8'));
const { artifactDir, model, runId } = request;
const save = (file, content) => writeFileSync(join(artifactDir, file), content);
const result = { artifactDir, model, status: 'ready', summary: 'offline', steps: 0, submitted: false };
if (request.mode !== 'doctor') {
  assert.equal(request.mode, 'preview');
  assert.equal(request.privateViewOnly, true);
  assert.equal(request.expectedPackage, 'com.taobao.taobao');
  const text = '中性笔\n选择规格\n已选 黑色 0.5mm 12支装\n¥12.90';
  const ui = JSON.stringify({ text, elements: [], phone_state: { packageName: request.expectedPackage } });
  save('final-ui.json', ui);
  const events = [];
  function begin(stepId, phase, name) {
    const row = { runId, stepId, phase, name };
    events.push({ ...row, event: 'start' });
    return extra => events.push({ ...row, event: 'end', status: 'success', ...extra });
  }
  const finish = begin('1', 'run', 'execute');
  begin('2', 'action', 'click')({ targetClass: 'read' });
  begin('3', 'observe', 'screenshot')({ artifacts: ['final-ui.json'], uiSha256: createHash('sha256').update(ui).digest('hex') });
  finish();
  save('trajectory.jsonl', events.map(e => JSON.stringify(e)).join('\n') + '\n');
  result.status = 'preview_ready';
  result.summary = process.env.OFFLINE_QUOTE;
  result.steps = 1;
  if (process.env.OFFLINE_RESULT) Object.assign(result, JSON.parse(process.env.OFFLINE_RESULT));
}
save('result.json', JSON.stringify(result));
console.log('PA_RESULT ' + JSON.stringify(result));
