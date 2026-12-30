import { execFileSync, spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  AUTO_MERGE_POLICY,
  classifyPrTier,
  formatTrustMetricsMarkdown,
  runTrustMetrics,
} from '../src/verify/trust-metrics.ts';
import {
  auditDecisionLedger,
  formatAuditLedgerMarkdown,
} from '../src/verify/audit-ledger.ts';
import { verifyCommand } from '../src/verify/cli.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PA = join(REPO_ROOT, 'bin', 'pa');
const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';
const SHA_3 = '3333333333333333333333333333333333333333';
const SHA_4 = '4444444444444444444444444444444444444444';
const SHA_5 = '5555555555555555555555555555555555555555';
const SHA_6 = '6666666666666666666666666666666666666666';

function tempDir(t: TestContext, prefix = 'pa-batch-d-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runPa(args: string[], cwd = REPO_ROOT) {
  return spawnSync(BIN_PA, args, { cwd, encoding: 'utf8' });
}

interface FakePrOpts {
  number: number;
  title: string;
  mergedAt: string;
  updatedAt?: string;
  headRefOid?: string;
  author?: string;
  files?: Array<{ path: string; additions: number; deletions: number }>;
  filesHasNextPage?: boolean;
  filesEndCursor?: string | null;
  filesTotalCount?: number;
  threads?: Array<{ isResolved: boolean; createdAt?: string; comments?: { nodes: Array<{ createdAt?: string }> } }>;
  threadsHasNextPage?: boolean;
  threadsEndCursor?: string | null;
  threadsTotalCount?: number;
  comments?: Array<{
    id?: string;
    url?: string;
    body: string;
    author?: { login: string } | null;
    authorAssociation?: string;
  }>;
  commentsHasNextPage?: boolean;
  commentsEndCursor?: string | null;
  commentsTotalCount?: number;
}

function mkVerifierComment(
  sha: string,
  verdict: 'PASS' | 'PASS+NOTES' | 'FAIL' = 'PASS',
  agent = 'codex',
  idx = 1,
  opts: { createdAt?: string; lastEditedAt?: string | null } = {},
) {
  return {
    id: `IC_${sha.slice(0, 8)}_${idx}`,
    url: `https://github.com/owner/repo/pull/1#issuecomment-${idx}`,
    body: `<!-- pa-non-author-verifier:v1 sha=${sha} agent=${agent} -->\nVerdict: ${verdict}\n\n已核验。`,
    createdAt: opts.createdAt ?? '2026-12-01T00:00:00Z',
    lastEditedAt: opts.lastEditedAt ?? null,
    author: { login: 'owner-bot' },
    authorAssociation: 'OWNER',
  };
}

function mkPrNode(p: FakePrOpts) {
  const files = p.files ?? [{ path: 'src/verify/sample.ts', additions: 40, deletions: 10 }];
  const threads = p.threads ?? [];
  const comments = p.comments ?? [mkVerifierComment(p.headRefOid ?? SHA_1)];
  return {
    number: p.number,
    title: p.title,
    url: `https://github.com/owner/repo/pull/${p.number}`,
    mergedAt: p.mergedAt,
    updatedAt: p.updatedAt ?? p.mergedAt,
    headRefOid: p.headRefOid ?? SHA_1,
    author: { login: p.author ?? 'author-dev' },
    files: {
      totalCount: p.filesTotalCount ?? files.length,
      pageInfo: { hasNextPage: p.filesHasNextPage ?? false, endCursor: p.filesEndCursor ?? null },
      nodes: files,
    },
    reviewThreads: {
      totalCount: p.threadsTotalCount ?? threads.length,
      pageInfo: { hasNextPage: p.threadsHasNextPage ?? false, endCursor: p.threadsEndCursor ?? null },
      nodes: threads.map(th => ({
        isResolved: th.isResolved,
        comments: th.comments ?? { nodes: [{ createdAt: th.createdAt ?? '2026-12-01T00:00:00Z' }] },
      })),
    },
    comments: {
      totalCount: p.commentsTotalCount ?? comments.length,
      pageInfo: { hasNextPage: p.commentsHasNextPage ?? false, endCursor: p.commentsEndCursor ?? null },
      nodes: comments,
    },
  };
}

function mkListResponse(nodes: unknown[], hasNextPage = false, endCursor: string | null = null): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage, endCursor },
          nodes,
        },
      },
    },
  });
}

// =====================================================================
// 1. classifyPrTier 三级 PR 合并分级判定
// =====================================================================

test('classifyPrTier · 覆盖 8 类高危路径与超限阈值，强制归入 tier3_high_risk', () => {
  const highRiskSamples = [
    ['src/control/service.ts'],
    ['src/plugins/workers/phone.ts'],
    ['src/plugins/workers/phone/helper.ts'],
    ['src/plugins/workers/portal-realtime.ts'],
    ['src/plugins/workers/portal-call.ts'],
    ['src/plugins/channels/weixin.ts'],
    ['src/private/broker.ts'],
    ['scripts/mobile/private_input.py'],
    ['.github/workflows/ci.yml'],
    ['docs/ACCEPTANCE_CONSTITUTION.md'],
    ['src/web/auth.ts'],
    ['src/context/redact.ts'],
    ['scripts/mobile/policy.py'],
    ['scripts/mobile/wechat_read.py'],
  ];
  for (const files of highRiskSamples) {
    const res = classifyPrTier(files, 10, 1);
    assert.equal(res.tier, 'tier3_high_risk', `expected tier3_high_risk for ${files.join(',')}`);
    assert.equal(res.autoMergePolicy, AUTO_MERGE_POLICY);
    assert.ok(res.highRiskPaths.length >= 1);
  }

  // 超过 600 行或超过 3 模块同样强制 tier3_high_risk
  assert.equal(classifyPrTier(['src/verify/a.ts'], 601, 1).tier, 'tier3_high_risk');
  assert.equal(classifyPrTier(['src/a/1.ts', 'src/b/2.ts', 'src/c/3.ts', 'src/d/4.ts'], 40, 4).tier, 'tier3_high_risk');
  // 异常负值/NaN 按 fail-safe 归入 tier3_high_risk
  assert.equal(classifyPrTier(['src/verify/a.ts'], -1, 1).tier, 'tier3_high_risk');
  assert.equal(classifyPrTier(['src/verify/a.ts'], Number.NaN, 1).tier, 'tier3_high_risk');
});

test('classifyPrTier · tier1_low_risk 与 tier2_standard 精确边界且不误伤纯测试/报告', () => {
  // 纯文档 / 纯测试 / 纯报告（含敏感词的报告与测试文件） -> tier1_low_risk
  const docsOnly = classifyPrTier([
    'docs/SHIPPING_PLAYBOOK.md',
    'docs/pr-reports/pr-123-portal-call-and-vd.html',
    'test/weixin.test.ts',
    'scripts/mobile/test_private_input.py',
  ], 0, 0);
  assert.equal(docsOnly.tier, 'tier1_low_risk');
  assert.equal(docsOnly.highRiskPaths.length, 0);

  // < 200 行且 <= 1 模块 -> tier1_low_risk
  assert.equal(classifyPrTier(['src/verify/trust-metrics.ts'], 199, ['src/verify']).tier, 'tier1_low_risk');

  // 200–600 行或 2–3 模块 -> tier2_standard
  assert.equal(classifyPrTier(['src/verify/trust-metrics.ts'], 200, 1).tier, 'tier2_standard');
  assert.equal(classifyPrTier(['src/verify/trust-metrics.ts'], 600, 3).tier, 'tier2_standard');
  assert.equal(classifyPrTier(['src/verify/a.ts', 'src/web/b.ts'], 80, 2).tier, 'tier2_standard');
});

test('pa verify pr-gate · JSON 输出包含 mergeTier 与 autoMergePolicy 且不改变退出码语义', async t => {
  const dir = tempDir(t, 'pa-pr-gate-tier-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'tester');
  git('config', 'user.email', 'tester@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'docs'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'note.md'), 'base\n');
  git('add', '.');
  git('commit', '-qm', 'chore: init');
  git('branch', '-M', 'main');
  git('checkout', '-qb', 'feat/test');

  const runVerifyPrGate = async (args: string[]) => {
    const logs: string[] = [];
    const origLog = console.log;
    const prevCode = process.exitCode;
    process.exitCode = 0;
    console.log = (...xs: unknown[]) => logs.push(xs.map(String).join(' '));
    try {
      await verifyCommand(['pr-gate', ...args], DEFAULT_CONFIG, dir);
      return { exitCode: process.exitCode ?? 0, json: JSON.parse(logs.join('\n')) };
    } finally {
      console.log = origLog;
      process.exitCode = prevCode;
    }
  };

  // 仅修改普通文档 -> tier1_low_risk 且退出 0
  writeFileSync(join(dir, 'docs', 'note.md'), 'base\nupdated\n');
  git('add', '.');
  git('commit', '-qm', 'docs: update note');
  const resDoc = await runVerifyPrGate(['--base', 'main', '--json']);
  assert.equal(resDoc.exitCode, 0);
  assert.equal(resDoc.json.mergeTier, 'tier1_low_risk');
  assert.equal(resDoc.json.autoMergePolicy, 'disabled_until_14d_zero_leak');

  // 修改高危文件 docs/ACCEPTANCE_CONSTITUTION.md -> tier3_high_risk（仍为纯文档故本地门禁退出码不变为 0）
  writeFileSync(join(dir, 'docs', 'ACCEPTANCE_CONSTITUTION.md'), '# redline\n');
  git('add', '.');
  git('commit', '-qm', 'docs: touch constitution');
  const resHigh = await runVerifyPrGate(['--base', 'main', '--json']);
  assert.equal(resHigh.exitCode, 0);
  assert.equal(resHigh.json.mergeTier, 'tier3_high_risk');
  assert.equal(resHigh.json.autoMergePolicy, 'disabled_until_14d_zero_leak');

  // 修改 .github/workflows/ci.yml -> tier3_high_risk（因触发代码门禁无 PR 报告故退出码仍为 1）
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
  git('add', '.');
  git('commit', '-qm', 'ci: add workflow');
  const resWf = await runVerifyPrGate(['--base', 'main', '--json']);
  assert.equal(resWf.exitCode, 1);
  assert.equal(resWf.json.mergeTier, 'tier3_high_risk');
  assert.equal(resWf.json.autoMergePolicy, 'disabled_until_14d_zero_leak');
});

// =====================================================================
// 2. pa verify audit-ledger 过夜决策账本审计与晨间 Attention 摘要
// =====================================================================

test('auditDecisionLedger · 合法账本统计全部 6 类终态并把异常/人工留意项置顶高亮', t => {
  const dir = tempDir(t, 'pa-ledger-ok-');
  const tsvPath = join(dir, 'decisions.tsv');
  const rows = [
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome',
    '2026-12-30T00:05:00Z\tbatch-a\t开启回归基线\t先锁定基线再拆批执行\tcommit:d7c0e2f\tdone',
    '2026-12-30T00:40:00Z\tbatch-b\t合入护栏 PR #132\tCI 全绿且独立验收 PASS\thttps://github.com/owner/repo/pull/132\tmerged',
    '2026-12-30T01:10:00Z\tbatch-c1\t首次 live-gate 失败\t缺真实联网密钥\tlogs/live-gate-1.json\tfailed',
    '2026-12-30T01:10:00Z\tbatch-c1\t切换回滚恢复\t等待重跑离线测试\tlogs/live-gate-retry.json\trecovering',
    '2026-12-30T02:00:00Z\tbatch-c2\t暂停真机探活\t夜间禁止触碰红米真机\tdocs/pr-reports/pr-133.html\tblocked',
    '2026-12-30T03:30:00Z\tbatch-d\t上报主人确认\t涉及仓库自动合并开关边界\tissue:#134\tescalated',
  ];
  writeFileSync(tsvPath, rows.join('\n') + '\n');

  const res = auditDecisionLedger(tsvPath);
  assert.equal(res.ok, true);
  assert.equal(res.totalSteps, 6);
  assert.deepEqual(res.counts, {
    done: 1,
    merged: 1,
    failed: 1,
    blocked: 1,
    escalated: 1,
    recovering: 1,
  });
  assert.equal(res.attentionItems.length, 4);
  // 置顶优先级：escalated -> blocked -> failed -> recovering
  assert.deepEqual(
    res.attentionItems.map(i => i.outcome),
    ['escalated', 'blocked', 'failed', 'recovering'],
  );

  const md = formatAuditLedgerMarkdown(res);
  assert.ok(md.indexOf('Attention') !== -1);
  assert.ok(md.indexOf('escalated') < md.indexOf('merged'));

  // CLI --json 与 --markdown
  const cliJson = runPa(['verify', 'audit-ledger', tsvPath, '--json']);
  assert.equal(cliJson.status, 0, cliJson.stderr);
  assert.equal(JSON.parse(cliJson.stdout).totalSteps, 6);

  const cliMd = runPa(['verify', 'audit-ledger', tsvPath, '--markdown']);
  assert.equal(cliMd.status, 0, cliMd.stderr);
  assert.match(cliMd.stdout, /Attention/);
});

test('auditDecisionLedger · 缺失文件、表头错误、列数错位、非法/倒退时间、空理由/证据、非法终态严格 fail-closed 退出 1', t => {
  const dir = tempDir(t, 'pa-ledger-bad-');

  // 缺失文件
  const missing = runPa(['verify', 'audit-ledger', join(dir, 'nope.tsv'), '--json']);
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).ok, false);

  const badCases: Array<[string, string, RegExp]> = [
    ['bad-header.tsv', 'time\tstage\tdecision\trationale\tevidence\toutcome\n', /表头/],
    ['bad-cols.tsv', 'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n2026-12-30T01:00:00Z\ts\td\tr\tonly5\n', /列数/],
    ['bad-date.tsv', 'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n2026-02-30T01:00:00Z\ts\td\tr\te\tdone\n', /时间戳/],
    [
      'regress-ts.tsv',
      'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
        + '2026-12-30T02:00:00Z\ts1\td1\tr1\te1\tdone\n'
        + '2026-12-30T01:59:59Z\ts2\td2\tr2\te2\tdone\n',
      /倒退/,
    ],
    ['empty-rationale.tsv', 'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n2026-12-30T01:00:00Z\ts\td\t   \te\tdone\n', /理由/],
    ['empty-evidence.tsv', 'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n2026-12-30T01:00:00Z\ts\td\tr\t\tdone\n', /证据/],
    ['bad-outcome.tsv', 'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n2026-12-30T01:00:00Z\ts\td\tr\te\tpending\n', /终态/],
  ];

  for (const [name, content, pattern] of badCases) {
    const p = join(dir, name);
    writeFileSync(p, content);
    const res = auditDecisionLedger(p);
    assert.equal(res.ok, false, `expected fail-closed for ${name}`);
    assert.ok(res.errors.some(e => pattern.test(e)), `expected ${pattern} in ${res.errors.join(' | ')}`);
  }
});

test('auditDecisionLedger · 检出未脱敏 Bearer/sk-/ghp_/本机用户路径泄露且诊断零回显密钥原文', t => {
  const dir = tempDir(t, 'pa-ledger-leak-');
  const fakeSk = 'sk-' + 'AbCdEf1234567890XyZ';
  const fakeBearer = 'Bearer ' + 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
  const fakePath = '/Users/' + 'realdev99/secret/file.txt';
  const tsv = [
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome',
    `2026-12-30T01:00:00Z\ts1\t调用模型\t凭证 ${fakeSk}\tlog1\tdone`,
    `2026-12-30T01:05:00Z\ts2\t调用接口\t头 ${fakeBearer}\tlog2\tdone`,
    `2026-12-30T01:10:00Z\ts3\t写入报告\t路径暴露\t${fakePath}\tdone`,
  ].join('\n') + '\n';
  const p = join(dir, 'leaked.tsv');
  writeFileSync(p, tsv);

  const cli = runPa(['verify', 'audit-ledger', p, '--json']);
  assert.equal(cli.status, 1);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.length >= 3);
  // 绝不回显原始密钥或隐私路径
  assert.equal(cli.stdout.includes(fakeSk), false);
  assert.equal(cli.stdout.includes(fakeBearer), false);
  assert.equal(cli.stdout.includes('realdev99'), false);

  // 即使密钥写在 timestamp 列或错位列中，诊断也绝不能回显密钥原文
  const tsLeakPath = join(dir, 'ts-leak.tsv');
  writeFileSync(
    tsLeakPath,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
      + `${fakeSk}\ts1\td1\tr1\te1\tdone\n`
      + `2026-12-30T01:00:00Z\tonly-two-cols-${fakeBearer}\n`,
  );
  const tsLeakCli = runPa(['verify', 'audit-ledger', tsLeakPath, '--json']);
  assert.equal(tsLeakCli.status, 1);
  assert.equal(tsLeakCli.stdout.includes(fakeSk), false);
  assert.equal(tsLeakCli.stdout.includes(fakeBearer), false);

  // P1 回归：真实账户名 alice / bob / me 下的个人路径必须拦截，仅允许明确占位符 <user> 或 [REDACTED]
  for (const samplePath of [
    '/home/alice/private/secrets.json',
    '/Users/bob/Desktop/notes.txt',
    '/Users/me/work/token.json',
    'C:\\Users\\alice\\Documents\\a.txt',
  ]) {
    const pAcc = join(dir, `acc-${Math.random().toString(36).slice(2, 8)}.tsv`);
    writeFileSync(
      pAcc,
      'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
        + `2026-12-30T01:00:00Z\tbatch-d\t记录阻断\t路径检查\t${samplePath}\tblocked\n`,
    );
    const rAcc = auditDecisionLedger(pAcc);
    assert.equal(rAcc.ok, false, `expected leak rejection for ${samplePath}`);
    assert.equal(JSON.stringify(rAcc).includes(samplePath), false);
  }
  const redactedPath = join(dir, 'redacted-placeholder.tsv');
  writeFileSync(
    redactedPath,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
      + '2026-12-30T01:00:00Z\tbatch-d\t占位符路径\t脱敏引用\t/Users/<user>/project/log.txt\tdone\n'
      + '2026-12-30T01:05:00Z\tbatch-d\t脱敏路径\t脱敏引用\t/home/[REDACTED]/app/log.txt\tdone\n',
  );
  assert.equal(auditDecisionLedger(redactedPath).ok, true);

  // P1-1 独立验收回归：缺失文件名含密钥/用户路径时 JSON 与 Markdown 零回显；无末尾斜杠、中文用户名、5 字符短 Bearer、token= 均必拦截且零回显
  const synthKey = 'sk-' + 'FileNameLeak99';
  const synthMissing = join(dir, `missing-${synthKey}-token=ab123.tsv`);
  const missJson = runPa(['verify', 'audit-ledger', synthMissing, '--json']);
  const missMd = runPa(['verify', 'audit-ledger', synthMissing, '--markdown']);
  assert.equal(missJson.status, 1);
  assert.equal(missMd.status, 1);
  assert.equal(missJson.stdout.includes(synthKey), false);
  assert.equal(missJson.stdout.includes('ab123'), false);
  assert.equal(missMd.stdout.includes(synthKey), false);
  assert.equal(missMd.stdout.includes('ab123'), false);

  // 成功路径同样绝不回显路径中的合成密钥或个人主目录
  const okSynthPath = join(dir, `valid-${synthKey}.tsv`);
  writeFileSync(
    okSynthPath,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
      + '2026-12-30T01:00:00Z\tbatch-d\t验证成功脱敏\t合法理由\tcommit:abc1234\tdone\n',
  );
  const okJson = runPa(['verify', 'audit-ledger', okSynthPath, '--json']);
  assert.equal(okJson.status, 0);
  assert.equal(okJson.stdout.includes(synthKey), false);

  for (const leak of [
    '/Users/alice',
    '/Users/张伟/秘密.txt',
    '/home/李明',
    'Bearer ab123',
    'sk-12345',
    'token=xy789',
  ]) {
    const pLeak = join(dir, `p1-leak-${Math.random().toString(36).slice(2, 8)}.tsv`);
    writeFileSync(
      pLeak,
      'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
        + `2026-12-30T01:00:00Z\tbatch-d\t记录失败\t校验脱敏\t${leak}\tfailed\n`,
    );
    const rJson = runPa(['verify', 'audit-ledger', pLeak, '--json']);
    const rMd = runPa(['verify', 'audit-ledger', pLeak, '--markdown']);
    assert.equal(rJson.status, 1, `expected fail-closed for leak: ${leak}`);
    assert.equal(rMd.status, 1, `expected fail-closed markdown for leak: ${leak}`);
    assert.equal(rJson.stdout.includes(leak), false, `JSON echoed leak: ${leak}`);
    assert.equal(rMd.stdout.includes(leak), false, `Markdown echoed leak: ${leak}`);
  }

  // 第 2 轮独立验收 P1-1 回归：下划线前缀键、带引号/JSON 凭据、URL 查询参数、下划线前缀 Bearer/sk-/ghp_（覆盖 TSV、缺失/合法文件名、gh stderr，且验证正常词/文件名不误报）
  const randV = '9f4e2a7c8b1d6035e2a4c9f8107b3d6e';
  for (const quotedOrUnderscore of [
    `token="${randV}"`,
    `token='${randV}'`,
    `{"token":"${randV}"}`,
    `{"access_token": "${randV}"}`,
    `{"api_key":"${randV}"}`,
    `{\\"token\\":\\"${randV}\\"}`,
    `accessToken="${randV}"`,
    `https://api.example.invalid/v1?access_token=${randV}&page=1`,
    `foo_api_key=${randV}`,
    `nightly_Bearer abcde`,
    `foo_sk-${randV}`,
    `foo_ghp_${randV}`,
    `Authorization: token ${randV}`,
    `Authorization: Basic dXNlcjo${randV}`,
    `Proxy-Authorization: Basic YWRtaW46${randV}`,
  ]) {
    const pCase = join(dir, `r2-tsv-${Math.random().toString(36).slice(2, 8)}.tsv`);
    writeFileSync(
      pCase,
      'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
        + `2026-12-30T01:00:00Z\tbatch-d\t记录失败\t检查回显\t${quotedOrUnderscore}\tfailed\n`,
    );
    for (const fmtFlag of ['--json', '--markdown', '']) {
      const args = fmtFlag ? ['verify', 'audit-ledger', pCase, fmtFlag] : ['verify', 'audit-ledger', pCase];
      const out = runPa(args);
      assert.equal(out.status, 1, `expected exit 1 for ${quotedOrUnderscore} (${fmtFlag || 'text'})`);
      assert.equal(out.stdout.includes(randV), false, `stdout echoed randV for ${quotedOrUnderscore}`);
      assert.equal(out.stderr.includes(randV), false, `stderr echoed randV for ${quotedOrUnderscore}`);
      assert.equal(out.stdout.includes('abcde'), false, `stdout echoed short bearer for ${quotedOrUnderscore}`);
    }
  }

  // 下划线前缀与两段式授权头凭据文件名：缺失与合法两种路径均绝不回显原值
  const missingNightly = join(dir, `nightly_token=${randV}.tsv`);
  const missingBearerFile = join(dir, `nightly_Bearer abcde.tsv`);
  const missingAuthHdrFile = join(dir, `Authorization: Basic dXNlcjo${randV}.tsv`);
  for (const p of [missingNightly, missingBearerFile, missingAuthHdrFile]) {
    for (const fmtFlag of ['--json', '--markdown', '']) {
      const out = runPa(fmtFlag ? ['verify', 'audit-ledger', p, fmtFlag] : ['verify', 'audit-ledger', p]);
      assert.equal(out.status, 1);
      assert.equal(out.stdout.includes(randV), false);
      assert.equal(out.stdout.includes('abcde'), false);
    }
  }
  const validNightly = join(dir, `ok_nightly_token=${randV}.tsv`);
  writeFileSync(
    validNightly,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
      + '2026-12-30T01:00:00Z\tbatch-d\t正常步骤\t合法理由\tcommit:1234567\tdone\n',
  );
  const okNightlyJson = runPa(['verify', 'audit-ledger', validNightly, '--json']);
  assert.equal(okNightlyJson.status, 0);
  assert.equal(okNightlyJson.stdout.includes(randV), false);

  // 正常无敏感词的文件名与英文词（tokenizer / author / monkey）不得误报
  const cleanNormal = join(dir, 'overnight-decisions-20261230.tsv');
  writeFileSync(
    cleanNormal,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
      + '2026-12-30T01:00:00Z\tbatch-d\t检查 tokenizer=bpe 与 author=codex\tmonkey 测试通过且 tokenCount=12\tcommit:abcdef0\tdone\n',
  );
  const cleanOut = runPa(['verify', 'audit-ledger', cleanNormal, '--json']);
  assert.equal(cleanOut.status, 0, cleanOut.stdout + cleanOut.stderr);
});

// =====================================================================
// 3. pa verify trust-metrics 自动化信任指标周报与两周准入评估
// =====================================================================

test('runTrustMetrics · 精确计算 4 项信任指标、跨窗口 48h 返工判定与分页聚合', () => {
  const now = new Date('2026-12-30T00:00:00Z');
  // 窗口：14 天（2026-12-16T00:00:00Z .. 2026-12-30T00:00:00Z），48h 前置基线到 2026-12-14T00:00:00Z
  const prPrior = mkPrNode({
    number: 100,
    title: 'feat(router): 窗口前 24h 合入基线',
    mergedAt: '2026-12-15T00:00:00Z',
    headRefOid: SHA_1,
    files: [{ path: 'src/router/planner.ts', additions: 50, deletions: 10 }],
  });
  // PR #101：窗口内 fix，距 #100 仅 36h 且重叠生产文件 src/router/planner.ts -> 计入 48h 返工
  const pr101 = mkPrNode({
    number: 101,
    title: 'fix(router): 修复规划边界',
    mergedAt: '2026-12-16T12:00:00Z',
    headRefOid: SHA_1,
    files: [
      { path: 'src/router/planner.ts', additions: 20, deletions: 5 },
      { path: 'test/router-planning.test.ts', additions: 300, deletions: 0 },
    ],
    threads: [{ isResolved: true }, { isResolved: false }], // 1 条未解决漏合
    comments: [mkVerifierComment(SHA_1, 'PASS')],
  });
  // PR #102：窗口内 fix，但距 #101 超过 48h（72h） -> 不计入 48h 返工，但计入整体 fix/清理占比
  const pr102 = mkPrNode({
    number: 102,
    title: 'fix(verify): 清理旧日志',
    mergedAt: '2026-12-19T12:00:00Z',
    headRefOid: SHA_2,
    files: [{ path: 'src/router/planner.ts', additions: 10, deletions: 2 }],
    threads: [{ isResolved: true }],
    comments: [mkVerifierComment(SHA_1, 'PASS')], // 旧 SHA -> 不算独立验收覆盖
  });
  // PR #103：超大 PR（生产代码 700 行，超过 600 行），且测试文件分页拆为 2 页验证子分页
  const pr103 = mkPrNode({
    number: 103,
    title: 'feat(control): 核心调度改造',
    mergedAt: '2026-12-22T00:00:00Z',
    headRefOid: SHA_3,
    files: [{ path: 'src/control/service.ts', additions: 400, deletions: 50 }],
    filesHasNextPage: true,
    filesEndCursor: 'fc1',
    filesTotalCount: 2,
    threads: [],
    comments: [mkVerifierComment(SHA_3, 'PASS+NOTES', 'claude-opus')],
  });
  // PR #104：窗口内普通功能，100 行，无未解决线程，有 FAIL 覆盖 PASS -> 不算覆盖
  const pr104 = mkPrNode({
    number: 104,
    title: 'perf(verify): 优化输出格式',
    mergedAt: '2026-12-26T00:00:00Z',
    headRefOid: SHA_4,
    files: [{ path: 'src/verify/a.ts', additions: 80, deletions: 20 }],
    threads: [],
    comments: [
      mkVerifierComment(SHA_4, 'PASS', 'codex', 1),
      mkVerifierComment(SHA_4, 'FAIL', 'codex', 2),
    ],
  });

  const calls: string[][] = [];
  const execGh = (args: string[]): string => {
    calls.push(args);
    const hasNumber = args.includes('number=103');
    if (hasNumber) {
      // PR #103 的 files 续页：补足 250 行生产代码（总计 450 + 250 = 700 行）
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              files: {
                totalCount: 2,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ path: 'src/control/store.ts', additions: 200, deletions: 50 }],
              },
              reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              comments: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      });
    }
    if (args.includes('after=p1')) {
      return mkListResponse([pr101, prPrior], false, null);
    }
    return mkListResponse([pr104, pr103, pr102], true, 'p1');
  };

  const res = runTrustMetrics(REPO_ROOT, { days: 14, repo: 'owner/repo', now: () => now, execGh });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.mergedPrCount, 4); // #101, #102, #103, #104（#100 仅作为前置基线）
  // 48h 返工：仅 #101（1/4 = 0.25）；整体 fix/清理：#101 + #102（2/4 = 0.5）
  assert.equal(res.rework48hCount, 1);
  assert.equal(res.rework48hRate, 0.25);
  assert.deepEqual(res.rework48hPrs![0].priorPrs, [100]);
  assert.equal(res.fixOrCleanupCount, 2);
  assert.equal(res.fixOrCleanupRate, 0.5);
  // 未解决线程漏合：仅 #101 有 1 条
  assert.equal(res.unresolvedThreadLeaks!.leakedPrCount, 1);
  assert.equal(res.unresolvedThreadLeaks!.totalUnresolvedThreads, 1);
  // 生产代码体积：[12, 25, 100, 700] -> median=(25+100)/2=62.5, P90=700, oversized=1 (0.25)
  assert.equal(res.prSizeStats!.medianProdLines, 62.5);
  assert.equal(res.prSizeStats!.p90ProdLines, 700);
  assert.equal(res.prSizeStats!.oversizedCount, 1);
  assert.equal(res.prSizeStats!.oversizedRate, 0.25);
  // 独立验收覆盖：#101 PASS、#103 PASS+NOTES（2/4 = 0.5）；#102 旧 SHA、#104 最新 FAIL
  assert.equal(res.verifierCoveredCount, 2);
  assert.equal(res.verifierCoverageRate, 0.5);
  assert.equal(res.verifierUncoveredPrs!.length, 2);
  // 准入评估未达标（样本 < 5、有漏合、覆盖率 < 100%、返工率 > 10%）
  assert.equal(res.tier1AutoMergeReadiness!.ready, false);
  assert.equal(res.tier1AutoMergeReadiness!.gaps.length, 4);

  const md = formatTrustMetricsMarkdown(res);
  assert.match(md, /48 小时返工/);
  assert.match(md, /未解决审查线程/);
  assert.match(md, /低危自动合并准入评估/);
  assert.ok(calls.length >= 3);
});

test('runTrustMetrics · 两周零漏网准入评估：5 项全达标返回 ready=true，任一不达标返回 ready=false', () => {
  const now = new Date('2026-12-30T00:00:00Z');
  const cleanPrs = [
    mkPrNode({ number: 201, title: 'feat(verify): A', mergedAt: '2026-12-17T00:00:00Z', headRefOid: SHA_1, files: [{ path: 'src/verify/a.ts', additions: 40, deletions: 0 }], comments: [mkVerifierComment(SHA_1)] }),
    mkPrNode({ number: 202, title: 'feat(verify): B', mergedAt: '2026-12-19T00:00:00Z', headRefOid: SHA_2, files: [{ path: 'src/verify/b.ts', additions: 60, deletions: 0 }], comments: [mkVerifierComment(SHA_2)] }),
    mkPrNode({ number: 203, title: 'feat(verify): C', mergedAt: '2026-12-21T00:00:00Z', headRefOid: SHA_3, files: [{ path: 'src/verify/c.ts', additions: 80, deletions: 0 }], comments: [mkVerifierComment(SHA_3)] }),
    mkPrNode({ number: 204, title: 'feat(verify): D', mergedAt: '2026-12-24T00:00:00Z', headRefOid: SHA_4, files: [{ path: 'src/verify/d.ts', additions: 90, deletions: 0 }], comments: [mkVerifierComment(SHA_4)] }),
    mkPrNode({ number: 205, title: 'feat(verify): E', mergedAt: '2026-12-28T00:00:00Z', headRefOid: SHA_5, files: [{ path: 'src/verify/e.ts', additions: 50, deletions: 0 }], comments: [mkVerifierComment(SHA_5, 'PASS+NOTES')] }),
  ];
  const execGh = () => mkListResponse(cleanPrs);

  // 14 天、5 PR、0 漏合、100% 验收、0% 返工 -> ready: true
  const readyRes = runTrustMetrics(REPO_ROOT, { days: 14, repo: 'owner/repo', now: () => now, execGh });
  assert.equal(readyRes.ok, true);
  assert.equal(readyRes.tier1AutoMergeReadiness!.ready, true);
  assert.deepEqual(readyRes.tier1AutoMergeReadiness!.gaps, []);

  // 窗口仅 13 天 -> ready: false
  const shortWin = runTrustMetrics(REPO_ROOT, { days: 13, repo: 'owner/repo', now: () => now, execGh });
  assert.equal(shortWin.tier1AutoMergeReadiness!.ready, false);
  assert.ok(shortWin.tier1AutoMergeReadiness!.gaps.some(g => g.includes('14')));

  // 6 个 PR 中有 1 个 48h 返工（1/6 = 16.7% > 10%） -> ready: false
  const withRework = [
    ...cleanPrs,
    mkPrNode({ number: 206, title: 'fix(verify): E 返工', mergedAt: '2026-12-29T00:00:00Z', headRefOid: SHA_6, files: [{ path: 'src/verify/e.ts', additions: 5, deletions: 2 }], comments: [mkVerifierComment(SHA_6)] }),
  ];
  const reworkFail = runTrustMetrics(REPO_ROOT, { days: 14, repo: 'owner/repo', now: () => now, execGh: () => mkListResponse(withRework) });
  assert.equal(reworkFail.tier1AutoMergeReadiness!.ready, false);
  assert.ok(reworkFail.tier1AutoMergeReadiness!.gaps.some(g => g.includes('10%')));
});

test('runTrustMetrics · gh 失败、GraphQL 报错与非法 CLI 参数严格 fail-closed', () => {
  const enoent = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  const r1 = runTrustMetrics(REPO_ROOT, { repo: 'owner/repo', execGh: () => { throw enoent; } });
  assert.equal(r1.ok, false);
  assert.equal(r1.mergedPrCount, null);
  assert.equal(r1.unresolvedThreadLeaks, null);
  assert.equal(r1.prSizeStats, null);
  assert.equal(r1.tier1AutoMergeReadiness, null);
  assert.match(r1.error ?? '', /gh CLI/);

  const r2 = runTrustMetrics(REPO_ROOT, { repo: 'owner/repo', execGh: () => '{"errors":[{"message":"rate limit CUSTOM_GQL_PROBE_7788"}]}' });
  assert.equal(r2.ok, false);
  assert.equal(r2.tier1AutoMergeReadiness, null);
  assert.match(r2.error ?? '', /gh_rate_limited/);
  assert.equal(JSON.stringify(r2).includes('CUSTOM_GQL_PROBE_7788'), false);

  const r3 = runTrustMetrics(REPO_ROOT, { repo: 'owner/repo', execGh: () => 'not-json' });
  assert.equal(r3.ok, false);
  assert.equal(r3.prSizeStats, null);
  assert.match(r3.error ?? '', /JSON/);

  // 第 3 轮 P1 回归：上游 gh stderr 无论含授权头、Cookie 或任意自定义探针串，0 字节上游原文进入 error/summary/text/markdown/json
  const upSecret = 'ghp_' + 'UpstreamLeakSecret1234567890';
  const randGh = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const randBasic = 'dXNlcjpwYXNz' + randGh;
  const probe = 'UPSTREAM_RAW_PROBE_NEVER_ECHO_4242';
  for (const [rawStderr, expectedCode] of [
    [`auth failed for Bearer ab123 ${upSecret} at /Users/张伟/cfg ${probe}`, /gh_auth_required/],
    [`request failed: token="${randGh}" {"access_token":"${randGh}"} https://api.example.invalid/?access_token=${randGh} nightly_Bearer zx987 ${probe}`, /gh_command_failed/],
    [`Authorization: token ${randGh} ${probe}`, /gh_command_failed/],
    [`Authorization: Basic ${randBasic} ${probe}`, /gh_command_failed/],
    [`Proxy-Authorization: Basic ${randBasic} ${probe}`, /gh_command_failed/],
    [`Cookie: session=${randGh} ${probe}`, /gh_command_failed/],
  ] as const) {
    const upErr = Object.assign(new Error(`Command failed: ${rawStderr}`), { status: 1, stderr: rawStderr });
    const rUp = runTrustMetrics(REPO_ROOT, { repo: 'owner/repo', execGh: () => { throw upErr; } });
    assert.equal(rUp.ok, false);
    assert.equal(rUp.mergedPrCount, null);
    assert.equal(rUp.tier1AutoMergeReadiness, null);
    assert.match(rUp.error ?? '', expectedCode);
    const serialized = JSON.stringify(rUp) + '\n' + formatTrustMetricsMarkdown(rUp);
    assert.equal(serialized.includes(upSecret), false);
    assert.equal(serialized.includes(randGh), false);
    assert.equal(serialized.includes(randBasic), false);
    assert.equal(serialized.includes(probe), false);
    assert.equal(serialized.includes('ab123'), false);
    assert.equal(serialized.includes('zx987'), false);
    assert.equal(serialized.includes('张伟'), false);
  }

  // P1-2 回归：files.totalCount 与实收条数不匹配、空节点、非法 mergedAt 必须 fail-closed（绝不出 READY 或假 0）
  const truncatedFiles = runTrustMetrics(REPO_ROOT, {
    days: 14,
    repo: 'owner/repo',
    now: () => new Date('2026-12-30T00:00:00Z'),
    execGh: () => mkListResponse([
      mkPrNode({ number: 311, title: 'fix(verify): missing files', mergedAt: '2026-12-29T00:00:00Z', files: [], filesTotalCount: 1, filesHasNextPage: false }),
    ]),
  });
  assert.equal(truncatedFiles.ok, false);
  assert.equal(truncatedFiles.tier1AutoMergeReadiness, null);
  assert.match(truncatedFiles.error ?? '', /files 总数/);

  const nullNodeRes = runTrustMetrics(REPO_ROOT, {
    days: 14,
    repo: 'owner/repo',
    now: () => new Date('2026-12-30T00:00:00Z'),
    execGh: () => mkListResponse([null]),
  });
  assert.equal(nullNodeRes.ok, false);
  assert.equal(nullNodeRes.mergedPrCount, null);

  const badMergedAtRes = runTrustMetrics(REPO_ROOT, {
    days: 14,
    repo: 'owner/repo',
    now: () => new Date('2026-12-30T00:00:00Z'),
    execGh: () => mkListResponse([mkPrNode({ number: 312, title: 'feat: bad ts', mergedAt: 'not-a-date' })]),
  });
  assert.equal(badMergedAtRes.ok, false);
  assert.equal(badMergedAtRes.mergedPrCount, null);

  const badDays = runPa(['verify', 'trust-metrics', '--days', '0', '--json']);
  assert.equal(badDays.status, 1);

  const conflictFmt = runPa(['verify', 'trust-metrics', '--json', '--markdown']);
  assert.equal(conflictFmt.status, 1);

  const overDays = runTrustMetrics(REPO_ROOT, { days: 366, repo: 'owner/repo', execGh: () => mkListResponse([]) });
  assert.equal(overDays.ok, false);

  // 分页游标缺失或 totalCount 不一致必须 fail-closed
  const missingCursor = runTrustMetrics(REPO_ROOT, {
    days: 14,
    repo: 'owner/repo',
    now: () => new Date('2026-12-30T00:00:00Z'),
    execGh: () => mkListResponse([mkPrNode({ number: 301, title: 'feat: a', mergedAt: '2026-12-29T00:00:00Z', threadsHasNextPage: true, threadsEndCursor: null })]),
  });
  assert.equal(missingCursor.ok, false);
  assert.match(missingCursor.error ?? '', /游标缺失/);

  const countMismatch = runTrustMetrics(REPO_ROOT, {
    days: 14,
    repo: 'owner/repo',
    now: () => new Date('2026-12-30T00:00:00Z'),
    execGh: () => mkListResponse([mkPrNode({ number: 302, title: 'feat: b', mergedAt: '2026-12-29T00:00:00Z', threads: [], threadsTotalCount: 3 })]),
  });
  assert.equal(countMismatch.ok, false);
  assert.match(countMismatch.error ?? '', /不一致/);
});

test('auditDecisionLedger · 边界用例：空账本合法、CRLF 与时区偏移合法、目录/脱敏标记/中间空行处理准确', t => {
  const dir = tempDir(t, 'pa-ledger-edge-');
  // 目录而非文件 -> fail-closed
  assert.equal(auditDecisionLedger(dir).ok, false);

  // 仅表头空账本 -> ok=true, totalSteps=0
  const emptyPath = join(dir, 'empty.tsv');
  writeFileSync(emptyPath, 'timestamp\tstage\tdecision\trationale\tevidence\toutcome\r\n');
  const emptyRes = auditDecisionLedger(emptyPath);
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.totalSteps, 0);

  // 带 +08:00 时区偏移与已脱敏 Bearer [REDACTED] -> 合法
  const tzPath = join(dir, 'tz.tsv');
  writeFileSync(
    tzPath,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\r\n'
      + '2026-12-30T09:00:00+08:00\tcheck\t验证脱敏\t头为 Bearer [REDACTED]\tlogs/ok.json\tdone\r\n',
  );
  const tzRes = auditDecisionLedger(tzPath);
  assert.equal(tzRes.ok, true, tzRes.errors.join('; '));
  assert.equal(tzRes.totalSteps, 1);

  // 非法时区 +25:00 与中间空行 -> fail-closed
  const badTz = join(dir, 'bad-tz.tsv');
  writeFileSync(
    badTz,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
      + '2026-12-30T09:00:00+25:00\tcheck\t测试\t理由\t证据\tdone\n',
  );
  assert.equal(auditDecisionLedger(badTz).ok, false);

  const blankMid = join(dir, 'blank-mid.tsv');
  writeFileSync(
    blankMid,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
      + '2026-12-30T01:00:00Z\ts1\td1\tr1\te1\tdone\n'
      + '\n'
      + '2026-12-30T02:00:00Z\ts2\td2\tr2\te2\tdone\n',
  );
  assert.equal(auditDecisionLedger(blankMid).ok, false);

  // 小边界 4 回归：纳秒级小数秒倒退（.123999Z -> .123001Z）必须报错，递增则通过
  const nsRegress = join(dir, 'ns-regress.tsv');
  writeFileSync(
    nsRegress,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
      + '2026-12-30T01:00:00.123999Z\ts1\td1\tr1\te1\tdone\n'
      + '2026-12-30T01:00:00.123001Z\ts2\td2\tr2\te2\tdone\n',
  );
  const nsRegRes = auditDecisionLedger(nsRegress);
  assert.equal(nsRegRes.ok, false);
  assert.ok(nsRegRes.errors.some(e => e.includes('倒退')));

  const nsOk = join(dir, 'ns-ok.tsv');
  writeFileSync(
    nsOk,
    'timestamp\tstage\tdecision\trationale\tevidence\toutcome\n'
      + '2026-12-30T01:00:00.123001Z\ts1\td1\tr1\te1\tdone\n'
      + '2026-12-30T01:00:00.123999Z\ts2\td2\tr2\te2\tdone\n',
  );
  assert.equal(auditDecisionLedger(nsOk).ok, true);
});

test('runTrustMetrics · 48h 精确边界：48h00m 计入、48h01m 不计入、纯测试重叠不计入、Revert 计入', () => {
  const now = new Date('2026-12-30T00:00:00Z');
  const prs = [
    mkPrNode({ number: 401, title: 'feat(verify): base', mergedAt: '2026-12-20T00:00:00Z', headRefOid: SHA_1, files: [{ path: 'src/verify/x.ts', additions: 30, deletions: 0 }, { path: 'test/x.test.ts', additions: 20, deletions: 0 }], comments: [mkVerifierComment(SHA_1)] }),
    // 恰好 48h00m00s + Revert 标题 + 重叠生产文件 -> 计入
    mkPrNode({ number: 402, title: 'Revert "feat(verify): base"', mergedAt: '2026-12-22T00:00:00Z', headRefOid: SHA_2, files: [{ path: 'src/verify/x.ts', additions: 0, deletions: 30 }], comments: [mkVerifierComment(SHA_2)] }),
    // 仅重叠测试文件（无重叠生产文件）-> 不计入 48h 返工
    mkPrNode({ number: 403, title: 'fix(test): 修单测', mergedAt: '2026-12-21T00:00:00Z', headRefOid: SHA_3, files: [{ path: 'test/x.test.ts', additions: 5, deletions: 5 }], comments: [mkVerifierComment(SHA_3)] }),
    // 距 #402 超过 48h（48h01m）-> 不计入 48h 返工
    mkPrNode({ number: 404, title: 'fix(verify): 延迟修复', mergedAt: '2026-12-24T00:01:00Z', headRefOid: SHA_4, files: [{ path: 'src/verify/x.ts', additions: 10, deletions: 2 }], comments: [mkVerifierComment(SHA_4)] }),
  ];
  const res = runTrustMetrics(REPO_ROOT, { days: 14, repo: 'owner/repo', now: () => now, execGh: () => mkListResponse(prs) });
  assert.equal(res.ok, true);
  assert.equal(res.rework48hCount, 1);
  assert.deepEqual(res.rework48hPrs!.map(p => p.number), [402]);
});

test('runTrustMetrics · P1 回归：仅统计 mergedAt 之前有效且未被合后篡改的独立验收签章，事后补签或编辑不计入覆盖', () => {
  const now = new Date('2026-12-30T00:00:00Z');
  // 5 个 PR 全部在合入之后才补发 PASS（或合入后编辑评论），覆盖率必须为 0% 且 ready=false
  const postMergePrs = [
    mkPrNode({ number: 501, title: 'feat(verify): A', mergedAt: '2026-12-17T00:00:00Z', headRefOid: SHA_1, files: [{ path: 'src/verify/a.ts', additions: 20, deletions: 0 }], comments: [mkVerifierComment(SHA_1, 'PASS', 'codex', 1, { createdAt: '2026-12-17T00:00:01Z' })] }),
    mkPrNode({ number: 502, title: 'feat(verify): B', mergedAt: '2026-12-19T00:00:00Z', headRefOid: SHA_2, files: [{ path: 'src/verify/b.ts', additions: 20, deletions: 0 }], comments: [mkVerifierComment(SHA_2, 'PASS', 'codex', 2, { createdAt: '2026-12-20T12:00:00Z' })] }),
    mkPrNode({ number: 503, title: 'feat(verify): C', mergedAt: '2026-12-21T00:00:00Z', headRefOid: SHA_3, files: [{ path: 'src/verify/c.ts', additions: 20, deletions: 0 }], comments: [mkVerifierComment(SHA_3, 'PASS', 'codex', 3, { createdAt: '2026-12-20T23:00:00Z', lastEditedAt: '2026-12-21T00:05:00Z' })] }),
    mkPrNode({ number: 504, title: 'feat(verify): D', mergedAt: '2026-12-24T00:00:00Z', headRefOid: SHA_4, files: [{ path: 'src/verify/d.ts', additions: 20, deletions: 0 }], comments: [mkVerifierComment(SHA_4, 'PASS+NOTES', 'codex', 4, { createdAt: '2026-12-25T00:00:00Z' })] }),
    mkPrNode({ number: 505, title: 'feat(verify): E', mergedAt: '2026-12-28T00:00:00Z', headRefOid: SHA_5, files: [{ path: 'src/verify/e.ts', additions: 20, deletions: 0 }], comments: [mkVerifierComment(SHA_5, 'PASS', 'codex', 5, { createdAt: '2026-12-29T00:00:00Z' })] }),
  ];
  const postRes = runTrustMetrics(REPO_ROOT, { days: 14, repo: 'owner/repo', now: () => now, execGh: () => mkListResponse(postMergePrs) });
  assert.equal(postRes.ok, true);
  assert.equal(postRes.verifierCoveredCount, 0);
  assert.equal(postRes.verifierCoverageRate, 0);
  assert.equal(postRes.tier1AutoMergeReadiness!.ready, false);
  assert.ok(postRes.verifierUncoveredPrs!.every(p => p.reason.includes('合入后')));

  // 合入前签章 PASS 且合入后未篡改 -> 正常计入覆盖；合入前先 FAIL 后在合入前 PASS -> 计入覆盖
  const preMergePrs = [
    mkPrNode({
      number: 511,
      title: 'feat(verify): pre-merge ok',
      mergedAt: '2026-12-28T10:00:00Z',
      headRefOid: SHA_1,
      files: [{ path: 'src/verify/a.ts', additions: 10, deletions: 0 }],
      comments: [
        mkVerifierComment(SHA_1, 'FAIL', 'codex', 1, { createdAt: '2026-12-28T08:00:00Z' }),
        mkVerifierComment(SHA_1, 'PASS', 'codex', 2, { createdAt: '2026-12-28T09:59:00Z' }),
      ],
    }),
  ];
  const preRes = runTrustMetrics(REPO_ROOT, { days: 14, repo: 'owner/repo', now: () => now, execGh: () => mkListResponse(preMergePrs) });
  assert.equal(preRes.ok, true);
  assert.equal(preRes.verifierCoveredCount, 1);
  assert.equal(preRes.verifierCoverageRate, 1);
});

test('runTrustMetrics · P1-3 回归：合后 51 秒发布的未解决审查线程（如 PR #115）不计入合前漏合，并诚实披露当前存量', () => {
  const now = new Date('2026-12-30T00:00:00Z');
  const prs = [
    // PR #115 场景：合入于 17:33:22Z，两条未解决线程均发布于合后 51 秒（17:34:13Z）
    mkPrNode({
      number: 115,
      title: 'feat(web): post-merge thread case',
      mergedAt: '2026-12-24T17:33:22Z',
      headRefOid: SHA_1,
      files: [{ path: 'src/verify/a.ts', additions: 30, deletions: 0 }],
      threads: [
        { isResolved: false, createdAt: '2026-12-24T17:34:13Z' },
        { isResolved: false, createdAt: '2026-12-24T17:34:13Z' },
      ],
      comments: [mkVerifierComment(SHA_1, 'PASS', 'codex', 1, { createdAt: '2026-12-24T17:30:00Z' })],
    }),
    // 另一 PR：1 条合前未解决线程 -> 必须计入合前漏合
    mkPrNode({
      number: 116,
      title: 'feat(verify): pre-merge leak',
      mergedAt: '2026-12-25T10:00:00Z',
      headRefOid: SHA_2,
      files: [{ path: 'src/verify/b.ts', additions: 20, deletions: 0 }],
      threads: [{ isResolved: false, createdAt: '2026-12-25T09:50:00Z' }],
      comments: [mkVerifierComment(SHA_2, 'PASS', 'codex', 2, { createdAt: '2026-12-25T09:55:00Z' })],
    }),
  ];
  const res = runTrustMetrics(REPO_ROOT, { days: 14, repo: 'owner/repo', now: () => now, execGh: () => mkListResponse(prs) });
  assert.equal(res.ok, true);
  assert.ok(res.unresolvedThreadLeaks);
  assert.equal(res.unresolvedThreadLeaks.preMergeLeakPrCount, 1);
  assert.equal(res.unresolvedThreadLeaks.preMergeUnresolvedThreads, 1);
  assert.equal(res.unresolvedThreadLeaks.leakedPrCount, 1);
  assert.equal(res.unresolvedThreadLeaks.totalUnresolvedThreads, 1);
  assert.equal(res.unresolvedThreadLeaks.currentUnresolvedPrCount, 2);
  assert.equal(res.unresolvedThreadLeaks.currentUnresolvedThreads, 3);
  assert.equal(res.unresolvedThreadLeaks.postMergeUnresolvedThreads, 2);
  assert.deepEqual(res.unresolvedThreadLeaks.leakedPrs.map(p => p.number), [116]);

  // 缺失首条评论 createdAt 的未解决线程必须 fail-closed
  const missingThreadTs = runTrustMetrics(REPO_ROOT, {
    days: 14,
    repo: 'owner/repo',
    now: () => now,
    execGh: () => mkListResponse([
      mkPrNode({
        number: 117,
        title: 'feat(verify): missing thread ts',
        mergedAt: '2026-12-26T10:00:00Z',
        headRefOid: SHA_3,
        threads: [{ isResolved: false, comments: { nodes: [] } }],
      }),
    ]),
  });
  assert.equal(missingThreadTs.ok, false);
  assert.equal(missingThreadTs.unresolvedThreadLeaks, null);
});

test('pa verify trust-metrics · CLI 级临时 gh 替身回归：两段式 Authorization 与 Cookie 经 stderr 报错时 0 字节上游原文回显且 13 字段全为 null', t => {
  const dir = tempDir(t, 'pa-gh-shim-');
  const ghShim = join(dir, 'gh');
  const v = 'c7a1e9b4032f8d65a9c1e3b7054f2d81';
  const b = 'c3ludGg6' + v;
  const probe = 'SHIM_PROBE_ZERO_ECHO_7319';
  const payloads = [
    `Authorization: token ${v} ${probe}`,
    `Authorization: Basic ${b} ${probe}`,
    `Proxy-Authorization: Basic ${b} ${probe}`,
    `Cookie: session=${v} ${probe}`,
  ];
  for (const line of payloads) {
    writeFileSync(ghShim, `#!/bin/sh\necho '${line}' >&2\nexit 1\n`);
    chmodSync(ghShim, 0o755);
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` };
    for (const fmt of ['', '--markdown', '--json']) {
      const args = fmt ? ['verify', 'trust-metrics', '--days', '30', fmt] : ['verify', 'trust-metrics', '--days', '30'];
      const out = spawnSync(BIN_PA, args, { cwd: REPO_ROOT, encoding: 'utf8', env });
      assert.equal(out.status, 1, `expected exit 1 for ${line} (${fmt || 'text'})`);
      const combined = out.stdout + '\n' + out.stderr;
      assert.equal(combined.includes(v), false, `echoed v for ${line}`);
      assert.equal(combined.includes(b), false, `echoed b for ${line}`);
      assert.equal(combined.includes(probe), false, `echoed probe for ${line}`);
      assert.match(combined, /gh_command_failed|gh_auth_required/);
      if (fmt === '--json') {
        const j = JSON.parse(out.stdout);
        assert.equal(j.ok, false);
        for (const k of ['mergedPrCount', 'rework48hRate', 'rework48hCount', 'rework48hPrs', 'fixOrCleanupCount', 'fixOrCleanupRate', 'unresolvedThreadLeaks', 'prSizeStats', 'verifierCoverageRate', 'verifierCoveredCount', 'verifierUncoveredPrs', 'tierDistribution', 'tier1AutoMergeReadiness']) {
          assert.equal(j[k], null, `expected ${k} to be null`);
        }
      }
    }
  }
});
