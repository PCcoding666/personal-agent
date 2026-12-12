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

// ---- #74 加固回归：以下 4 组夹具先证明旧护栏的漏报/误报，再作为永久回归保留。 ----

test('checkTestsWeixinIsolation 拦截嵌套对象之后的 weixin enabled:true（配平括号递归扫描，#74a）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-weixin-nested-'));
  try {
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'test', 'helpers.ts'), GOOD_HELPERS);
    // 绕过形态：enabled:true 位于嵌套 account 对象之后，旧 [^}]* 正则跨不过嵌套的 }。
    writeFileSync(join(dir, 'test', 'nested-bypass.test.ts'),
      "import { setup } from './helpers.ts';\nawait setup({ weixin: { account: { a: 1 }, enabled: true } });\n");
    const bad = checkTestsWeixinIsolation(dir);
    assert.equal(bad.ok, false, '嵌套对象之后的 weixin enabled:true 必须被拦截');
    assert.ok(bad.details.some((d) => d.includes('nested-bypass.test.ts') && d.includes('weixin')));
    rmSync(join(dir, 'test', 'nested-bypass.test.ts'));

    // 更深层嵌套同样拦截（唯一文件名，避免与上一条混淆）。
    writeFileSync(join(dir, 'test', 'deep-bypass.test.ts'),
      "import { setup } from './helpers.ts';\nawait setup({ weixin: { account: { profile: { id: 7 } }, enabled: true } });\n");
    const deep = checkTestsWeixinIsolation(dir);
    assert.equal(deep.ok, false, '深层嵌套之后的 weixin enabled:true 必须被拦截');
    assert.ok(deep.details.some((d) => d.includes('deep-bypass.test.ts')));
    rmSync(join(dir, 'test', 'deep-bypass.test.ts'));

    // 正例：weixin 顶层 enabled:false，仅子对象 account.enabled:true → 不算开启真实微信，不误报。
    writeFileSync(join(dir, 'test', 'nested-ok.test.ts'),
      "import { setup } from './helpers.ts';\nawait setup({ weixin: { account: { enabled: true }, enabled: false } });\n");
    const ok = checkTestsWeixinIsolation(dir);
    assert.equal(ok.ok, true, ok.details.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkSigttinReadline 双 isTTY 必须绑定到 interactive 赋值，未使用的双 isTTY 表达式不能顶替（#74b）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-sigttin-bind-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    // 绕过形态：存在一个未使用的双 isTTY 表达式，但 interactive 实际只用单 isTTY。
    writeFileSync(join(dir, 'src', 'main.ts'),
      "import { createInterface } from 'node:readline';\n" +
      'const unusedGuard = Boolean(process.stdin.isTTY && process.stdout.isTTY);\n' +
      'const interactive = Boolean(process.stdin.isTTY);\n' +
      'const rl = interactive ? createInterface({ input: process.stdin }) : null;\n');
    const bad = checkSigttinReadline(dir);
    assert.equal(bad.ok, false, '未绑定到 interactive 的双 isTTY 表达式不能满足守卫');
    assert.ok(bad.details.some((d) => d.includes('双 isTTY')));

    // 正例：双 isTTY 正确绑定到 interactive（真实仓库形态）→ 通过。
    writeFileSync(join(dir, 'src', 'main.ts'),
      "import { createInterface } from 'node:readline';\n" +
      'const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);\n' +
      'const rl = interactive ? createInterface({ input: process.stdin }) : null;\n');
    const ok = checkSigttinReadline(dir);
    assert.equal(ok.ok, true, ok.details.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkFts5Launcher 对无害空白重格式保持语义针（保守空白归一化，#74c）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-fts5-ws-'));
  try {
    mkdirSync(join(dir, 'bin'), { recursive: true });
    // 语义等价但重格式：版本闸门加多余空格、选择循环拆成多行（保留分号）。旧精确子串针会误报。
    const reformatted = [
      '#!/bin/sh',
      'set -e',
      'DIR="$(cd "$(dirname "$0")/.." && pwd)"',
      'usable() {',
      '  [ -x "$1" ] || return 1',
      '  "$1" --no-warnings -e \'',
      '    const [a, b] = process.versions.node.split(".").map(Number);',
      '    if (a  <  22 || (a === 22 && b  <  18)) process.exit(1);',
      '    const { DatabaseSync } = require("node:sqlite");',
      '    new DatabaseSync(":memory:").exec("CREATE VIRTUAL TABLE t USING fts5(x)");',
      '  \' >/dev/null 2>&1',
      '}',
      'NODE=""',
      'for c in "${PA_NODE:-}" "$(command -v node 2>/dev/null || true)"; do',
      '  [ -n "$c" ] || continue',
      '  if usable "$c"; then',
      '    NODE="$c";',
      '    break;',
      '  fi',
      'done',
      'exec "$NODE" --no-warnings "$DIR/src/main.ts" "$@"',
      '',
    ].join('\n');
    writeFileSync(join(dir, 'bin', 'pa'), reformatted);
    const ok = checkFts5Launcher(dir);
    assert.equal(ok.ok, true, '无害空白重格式不应触发误报：' + ok.details.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stripCode 正则字面量感知：含引号正则不吞后续真实违规；正则内违规样例不误报；除法不被当正则（#74d）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-strip-regex-'));
  try {
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'test', 'helpers.ts'), GOOD_HELPERS);

    // 绕过形态（当前漏报）：含引号的正则字面量使旧 stripCode 把后续真实代码误当字符串吞掉。
    writeFileSync(join(dir, 'test', 'regex-swallow.test.ts'),
      "import { setup } from './helpers.ts';\nconst quoteRe = /['\"]/;\nawait setup({ weixin: { enabled: true } });\n");
    const bad = checkTestsWeixinIsolation(dir);
    assert.equal(bad.ok, false, '含引号正则之后的真实 weixin 违规必须被拦截');
    assert.ok(bad.details.some((d) => d.includes('regex-swallow.test.ts')));
    rmSync(join(dir, 'test', 'regex-swallow.test.ts'));

    // 正例（当前误报）：违规样例只出现在正则字面量里 → 剥离后不应误报。
    writeFileSync(join(dir, 'test', 'regex-only.test.ts'),
      'const re = /setup({ weixin: { enabled: true } })/;\nexport default re;\n');
    const ok = checkTestsWeixinIsolation(dir);
    assert.equal(ok.ok, true, ok.details.join('\n'));
    rmSync(join(dir, 'test', 'regex-only.test.ts'));

    // 负例/回归：除号不是正则，不得把同一行两个除号之间的真实违规当正则吞掉。
    writeFileSync(join(dir, 'test', 'division.test.ts'),
      "import { setup } from './helpers.ts';\nconst half = total / 2; await setup({ weixin: { enabled: true } }); const quarter = half / 2;\n");
    const div = checkTestsWeixinIsolation(dir);
    assert.equal(div.ok, false, '除法之间的真实 weixin 违规必须被拦截（除法不能被当作正则）');
    assert.ok(div.details.some((d) => d.includes('division.test.ts')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stripCode 属性名为关键字时其后的除号不是正则（obj.return / 2 不吞同行违规，#74-F1）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-propdiv-'));
  try {
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'test', 'helpers.ts'), GOOD_HELPERS);
    // obj.return 是属性访问而非 return 关键字：其后的 / 是除号，不得把同行后续真实违规当正则吞掉。
    writeFileSync(join(dir, 'test', 'prop-division.test.ts'),
      "import { setup } from './helpers.ts';\nconst r = obj.return / 2; await setup({ weixin: { enabled: true } }); const q = z / 2;\n");
    const bad = checkTestsWeixinIsolation(dir);
    assert.equal(bad.ok, false, 'obj.return 除号之后的同行真实 weixin 违规必须被拦截');
    assert.ok(bad.details.some((d) => d.includes('prop-division.test.ts')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkSigttinReadline 接受带类型注解的双 isTTY interactive 绑定（#74-F2）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-sigttin-annot-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    // idiomatic 带类型注解形式：interactive 与 = 之间有 : boolean，仍应视为合法绑定。
    writeFileSync(join(dir, 'src', 'main.ts'),
      "import { createInterface } from 'node:readline';\n" +
      'const interactive: boolean = Boolean(process.stdin.isTTY && process.stdout.isTTY);\n' +
      'const rl = interactive ? createInterface({ input: process.stdin }) : null;\n');
    const ok = checkSigttinReadline(dir);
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
