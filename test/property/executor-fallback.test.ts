// 属性测试 k：执行器回退与定位（fd9055b / 56800a7 / b4c7fbf / a9009c5）。
// 锚点：test/control.test.ts「dsh 执行器：没有 DeepSeek 密钥但有 DashScope 密钥时改用千问」、
//       「执行器路径通配可跨多层目录」「执行器：工作目录不存在时先创建再运行」。
// 契约：
//   1. dsh 回退：仅当「无 DeepSeek 密钥 + 有 DashScope 密钥 + 未禁用」时加 --patch 与模型环境变量；
//      否则原样返回；resolve 幂等、不改原配置、{prompt} 恰好一处；空密钥按缺失计。
//   2. locate：PATH 找不到时按通配候选定位，多个命中取最新修改；绝对路径按存在性判定。
//   3. CliRunner：任意不存在的嵌套工作目录先创建再运行，输出逐条对应；命令缺失给出可读提示。
// 夹具全部本地：临时目录 + /bin/echo + which，无网络、无真实模型调用。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliRunner, resolveDsh, dshUsesDashscope, DSH_DASHSCOPE_PATCH, locate, expandGlob, type RunnerConfig } from '../../src/plugins/runners/index.ts';
import { prop, int, map, pickOf, record, type Gen } from './kit.ts';

const token = (n: number) => n.toString(36);
const bool = pickOf([true, false]);

// ---------- 1. dsh → DashScope 回退 ----------
const genDsh: Gen<{
  deepseek: 'absent' | 'empty' | 'present'; dashscope: 'absent' | 'empty' | 'present';
  disabled: boolean; model: string | undefined; keyToken: number; extraToken: number;
}> = record({
  deepseek: pickOf(['absent', 'empty', 'present'] as const),
  dashscope: pickOf(['absent', 'empty', 'present'] as const),
  disabled: bool,
  model: pickOf([undefined, 'qwen-plus', 'qwen3-coder-plus', 'custom-model-x']),
  keyToken: int(0, 1_000_000_000),
  extraToken: int(0, 1_000_000_000),
});

prop('执行器回退：仅缺 DeepSeek 且有 DashScope 时加 --patch；幂等、不改原配置', 7231, 200, genDsh, ({ deepseek, dashscope, disabled, model, keyToken, extraToken }) => {
  const env: NodeJS.ProcessEnv = {
    ...(deepseek === 'present' ? { DEEPSEEK_API_KEY: `ds-${token(keyToken)}` } : deepseek === 'empty' ? { DEEPSEEK_API_KEY: '' } : {}),
    ...(dashscope === 'present' ? { DASHSCOPE_API_KEY: `dash-${token(keyToken)}` } : dashscope === 'empty' ? { DASHSCOPE_API_KEY: '' } : {}),
    PA_TEST_EXTRA: `extra-${token(extraToken)}`,
  };
  const cfg: RunnerConfig = {
    command: 'dsh', args: ['--profile', 'headless', '{prompt}'],
    ...(model !== undefined ? { model } : {}),
    ...(disabled ? { dashscope: false } : {}),
    env: { PA_TEST_B: `b-${token(extraToken)}` },
  };
  const snapshot = structuredClone(cfg);
  const expected = !disabled && deepseek !== 'present' && dashscope === 'present';
  assert.equal(dshUsesDashscope(cfg, env), expected, '回退判定：无 DeepSeek + 有 DashScope + 未禁用');
  const r = resolveDsh(cfg, env);
  if (!expected) {
    assert.deepEqual(r, snapshot, '不回退时必须原样返回');
    assert.ok(!r.args.includes('--patch'));
  } else {
    assert.deepEqual(r.args, ['--profile', 'headless', '--patch', DSH_DASHSCOPE_PATCH, '{prompt}'], '回退必须叠加 --patch 且保留 {prompt}');
    assert.equal(r.args.filter((a) => a === '{prompt}').length, 1, '{prompt} 恰好一处');
    assert.ok(existsSync(DSH_DASHSCOPE_PATCH), '--patch 指向的配置文件必须存在');
    assert.equal(r.env?.PA_DSH_MODEL, model ?? 'qwen-plus', '模型环境变量逐条对应');
    assert.equal(r.env?.PA_TEST_B, `b-${token(extraToken)}`, '原有 env 必须保留');
    assert.deepEqual(resolveDsh(r, env), r, 'resolve 必须幂等（不得二次叠加 --patch）');
  }
  assert.deepEqual(cfg, snapshot, '不得改动原配置对象');
});

// ---------- 2. locate：通配候选取最新 ----------
prop('执行器定位：多层通配命中取最新修改，绝对路径按存在性判定', 7232, 100,
  record({ cmdToken: int(0, 1_000_000_000), vA: int(0, 1_000_000), hA: int(0, 1_000_000), newer: pickOf(['a', 'b'] as const), gap: int(1, 1_000_000) }),
  ({ cmdToken, vA, hA, newer, gap }) => {
    const root = mkdtempSync(join(tmpdir(), 'pa-prop-locate-'));
    try {
      const cmd = `pa-prop-cmd-${token(cmdToken)}`;
      const vB = vA + 1_000_001, hB = hA + 1_000_001;
      const fileA = join(root, `v${token(vA)}`, `h${token(hA)}`, 'bin', cmd);
      const fileB = join(root, `v${token(vB)}`, `h${token(hB)}`, 'bin', cmd);
      for (const [f, content] of [[fileA, `bin-a-${token(cmdToken)}`], [fileB, `bin-b-${token(cmdToken)}`]] as const) {
        mkdirSync(join(f, '..'), { recursive: true });
        writeFileSync(f, content, { mode: 0o755 });
      }
      const base = Date.now() - 10_000_000;
      const tA = newer === 'a' ? base + gap : base;
      const tB = newer === 'b' ? base + gap : base;
      utimesSync(fileA, new Date(tA), new Date(tA));
      utimesSync(fileB, new Date(tB), new Date(tB));
      const pattern = join(root, '*', '*', 'bin', cmd);
      assert.deepEqual(expandGlob(pattern).sort(), [fileA, fileB].sort(), '两层通配必须命中两个候选');
      const cfg: RunnerConfig = { command: cmd, args: [], searchPaths: [pattern] };
      assert.equal(locate(cfg), newer === 'a' ? fileA : fileB, '多个命中必须取最新修改的那个');
      // 绝对路径：存在即返回，不存在返回 undefined（不走 which）。
      assert.equal(locate({ command: fileA, args: [] }), fileA);
      assert.equal(locate({ command: join(root, 'missing', cmd), args: [] }), undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// ---------- 3. CliRunner：先建工作目录再运行 ----------
prop('执行器运行：任意不存在的嵌套工作目录先创建，输出逐条对应', 7233, 30,
  record({ runToken: int(0, 1_000_000_000), depth: int(1, 4), segs: map(int(0, 1_000_000_000), (n) => [n, n + 1, n + 2, n + 3]) }),
  async ({ runToken, depth, segs }) => {
    const root = mkdtempSync(join(tmpdir(), 'pa-prop-run-'));
    try {
      const cwd = join(root, ...segs.slice(0, depth).map((n) => `d-${token(n)}`));
      if (existsSync(cwd)) throw new TypeError('收缩产生的无效输入：工作目录已存在');
      const prompt = `pa-prop-${token(runToken)}`;
      const runner = new CliRunner('echo', { command: 'echo', args: ['{prompt}'] } as RunnerConfig, '/bin/echo');
      const r = await runner.run({ prompt, cwd });
      assert.equal(r.ok, true, `工作目录不存在时应先创建再运行：${r.error ?? ''}`);
      assert.equal(r.output, prompt, '输出必须与输入逐条对应');
      assert.ok(existsSync(cwd), '工作目录必须已被创建');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// ---------- 4. ENOENT 可读提示 ----------
prop('执行器运行：命令缺失时错误提示指明命令不存在', 7234, 20,
  record({ runToken: int(0, 1_000_000_000) }),
  async ({ runToken }) => {
    const root = mkdtempSync(join(tmpdir(), 'pa-prop-enoent-'));
    try {
      const bin = join(root, `missing-${token(runToken)}`, 'dsh');
      const cwd = join(root, 'cwd');
      const runner = new CliRunner('dsh', { command: 'dsh', args: ['{prompt}'] } as RunnerConfig, bin);
      const r = await runner.run({ prompt: 'hi', cwd });
      assert.equal(r.ok, false, '命令缺失必须失败');
      assert.ok(r.error?.includes(`（命令 ${bin} 不存在）`), `错误必须指明命令不存在：${r.error}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
