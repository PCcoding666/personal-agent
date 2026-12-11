import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import {
  checkArchitectureImports,
  checkArchiveAndDocReferences,
  checkBenchmarkSuites,
  checkFeatureMap,
  checkHygieneAndSecrets,
  checkPrReportGate,
  checkSafetyInvariants,
  checkToolchainAndConfigContract,
  runAllGuards,
} from '../src/verify/guards.ts';
import { inspectSmokePlan } from '../src/verify/smoke.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('checkArchitectureImports 真实仓库全绿且拦截 core/computer/mcp/context 跨层违规导入', () => {
  const real = checkArchitectureImports(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-arch-'));
  try {
    mkdirSync(join(dir, 'src', 'core'), { recursive: true });
    mkdirSync(join(dir, 'src', 'web'), { recursive: true });
    mkdirSync(join(dir, 'src', 'computer'), { recursive: true });
    mkdirSync(join(dir, 'src', 'mcp'), { recursive: true });
    mkdirSync(join(dir, 'src', 'control'), { recursive: true });
    mkdirSync(join(dir, 'src', 'context'), { recursive: true });

    writeFileSync(join(dir, 'src', 'web', 'server.ts'), 'export const x = 1;\n');
    writeFileSync(join(dir, 'src', 'core', 'types.ts'), 'export const t = 1;\n');
    writeFileSync(join(dir, 'src', 'control', 'service.ts'), 'export interface ControlService { id: string }\nexport const svc = 1;\n');
    writeFileSync(
      join(dir, 'src', 'core', 'type-ok.ts'),
      [
        'export interface Source {',
        "  start(c: import('../control/service.ts').ControlService): Promise<void>;",
        '}',
        "import { type ControlService } from '../control/service.ts';",
        "export type { ControlService } from '../control/service.ts';",
        "export type SvcMod = typeof import('../control/service.ts');",
        'export type Ref = ControlService;',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'src', 'core', 'bad.ts'), "import { x } from '../web/server.ts';\nexport { x };\n");
    writeFileSync(
      join(dir, 'src', 'core', 'bad-dyn.ts'),
      "export const loadSvc = async () => (await import('../control/service.ts')).svc;\n",
    );
    writeFileSync(
      join(dir, 'src', 'core', 'bad-reexport.ts'),
      "export { svc } from '../control/service.ts';\n",
    );
    writeFileSync(
      join(dir, 'src', 'computer', 'leak.ts'),
      "import { t } from '../core/types.ts';\nimport 'playwright';\nexport { t };\n",
    );
    writeFileSync(join(dir, 'src', 'mcp', 'bad.ts'), "import { svc } from '../control/service.ts';\nexport { svc };\n");
    writeFileSync(join(dir, 'src', 'context', 'bad.ts'), "import { svc } from '../control/service.ts';\nexport { svc };\n");

    const bad = checkArchitectureImports(dir);
    assert.equal(bad.ok, false);
    assert.equal(
      bad.details.some(d => d.includes('src/core/type-ok.ts')),
      false,
      `type-only inline/named imports should pass: ${bad.details.join('\n')}`,
    );
    assert.ok(bad.details.some(d => d.includes('src/core/bad.ts') && d.includes('src/web/server.ts')));
    assert.ok(bad.details.some(d => d.includes('src/core/bad-dyn.ts') && d.includes('src/control/service.ts')));
    assert.ok(bad.details.some(d => d.includes('src/core/bad-reexport.ts') && d.includes('src/control/service.ts')));
    assert.ok(bad.details.some(d => d.includes('src/computer/leak.ts') && d.includes('src/core/types.ts')));
    assert.ok(bad.details.some(d => d.includes('src/computer/leak.ts') && d.includes('playwright')));
    assert.ok(bad.details.some(d => d.includes('src/mcp/bad.ts') && d.includes('src/control/service.ts')));
    assert.ok(bad.details.some(d => d.includes('src/context/bad.ts') && d.includes('src/control/service.ts')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkHygieneAndSecrets 真实仓库通过，拦截逃生舱、公司侧域名与敏感信息且忽略 base64 图片串', () => {
  const real = checkHygieneAndSecrets(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-hyg-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'docs', 'pr-reports'), { recursive: true });
    const escapeLine = '// @ts-' + 'ignore\nexport const n = 1;\n';
    writeFileSync(join(dir, 'src', 'bad.ts'), escapeLine);
    writeFileSync(join(dir, 'src', 'leak.ts'), `const k = "${'sk-' + 'abcdefghijklmnopqr1234'}";\n`);
    writeFileSync(join(dir, 'src', 'corp.ts'), `const u = "https://oapi.${'ding' + 'talk.com'}/robot/send";\n`);
    writeFileSync(
      join(dir, 'docs', 'pr-reports', 'pr-99.html'),
      '<img src="data:image/jpeg;base64,/9j/sk-abcdefg+/==" /><p>clean text</p>',
    );
    const bad = checkHygieneAndSecrets(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.details.some(d => d.includes('类型抑制注释')));
    assert.ok(bad.details.some(d => d.includes('未脱敏密钥')));
    assert.ok(bad.details.some(d => d.includes('公司侧系统接口标识')));
    assert.equal(bad.details.some(d => d.includes('pr-99.html')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkSafetyInvariants 真实仓库通过，拦截外部 harness 连接器写文件或直接 new DatabaseSync', () => {
  const real = checkSafetyInvariants(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-safe-'));
  try {
    mkdirSync(join(dir, 'src', 'plugins', 'harness'), { recursive: true });
    writeFileSync(
      join(dir, 'src', 'plugins', 'harness', 'mutating.ts'),
      "import { writeFileSync } from 'node:fs';\nexport function bad() { writeFileSync('/tmp/x', '1'); }\n",
    );
    const bad = checkSafetyInvariants(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.details.some(d => d.includes('mutating.ts') && d.includes('严格只读')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkBenchmarkSuites 真实评测集通过，拦截未注册应用与重复题号', () => {
  const real = checkBenchmarkSuites(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-bench-guard-'));
  try {
    mkdirSync(join(dir, 'benchmarks', 'demo'), { recursive: true });
    writeFileSync(
      join(dir, 'benchmarks', 'demo', 'suite.json'),
      JSON.stringify({
        id: 'demo',
        title: 'Demo',
        cases: 'cases.jsonl',
        goalTemplate: '没有占位符',
        apps: { 美团: 'bad_pkg' },
      }),
    );
    writeFileSync(
      join(dir, 'benchmarks', 'demo', 'cases.jsonl'),
      [
        JSON.stringify({ id: 'C-1', query: '查一下', acceptance: ['看结果'], apps: ['未知App'] }),
        JSON.stringify({ id: 'C-1', query: '', acceptance: [], apps: ['美团'] }),
      ].join('\n'),
    );
    const bad = checkBenchmarkSuites(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.details.some(d => d.includes('{query}')));
    assert.ok(bad.details.some(d => d.includes('Android 包名不合法')));
    assert.ok(bad.details.some(d => d.includes('未在 benchmarks/demo/suite.json 注册的应用')));
    assert.ok(bad.details.some(d => d.includes('重复题目 id')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkToolchainAndConfigContract 真实仓库通过，拦截 Node 版本降级与过期配置键', () => {
  const real = checkToolchainAndConfigContract(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-toolchain-'));
  try {
    mkdirSync(join(dir, 'config'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ engines: { node: '>=22.0.0' }, scripts: {} }));
    writeFileSync(join(dir, 'config', 'config.example.json'), JSON.stringify({ obsoleteKey: true }));
    const bad = checkToolchainAndConfigContract(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.details.some(d => d.includes('Node >=24.0.0')));
    assert.ok(bad.details.some(d => d.includes('obsoleteKey')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkArchiveAndDocReferences 真实仓库通过，拦截缺失归档字段与悬空文档引用', () => {
  const real = checkArchiveAndDocReferences(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-docrefs-'));
  try {
    mkdirSync(join(dir, 'docs', 'pr-reports'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'pr-reports', 'README.md'), '# 仅标题缺少必填元数据\n');
    writeFileSync(join(dir, 'src', 'dangling.ts'), 'export const msg = "见 docs/deleted-guide.md";\n');
    writeFileSync(join(dir, 'README.md'), '详见 [旧文档](docs/missing.md)\n');

    const bad = checkArchiveAndDocReferences(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.details.some(d => d.includes('缺少必填字段')));
    assert.ok(bad.details.some(d => d.includes('docs/deleted-guide.md')));
    assert.ok(bad.details.some(d => d.includes('docs/missing.md')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkFeatureMap 真实 docs/feature-map.json 通过并拦截失效契约', () => {
  const real = checkFeatureMap(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = mkdtempSync(join(tmpdir(), 'pa-fmap-'));
  try {
    mkdirSync(join(dir, 'docs'), { recursive: true });
    mkdirSync(join(dir, 'src', 'web'), { recursive: true });
    writeFileSync(join(dir, 'src', 'main.ts'), '');
    writeFileSync(
      join(dir, 'docs', 'feature-map.json'),
      JSON.stringify({
        version: 1,
        features: [
          {
            id: 'broken',
            title: 'broken feature',
            ownerArea: 'test',
            entryFiles: ['src/missing.ts'],
            httpEndpoints: ['/api/missing'],
            cliCommands: ['missingcmd'],
            tests: [],
            smokeCases: ['NON_EXISTENT_CASE'],
            acceptance: 'none',
          },
        ],
      }),
    );
    const bad = checkFeatureMap(dir);
    assert.equal(bad.ok, false);
    assert.ok(bad.details.some(d => d.includes('src/missing.ts')));
    assert.ok(bad.details.some(d => d.includes('/api/missing')));
    assert.ok(bad.details.some(d => d.includes('missingcmd')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkPrReportGate 拦截缺少报告与失败断言的 PR，放行自包含合规 HTML', () => {
  const missing = checkPrReportGate(REPO_ROOT, { changedFiles: ['src/main.ts'] });
  assert.equal(missing.ok, false);
  assert.match(missing.details[0], /未新增或更新 docs\/pr-reports/);

  const dir = mkdtempSync(join(tmpdir(), 'pa-prgate-'));
  try {
    mkdirSync(join(dir, 'docs', 'pr-reports'), { recursive: true });
    const badHtml = '<html><body><script type="application/json" id="payload">{"assertions":[{"id":"a1","passed":false}]}</script></body></html>';
    writeFileSync(join(dir, 'docs', 'pr-reports', 'pr-1-test.html'), badHtml);
    const badRes = checkPrReportGate(dir, { changedFiles: ['src/main.ts', 'docs/pr-reports/pr-1-test.html'] });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.details.some(d => d.includes('缺少内嵌截图')));
    assert.ok(badRes.details.some(d => d.includes('断言未通过')));

    const goodHtml = '<html><body><img src="data:image/png;base64,iVBORw0KGgo=" /><script type="application/json" id="payload">{"assertions":[{"id":"a1","passed":true}]}</script></body></html>';
    writeFileSync(join(dir, 'docs', 'pr-reports', 'pr-1-test.html'), goodHtml);
    const goodRes = checkPrReportGate(dir, { changedFiles: ['src/main.ts', 'docs/pr-reports/pr-1-test.html'] });
    assert.equal(goodRes.ok, true, goodRes.details.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectSmokePlan 校验 4 题标准真机冒烟集与缺失题号报错，且 runAllGuards 全部通过', () => {
  const all = runAllGuards(REPO_ROOT);
  assert.equal(all.ok, true, JSON.stringify(all, null, 2));

  const dry = inspectSmokePlan(REPO_ROOT, structuredClone(DEFAULT_CONFIG), { dryRun: true });
  assert.equal(dry.ok, true, dry.reasons.join('; '));
  assert.deepEqual(
    dry.cases.map(c => c.id),
    ['OL-01', 'RM-02', 'AD-08', 'MF-08'],
  );
  assert.equal(dry.unmappedApps.length, 0);

  const missingCase = inspectSmokePlan(REPO_ROOT, structuredClone(DEFAULT_CONFIG), { cases: ['OL-01', 'NO_SUCH_CASE'], dryRun: true });
  assert.equal(missingCase.ok, false);
  assert.deepEqual(missingCase.missingCases, ['NO_SUCH_CASE']);
  assert.ok(readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').includes('verify:guards'));
});
