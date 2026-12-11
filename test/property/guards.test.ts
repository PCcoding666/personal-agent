// 静态护栏测试（issue #63 新增三层）：真实仓库全绿 + 临时目录坏夹具被拦截。
// 模式沿用 test/verify-pipeline.test.ts。坏夹具一律写在临时目录；本文件内出现的违规样例
// 都包在字符串/模板字面量里，checkTestsWeixinIsolation 扫描真实 test/ 时会先剥离字符串，故不会误伤自身。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkSigttinReadline,
  checkFts5Launcher,
  checkTestsWeixinIsolation,
  runAllGuards,
} from '../../src/verify/guards.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const GOOD_HELPERS = [
  "import { createApp } from '../src/app.ts';",
  'export async function setup(patch = {}) {',
  "  const config = { channel: 'console', weixin: { enabled: false, tokenSource: 'own' }, ...patch };",
  '  return createApp(config);',
  '}',
  '',
].join('\n');

test('checkSigttinReadline 真实仓库通过，拦截未守卫的 readline 与单 isTTY 判定', () => {
  const real = checkSigttinReadline(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-sigttin-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    // 坏夹具 1：直接 createInterface，无 interactive 守卫。
    writeFileSync(join(dir, 'src', 'main.ts'), "import { createInterface } from 'node:readline';\nconst rl = createInterface({ input: process.stdin });\n");
    const bad = checkSigttinReadline(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.details.some((d) => d.includes('createInterface')));
    // 坏夹具 2：仅 stdin 单 isTTY。
    writeFileSync(join(dir, 'src', 'main.ts'), "import { createInterface } from 'node:readline';\nconst interactive = Boolean(process.stdin.isTTY);\nconst rl = interactive ? createInterface({ input: process.stdin }) : null;\n");
    const bad2 = checkSigttinReadline(dir);
    assert.equal(bad2.ok, false);
    assert.ok(bad2.details.some((d) => d.includes('双 isTTY')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkFts5Launcher 真实仓库通过，拦截缺失 FTS5 探测的启动器', () => {
  const real = checkFts5Launcher(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-fts5-'));
  try {
    mkdirSync(join(dir, 'bin'), { recursive: true });
    writeFileSync(join(dir, 'bin', 'pa'), '#!/bin/sh\nexec node "$DIR/src/main.ts" "$@"\n');
    const bad = checkFts5Launcher(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.details.some((d) => d.includes('FTS5')));
    assert.ok(bad.details.some((d) => d.includes('usable()')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkTestsWeixinIsolation 真实仓库通过，拦截 setup/createApp 绑定真实微信与 helpers 漂移', () => {
  const real = checkTestsWeixinIsolation(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-weixin-'));
  try {
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'test', 'helpers.ts'), GOOD_HELPERS);
    // 坏夹具 1：测试向 setup 传 weixin enabled:true（真实代码，非字符串）。
    writeFileSync(join(dir, 'test', 'bad.test.ts'), "import { setup } from './helpers.ts';\nawait setup({ weixin: { enabled: true } });\n");
    const bad = checkTestsWeixinIsolation(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.details.some((d) => d.includes('bad.test.ts') && d.includes('weixin')));
    rmSync(join(dir, 'test', 'bad.test.ts'));

    // 坏夹具 2：createApp 直接绑定真实微信。
    writeFileSync(join(dir, 'test', 'bad2.test.ts'), "import { createApp } from '../src/app.ts';\nawait createApp({ channel: 'weixin', weixin: { enabled: true, tokenSource: 'own' } });\n");
    const bad2 = checkTestsWeixinIsolation(dir);
    assert.equal(bad2.ok, false);
    assert.ok(bad2.details.some((d) => d.includes('bad2.test.ts')));
    rmSync(join(dir, 'test', 'bad2.test.ts'));

    // 坏夹具 3：helpers 自身漂移成 weixin 通道。
    writeFileSync(join(dir, 'test', 'helpers.ts'), GOOD_HELPERS.replace("channel: 'console'", "channel: 'weixin'"));
    const bad3 = checkTestsWeixinIsolation(dir);
    assert.equal(bad3.ok, false);
    assert.ok(bad3.details.some((d) => d.includes('console')));
    writeFileSync(join(dir, 'test', 'helpers.ts'), GOOD_HELPERS);

    // 正例：违规样例只出现在模板字面量里 → 剥离后不应误报。
    writeFileSync(join(dir, 'test', 'ok.test.ts'), 'const example = `setup({ weixin: { enabled: true } })`;\nexport default example;\n');
    const ok = checkTestsWeixinIsolation(dir);
    assert.equal(ok.ok, true, ok.details.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runAllGuards 真实仓库全绿且包含新增三层护栏', () => {
  const res = runAllGuards(REPO_ROOT);
  assert.equal(res.ok, true, res.checks.map((c) => `${c.name}: ${c.details.join('；')}`).join('\n'));
  const names = res.checks.map((c) => c.name);
  for (const n of ['sigttin-readline', 'fts5-launcher', 'tests-weixin-isolation']) {
    assert.ok(names.includes(n), `runAllGuards 应包含 ${n}`);
  }
});
