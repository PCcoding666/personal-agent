import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkFeatureMap,
  checkRemotePrGate,
  stripCodePreserveLines,
} from '../src/verify/guards.ts';
import {
  MAX_REPO_SILENT_CATCHES,
  checkNoNewAnyEscape,
  checkNoSilentCatch,
  checkPrBodyContractGuard,
  checkSilentCatchCeiling,
  hasSubstantiveIntentionalReason,
  scanTsAnyEscapes,
} from '../src/verify/pr-guards.ts';
import { runAntiRot } from '../src/verify/anti-rot.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VALID_PR_BODY = [
  '## 红线对照',
  '- [x] 红线 #1 高风险写操作绝不偷跑：已验',
  '## 3 句验真说明',
  '① 真外部依赖：无（仅本地文件系统与内存 SQLite）。',
  '② 哪些关键外部环节仍用假数据/Mock：GitHub GraphQL 与红米 Portal 均使用本地桩。',
  '③ 因这些 Mock 最可能在哪 1～2 处踩坑：真实 GitHub Actions 事件字段差异与远端限流。',
].join('\n');

function tempGitRepo(t: TestContext, prefix = 'pa-ratchet-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  return dir;
}

function commitFile(dir: string, rel: string, content: string, msg: string): void {
  const abs = join(dir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  execFileSync('git', ['add', rel], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '-m', msg], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
}

test('stripCodePreserveLines 严格保留换行与列号并剔除注释/字符串/正则字面量', () => {
  const src = [
    'const label = "x as any";',
    '/* multi',
    '   line: any */',
    'const ratio = stats.in / 2;',
    'const re = /foo as any/g;',
    'const bad = raw as any;',
  ].join('\n');
  const stripped = stripCodePreserveLines(src);
  assert.equal(stripped.split('\n').length, src.split('\n').length);
  const hits = scanTsAnyEscapes('src/sample.ts', src);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 6);
  assert.equal(hits[0].token, 'as any');
  assert.match(hits[0].msg, /unknown/);
});

test('scanTsAnyEscapes 与 checkNoNewAnyEscape：拦截新增逃生舱、忽略良性词、存量只减不增', (t) => {
  const dir = tempGitRepo(t);
  commitFile(dir, 'src/core/a.ts', [
    'export const company = "ok";',
    'export const hasAny = (xs: string[]) => xs.length > 0;',
    'export function legacy(x: any) { return x; }',
  ].join('\n'), 'base');

  // 无增量变化 -> 通过
  assert.equal(checkNoNewAnyEscape(dir, { baseRef: 'main' }).ok, true);

  // 修改存量文件并新增 : any / <any> / as any -> 拦截
  writeFileSync(join(dir, 'src/core/a.ts'), [
    'export const company = "ok";',
    'export const hasAny = (xs: string[]) => xs.length > 0;',
    'export function legacy(x: any) { return x; }',
    'export function extra(y: unknown): Promise<any> { return Promise.resolve(y as any); }',
  ].join('\n'), 'utf8');
  const added = checkNoNewAnyEscape(dir, { baseRef: 'main' });
  assert.equal(added.ok, false);
  assert.match(added.details[0], /1 -> 3/);

  // 删减存量 any -> 放行
  writeFileSync(join(dir, 'src/core/a.ts'), [
    'export const company = "ok";',
    'export const hasAny = (xs: string[]) => xs.length > 0;',
    'export function legacy(x: unknown) { return x; }',
  ].join('\n'), 'utf8');
  assert.equal(checkNoNewAnyEscape(dir, { baseRef: 'main' }).ok, true);

  // 新增未跟踪生产 TS 文件含 type Alias = any -> 拦截
  mkdirSync(join(dir, 'src/verify'), { recursive: true });
  writeFileSync(join(dir, 'src/verify/new-file.ts'), 'export type Loose = any;\n', 'utf8');
  const untracked = checkNoNewAnyEscape(dir, { baseRef: 'main' });
  assert.equal(untracked.ok, false);
  assert.match(untracked.details[0], /src\/verify\/new-file\.ts:1/);
});

test('scanTsAnyEscapes 精确识别复合类型与相邻泛型参数，且对值上下文零误报', (t) => {
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export type A = string | any;').length, 1);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export type B = any | number;').length, 1);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export function f(x: string | any): void {}').length, 1);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export type C = { a: number } & any;').length, 1);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export type D = [any];').length, 1);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export type E = [string, any, ...any[]];').length, 2);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export const m = new Map<any, any>();').length, 2);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export type R = Record<string, Promise<any | null>>;').length, 1);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export type Cond<T> = T extends string ? any : never;').length, 1);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export type Fn = (x: string) => [any, any];').length, 2);
  assert.equal(scanTsAnyEscapes('src/t.ts', 'export interface Box { a: string | any; b?: [any]; }').length, 2);

  // 良性值/非类型上下文零误报
  const benign = [
    'import { foo as any } from "./x";',
    'export const p = Promise.any([Promise.resolve(1)]);',
    'const any = 1;',
    'export const arr = [any];',
    'export const obj = { any: 1, k: any };',
    'export function check(a: number, b: number) { if (any) return any; return a < any && b > 0; }',
    'export const pick = (flag: boolean) => (flag ? any : 0);',
  ].join('\n');
  assert.deepEqual(scanTsAnyEscapes('src/benign.ts', benign), []);

  // 棘轮回归：Map<any, unknown> -> Map<any, any> 必须报 1 -> 2 失败
  const dir = tempGitRepo(t, 'pa-any-generic-');
  commitFile(dir, 'src/core/map.ts', 'export const m: Map<any, unknown> = new Map();\n', 'base');
  writeFileSync(join(dir, 'src/core/map.ts'), 'export const m: Map<any, any> = new Map();\n', 'utf8');
  const bumped = checkNoNewAnyEscape(dir, { baseRef: 'main' });
  assert.equal(bumped.ok, false);
  assert.match(bumped.details[0], /1 -> 2/);
});

test('hasSubstantiveIntentionalReason 与 checkNoSilentCatch 封堵敷衍 intentional 借口注释', (t) => {
  assert.equal(hasSubstantiveIntentionalReason('// intentional:'), false);
  assert.equal(hasSubstantiveIntentionalReason('// intentional: ignore'), false);
  assert.equal(hasSubstantiveIntentionalReason('/* intentional: noop */'), false);
  assert.equal(hasSubstantiveIntentionalReason('# intentional: pass'), false);
  assert.equal(hasSubstantiveIntentionalReason('// intentional: 忽略'), false);
  assert.equal(hasSubstantiveIntentionalReason('// intentional: 旧库列已存在可安全跳过'), true);

  const dir = tempGitRepo(t);
  commitFile(dir, 'src/core/s.ts', 'export function old() { try { return 1; } catch {} }\n', 'base');

  // 存量未改 -> 放行
  assert.equal(checkNoSilentCatch(dir, { baseRef: 'main' }).ok, true);

  // 新增敷衍 intentional 借口 -> 拦截
  writeFileSync(join(dir, 'src/core/s.ts'), [
    'export function old() { try { return 1; } catch {} }',
    'export function a() { try { return 2; } catch { /* intentional: ignore */ } }',
  ].join('\n'), 'utf8');
  const trivial = checkNoSilentCatch(dir, { baseRef: 'main' });
  assert.equal(trivial.ok, false);
  assert.match(trivial.details[0], /免责借口/);

  // 写明 >=6 字具体良性原因 -> 放行
  writeFileSync(join(dir, 'src/core/s.ts'), [
    'export function old() { try { return 1; } catch {} }',
    'export function a() { try { return 2; } catch { /* intentional: 临时缓存文件缺失不影响主流程 */ } }',
  ].join('\n'), 'utf8');
  assert.equal(checkNoSilentCatch(dir, { baseRef: 'main' }).ok, true);

  // Python 新增 # intentional: pass -> 拦截
  mkdirSync(join(dir, 'scripts/mobile'), { recursive: true });
  writeFileSync(join(dir, 'scripts/mobile/x.py'), 'def f():\n  try:\n    return 1\n  except Exception:  # intentional: pass\n    pass\n', 'utf8');
  const pyRes = checkNoSilentCatch(dir, { baseRef: 'main' });
  assert.equal(pyRes.ok, false);
  assert.match(pyRes.details[0], /免责借口/);
});

test('checkSilentCatchCeiling 封顶棘轮：<= 上限通过、超上限失败', (t) => {
  const dir = tempGitRepo(t);
  commitFile(dir, 'src/core/c.ts', [
    'export function a() { try {} catch {} }',
    'export function b() { try {} catch {} }',
  ].join('\n'), 'base');
  assert.equal(checkSilentCatchCeiling(dir, 2).ok, true);
  const over = checkSilentCatchCeiling(dir, 1);
  assert.equal(over.ok, false);
  assert.match(over.details[0], /2 超过封顶棘轮上限 1/);

  // 当前真实仓库存量不超过 MAX_REPO_SILENT_CATCHES
  const repoCheck = checkSilentCatchCeiling(REPO_ROOT, MAX_REPO_SILENT_CATCHES);
  assert.equal(repoCheck.ok, true, repoCheck.details.join('；'));
});

test('checkPrBodyContractGuard 在 GitHub Actions PR 事件下强制校验正文契约', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-evt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prevGa = process.env.GITHUB_ACTIONS;
  const prevEv = process.env.GITHUB_EVENT_PATH;
  t.after(() => {
    if (prevGa === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = prevGa;
    if (prevEv === undefined) delete process.env.GITHUB_EVENT_PATH; else process.env.GITHUB_EVENT_PATH = prevEv;
  });

  // 本地非 CI 环境放行跳过
  delete process.env.GITHUB_ACTIONS;
  delete process.env.GITHUB_EVENT_PATH;
  assert.equal(checkPrBodyContractGuard().ok, true);

  // CI pull_request 缺正文 -> 失败
  const badEvt = join(dir, 'bad.json');
  writeFileSync(badEvt, JSON.stringify({ pull_request: { number: 1, title: 'test', body: 'TODO 占位符' } }), 'utf8');
  process.env.GITHUB_ACTIONS = 'true';
  process.env.GITHUB_EVENT_PATH = badEvt;
  assert.equal(checkPrBodyContractGuard().ok, false);

  // CI pull_request 合规正文 -> 通过
  const okEvt = join(dir, 'ok.json');
  writeFileSync(okEvt, JSON.stringify({ pull_request: { number: 1, title: 'test', body: VALID_PR_BODY } }), 'utf8');
  process.env.GITHUB_EVENT_PATH = okEvt;
  assert.equal(checkPrBodyContractGuard().ok, true);
});

test('checkRemotePrGate onlyVerifier 模式：独立判定签章，不与 CI verify / 未解决线程互锁', () => {
  const sha = 'a'.repeat(40);
  const makeGh = (comments: Array<Record<string, unknown>>) => () => JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 99,
          title: 'feat: test',
          body: '', // 空正文
          author: { login: 'PCcoding666' },
          headRefOid: sha,
          labels: { nodes: [] },
          reviewThreads: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: false }] },
          comments: { totalCount: comments.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: comments },
          commits: {
            nodes: [{
              commit: {
                oid: sha,
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'IN_PROGRESS', conclusion: null }],
                  },
                },
              },
            }],
          },
        },
      },
    },
  });

  // 缺签章 -> 失败
  const missing = checkRemotePrGate(REPO_ROOT, { pr: 99, repo: 'PCcoding666/personal-agent', onlyVerifier: true, execGh: makeGh([]) });
  assert.equal(missing.ok, false);
  assert.match(missing.details[0], /独立非作者验收签章未通过/);

  // 有合法签章 -> 即使 CI IN_PROGRESS、正文空、存在未解决线程，onlyVerifier 也应放行
  const ok = checkRemotePrGate(REPO_ROOT, {
    pr: 99,
    repo: 'PCcoding666/personal-agent',
    onlyVerifier: true,
    execGh: makeGh([{
      id: 'c1',
      url: 'https://example.test/c1',
      createdAt: '2026-12-30T00:00:00Z',
      author: { login: 'PCcoding666' },
      authorAssociation: 'OWNER',
      body: `<!-- pa-non-author-verifier:v1 sha=${sha} agent=independent-verifier -->\nVerdict: PASS`,
    }]),
  });
  assert.equal(ok.ok, true, ok.details.join('；'));
  assert.equal(ok.verifierVerdict, 'PASS');
  assert.equal(ok.verifierAgent, 'independent-verifier');
});

test('checkFeatureMap 强制覆盖 docs/verification-contracts.json 交叉校验，且全仓 anti-rot 零漂移', (t) => {
  // 真实仓库必须通过
  assert.equal(checkFeatureMap(REPO_ROOT).ok, true, checkFeatureMap(REPO_ROOT).details.join('；'));
  const anti = runAntiRot(REPO_ROOT);
  assert.equal(anti.ok, true, anti.findings.map(f => f.message).join('；'));

  // 合成仓库缺少 src/*.ts 入口的契约映射 -> 失败
  const dir = mkdtempSync(join(tmpdir(), 'pa-fm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'docs'), { recursive: true });
  mkdirSync(join(dir, 'src', 'core'), { recursive: true });
  writeFileSync(join(dir, 'src', 'core', 'x.ts'), 'export const x = 1;\n', 'utf8');
  writeFileSync(join(dir, 'docs', 'feature-map.json'), JSON.stringify({
    version: 1,
    features: [{
      id: 'demo', title: 'Demo', ownerArea: 'core', entryFiles: ['src/core/x.ts'],
      httpEndpoints: [], cliCommands: [], tests: [], acceptance: 'ok',
    }],
  }), 'utf8');
  writeFileSync(join(dir, 'docs', 'verification-contracts.json'), JSON.stringify([
    { paths: ['src/other.ts'], scenario: 'other', assertions: ['a1'] },
  ]), 'utf8');
  const res = checkFeatureMap(dir);
  assert.equal(res.ok, false);
  assert.match(res.details[0], /未在 docs\/verification-contracts\.json 登记/);
});

test('CI workflow 与 pr-verifier-gate.yml 满足安全隔离与事件覆盖要求', () => {
  const ci = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  for (const ev of ['opened', 'synchronize', 'reopened', 'edited', 'labeled', 'unlabeled']) {
    assert.ok(ci.includes(ev), `ci.yml 缺少 pull_request event type: ${ev}`);
  }
  const vg = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'pr-verifier-gate.yml'), 'utf8');
  assert.match(vg, /ref:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/);
  assert.match(vg, /--only-verifier/);
  assert.match(vg, /context="verifier-gate"/);
});
