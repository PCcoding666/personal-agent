import { execFileSync, spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  checkFixRegressionTestGuard,
  checkNoHardcodedAppPlaybook,
  checkNoSilentCatch,
  checkPrSizeGuard,
  checkRemotePrGate,
  isProductionCodeFile,
  validatePrBodyContract,
} from '../src/verify/guards.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const VALID_PR_BODY = [
  '## 对照 docs/ACCEPTANCE_CONSTITUTION.md 核心验收红线打勾',
  '- [x] **红线 3（隐私与密钥绝不外泄）**：已验（自动化） — 全仓静态扫描零泄漏。',
  '- [ ] **红线 12（红米真机探活）**：未验 — 未触碰红米真机。',
  '',
  '## 固定 3 句验真说明',
  '1. **碰了哪些真外部依赖**：0',
  '2. **哪些关键外部环节仍用了假数据 / Mock**：GraphQL 响应采用本地桩。',
  '3. **因为这些 Mock，上线真用最可能在哪 1～2 处踩坑**：远端 API 分页限流边界需真仓验证。',
].join('\n');

function temp(t: TestContext, prefix = 'pa-batch-b-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGit(dir: string): (...args: string[]) => string {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'tester');
  git('config', 'user.email', 'tester@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  return git;
}

function mkRemotePayload(opts: {
  headSha?: string;
  prAuthor?: string;
  title?: string;
  body?: string;
  labels?: string[];
  threads?: { totalCount?: number; hasNextPage?: boolean; endCursor?: string | null; nodes: Array<{ isResolved: boolean }> };
  comments?: { totalCount?: number; hasNextPage?: boolean; endCursor?: string | null; nodes: Array<{ url: string; body: string; createdAt?: string; author?: { login: string } | null; authorAssociation?: string }> } | null;
  checks?: Array<Record<string, unknown>>;
} = {}): string {
  const sha = opts.headSha ?? SHA_A;
  const threads = opts.threads ?? { totalCount: 0, hasNextPage: false, endCursor: null, nodes: [] };
  const comments = opts.comments === undefined
    ? {
        totalCount: 1,
        hasNextPage: false,
        endCursor: null,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-1',
          body: `<!-- pa-non-author-verifier:v1 sha=${sha} agent=claude-opus-4-7 -->\nVerdict: PASS\n\n独立验收完成。`,
          createdAt: '2026-12-30T01:00:00Z',
          author: { login: 'verifier-bot' },
          authorAssociation: 'OWNER',
        }],
      }
    : opts.comments;
  const checks = opts.checks ?? [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }];
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 132,
          title: opts.title ?? 'feat(verify): 落地 B 批工程化硬门禁',
          body: opts.body ?? VALID_PR_BODY,
          author: { login: opts.prAuthor ?? 'pr-author' },
          headRefOid: sha,
          labels: { nodes: (opts.labels ?? []).map(name => ({ name })) },
          reviewThreads: {
            ...(threads.totalCount !== undefined ? { totalCount: threads.totalCount } : {}),
            pageInfo: { hasNextPage: threads.hasNextPage ?? false, endCursor: threads.endCursor ?? null },
            nodes: threads.nodes,
          },
          ...(comments !== null ? {
            comments: {
              ...(comments.totalCount !== undefined ? { totalCount: comments.totalCount } : {}),
              pageInfo: { hasNextPage: comments.hasNextPage ?? false, endCursor: comments.endCursor ?? null },
              nodes: comments.nodes.map(n => ({
                author: n.author === undefined ? { login: 'verifier-bot' } : n.author,
                authorAssociation: n.authorAssociation ?? 'OWNER',
                ...n,
              })),
            },
          } : {}),
          commits: {
            nodes: [{
              commit: {
                oid: sha,
                statusCheckRollup: {
                  contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: checks },
                },
              },
            }],
          },
        },
      },
    },
  });
}

test('Gap 2 · checkRemotePrGate 默认要求独立非作者签章：PASS / PASS+NOTES 放行，FAIL / 旧 SHA / 覆盖 FAIL / 代码块伪造 / 缺签章均拒绝', () => {
  // 1. PASS 放行并返回 verifier 字段
  const passRes = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload(),
  });
  assert.equal(passRes.ok, true, passRes.details.join(' '));
  assert.equal(passRes.verifierVerdict, 'PASS');
  assert.equal(passRes.verifierAgent, 'claude-opus-4-7');
  assert.equal(passRes.verifierCommentUrl, 'https://github.com/owner/repo/pull/132#issuecomment-1');

  // 2. PASS+NOTES 放行
  const notesRes = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 1,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-2',
          body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex-verifier -->\nVerdict: PASS+NOTES\n- 附注项`,
        }],
      },
    }),
  });
  assert.equal(notesRes.ok, true, notesRes.details.join(' '));
  assert.equal(notesRes.verifierVerdict, 'PASS+NOTES');
  assert.equal(notesRes.verifierAgent, 'codex-verifier');

  // 3. 缺签章默认严格拦截
  const missingRes = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({ comments: { totalCount: 0, nodes: [] } }),
  });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.verifierVerdict, null);
  assert.match(missingRes.details.join(' '), /独立非作者验收签章|pa-non-author-verifier/);

  // 4. --no-require-verifier (requireVerifier: false) 允许作者提测自检放行
  const authorSelfRes = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    requireVerifier: false,
    execGh: () => mkRemotePayload({ comments: { totalCount: 0, nodes: [] } }),
  });
  assert.equal(authorSelfRes.ok, true, authorSelfRes.details.join(' '));

  // 5. Verdict: FAIL 严格拒绝
  const failVerdictRes = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 1,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-3',
          body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex-verifier -->\nVerdict: FAIL`,
        }],
      },
    }),
  });
  assert.equal(failVerdictRes.ok, false);
  assert.equal(failVerdictRes.verifierVerdict, 'FAIL');

  // 6. 旧提交 SHA 签章不可沿用到新 HEAD SHA
  const oldShaRes = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      headSha: SHA_B,
      comments: {
        totalCount: 1,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-4',
          body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex-verifier -->\nVerdict: PASS`,
        }],
      },
    }),
  });
  assert.equal(oldShaRes.ok, false);
  assert.equal(oldShaRes.verifierVerdict, null);
  assert.match(oldShaRes.details.join(' '), /旧提交|当前 HEAD|未找到/);

  // 7. 同一 SHA 先 PASS 后 FAIL -> 以最新为准，严格拒绝
  const passThenFail = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 2,
        nodes: [
          {
            url: 'https://github.com/owner/repo/pull/132#issuecomment-5',
            body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex-verifier -->\nVerdict: PASS`,
          },
          {
            url: 'https://github.com/owner/repo/pull/132#issuecomment-6',
            body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex-verifier -->\nVerdict: FAIL`,
          },
        ],
      },
    }),
  });
  assert.equal(passThenFail.ok, false);
  assert.equal(passThenFail.verifierVerdict, 'FAIL');
  assert.equal(passThenFail.verifierCommentUrl, 'https://github.com/owner/repo/pull/132#issuecomment-6');

  // 8. 代码围栏与行内反引号中引用的签章示例绝不能冒充真签章
  const fencedSpoof = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 2,
        nodes: [
          {
            url: 'https://github.com/owner/repo/pull/132#issuecomment-7',
            body: '示例格式：\n```markdown\n<!-- pa-non-author-verifier:v1 sha=' + SHA_A + ' agent=spoof -->\nVerdict: PASS\n```',
          },
          {
            url: 'https://github.com/owner/repo/pull/132#issuecomment-8',
            body: '请添加 `<!-- pa-non-author-verifier:v1 sha=' + SHA_A + ' agent=spoof2 -->` 与 `Verdict: PASS`',
          },
        ],
      },
    }),
  });
  assert.equal(fencedSpoof.ok, false);
  assert.equal(fencedSpoof.verifierVerdict, null);
});

test('Gap 2 · comments 分页与 totalCount 防漂移 + reviewThreads 缺 totalCount 严格 fail-closed', () => {
  // 1. 第 1 页 PASS，第 2 页同 SHA 出现 FAIL -> 必须翻全页并拦截
  let calls = 0;
  const pagedFail = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: (args) => {
      calls++;
      const hasCommentsCursor = args.some(a => a.startsWith('commentsAfter='));
      if (!hasCommentsCursor) {
        return mkRemotePayload({
          comments: {
            totalCount: 2,
            hasNextPage: true,
            endCursor: 'cm1',
            nodes: [{
              url: 'https://github.com/owner/repo/pull/132#issuecomment-10',
              body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex -->\nVerdict: PASS`,
            }],
          },
        });
      }
      return mkRemotePayload({
        comments: {
          totalCount: 2,
          hasNextPage: false,
          endCursor: null,
          nodes: [{
            url: 'https://github.com/owner/repo/pull/132#issuecomment-11',
            body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex -->\nVerdict: FAIL`,
          }],
        },
      });
    },
  });
  assert.equal(pagedFail.ok, false);
  assert.ok(calls >= 2);
  assert.equal(pagedFail.verifierVerdict, 'FAIL');

  // 2. comments totalCount 与实际拉取条数不符 -> fail-closed
  const countMismatch = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 3,
        hasNextPage: false,
        endCursor: null,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-12',
          body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex -->\nVerdict: PASS`,
        }],
      },
    }),
  });
  assert.equal(countMismatch.ok, false);
  assert.match(countMismatch.details.join(' '), /评论总数|不一致/);

  // 3. reviewThreads 缺失 totalCount -> 严格 fail-closed（收口 PR #131 Note #3）
  const missingThreadsTotal = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      threads: { hasNextPage: false, endCursor: null, nodes: [] },
    }),
  });
  assert.equal(missingThreadsTotal.ok, false);
  assert.match(missingThreadsTotal.details.join(' '), /totalCount/);
});

test('Gap 2 · CLI --pr 默认启用 --require-verifier，支持 --no-require-verifier，拒绝冲突参数', t => {
  const fakeBin = temp(t, 'pa-cli-verifier-');
  const fakeGh = join(fakeBin, 'gh');
  writeFileSync(fakeGh, `#!${process.execPath}
process.stdout.write(${JSON.stringify(mkRemotePayload({ comments: { totalCount: 0, nodes: [] } }))});
`);
  chmodSync(fakeGh, 0o700);
  const env = { HOME: fakeBin, PATH: `${fakeBin}:${dirname(process.execPath)}:/usr/bin:/bin` };

  const defaultBlocked = spawnSync(process.execPath, [
    '--no-warnings', 'src/main.ts', 'verify', 'pr-gate',
    '--pr', '132', '--repo', 'owner/repo', '--remote-only', '--json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000, env });
  assert.equal(defaultBlocked.status, 1, '默认 --pr 模式缺签章必须退出 1');
  assert.equal(JSON.parse(defaultBlocked.stdout).ok, false);

  const disabledOk = spawnSync(process.execPath, [
    '--no-warnings', 'src/main.ts', 'verify', 'pr-gate',
    '--pr', '132', '--repo', 'owner/repo', '--remote-only', '--no-require-verifier', '--json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000, env });
  assert.equal(disabledOk.status, 0, disabledOk.stdout + disabledOk.stderr);
  assert.equal(JSON.parse(disabledOk.stdout).ok, true);

  const conflict = spawnSync(process.execPath, [
    '--no-warnings', 'src/main.ts', 'verify', 'pr-gate',
    '--pr', '132', '--repo', 'owner/repo', '--remote-only', '--require-verifier', '--no-require-verifier', '--json',
  ], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000, env });
  assert.equal(conflict.status, 1);
});

test('Gap 3.1 · no-silent-catch 真实仓库通过，只卡死相对基线新增的空 catch 与裸 except: pass', t => {
  const real = checkNoSilentCatch(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = temp(t, 'pa-silent-catch-');
  const git = initGit(dir);
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'scripts', 'mobile'), { recursive: true });
  // 基线存量空 catch 不应被误杀
  writeFileSync(join(dir, 'src', 'legacy.ts'), 'export function oldFn() { try { return 1; } catch {} }\n');
  writeFileSync(join(dir, 'scripts', 'mobile', 'legacy.py'), 'def old_fn():\n    try:\n        return 1\n    except Exception:\n        pass\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseRef = git('rev-parse', 'HEAD');

  // 新增合理 catch（带日志 / intentional 注释 / 精确异常）应放行
  writeFileSync(join(dir, 'src', 'good.ts'), [
    'export function ok1() { try { return 1; } catch (e) { console.error(e); return 0; } }',
    'export function ok2() { try { return 1; } catch { // intentional: fallback default',
    '} return 0; }',
    'export const doc = "catch {} is bad";',
  ].join('\n') + '\n');
  writeFileSync(join(dir, 'scripts', 'mobile', 'good.py'), [
    'def ok_py():',
    '    """example:\n    except:\n        pass\n    """',
    '    try:',
    '        return 1',
    '    except Exception:  # intentional: best effort cleanup',
    '        pass',
    '    try:',
    '        return 2',
    '    except KeyError:',
    '        pass',
  ].join('\n') + '\n');
  writeFileSync(join(dir, 'scripts', 'mobile', 'test_good.py'), 'try:\n    pass\nexcept Exception:\n    pass\n');
  git('add', '.');
  git('commit', '-qm', 'feat: add valid catches');
  const goodRes = checkNoSilentCatch(dir, { baseRef, headRef: 'HEAD' });
  assert.equal(goodRes.ok, true, goodRes.details.join('\n'));

  // 新增空 catch 与裸 except: pass 必须精确报错行号（含正则字面量引号不干扰后续扫描）
  writeFileSync(join(dir, 'src', 'bad.ts'), 'export const rx = /[\'"`]/;\nexport function bad() {\n  try {\n    return 1;\n  } catch (_) {\n    /* ignore */\n  }\n}\n');
  writeFileSync(join(dir, 'scripts', 'mobile', 'bad.py'), 'def bad_py():\n    try:\n        return 1\n    except:\n        pass\n');
  git('add', '.');
  git('commit', '-qm', 'feat: add silent catch');
  const badRes = checkNoSilentCatch(dir, { baseRef, headRef: 'HEAD' });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.details.some(d => d.includes('src/bad.ts:5')), badRes.details.join('\n'));
  assert.ok(badRes.details.some(d => d.includes('scripts/mobile/bad.py:4')), badRes.details.join('\n'));
  assert.equal(badRes.details.some(d => d.includes('legacy')), false, '存量基线不应被误报');
});

test('Gap 3.2 · no-hardcoded-app-playbook 真实仓库全绿，拦截 router 写死点击步骤与 App 分支且不误伤 phone-health 与 live-fast-route', t => {
  const real = checkNoHardcodedAppPlaybook(REPO_ROOT);
  assert.equal(real.ok, true, real.details.join('\n'));

  const dir = temp(t, 'pa-playbook-');
  mkdirSync(join(dir, 'src', 'router'), { recursive: true });
  mkdirSync(join(dir, 'src', 'mobile'), { recursive: true });
  mkdirSync(join(dir, 'src', 'web'), { recursive: true });
  // 合法豁免区域：App 注册表与入口分流
  writeFileSync(join(dir, 'src', 'mobile', 'phone-health.ts'), "export function isMt(app: string) { if (app === 'meituan') return true; return false; }\n");
  writeFileSync(join(dir, 'src', 'web', 'live-fast-route.ts'), "export function route(appName: string) { if (appName === '美团') return 'mt'; return 'other'; }\n");
  writeFileSync(join(dir, 'src', 'router', 'clean.ts'), 'export const PROMPT = "根据当前设备状态自由规划下一步动作";\n');
  assert.equal(checkNoHardcodedAppPlaybook(dir).ok, true);

  // 违规 1：写死步骤点击剧本
  writeFileSync(join(dir, 'src', 'router', 'bad-steps.ts'), 'export const P = `步骤1：先点美团搜索框输入店名`;\n');
  // 违规 2：if (app === 'meituan') 流程分支
  writeFileSync(join(dir, 'src', 'router', 'bad-branch.ts'), "export function plan(app: string) { if (app === 'meituan') return ['tap']; return []; }\n");
  // 违规 3：点击箭头序列
  writeFileSync(join(dir, 'src', 'router', 'planner-prompt.ts'), 'export const P = "点击首页 -> 点击搜索框 -> 输入门店";\n');

  const bad = checkNoHardcodedAppPlaybook(dir);
  assert.equal(bad.ok, false);
  assert.ok(bad.details.some(d => d.includes('src/router/bad-steps.ts')));
  assert.ok(bad.details.some(d => d.includes('src/router/bad-branch.ts')));
  assert.ok(bad.details.some(d => d.includes('src/router/planner-prompt.ts')));
  assert.equal(bad.details.some(d => d.includes('phone-health.ts')), false);
  assert.equal(bad.details.some(d => d.includes('live-fast-route.ts')), false);
});

test('Gap 3.3 · fix 改动生产代码必带回归测试，且 PR 正文必须含非空红线打勾与 3 句验真说明', () => {
  const fixNoTest = checkFixRegressionTestGuard(REPO_ROOT, {
    prTitle: 'fix(verify): 修复边界问题',
    changedFiles: ['src/verify/guards.ts'],
    commitSubjects: ['fix(verify): 修复边界问题'],
  });
  assert.equal(fixNoTest.ok, false);
  assert.match(fixNoTest.details.join(' '), /回归测试/);

  const fixWithTsTest = checkFixRegressionTestGuard(REPO_ROOT, {
    prTitle: 'fix(verify): 修复边界问题',
    changedFiles: ['src/verify/guards.ts', 'test/verify-contracts.test.ts'],
  });
  assert.equal(fixWithTsTest.ok, true, fixWithTsTest.details.join(' '));

  const fixWithPyTest = checkFixRegressionTestGuard(REPO_ROOT, {
    prTitle: 'fix(mobile): 修复虚拟屏解析',
    changedFiles: ['scripts/mobile/run.py', 'scripts/mobile/test_run.py'],
  });
  assert.equal(fixWithPyTest.ok, true, fixWithPyTest.details.join(' '));

  const fixDocsOnly = checkFixRegressionTestGuard(REPO_ROOT, {
    prTitle: 'fix(docs): 修正错别字',
    changedFiles: ['docs/verification.md'],
  });
  assert.equal(fixDocsOnly.ok, true);

  const featNoTest = checkFixRegressionTestGuard(REPO_ROOT, {
    prTitle: 'feat(verify): 新增配置项',
    changedFiles: ['src/verify/guards.ts'],
    commitSubjects: ['feat(verify): 新增配置项'],
  });
  assert.equal(featNoTest.ok, true);

  // PR 正文契约
  assert.deepEqual(validatePrBodyContract(VALID_PR_BODY), []);
  assert.ok(validatePrBodyContract('').length > 0);
  assert.ok(validatePrBodyContract('仅有摘要，无红线与验真').length > 0);
  const blankTemplate = [
    '- [ ] 红线 1：待填写',
    '1. 碰了哪些真外部依赖：TODO',
    '2. 哪些关键外部环节仍用了假数据 / Mock：',
    '3. 因为这些 Mock，上线真用最可能在哪 1～2 处踩坑：<请填写>',
  ].join('\n');
  assert.ok(validatePrBodyContract(blankTemplate).length >= 3);

  // checkRemotePrGate 在 --pr 模式下 fail-closed 拦截残缺 PR 正文
  const badBodyRemote = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    requireVerifier: false,
    execGh: () => mkRemotePayload({ body: 'WIP PR body without checklist' }),
  });
  assert.equal(badBodyRemote.ok, false);
  assert.match(badBodyRemote.details.join(' '), /红线|验真/);
});

test('Gap 4 · checkPrSizeGuard 统计纯生产代码行数(<=600)与顶层模块数(<=3)，排除非生产文件，仅认审计标签 large-pr-approved', t => {
  assert.equal(isProductionCodeFile('src/verify/guards.ts'), true);
  assert.equal(isProductionCodeFile('scripts/mobile/run.py'), true);
  assert.equal(isProductionCodeFile('scripts/mobile/test_run.py'), false);
  assert.equal(isProductionCodeFile('test/verify-contracts.test.ts'), false);
  assert.equal(isProductionCodeFile('docs/SHIPPING_PLAYBOOK.md'), false);
  assert.equal(isProductionCodeFile('docs/pr-reports/pr-132-test.html'), false);
  assert.equal(isProductionCodeFile('package-lock.json'), false);
  assert.equal(isProductionCodeFile('src/bench/fixtures/sample.json'), false);

  // 边界恰好 600 行、3 个模块，另有 2000 行测试与报告 -> 通过
  const exactOk = checkPrSizeGuard(REPO_ROOT, {
    numstatEntries: [
      { file: 'src/verify/guards.ts', additions: 300, deletions: 50 },
      { file: 'src/router/router.ts', additions: 150, deletions: 0 },
      { file: 'scripts/mobile/run.py', additions: 80, deletions: 20 },
      { file: 'test/verify-contracts.test.ts', additions: 1500, deletions: 200 },
      { file: 'scripts/mobile/test_run.py', additions: 400, deletions: 0 },
      { file: 'docs/pr-reports/pr-132-x.html', additions: 300, deletions: 0 },
      { file: 'package-lock.json', additions: 5000, deletions: 0 },
    ],
    labels: [],
  });
  assert.equal(exactOk.ok, true, exactOk.details.join(' '));
  assert.equal(exactOk.prodChangedLines, 600);
  assert.equal(exactOk.prodModules.length, 3);

  // 超过 600 行（601 行）-> 拒绝
  const tooManyLines = checkPrSizeGuard(REPO_ROOT, {
    numstatEntries: [{ file: 'src/verify/guards.ts', additions: 501, deletions: 100 }],
    labels: [],
  });
  assert.equal(tooManyLines.ok, false);
  assert.match(tooManyLines.details.join(' '), /601.*600/);

  // 超过 3 个顶层模块（4 个模块，仅 40 行）-> 拒绝
  const tooManyMods = checkPrSizeGuard(REPO_ROOT, {
    numstatEntries: [
      { file: 'src/verify/guards.ts', additions: 10, deletions: 0 },
      { file: 'src/router/router.ts', additions: 10, deletions: 0 },
      { file: 'src/web/lab.ts', additions: 10, deletions: 0 },
      { file: 'scripts/mobile/run.py', additions: 10, deletions: 0 },
    ],
    labels: [],
  });
  assert.equal(tooManyMods.ok, false);
  assert.match(tooManyMods.details.join(' '), /4 个顶层模块.*上限 3/);

  // 有 large-pr-approved 豁免标签 -> 放行并标记 exempted
  const exempted = checkPrSizeGuard(REPO_ROOT, {
    numstatEntries: [{ file: 'src/verify/guards.ts', additions: 800, deletions: 50 }],
    labels: ['large-pr-approved'],
  });
  assert.equal(exempted.ok, true);
  assert.equal(exempted.exempted, true);

  // 非 GITHUB_ACTIONS 环境即便伪造 GITHUB_EVENT_PATH 也不允许豁免（无审计本地绕过禁令）
  const evFile = join(temp(t, 'pa-ev-'), 'event.json');
  writeFileSync(evFile, JSON.stringify({ pull_request: { labels: [{ name: 'large-pr-approved' }] } }));
  const prevActions = process.env.GITHUB_ACTIONS;
  const prevEventPath = process.env.GITHUB_EVENT_PATH;
  t.after(() => {
    if (prevActions === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = prevActions;
    if (prevEventPath === undefined) delete process.env.GITHUB_EVENT_PATH; else process.env.GITHUB_EVENT_PATH = prevEventPath;
  });
  delete process.env.GITHUB_ACTIONS;
  process.env.GITHUB_EVENT_PATH = evFile;
  const localFakeBypass = checkPrSizeGuard(REPO_ROOT, {
    numstatEntries: [{ file: 'src/verify/guards.ts', additions: 700, deletions: 0 }],
  });
  assert.equal(localFakeBypass.ok, false, '非 CI 环境绝不能凭本地环境变量绕过体积守卫');

  // 真实 CI 环境 (GITHUB_ACTIONS=true + GITHUB_EVENT_PATH) 读取 large-pr-approved 标签放行
  process.env.GITHUB_ACTIONS = 'true';
  const ciExempted = checkPrSizeGuard(REPO_ROOT, {
    numstatEntries: [{ file: 'src/verify/guards.ts', additions: 700, deletions: 0 }],
  });
  assert.equal(ciExempted.ok, true);
  assert.equal(ciExempted.exempted, true);
});

test('Gap 2 · docs/SHIPPING_PLAYBOOK.md 为简洁单一事实源（<= 80 行）且包含 3 道闸门与签章格式', () => {
  const playbookPath = join(REPO_ROOT, 'docs', 'SHIPPING_PLAYBOOK.md');
  const text = readFileSync(playbookPath, 'utf8');
  const lines = text.trimEnd().split('\n');
  assert.ok(lines.length <= 80, `docs/SHIPPING_PLAYBOOK.md 不得超过 80 行，当前 ${lines.length} 行`);
  assert.match(text, /pa-non-author-verifier:v1/);
  assert.match(text, /Verdict:\s*PASS/);
  assert.match(text, /600/);
  assert.equal(text.includes('large-pr-approved'), true);
});

test('Codex Review 回归 · P1 签章鉴权 / P2 删除测试不算回归测试 / P2 验真说明禁止跨行吞下一句', t => {
  // P1: 非受信任评论者 (NONE/CONTRIBUTOR)、非 OWNER 的同作者 COLLABORATOR、以及自称 author/self 的 agent 一律拒绝
  const untrusted = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 1,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-90',
          body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=claude-opus-4-7 -->\nVerdict: PASS`,
          author: { login: 'random-stranger' },
          authorAssociation: 'NONE',
        }],
      },
    }),
  });
  assert.equal(untrusted.ok, false, '非仓库受信任身份评论者绝不能伪造验收签章');

  const collabSelf = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      prAuthor: 'alice',
      comments: {
        totalCount: 1,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-91',
          body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex-verifier -->\nVerdict: PASS`,
          author: { login: 'alice' },
          authorAssociation: 'COLLABORATOR',
        }],
      },
    }),
  });
  assert.equal(collabSelf.ok, false, '非 OWNER 协作者不能自签自己的 PR');

  const ownerSelfAgent = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      prAuthor: 'PCcoding666',
      comments: {
        totalCount: 1,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-92',
          body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=author -->\nVerdict: PASS`,
          author: { login: 'PCcoding666' },
          authorAssociation: 'OWNER',
        }],
      },
    }),
  });
  assert.equal(ownerSelfAgent.ok, false, 'agent=author 自签必须拒绝');

  const ownerStrictDistinct = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    requireDistinctAuthor: true,
    execGh: () => mkRemotePayload({
      prAuthor: 'PCcoding666',
      comments: {
        totalCount: 1,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-93',
          body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex-verifier -->\nVerdict: PASS`,
          author: { login: 'PCcoding666' },
          authorAssociation: 'OWNER',
        }],
      },
    }),
  });
  assert.equal(ownerStrictDistinct.ok, false, '启用 requireDistinctAuthor 时同账号 OWNER 签章必须拒绝');

  // P2-1: fix 提交改动生产代码并删除已有测试文件（无新增/修改测试）-> 必须拦截
  const dir = temp(t, 'pa-del-test-');
  const git = initGit(dir);
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 1;\n');
  writeFileSync(join(dir, 'test', 'app.test.ts'), 'export const t = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseRef = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 2;\n');
  rmSync(join(dir, 'test', 'app.test.ts'));
  git('add', '-A');
  git('commit', '-qm', 'fix: remove broken test');
  const delTestRes = checkFixRegressionTestGuard(dir, { baseRef, headRef: 'HEAD' });
  assert.equal(delTestRes.ok, false, '删除已有测试文件不能满足 fix 回归测试门禁');

  // P2-2: 第 1、2 句验真说明留空换行、仅填第 3 句 -> 必须拦截第 1、2 句（不可跨行吞下一句）
  const emptyLinesBody = [
    '- [x] 红线 3：已验 — 零泄漏。',
    '1. 碰了哪些真外部依赖：',
    '2. 哪些关键外部环节仍用了假数据 / Mock：',
    '3. 因为这些 Mock，上线真用最可能在哪 1～2 处踩坑：真实分页限流边界。',
  ].join('\n');
  const bodyErrors = validatePrBodyContract(emptyLinesBody);
  assert.ok(bodyErrors.length >= 2, `期望检出第 1、2 句未填写，实际：${bodyErrors.join('；')}`);
});

test('独立验收官 P1 回归 · 缩进示例/引用/跨行 Verdict 绝不能反转 FAIL，且重复分页评论必须拦截', () => {
  // P1-1a: 第一条真实 FAIL，第二条缩进 4 空格示例 PASS -> 必须保持 FAIL
  const indentedExample = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 2,
        nodes: [
          {
            url: 'https://github.com/owner/repo/pull/132#issuecomment-201',
            body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex -->\nVerdict: FAIL`,
            author: { login: 'verifier-bot' },
            authorAssociation: 'COLLABORATOR',
          },
          {
            url: 'https://github.com/owner/repo/pull/132#issuecomment-202',
            body: `Example:\n\n    <!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex -->\n    Verdict: PASS`,
            author: { login: 'verifier-bot' },
            authorAssociation: 'COLLABORATOR',
          },
        ],
      },
    }),
  });
  assert.equal(indentedExample.ok, false, '缩进 4 空格的 Markdown 示例绝不能覆盖前一条真实 FAIL');
  assert.equal(indentedExample.verifierVerdict, 'FAIL');

  // P1-1b: 引用块 > 里的示例不能当作真实签章
  const quotedExample = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 1,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-203',
          body: `> <!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex -->\n> Verdict: PASS`,
          author: { login: 'verifier-bot' },
          authorAssociation: 'COLLABORATOR',
        }],
      },
    }),
  });
  assert.equal(quotedExample.ok, false, '引用块内的示例绝不能当作真实签章');

  // P1-1c: Verdict: 与 PASS 拆成两行绝不能通过
  const splitVerdict = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 1,
        nodes: [{
          url: 'https://github.com/owner/repo/pull/132#issuecomment-204',
          body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex -->\nVerdict:\nPASS`,
          author: { login: 'verifier-bot' },
          authorAssociation: 'COLLABORATOR',
        }],
      },
    }),
  });
  assert.equal(splitVerdict.ok, false, '跨行拆分的 Verdict: 与 PASS 绝不能放行');

  // 边界 6a: 两页返回重复评论（相同 url/id）即使 totalCount=2 也必须 fail-closed 拦截
  let dupCalls = 0;
  const dupComment = {
    url: 'https://github.com/owner/repo/pull/132#issuecomment-205',
    body: `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex -->\nVerdict: PASS`,
    author: { login: 'verifier-bot' },
    authorAssociation: 'COLLABORATOR',
  };
  const dupPageRes = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => {
      dupCalls++;
      return mkRemotePayload({
        comments: {
          totalCount: 2,
          hasNextPage: dupCalls === 1,
          endCursor: dupCalls === 1 ? 'c1' : null,
          nodes: [dupComment],
        },
      });
    },
  });
  assert.equal(dupPageRes.ok, false, '分页返回重复评论条目必须 fail-closed 报错');
  assert.match(dupPageRes.details.join(' '), /重复/);
});

test('独立验收官 P1 回归 · 中文文件名逃逸 / 删日志变空 catch / catch 注释绕过 / 模板占位符 / 跨行剧本精修', t => {
  // P1-2 & P1-3: 默认 core.quotePath=true 下中文文件名 + 删日志变空 catch + catch /* best effort */ {}
  const dir = temp(t, 'pa-p1-repro-');
  const git = initGit(dir);
  git('config', 'core.quotePath', 'true');
  mkdirSync(join(dir, 'src', 'router'), { recursive: true });
  writeFileSync(join(dir, 'src', 'legacy.ts'), [
    'export function oldEmpty() { try { return 1; } catch {} }',
    'export function hadLog() {',
    '  try { return 1; } catch (e) {',
    '    console.error(e);',
    '  }',
    '}',
  ].join('\n') + '\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseRef = git('rev-parse', 'HEAD');

  // 新增中文文件名（含 1 个空 catch + 600 行导出 => 共 601 行）
  const cnLines = ['try { throw 0; } catch {}', ...Array.from({ length: 600 }, (_, i) => `export const v${i} = ${i};`)];
  writeFileSync(join(dir, 'src', 'router', '路由.ts'), cnLines.join('\n') + '\n');
  // 删除旧 catch 内唯一日志行（无新增 + 行）+ 新增 catch /* best effort */ {}
  writeFileSync(join(dir, 'src', 'legacy.ts'), [
    'export function oldEmpty() { try { return 1; } catch {} }',
    'export function hadLog() {',
    '  try { return 1; } catch (e) {',
    '  }',
    '}',
  ].join('\n') + '\n');
  writeFileSync(join(dir, 'src', 'comment-bypass.ts'), 'export function b() { try { throw 0; } catch /* best effort */ {} }\n');
  git('add', '.');
  git('commit', '-qm', 'feat: repro p1-2 and p1-3');

  const sizeRes = checkPrSizeGuard(dir, { baseRef, headRef: 'HEAD', labels: [] });
  assert.equal(sizeRes.ok, false, '中文文件名 601 行必须被体积守卫拦截');
  assert.ok(sizeRes.prodChangedLines >= 601, `期望 >=601 行，实际 ${sizeRes.prodChangedLines}`);
  assert.ok(sizeRes.prodModules.includes('src/router'));

  const catchRes = checkNoSilentCatch(dir, { baseRef, headRef: 'HEAD' });
  assert.equal(catchRes.ok, false, '中文文件空 catch、删日志变空 catch 与 catch /* best effort */ {} 必须全部拦截');
  assert.ok(catchRes.details.some(d => d.includes('路由.ts')), catchRes.details.join('\n'));
  assert.ok(catchRes.details.some(d => d.includes('src/legacy.ts:3')), catchRes.details.join('\n'));
  assert.ok(catchRes.details.some(d => d.includes('src/comment-bypass.ts:1')), catchRes.details.join('\n'));
  assert.equal(catchRes.details.some(d => d.includes('src/legacy.ts:1')), false, '未改动的存量空 catch 不应误报');

  // P1-4: 未填写的空白模板（红线 <编号>：已验 / 未验 + （填写））必须全部拦截
  const unfilledTpl = [
    '- [ ] 红线 <编号>：已验 / 未验',
    '1. 真外部依赖：（填写）',
    '2. Mock：（填写）',
    '3. 风险：（填写）',
  ].join('\n');
  const tplErrors = validatePrBodyContract(unfilledTpl);
  assert.equal(tplErrors.length, 4, `期望 4 项模板错误全部拦截，实际 ${tplErrors.length}：${tplErrors.join('；')}`);

  // 顺手收口 5: 跨行 if (app === "美团")、提示词写死美团步骤拦截；通用步骤与同目录 *.test.ts 放行
  const pdir = temp(t, 'pa-playbook-v2-');
  mkdirSync(join(pdir, 'src', 'router'), { recursive: true });
  writeFileSync(join(pdir, 'src', 'router', 'ok.ts'), 'export const P = "步骤1：点击按钮确认结果";\n');
  writeFileSync(join(pdir, 'src', 'router', 'router.test.ts'), 'if (app === "美团") console.log("test");\n');
  assert.equal(checkNoHardcodedAppPlaybook(pdir).ok, true, '无具体 App 的通用步骤与同目录 *.test.ts 不应误报');

  writeFileSync(join(pdir, 'src', 'router', 'multiline.ts'), 'export function f(app: string) {\n  if (\n    app === "美团"\n  ) return ["点击首页", "点击搜索框"];\n}\n');
  writeFileSync(join(pdir, 'src', 'router', 'prompt.ts'), 'export const P = "在美团先点击首页搜索框，再输入店名，然后点击搜索按钮";\n');
  const pbBad = checkNoHardcodedAppPlaybook(pdir);
  assert.equal(pbBad.ok, false);
  assert.ok(pbBad.details.some(d => d.includes('multiline.ts')), pbBad.details.join('\n'));
  assert.ok(pbBad.details.some(d => d.includes('prompt.ts')), pbBad.details.join('\n'));

  // 顺手收口 6: 任意层级 package-lock.json 排除 + test/helpers.ts 不算 fix 回归测试 + SHIPPING_PLAYBOOK 含 Issue 流转
  assert.equal(isProductionCodeFile('src/b/package-lock.json'), false);
  const helpersOnly = checkFixRegressionTestGuard(REPO_ROOT, {
    prTitle: 'fix(verify): x',
    changedFiles: ['src/verify/guards.ts', 'test/helpers.ts'],
  });
  assert.equal(helpersOnly.ok, false, '仅改 test/helpers.ts 不能算有效回归测试');
  const pbText = readFileSync(join(REPO_ROOT, 'docs', 'SHIPPING_PLAYBOOK.md'), 'utf8');
  assert.match(pbText, /plan-proposed/);
  assert.match(pbText, /codex\/issue-<编号>/);
});

test('独立验收官第 2 轮回归 · 列表围栏/HTML 注释绝不反转 FAIL + 改相邻行零误伤存量 catch + 提示词换行拦截', t => {
  const marker = `<!-- pa-non-author-verifier:v1 sha=${SHA_A} agent=codex -->`;
  // 1a. 第一条真实 FAIL，第二条列表内围栏示例 PASS（~~~ 与 ```）-> 均必须保持 FAIL
  for (const [idx, fence] of ['~~~markdown', '```markdown'].entries()) {
    const res = checkRemotePrGate(REPO_ROOT, {
      pr: 132,
      repo: 'owner/repo',
      execGh: () => mkRemotePayload({
        comments: {
          totalCount: 2,
          nodes: [
            { url: `https://github.com/owner/repo/pull/132#issuecomment-30${idx}a`, body: `${marker}\nVerdict: FAIL`, author: { login: 'verifier-bot' }, authorAssociation: 'COLLABORATOR' },
            { url: `https://github.com/owner/repo/pull/132#issuecomment-30${idx}b`, body: `- ${fence}\n  ${marker}\n  Verdict: PASS\n  ${fence.slice(0, 3)}`, author: { login: 'verifier-bot' }, authorAssociation: 'COLLABORATOR' },
          ],
        },
      }),
    });
    assert.equal(res.ok, false, `列表围栏 ${fence} 绝不能反转真实 FAIL`);
    assert.equal(res.verifierVerdict, 'FAIL');
  }

  // 1b. HTML 注释隐藏 Verdict: PASS -> 绝不能放行
  const hiddenHtmlRes = checkRemotePrGate(REPO_ROOT, {
    pr: 132,
    repo: 'owner/repo',
    execGh: () => mkRemotePayload({
      comments: {
        totalCount: 2,
        nodes: [
          { url: 'https://github.com/owner/repo/pull/132#issuecomment-302a', body: `${marker}\nVerdict: FAIL`, author: { login: 'verifier-bot' }, authorAssociation: 'COLLABORATOR' },
          { url: 'https://github.com/owner/repo/pull/132#issuecomment-302b', body: `${marker}\n<!--\nVerdict: PASS\n-->\n没有给出通过结论。`, author: { login: 'verifier-bot' }, authorAssociation: 'COLLABORATOR' },
        ],
      },
    }),
  });
  assert.equal(hiddenHtmlRes.ok, false, 'HTML 注释内隐藏的 Verdict: PASS 绝不能放行');

  // 2. 边界 ①：仅修改存量空 catch 的相邻行 -> 零误报；删除 catch 内唯一日志 -> 仍拦截
  const dir = temp(t, 'pa-adj-catch-');
  const git = initGit(dir);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\ntry { throw 0; } catch {}\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseRef = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 2;\ntry { throw 0; } catch {}\n');
  git('add', '.');
  git('commit', '-qm', 'feat: edit adjacent line only');
  const adjRes = checkNoSilentCatch(dir, { baseRef, headRef: 'HEAD' });
  assert.equal(adjRes.ok, true, `修改相邻行不应误伤存量空 catch：${adjRes.details.join('；')}`);

  // 3. 边界 ②：模板字符串内 App 名称后换行再写点击步骤 -> 必须拦截
  const pdir = temp(t, 'pa-playbook-nl-');
  mkdirSync(join(pdir, 'src', 'router'), { recursive: true });
  writeFileSync(join(pdir, 'src', 'router', 'planner.ts'), 'export const P = `在美团\n先点击首页搜索框，再输入店名，然后点击搜索按钮`;\n');
  const nlBad = checkNoHardcodedAppPlaybook(pdir);
  assert.equal(nlBad.ok, false, '提示词中 App 名称后换行的硬编码步骤必须拦截');
});
