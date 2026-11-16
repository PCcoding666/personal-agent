import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMobile, formatMobileResult } from '../src/mobile/runtime.ts';

test('mobile runner redacts token-file credentials from split progress, logs and results', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-mobile-redaction-'));
  const token = 'synthetic-portal-credential-123456';
  const exe = join(root, 'fake-runner');
  const tokenFile = join(root, 'token');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  writeFileSync(exe, `#!${process.execPath}
let input='';for await (const c of process.stdin) input+=c;
const r=JSON.parse(input);
process.stderr.write('PA_PROG');
setTimeout(()=>{process.stderr.write('RESS '+${JSON.stringify(token)}+'\\n');
console.log('PA_RESULT '+JSON.stringify({status:'incomplete',summary:${JSON.stringify(token)},steps:1,submitted:false,device:r.device,model:r.model}));},30);
`, { mode: 0o700 });
  const progress: string[] = [];
  try {
    const result = await runMobile({enabled:true,device:'fixture',python:exe,model:'fixture-model',apiBase:'https://example.invalid',apiKeyEnv:'NO_KEY',maxSteps:3,timeoutSec:10,artifactsDir:root,tokenFile,goal:'fixture',mode:'preview'}, s=>progress.push(s));
    assert.deepEqual(progress, ['[REDACTED]']);
    assert.equal(result.summary, '[REDACTED]');
    assert.doesNotMatch(readFileSync(join(result.artifactDir,'runner.log'),'utf8'), new RegExp(token));
  } finally { rmSync(root, {recursive:true,force:true}); }
});

test('water preview result never claims a restaurant reservation or purchase', () => {
  const text = formatMobileResult({status:'preview_ready',summary:'已检查商品规格及配送信息',steps:4,submitted:false,artifactDir:'/fixture',device:'fixture',model:'fixture',scenario:'taobao_water'} as any);
  assert.match(text, /淘宝.*矿泉水/);
  assert.match(text, /未提交订单/);
  assert.doesNotMatch(text, /美团|购买成功/);
});
