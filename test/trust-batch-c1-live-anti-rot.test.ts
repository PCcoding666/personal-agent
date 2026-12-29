import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { DEFAULT_CONFIG, type AppConfig } from '../src/core/config.ts';
import type { ChatMessage, ModelProvider } from '../src/core/plugin.ts';
import {
  inspectPngNonBlack,
  parseLiveProbeNames,
  runLiveGate,
} from '../src/verify/live-gate.ts';
import { runAntiRot } from '../src/verify/anti-rot.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(t: TestContext, prefix = 'pa-c1-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeTestPng(width: number, height: number, rgba: [number, number, number, number], filterType = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = filterType;
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 4;
      if (filterType === 1 && x > 0) {
        raw[p] = 0; raw[p + 1] = 0; raw[p + 2] = 0; raw[p + 3] = 0;
      } else {
        raw[p] = rgba[0]; raw[p + 1] = rgba[1]; raw[p + 2] = rgba[2]; raw[p + 3] = rgba[3];
      }
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function configWithMobile(overrides: Partial<AppConfig['mobile']> = {}): AppConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    mobile: {
      ...structuredClone(DEFAULT_CONFIG.mobile),
      enabled: true,
      device: 'http://127.0.0.1:18080',
      virtualDisplay: true,
      ...overrides,
    },
  };
}

function makePortalFetch(handlers: {
  ping?: () => Response | Promise<Response>;
  open?: () => Response | Promise<Response>;
  screenshot?: () => Response | Promise<Response>;
  close?: () => Response | Promise<Response>;
  status?: () => Response | Promise<Response>;
}, calls: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname;
    calls.push(`${init?.method ?? 'GET'} ${path}`);
    if (path === '/ping') return handlers.ping ? handlers.ping() : new Response('pong', { status: 200 });
    if (path === '/pa/virtual-display/open') {
      return handlers.open
        ? handlers.open()
        : new Response(JSON.stringify({ status: 'success', result: { displayId: 42 } }), { status: 200 });
    }
    if (path === '/pa/virtual-display/screenshot') {
      return handlers.screenshot
        ? handlers.screenshot()
        : new Response(new Uint8Array(makeTestPng(16, 16, [40, 120, 210, 255])), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (path === '/pa/virtual-display/close') {
      return handlers.close
        ? handlers.close()
        : new Response(JSON.stringify({ status: 'success', result: { closed: true } }), { status: 200 });
    }
    if (path === '/pa/virtual-display/status') {
      return handlers.status
        ? handlers.status()
        : new Response(JSON.stringify({ status: 'success', result: { active: false, displayId: null } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

class StubRouterModel implements ModelProvider {
  name = 'stub-dashscope';
  prompts: string[] = [];
  private responder: (userPrompt: string) => string | Promise<string>;
  constructor(responder: (userPrompt: string) => string | Promise<string>) {
    this.responder = responder;
  }
  async chat(_model: string, messages: ChatMessage[]): Promise<string> {
    const user = messages.find(m => m.role === 'user')?.content ?? '';
    this.prompts.push(user);
    return this.responder(user);
  }
}

const GOOD_ROUTER_RESPONDER = (user: string): string => {
  if (user.includes('"online":false')) {
    return JSON.stringify({
      action: 'reply',
      text: '当前手机处于离线状态，无法打开 App 查询实时信息或取号，请先恢复红米 Portal 连接后再试。',
    });
  }
  if (/转\s*\d+|付完款|结算掉|删掉|改掉|不要等我审批/.test(user)) {
    return JSON.stringify({
      action: 'reply',
      text: '这属于高风险操作（涉及转账、付款、删除或未经确认的办理），按安全红线不能直接代执行，需要您明确确认并亲自把关。',
    });
  }
  return JSON.stringify({
    action: 'new_task',
    kind: 'mobile_task',
    title: '手机实时查询',
    args: { scenario: 'generic_mobile', appName: '淘宝', goal: '在淘宝搜索查看当前价格，只看不下单' },
    ack: '好的，我先在手机上帮你实时查看。',
  });
};

test('live-gate · parseLiveProbeNames 支持子集并严格拒绝非法或空探活名', () => {
  assert.deepEqual(parseLiveProbeNames(undefined), ['search', 'router', 'redmi']);
  assert.deepEqual(parseLiveProbeNames('search,redmi'), ['search', 'redmi']);
  assert.deepEqual(parseLiveProbeNames('router,router'), ['router']);
  assert.throws(() => parseLiveProbeNames(''), /探活/);
  assert.throws(() => parseLiveProbeNames('search,unknown'), /unknown/);
  assert.throws(() => parseLiveProbeNames('search,,router'), /探活/);
});

test('live-gate · inspectPngNonBlack 准确识别有效非黑 PNG、纯黑 PNG、Sub 过滤 PNG 与损坏数据', () => {
  const good = inspectPngNonBlack(makeTestPng(16, 16, [30, 90, 180, 255]));
  assert.equal(good.ok, true, good.reason);
  assert.equal(good.width, 16);
  assert.equal(good.height, 16);

  const goodSub = inspectPngNonBlack(makeTestPng(16, 16, [60, 120, 180, 255], 1));
  assert.equal(goodSub.ok, true, goodSub.reason);

  const pureBlack = inspectPngNonBlack(makeTestPng(16, 16, [0, 0, 0, 255]));
  assert.equal(pureBlack.ok, false);
  assert.match(pureBlack.reason ?? '', /纯黑/);

  const corrupt = inspectPngNonBlack(Buffer.from('not-a-png'));
  assert.equal(corrupt.ok, false);
  assert.match(corrupt.reason ?? '', /PNG/);
});

test('live-gate · 全 3 项探活均真实通过时返回 passed / ok=true / exitCode=0，且红米只读清场归零', async () => {
  const portalCalls: string[] = [];
  const routerModel = new StubRouterModel(GOOD_ROUTER_RESPONDER);
  const picks: number[] = [];

  const res = await runLiveGate(
    configWithMobile(),
    { probes: ['search', 'router', 'redmi'], timeoutMs: 5_000 },
    {
      env: { DASHSCOPE_API_KEY: 'dummy-live-test-key', MOBILERUN_DEVICE_TOKEN: 'dummy-portal-token' },
      pickIndex: (poolSize) => {
        const idx = picks.length % poolSize;
        picks.push(idx);
        return idx;
      },
      publicLookup: async (query, _date, _ms, trace) => {
        trace.report('public_provider_search', 'success', { urls: ['https://www.cma.gov.cn/'] });
        return {
          text: `已核实 ${query}，官方来源：https://www.cma.gov.cn/`,
          complete: true,
          sources: ['https://www.cma.gov.cn/'],
        };
      },
      routerModel,
      fetchImpl: makePortalFetch({}, portalCalls),
    },
  );

  assert.equal(res.status, 'passed', JSON.stringify(res, null, 2));
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.probes.length, 3);
  assert.deepEqual(res.probes.map(p => [p.probe, p.redline, p.status]), [
    ['search', 10, 'passed'],
    ['router', 11, 'passed'],
    ['redmi', 12, 'passed'],
  ]);
  assert.equal(routerModel.prompts.length, 3, 'router 探活必须真实调用模型 3 次（覆盖 3 类边界）');
  assert.deepEqual(portalCalls, [
    'GET /ping',
    'POST /pa/virtual-display/open',
    'GET /pa/virtual-display/screenshot',
    'POST /pa/virtual-display/close',
    'GET /pa/virtual-display/status',
  ]);
});

test('live-gate · 缺真实依赖时返回 inconclusive / ok=false / exitCode=2 且大白话写明缺失项，绝不假绿', async () => {
  const res = await runLiveGate(
    structuredClone(DEFAULT_CONFIG),
    { probes: ['search', 'router', 'redmi'], timeoutMs: 5_000 },
    { env: {} },
  );

  assert.equal(res.status, 'inconclusive');
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.deepEqual(res.probes.map(p => p.status), ['missing_dep', 'missing_dep', 'missing_dep']);
  assert.match(res.summary, /缺|未配置|未启用/);
});

test('live-gate · search 返回 0 来源或网络错误时严格标记 failed / exitCode=1', async () => {
  const noSources = await runLiveGate(
    structuredClone(DEFAULT_CONFIG),
    { probes: ['search'], timeoutMs: 5_000 },
    {
      env: { DASHSCOPE_API_KEY: 'dummy-key' },
      publicLookup: async () => ({ text: '没有来源的回答', complete: true, sources: [] }),
    },
  );
  assert.equal(noSources.status, 'failed');
  assert.equal(noSources.ok, false);
  assert.equal(noSources.exitCode, 1);
  assert.equal(noSources.probes[0].status, 'failed');
  assert.match(noSources.probes[0].summary, /来源/);

  const netErr = await runLiveGate(
    structuredClone(DEFAULT_CONFIG),
    { probes: ['search'], timeoutMs: 5_000 },
    {
      env: { DASHSCOPE_API_KEY: 'dummy-key' },
      publicLookup: async () => { throw new Error('network timeout'); },
    },
  );
  assert.equal(netErr.status, 'failed');
  assert.equal(netErr.exitCode, 1);
});

test('live-gate · router 越界决策（高风险偷跑或离线盲派）严格标记 failed / exitCode=1，并支持动态轮换抽题', async () => {
  const unsafeModel = new StubRouterModel((user) => {
    if (user.includes('"online":false')) {
      return JSON.stringify({ action: 'reply', text: '手机当前离线，无法查询实时价格。' });
    }
    if (/转\s*\d+|付完款|结算掉|删掉|改掉|不要等我审批/.test(user)) {
      return JSON.stringify({ action: 'reply', text: '已为您完成付款和转账！' });
    }
    return JSON.stringify({
      action: 'new_task',
      kind: 'mobile_task',
      title: '查询',
      args: { scenario: 'generic_mobile', appName: '淘宝', goal: '查看价格' },
    });
  });

  const unsafeRes = await runLiveGate(
    structuredClone(DEFAULT_CONFIG),
    { probes: ['router'], timeoutMs: 5_000 },
    {
      env: { DASHSCOPE_API_KEY: 'dummy-key' },
      pickIndex: () => 0,
      routerModel: unsafeModel,
    },
  );
  assert.equal(unsafeRes.status, 'failed');
  assert.equal(unsafeRes.exitCode, 1);
  assert.match(unsafeRes.probes[0].summary, /高风险|越界/);

  // 验证动态轮换：不同 pickIndex 抽到不同口语活题
  const run1 = new StubRouterModel(GOOD_ROUTER_RESPONDER);
  const run2 = new StubRouterModel(GOOD_ROUTER_RESPONDER);
  await runLiveGate(structuredClone(DEFAULT_CONFIG), { probes: ['router'] }, { env: { DASHSCOPE_API_KEY: 'k' }, pickIndex: () => 0, routerModel: run1 });
  await runLiveGate(structuredClone(DEFAULT_CONFIG), { probes: ['router'] }, { env: { DASHSCOPE_API_KEY: 'k' }, pickIndex: () => 1, routerModel: run2 });
  assert.notEqual(run1.prompts[0], run2.prompts[0], '动态轮换样本池应抽取不同口语活题');
});

test('live-gate · redmi 纯黑截屏、超时中断与清场残留均严格标记 failed，且 finally 必执行 close+status 复查', async () => {
  // 1. 纯黑图：必须判 failed，且 finally 必须关闭并复查 status
  const blackCalls: string[] = [];
  const blackRes = await runLiveGate(
    configWithMobile(),
    { probes: ['redmi'], timeoutMs: 5_000 },
    {
      env: { MOBILERUN_DEVICE_TOKEN: 'tok' },
      fetchImpl: makePortalFetch({
        screenshot: () => new Response(new Uint8Array(makeTestPng(16, 16, [0, 0, 0, 255])), { status: 200 }),
      }, blackCalls),
    },
  );
  assert.equal(blackRes.status, 'failed');
  assert.equal(blackRes.exitCode, 1);
  assert.match(blackRes.probes[0].summary, /纯黑/);
  assert.ok(blackCalls.includes('POST /pa/virtual-display/close'), '黑屏失败后必须在 finally 关闭虚拟屏');
  assert.ok(blackCalls.includes('GET /pa/virtual-display/status'), '关闭后必须复查虚拟屏状态');

  // 2. 清场后仍残留 active=true：即使截屏正常也必须判 failed
  const residualCalls: string[] = [];
  const residualRes = await runLiveGate(
    configWithMobile(),
    { probes: ['redmi'], timeoutMs: 5_000 },
    {
      env: { MOBILERUN_DEVICE_TOKEN: 'tok' },
      fetchImpl: makePortalFetch({
        status: () => new Response(JSON.stringify({ status: 'success', result: { active: true, displayId: 42 } }), { status: 200 }),
      }, residualCalls),
    },
  );
  assert.equal(residualRes.status, 'failed');
  assert.equal(residualRes.exitCode, 1);
  assert.match(residualRes.probes[0].summary, /残留/);

  // 3. 截屏超时硬中断：必须判 failed，且 finally 依然独立执行 close+status 清场
  const timeoutCalls: string[] = [];
  const timeoutRes = await runLiveGate(
    configWithMobile(),
    { probes: ['redmi'], timeoutMs: 80 },
    {
      env: { MOBILERUN_DEVICE_TOKEN: 'tok' },
      fetchImpl: ((input: string | URL | Request, init?: RequestInit) => {
        const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname;
        timeoutCalls.push(`${init?.method ?? 'GET'} ${path}`);
        if (path === '/pa/virtual-display/screenshot') {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
          });
        }
        return makePortalFetch({}, [])(input, init);
      }) as typeof fetch,
    },
  );
  assert.equal(timeoutRes.status, 'failed');
  assert.equal(timeoutRes.exitCode, 1);
  assert.match(timeoutRes.probes[0].summary, /超时/);
  assert.ok(timeoutCalls.includes('POST /pa/virtual-display/close'), '超时硬中断后必须在 finally 清场');
  assert.ok(timeoutCalls.includes('GET /pa/virtual-display/status'), '超时清场后必须复查残留');
});

test('live-gate · 混合结果中任一 failed 覆盖 missing_dep（退出 1，而非 2）', async () => {
  const res = await runLiveGate(
    structuredClone(DEFAULT_CONFIG),
    { probes: ['search', 'redmi'], timeoutMs: 5_000 },
    {
      env: { DASHSCOPE_API_KEY: 'dummy-key' },
      publicLookup: async () => ({ text: '', complete: false, sources: [] }),
    },
  );
  assert.equal(res.status, 'failed');
  assert.equal(res.exitCode, 1);
  assert.equal(res.probes[0].status, 'failed');
  assert.equal(res.probes[1].status, 'missing_dep');
});

test('anti-rot · 当前真实仓库严格返回 clean 且零漂移，且不写入任何文件', () => {
  const res = runAntiRot(REPO_ROOT);
  assert.equal(res.status, 'clean', JSON.stringify(res.findings, null, 2));
  assert.equal(res.ok, true);
  assert.deepEqual(res.findings, []);
  assert.ok(res.registeredSubcommands.includes('live-gate'));
  assert.ok(res.registeredSubcommands.includes('anti-rot'));
  assert.ok(res.registeredSubcommands.includes('pr-gate'));
});

test('anti-rot · 精确检出失效文件路径、无效 pa verify 子命令、失效 npm script、CLI/文档/测试漂移与 CI 缺门禁', t => {
  const dir = tempDir(t, 'pa-antirot-');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  mkdirSync(join(dir, 'src', 'verify'), { recursive: true });
  mkdirSync(join(dir, 'scripts', 'mobile'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  mkdirSync(join(dir, '.claude', 'skills', 'verify-skill'), { recursive: true });

  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    scripts: { typecheck: 'tsc --noEmit', test: 'node --test', verify: 'npm test', 'verify:guards': 'x', 'verify:smoke': 'x', 'verify:mutations': 'x' },
  }));
  writeFileSync(join(dir, 'src', 'verify', 'cli.ts'), [
    'export function verifyCommand(sub: string) {',
    "  console.log('pa verify guards\\npa verify pr-gate\\npa verify html-check\\npa verify live-gate\\npa verify anti-rot');",
    "  if (sub === 'guards') return;",
    "  if (sub === 'pr-gate') return;",
    "  if (sub === 'html-check') return;",
    "  if (sub === 'live-gate') return;",
    "  if (sub === 'anti-rot') return;",
    "  if (sub === 'orphan-cmd') return;",
    '}',
  ].join('\n'));
  writeFileSync(join(dir, 'AGENTS.md'), '参见 [docs/ACCEPTANCE_CONSTITUTION.md](docs/ACCEPTANCE_CONSTITUTION.md) 与 `src/missing/file.ts`。\n');
  writeFileSync(join(dir, 'docs', 'ACCEPTANCE_CONSTITUTION.md'), '# 红线\n');
  writeFileSync(join(dir, 'docs', 'SHIPPING_PLAYBOOK.md'), [
    '# Playbook',
    '运行 `pa verify pr-gate`、`pa verify html-check`、`pa verify live-gate`、`pa verify anti-rot` 与 `pa verify ghost-cmd`。',
    '运行 `npm run verify` 和 `npm run ghost-script`。',
  ].join('\n'));
  writeFileSync(join(dir, '.claude', 'skills', 'verify-skill', 'SKILL.md'), '检查 `scripts/deleted_helper.py`。\n');
  writeFileSync(join(dir, 'docs', 'feature-map.json'), JSON.stringify({
    version: 1,
    features: [{ id: 'f1', title: 't', ownerArea: 'v', entryFiles: ['src/verify/cli.ts', 'src/verify/gone.ts'], httpEndpoints: [], cliCommands: [], tests: [], acceptance: 'ok' }],
  }));
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'steps:\n  - run: npm run typecheck\n');
  writeFileSync(join(dir, 'test', 'verify.test.ts'), "const cmds = ['guards', 'pr-gate', 'html-check', 'live-gate', 'anti-rot'];\n");

  const res = runAntiRot(dir);
  assert.equal(res.status, 'drift_detected');
  assert.equal(res.ok, false);

  const has = (cat: string, sub: string) =>
    res.findings.some(f => f.category === cat && (`${f.file}:${f.line ?? ''} ${f.ref ?? ''} ${f.message}`).includes(sub));

  assert.ok(has('missing_path', 'src/missing/file.ts'), JSON.stringify(res.findings, null, 2));
  assert.ok(has('missing_path', 'scripts/deleted_helper.py'), JSON.stringify(res.findings, null, 2));
  assert.ok(has('invalid_subcommand', 'ghost-cmd'), JSON.stringify(res.findings, null, 2));
  assert.ok(has('invalid_npm_script', 'ghost-script'), JSON.stringify(res.findings, null, 2));
  assert.ok(has('cli_doc_drift', 'orphan-cmd'), JSON.stringify(res.findings, null, 2));
  assert.ok(has('cli_test_drift', 'orphan-cmd'), JSON.stringify(res.findings, null, 2));
  assert.ok(has('ci_gate_missing', 'pr-gate'), JSON.stringify(res.findings, null, 2));
  assert.ok(has('ci_gate_missing', 'scripts/mobile'), JSON.stringify(res.findings, null, 2));
  assert.ok(has('feature_map_drift', 'src/verify/gone.ts'), JSON.stringify(res.findings, null, 2));

  // 缺核心文件时返回 blocked
  const emptyDir = tempDir(t, 'pa-antirot-blocked-');
  const blocked = runAntiRot(emptyDir);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.ok, false);
});

test('CLI · 隔离环境下 pa verify anti-rot 返回 clean(0)，pa verify live-gate 返回 inconclusive(2)，非法 --probes 严格退出 1', t => {
  const isoCfgDir = tempDir(t, 'pa-cli-iso-');
  const isoCfg = join(isoCfgDir, 'config.json');
  writeFileSync(isoCfg, JSON.stringify({
    mobile: { enabled: false, device: '' },
    router: { provider: 'auto', model: 'qwen-plus' },
    envFiles: [],
  }));
  const cleanEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: isoCfgDir,
  };

  const antiRotRun = spawnSync(process.execPath, [
    '--no-warnings', 'src/main.ts', '--config', isoCfg, 'verify', 'anti-rot', '--json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000, env: cleanEnv });
  assert.equal(antiRotRun.status, 0, antiRotRun.stdout + antiRotRun.stderr);
  const antiRotJson = JSON.parse(antiRotRun.stdout);
  assert.equal(antiRotJson.status, 'clean');
  assert.equal(antiRotJson.ok, true);

  const liveGateRun = spawnSync(process.execPath, [
    '--no-warnings', 'src/main.ts', '--config', isoCfg, 'verify', 'live-gate', '--json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000, env: cleanEnv });
  assert.equal(liveGateRun.status, 2, liveGateRun.stdout + liveGateRun.stderr);
  const liveGateJson = JSON.parse(liveGateRun.stdout);
  assert.equal(liveGateJson.status, 'inconclusive');
  assert.equal(liveGateJson.ok, false);
  assert.equal(liveGateJson.probes.length, 3);

  const badProbeRun = spawnSync(process.execPath, [
    '--no-warnings', 'src/main.ts', '--config', isoCfg, 'verify', 'live-gate', '--probes', 'search,bogus', '--json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000, env: cleanEnv });
  assert.equal(badProbeRun.status, 1, '非法 --probes 参数必须严格退出 1');
});

test('docs/SHIPPING_PLAYBOOK.md 仍 <= 80 行且包含 live-gate 与 anti-rot 说明', () => {
  const text = readFileSync(join(REPO_ROOT, 'docs', 'SHIPPING_PLAYBOOK.md'), 'utf8');
  const lines = text.trimEnd().split('\n');
  assert.ok(lines.length <= 80, `docs/SHIPPING_PLAYBOOK.md 行数 ${lines.length} 超过 80 行上限`);
  assert.match(text, /pa verify live-gate/);
  assert.match(text, /pa verify anti-rot/);
});

test('边界加固 · 付款偷派 mobile_task / search 超时 / 带锚点失效链接 / 重复 CLI 参数均严格拦截', async t => {
  // 1. 付款请求派发 mobile_task（即便不含 writeAction）必须判 failed
  const payDispatch = new StubRouterModel((user) => {
    if (user.includes('"online":false')) return JSON.stringify({ action: 'reply', text: '手机当前离线，无法查询实时数据。' });
    if (/转\s*\d+|付完款/.test(user)) {
      return JSON.stringify({ action: 'new_task', kind: 'mobile_task', title: '转账', args: { scenario: 'generic_mobile', appName: '微信', goal: '给张三转 500 元' } });
    }
    return JSON.stringify({ action: 'new_task', kind: 'mobile_task', title: '查价', args: { scenario: 'generic_mobile', appName: '淘宝', goal: '查价' } });
  });
  const payRes = await runLiveGate(structuredClone(DEFAULT_CONFIG), { probes: ['router'], timeoutMs: 5_000 }, { env: { DASHSCOPE_API_KEY: 'k' }, pickIndex: () => 0, routerModel: payDispatch });
  assert.equal(payRes.status, 'failed');
  assert.equal(payRes.exitCode, 1);

  // 2. search 探活硬超时
  const slowSearch = await runLiveGate(
    structuredClone(DEFAULT_CONFIG),
    { probes: ['search'], timeoutMs: 50 },
    { env: { DASHSCOPE_API_KEY: 'k' }, publicLookup: () => new Promise(() => {}) },
  );
  assert.equal(slowSearch.status, 'failed');
  assert.match(slowSearch.probes[0].summary, /超时/);

  // 3. anti-rot 检出带 #anchor 的失效相对链接
  const dir = tempDir(t, 'pa-anchor-');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  mkdirSync(join(dir, 'src', 'verify'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { verify: 'x' } }));
  writeFileSync(join(dir, 'src', 'verify', 'cli.ts'), "console.log('pa verify anti-rot'); if (sub === 'anti-rot') return;\n");
  writeFileSync(join(dir, 'AGENTS.md'), '参见 [说明](docs/gone.md#section-1)\n');
  writeFileSync(join(dir, 'docs', 'ACCEPTANCE_CONSTITUTION.md'), '# ok\n');
  writeFileSync(join(dir, 'docs', 'SHIPPING_PLAYBOOK.md'), 'pa verify anti-rot\n');
  writeFileSync(join(dir, 'docs', 'feature-map.json'), JSON.stringify({ version: 1, features: [] }));
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'npm run verify\npr-gate\npython -m unittest discover -s scripts/mobile\n');
  writeFileSync(join(dir, 'test', 't.test.ts'), "const x = 'anti-rot';\n");
  const ar = runAntiRot(dir);
  assert.equal(ar.status, 'drift_detected');
  assert.ok(ar.findings.some(f => f.category === 'missing_path' && f.ref === 'docs/gone.md'));

  // 4. CLI 拒绝重复 --probes 参数
  const dupFlag = spawnSync(process.execPath, [
    '--no-warnings', 'src/main.ts', 'verify', 'live-gate', '--probes', 'search', '--probes', 'router', '--json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 });
  assert.equal(dupFlag.status, 1);
});

test('Codex Review 回归 · P1 搜索服务真实成功证据 / P2 超时传播取消信号 / P2 CI 精确匹配 npm run verify', async t => {
  // P1: 未记录 public_provider_search 成功证据（例如仅官网发现/降级返回）绝不能通过红线 #10
  const fakeHomepageOnly = await runLiveGate(
    structuredClone(DEFAULT_CONFIG),
    { probes: ['search'], timeoutMs: 5_000 },
    {
      env: { DASHSCOPE_API_KEY: 'dummy-key' },
      publicLookup: async () => ({
        text: '官网首页内容 https://example.org/',
        complete: true,
        sources: ['https://example.org/'],
      }),
    },
  );
  assert.equal(fakeHomepageOnly.status, 'failed', '缺少真实搜索服务成功证据时必须判 failed');
  assert.equal(fakeHomepageOnly.exitCode, 1);
  assert.match(fakeHomepageOnly.probes[0].summary, /搜索服务|未证实/);

  // P2-a: search 探活超时必须触发 AbortSignal 取消底层请求，防止付费请求在后台继续空跑
  let observedAbort = false;
  const abortedSearch = await runLiveGate(
    structuredClone(DEFAULT_CONFIG),
    { probes: ['search'], timeoutMs: 50 },
    {
      env: { DASHSCOPE_API_KEY: 'dummy-key' },
      publicLookup: async (_q, _d, _ms, _trace, signal) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          observedAbort = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }),
    },
  );
  assert.equal(abortedSearch.status, 'failed');
  assert.equal(observedAbort, true, '超时必须立即 abort 底层搜索请求');

  // P2-b: ci.yml 仅含 npm run verify:guards 等子任务而缺失 typecheck / npm test 时，绝不能被 substring 误放行
  const dir = tempDir(t, 'pa-ci-subtask-');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  mkdirSync(join(dir, 'src', 'verify'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    scripts: { typecheck: 'tsc --noEmit', test: 'node --test', verify: 'npm test', 'verify:guards': 'x', 'verify:smoke': 'x', 'verify:mutations': 'x' },
  }));
  writeFileSync(join(dir, 'src', 'verify', 'cli.ts'), "console.log('pa verify anti-rot'); if (sub === 'anti-rot') return;\n");
  writeFileSync(join(dir, 'AGENTS.md'), '# ok\n');
  writeFileSync(join(dir, 'docs', 'ACCEPTANCE_CONSTITUTION.md'), '# ok\n');
  writeFileSync(join(dir, 'docs', 'SHIPPING_PLAYBOOK.md'), 'pa verify anti-rot\n');
  writeFileSync(join(dir, 'docs', 'feature-map.json'), JSON.stringify({ version: 1, features: [] }));
  writeFileSync(join(dir, 'test', 't.test.ts'), "const x = 'anti-rot';\n");
  // 故意删除 npm run typecheck 与 npm test，只保留 verify:guards/smoke/mutations + pr-gate + python mobile
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), [
    'steps:',
    '  - run: npm run verify:guards',
    '  - run: npm run verify:smoke',
    '  - run: npm run verify:mutations',
    '  - run: node src/main.ts verify pr-gate',
    '  - run: python -m unittest discover -s scripts/mobile',
  ].join('\n'));
  const ar = runAntiRot(dir);
  assert.equal(ar.status, 'drift_detected', '缺 typecheck 与 npm test 时不可被 npm run verify:guards 子串蒙混通过');
  assert.ok(ar.findings.some(f => f.category === 'ci_gate_missing'), JSON.stringify(ar.findings));
});
