import { execFileSync, spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectSmokePlan, runSmoke } from '../src/verify/smoke.ts';
import { checkPrReportGate, checkRemotePrGate } from '../src/verify/guards.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { renderRegressionHtml, verifyHtmlFile, type VisualReportPayload, type VisualStage } from '../src/verify/visual-e2e.ts';
import { findChrome } from '../src/computer/chrome.ts';

const project = process.cwd()
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-contract-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  return dir
}

// 将子进程的唯一入口换成参数记录器。真实 runSmoke 仍须完成计划、配置检查、spawn 和退出码处理。
async function smoke(t: TestContext, {dryRun=false, exit=0, reuse=false, configPath=""}={}) {
  const root = temp(t)
  const rel = 'benchmarks/mobile/redmi-40'
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, rel), {recursive:true})
  for (const f of ['cases.jsonl', 'suite.json']) cpSync(join(project, rel, f),join(root, rel, f))
  writeFileSync(join(root, 'src/main.ts'), [
    "import {writeFileSync} from 'node:fs'",
    "writeFileSync('argv.json',JSON.stringify(process.argv.slice(2)))",
    "process.exitCode = " + exit,
  ].join('\n'))
  const key = 'PA_CONTRACT_TEST_DUMMY_' + process.pid
  process.env[key] = 'unused'
  t.after(() => {delete process.env[key]})
  const config = {...DEFAULT_CONFIG, mobile: {...DEFAULT_CONFIG.mobile,enabled:true, device:'offline-recorder', apiKeyEnv:key}}
  if (reuse) mkdirSync(join(root, 'data/bench/offline'), {recursive:true})
  const result = await runSmoke(root, config, {dryRun, name:'offline', model:'offline-model', configPath})
  const file = join(root,'argv.json')
  return {result, argv: existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : null}
}
test('smoke · dry-run 不启动子进程',async t => {
  const {result,argv} = await smoke(t,{dryRun:true})
  assert.equal(result.ok,true)
  assert.equal(argv,null)
})
test('smoke · 实际子进程必须收到 bench run 和所选参数',async t => {
  const {argv} = await smoke(t)
  assert.deepEqual(argv,['bench','run','--cases','OL-01,RM-02,AD-08,MF-08','--name','offline','--model','offline-model'])
})
test('smoke · 空跑返回 0 仍必须失败',async t => {
  const {result}=await smoke(t)
  assert.equal(result.ok,false)
})
test('smoke · 子进程失败不能报成功',async t => {
  const {result} = await smoke(t,{exit:7})
  assert.equal(result.ok,false)
  assert.equal(result.exitCode,7)
})

// 使用现有报告生成器作为写入方。仅验证结构，1x1 PNG 不代表产品实测截图。
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const reportPath = 'docs/pr-reports/pr-123-test.html'
const date = '2026-12-18T00:00:00.000Z'
const shots = (phase:'before'|'after') => ['process','result','trace'].map(stage => ({
  id:phase+'-'+stage,scenario:'test',phase,stage:stage as VisualStage,title:stage,caption:'synthetic',
  url:'http://127.0.0.1:1234/tasks',capturedAt:date,dataUri:pixel
}))
function report(t: TestContext, adjust: (p:VisualReportPayload)=>void = () => {}) {
  const dir = temp(t)
  const file = join(dir, reportPath)
  mkdirSync(dirname(file),{recursive:true})
  const data:VisualReportPayload = {
    title:'离线测试',subtitle:'合成数据',generatedAt:date,boundaryNotes:['仅验证结构'],
    beforeCommit:'1234567',afterCommit:'89abcde',
    assertions:[{id:'a1',name:'结束状态',passed:true}],
    scenarios:[{id:'test',code:'T',title:'离线测试',subtitle:'合成数据',
      beforePoints:[],afterPoints:[],beforeShots:shots('before'),afterShots:shots('after')}],
  }
  adjust(data)
  renderRegressionHtml(data,file)
  return {dir,file}
}
function gate(dir:string) {
  return checkPrReportGate(dir, {changedFiles:['src/main.ts',reportPath]})
}
test('pr-gate · 完整的双侧结构应通过', t => {
  const r = gate(report(t).dir)
  assert.equal(r.ok,true,r.details.join(' '))
})
test('pr-gate · 代码变更完全没有报告时应拒绝', t => {
  assert.equal(checkPrReportGate(temp(t),{changedFiles:['src/main.ts']}).ok,false)
})
const payloadTag = /(<script[^>]*id=["']payload["'][^>]*>)([\s\S]*?)(<\/script>)/i
const changes: [string, null | ((p:any)=>void)][] = [
  ['有图片但缺少 #payload', null],
  ['缺少 assertions', p => {delete p.assertions}],
  ['assertions 是对象', p => {p.assertions={}}],
  ['assertions 为空数组', p => {p.assertions=[]}],
  ['重复断言', p => {p.assertions.push(p.assertions[0])}],
  ['错配场景', p => {p.scenarios[0].beforeShots[0].scenario='wrong'}],
  ['PNG 正文损坏', p => {p.scenarios[0].beforeShots[0].dataUri=pixel.replace('42mNk','42mNq')}],
  ['缺帧头的 JPEG', p => {p.scenarios[0].afterShots[1].dataUri='data:image/jpeg;base64,'+
    Buffer.from('ffd8ffda'+'00'.repeat(40)+'ffd9','hex').toString('base64')}],
  ['破损图片', p => {p.scenarios[0].beforeShots[0].dataUri='data:image/png;base64,AAA='}],
  ['存在显式失败', p => {p.assertions[0].passed=false}],
]
for (const [name, change] of changes) {
  test('pr-gate · 应拒绝' + name, t => {
    const {dir,file}=report(t)
    const source=readFileSync(file,'utf8')
    assert.match(source,payloadTag)
    const edited=source.replace(payloadTag,(_,before,body,after)=>{
      if(!change) return '<img src="'+pixel+'">'
      const p=JSON.parse(body)
      change(p)
      return before+JSON.stringify(p)+after
    })
    assert.notEqual(edited,source)
    writeFileSync(file,edited)
    const r=gate(dir)
    assert.equal(r.ok,false,'错误放行 · '+name)
  })
}
test('pr-gate · 前后对比必须包含 before 侧证据', t => {
  const {dir}=report(t,p=>{p.scenarios[0].beforeShots=[]})
  assert.equal(gate(dir).ok,false)
})
test('pr-gate · 工作台场景缺少 after 轨迹图应拒绝', t => {
  const {dir}=report(t,p=>{p.scenarios[0].afterShots=p.scenarios[0].afterShots.filter(s=>s.stage!=='trace')})
  assert.equal(gate(dir).ok,false)
})
if (findChrome()) {
  test('html-check · 完整合成页可打开并查看图片', async t => {
    const {file}=report(t)
    const r=await verifyHtmlFile(file)
    assert.equal(r.ok,true,JSON.stringify(r))
    assert.equal(r.totalImgs,6)
    assert.equal(r.assertionsTotal,1)
  })
  test('html-check · 仅有场景容器、无图无断言的页面应拒绝', async t => {
    const file=join(temp(t),'empty.html')
    writeFileSync(file,'<!doctype html><meta charset="utf-8"><section class="scenario"></section>')
    const r=await verifyHtmlFile(file)
    assert.equal(r.ok,false,JSON.stringify({ok:r.ok,images:r.totalImgs,assertions:r.assertionsTotal}))
  })
}

test('smoke · 已有的同名运行在启动前拒绝', async t => {
  const { result, argv } = await smoke(t, { reuse: true })
  assert.equal(result.ok, false)
  assert.equal(argv, null)
})
test('smoke · 显式配置随实际命令传递', async t => {
  const { argv } = await smoke(t, { configPath: 'test-config.json' })
  assert.deepEqual(argv.slice(-2), ['--config', 'test-config.json'])
})
test('CLI · 未知命令不能启动服务，缺失的筛选参数不能变成全量运行', () => {
  for (const args of [['run'], ['verify','smoke','--dry-run','--cases'], ['verify','smoke','--dryrun']]) {
    const r = spawnSync(process.execPath, ['--no-warnings', 'src/main.ts', ...args], { encoding: 'utf8', timeout: 8000 })
    assert.equal(r.status, args.length === 1 ? 2 : 1, r.stderr)
    assert.match(r.stderr, /未知命令|无效/)
  }
})

test('pr-gate · 合并基线约束必测断言，拒绝旧快照与删断言', t => {
  const {dir, file} = report(t)
  const git = (...args: string[]) => execFileSync('git',args,{cwd:dir,encoding:'utf8'}).trim()
  git('init','-q')
  git('config','user.name','fixture')
  git('config','user.email','test@example.invalid')
  git('config','commit.gpgsign','false')
  const policy = join(dir,'docs/verification-contracts.json')
  const contract = [{paths:['src/main.ts'],scenario:'test',assertions:['a1']}]
  writeFileSync(policy, JSON.stringify(contract))
  git('add','docs/verification-contracts.json')
  git('commit','-qm','base')
  const baseRef = git('rev-parse','HEAD')
  mkdirSync(join(dir,'src'))
  writeFileSync(join(dir,'src/main.ts'),'// tested')
  git('add','src')
  git('commit','-qm','candidate')
  const after = git('rev-parse','HEAD')
  const source = readFileSync(file,'utf8').replaceAll('1234567',baseRef).replaceAll('89abcde',after)
  writeFileSync(file,source)
  git('add','docs')
  git('commit','-qm','report')
  const check = () => checkPrReportGate(dir,{baseRef})
  assert.equal(check().ok,true,check().details.join(' '))
  writeFileSync(join(dir,'src/main.ts'),'// changed later')
  git('commit','-qam','stale')
  assert.match(check().details.join(' '),/代码已有变更/)
  writeFileSync(policy, JSON.stringify([{...contract[0], assertions:['a2']}]))
  git('commit','-qam','weaken policy')
  writeFileSync(file,source.replaceAll(after,git('rev-parse','HEAD')).replace('"id":"a1"', '"id":"a2"'))
  git('commit','-qam','adjust assertions')
  assert.match(check().details.join(' '),/缺少规定断言 a1/)
  writeFileSync(file,source)
  assert.equal(check().ok,false,'未提交的本地报告不能覆盖提交中的失败')
})
test('pr-gate · 仅有 JSON 或注释中的载荷不能作为页面', t => {
  const {dir,file}=report(t)
  const tag=readFileSync(file,'utf8').match(payloadTag)![0]
  for(const content of [tag, '<!--'+tag+'-->']) {
    writeFileSync(file,content)
    assert.equal(gate(dir).ok,false)
  }
})
test('pr-gate · 归档不能把渲染代码改成不可执行的数据块', t => {
  const {dir,file}=report(t);
  const source=readFileSync(file,'utf8');
  writeFileSync(file,source.replace('<script>', '<script type="application/json">'));
  assert.equal(gate(dir).ok,false);
});
test('smoke · 明确传空题单不能展开为全部题目', () => {
  const plan = inspectSmokePlan(project, DEFAULT_CONFIG, { dryRun:true, cases:[] });
  assert.equal(plan.ok, false);
  assert.equal(plan.cases.length, 0);
});

test('smoke · 真实 CLI 和 runMobile 跑同一题，子进程均成功时仍应区分正确与错误报价', t => {
  const root = temp(t);
  for (const path of ['src', 'package.json', 'benchmarks/mobile/redmi-40']) {
    cpSync(join(project, path), join(root, path), { recursive: true });
  }
  const executable = join(root, 'offline.cjs');
  cpSync(join(project, 'test/fixtures/smoke-device.cjs'), executable);
  chmodSync(executable, 0o700);
  writeFileSync(join(root, 'offline.json'), JSON.stringify({
    envFiles: [], channel: 'console', weixin: { enabled: false },
    mobile: { enabled: true, device: 'http://127.0.0.1:1', model: 'offline', apiKeyEnv: 'OFFLINE_KEY', python: executable },
  }));
  for (const [name, quote, ok] of [['correct', '12.90元', true], ['wrong', '12.91元', false]] as const) {
    const child = spawnSync(process.execPath, ['--no-warnings', 'src/main.ts', 'verify', 'smoke', '--json',
      '--config', 'offline.json', '--cases', 'MF-08', '--name', name], {
      cwd: root, encoding: 'utf8', timeout: 15_000,
      env: { HOME: root, PATH: dirname(process.execPath) + ':/usr/bin:/bin', OFFLINE_KEY: 'unused', OFFLINE_QUOTE: quote },
    });
    assert.equal(child.status, ok ? 0 : 1, child.stderr);
    const data = JSON.parse(child.stdout);
    assert.equal(data.exitCode, 0, child.stderr);
    assert.equal(data.ok, ok);
    assert.equal(data.verification.executed, true);
    assert.equal(data.verification.attempts, 1);
    assert.equal(data.verification.results[0].verdict, ok ? 'passed' : 'failed');
    assert.equal(data.verification.delivery, 'unassessed');
  }
});

test('pr-gate --pr · 远端审查线程与 CI verify 门禁（有未解决线程 / 0 未解决线程 / gh 失败）', t => {
  const testSha = '1111111111111111111111111111111111111111';
  const validBody = [
    '- [x] 红线 3：已验 — 零泄漏。',
    '1. 碰了哪些真外部依赖：0',
    '2. 哪些关键外部环节仍用了假数据 / Mock：GraphQL 桩。',
    '3. 因为这些 Mock，上线真用最可能在哪 1～2 处踩坑：分页边界。',
  ].join('\n');
  const graphqlPayload = (threads: Array<{ isResolved: boolean }>, checks: Array<Record<string, unknown>>) => JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 129,
          title: 'feat(verify): gate test',
          body: validBody,
          author: { login: 'pr-author' },
          headRefOid: testSha,
          labels: { nodes: [] },
          reviewThreads: { totalCount: threads.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads },
          comments: {
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ url: 'https://github.com/owner/repo/pull/129#issuecomment-1', author: { login: 'verifier' }, authorAssociation: 'OWNER', body: `<!-- pa-non-author-verifier:v1 sha=${testSha} agent=codex -->\nVerdict: PASS` }],
          },
          commits: {
            nodes: [{
              commit: {
                oid: testSha,
                statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: checks } },
              },
            }],
          },
        },
      },
    },
  });

  // 1. 存在未解决审查线程 -> 严格拒绝
  const unresolved = checkRemotePrGate(project, {
    pr: 129,
    repo: 'owner/repo',
    execGh: () => graphqlPayload(
      [{ isResolved: true }, { isResolved: false }, { isResolved: false }],
      [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    ),
  });
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.unresolvedReviewThreads, 2);
  assert.match(unresolved.details.join(' '), /2 条未解决审查评论线程/);

  // 2. 0 未解决线程且最新提交 CI verify 通过 -> 放行
  const clean = checkRemotePrGate(project, {
    pr: 129,
    repo: 'owner/repo',
    execGh: () => graphqlPayload(
      [{ isResolved: true }],
      [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    ),
  });
  assert.equal(clean.ok, true, clean.details.join(' '));
  assert.equal(clean.unresolvedReviewThreads, 0);
  assert.equal(clean.verifyPassed, true);

  // 3. 0 未解决线程但最新提交 CI verify 未通过或缺失 -> 严格拒绝
  const failedCi = checkRemotePrGate(project, {
    pr: 129,
    repo: 'owner/repo',
    execGh: () => graphqlPayload(
      [],
      [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE' }],
    ),
  });
  assert.equal(failedCi.ok, false);
  assert.equal(failedCi.verifyPassed, false);
  assert.match(failedCi.details.join(' '), /CI verify 未通过/);

  const missingCi = checkRemotePrGate(project, {
    pr: 129,
    repo: 'owner/repo',
    execGh: () => graphqlPayload([], []),
  });
  assert.equal(missingCi.ok, false);
  assert.match(missingCi.details.join(' '), /未找到 CI verify 检查/);

  // 4. gh 不可用或请求失败 -> 严格 fail-closed 报错并给出明确中文原因
  const ghMissing = checkRemotePrGate(project, {
    pr: 129,
    repo: 'owner/repo',
    execGh: () => {
      const err = new Error('spawnSync gh ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(ghMissing.ok, false);
  assert.match(ghMissing.details.join(' '), /未找到 gh CLI/);

  const ghFailed = checkRemotePrGate(project, {
    pr: 129,
    repo: 'owner/repo',
    execGh: () => { throw new Error('HTTP 401: Bad credentials'); },
  });
  assert.equal(ghFailed.ok, false);
  assert.match(ghFailed.details.join(' '), /调用 gh api graphql.*失败/);

  // 5. CLI 入口 `pa verify pr-gate --pr 129 --json`：无 gh 时严格退出非 0
  const emptyBin = temp(t);
  const cliNoGh = spawnSync(process.execPath, ['--no-warnings', 'src/main.ts', 'verify', 'pr-gate', '--pr', '129', '--repo', 'owner/repo', '--json'], {
    cwd: project,
    encoding: 'utf8',
    timeout: 10_000,
    env: { HOME: emptyBin, PATH: `${emptyBin}:/usr/bin:/bin` },
  });
  // 若 /usr/bin 下无 gh，则 remote 必为未找到 gh；无论是否安装 gh，在无鉴权空 HOME 下必 fail-closed
  assert.equal(cliNoGh.status, 1, cliNoGh.stdout + cliNoGh.stderr);
  const parsedCli = JSON.parse(cliNoGh.stdout);
  assert.equal(parsedCli.ok, false);
  assert.equal(parsedCli.remote.ok, false);
});

test('pr-gate --pr · P1-5 分页换 SHA / 缺字段 / checks 分页 / 本地与远端 HEAD 绑定 / --pr= 语法', t => {
  const validBody = [
    '- [x] 红线 3：已验 — 零泄漏。',
    '1. 碰了哪些真外部依赖：0',
    '2. 哪些关键外部环节仍用了假数据 / Mock：GraphQL 桩。',
    '3. 因为这些 Mock，上线真用最可能在哪 1～2 处踩坑：分页边界。',
  ].join('\n');
  const mkPage = (opts: {
    headRefOid?: string | null;
    commitOid?: string | null;
    reviewThreads?: Record<string, unknown> | null;
    contexts?: Record<string, unknown> | null;
  }) => {
    const rt = opts.reviewThreads && !('totalCount' in opts.reviewThreads) && Array.isArray(opts.reviewThreads.nodes)
      ? { totalCount: opts.reviewThreads.nodes.length, ...opts.reviewThreads }
      : opts.reviewThreads;
    const shaForComment = typeof opts.headRefOid === 'string' && /^[0-9a-f]{40}$/i.test(opts.headRefOid)
      ? opts.headRefOid
      : 'cccccccccccccccccccccccccccccccccccccccc';
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            number: 131,
            title: 'feat(verify): gate pagination test',
            body: validBody,
            author: { login: 'pr-author' },
            labels: { nodes: [] },
            ...(opts.headRefOid !== undefined ? { headRefOid: opts.headRefOid } : {}),
            ...(rt !== undefined ? { reviewThreads: rt } : {}),
            comments: {
              totalCount: 1,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ url: 'https://github.com/owner/repo/pull/131#issuecomment-1', author: { login: 'verifier' }, authorAssociation: 'OWNER', body: `<!-- pa-non-author-verifier:v1 sha=${shaForComment} agent=codex -->\nVerdict: PASS` }],
            },
            commits: {
              nodes: [{
                commit: {
                  ...(opts.commitOid !== undefined ? { oid: opts.commitOid } : {}),
                  statusCheckRollup: opts.contexts === null ? null : { contexts: opts.contexts },
                },
              }],
            },
          },
        },
      },
    });
  };

  // 1. 多页翻页途中 PR 换新 commit B（且 verify 失败）-> 绝不能沿用第 1 页 commit A 的绿灯
  let calls = 0;
  const shaDrift = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => {
      calls++;
      if (calls === 1) {
        return mkPage({
          headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          commitOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          reviewThreads: { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [{ isResolved: true }] },
          contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      return mkPage({
        headRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        commitOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        reviewThreads: { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }] },
        contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE' }] },
      });
    },
  });
  assert.equal(shaDrift.ok, false, '翻页途中换 SHA 绝不能沿用旧绿灯');
  assert.match(shaDrift.details.join(' '), /新提交|SHA|不一致/);

  // 2. 单独省略 reviewThreads / headRefOid / commit.oid / statusCheckRollup -> 一律 fail-closed
  const fullThreads = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  const fullContexts = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] };
  const sha = 'cccccccccccccccccccccccccccccccccccccccc';
  for (const [label, payload] of [
    ['missing reviewThreads', mkPage({ headRefOid: sha, commitOid: sha, contexts: fullContexts })],
    ['missing headRefOid', mkPage({ commitOid: sha, reviewThreads: fullThreads, contexts: fullContexts })],
    ['missing commit.oid', mkPage({ headRefOid: sha, reviewThreads: fullThreads, contexts: fullContexts })],
    ['null statusCheckRollup', mkPage({ headRefOid: sha, commitOid: sha, reviewThreads: fullThreads, contexts: null })],
  ] as const) {
    const res = checkRemotePrGate(project, { pr: 131, repo: 'owner/repo', execGh: () => payload });
    assert.equal(res.ok, false, `${label} 必须 fail-closed 拒绝放行`);
  }

  // 3. statusCheckRollup.contexts 有下一页且第二页有失败 verify -> 必须翻全页并拦截
  let checkPages = 0;
  const multiCheckPages = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: (args) => {
      checkPages++;
      const hasChecksCursor = args.some(a => a.startsWith('checksAfter='));
      if (!hasChecksCursor) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: fullThreads,
          contexts: { pageInfo: { hasNextPage: true, endCursor: 'chk1' }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      return mkPage({
        headRefOid: sha,
        commitOid: sha,
        reviewThreads: fullThreads,
        contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE' }] },
      });
    },
  });
  assert.equal(multiCheckPages.ok, false, '第二页 verify 失败时绝不能仅凭第一页放行');
  assert.ok(checkPages >= 2, '应翻完 statusCheckRollup 全部分页');

  // 4. CLI：--pr=131 / --pr= 绝不静默跳过；本地 --head 与远端 PR HEAD 不一致时必须拒绝，--remote-only 才跳过本地绑定
  const fakeBin = temp(t);
  const fakeGh = join(fakeBin, 'gh');
  const remoteSha = 'dddddddddddddddddddddddddddddddddddddddd';
  writeFileSync(fakeGh, `#!${process.execPath}
process.stdout.write(${JSON.stringify(mkPage({ headRefOid: remoteSha, commitOid: remoteSha, reviewThreads: fullThreads, contexts: fullContexts }))});
`);
  chmodSync(fakeGh, 0o700);
  const envWithFakeGh = { HOME: fakeBin, PATH: `${fakeBin}:${dirname(process.execPath)}:/usr/bin:/bin` };

  const eqEmpty = spawnSync(process.execPath, ['--no-warnings', 'src/main.ts', 'verify', 'pr-gate', '--pr=', '--json'], {
    cwd: project, encoding: 'utf8', timeout: 10_000, env: envWithFakeGh,
  });
  assert.equal(eqEmpty.status, 1, '--pr= 空值绝不能静默跳过');
  assert.equal(JSON.parse(eqEmpty.stdout).ok, false);

  const mismatchedHead = spawnSync(process.execPath, ['--no-warnings', 'src/main.ts', 'verify', 'pr-gate', '--base', 'origin/main', '--head', 'origin/main', '--pr=131', '--repo', 'owner/repo', '--json'], {
    cwd: project, encoding: 'utf8', timeout: 10_000, env: envWithFakeGh,
  });
  assert.equal(mismatchedHead.status, 1, '本地 --head 与远端 PR HEAD 不一致必须拒绝');
  assert.match(JSON.parse(mismatchedHead.stdout).details.join(' '), /不一致/);

  const remoteOnly = spawnSync(process.execPath, ['--no-warnings', 'src/main.ts', 'verify', 'pr-gate', '--pr=131', '--repo', 'owner/repo', '--remote-only', '--json'], {
    cwd: project, encoding: 'utf8', timeout: 10_000, env: envWithFakeGh,
  });
  assert.equal(remoteOnly.status, 0, remoteOnly.stdout + remoteOnly.stderr);
  assert.equal(JSON.parse(remoteOnly.stdout).ok, true);

  // 5. 同 SHA 交叉状态冲突：翻 reviewThreads 第 2 页时 verify 变失败 / 翻 checks 第 2 页时出现未解决线程 -> 均必须 fail-closed
  let crossCalls1 = 0;
  const crossVerifyFail = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => {
      crossCalls1++;
      if (crossCalls1 === 1) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 't1' }, nodes: [{ isResolved: true }] },
          contexts: fullContexts,
        });
      }
      return mkPage({
        headRefOid: sha,
        commitOid: sha,
        reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }] },
        contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE' }] },
      });
    },
  });
  assert.equal(crossVerifyFail.ok, false, '翻 reviewThreads 第 2 页时同 SHA 出现 verify 失败绝不能假绿');

  let crossCalls2 = 0;
  const crossNewThread = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => {
      crossCalls2++;
      if (crossCalls2 === 1) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: fullThreads,
          contexts: { pageInfo: { hasNextPage: true, endCursor: 'chk1' }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      return mkPage({
        headRefOid: sha,
        commitOid: sha,
        reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: false }] },
        contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
      });
    },
  });
  assert.equal(crossNewThread.ok, false, '翻 checks 第 2 页时同 SHA 出现新未解决线程绝不能假绿');

  // 6. --remote-only 漏传 --pr 时必须报错退出 1，绝不能静默退化为本地检查退出 0
  const remoteOnlyNoPr = spawnSync(process.execPath, ['--no-warnings', 'src/main.ts', 'verify', 'pr-gate', '--remote-only', '--json'], {
    cwd: project, encoding: 'utf8', timeout: 10_000, env: envWithFakeGh,
  });
  assert.equal(remoteOnlyNoPr.status, 1, '--remote-only 缺 --pr 必须 fail-closed 退出 1');
  assert.equal(JSON.parse(remoteOnlyNoPr.stdout).ok, false);

  // 7. R3-3：同 SHA 翻页期间交叉快照 hasNextPage 从 false 变为 true（100->101 项）必须 fail-closed 拒绝放行
  let drift101Checks = 0;
  const checksOverflow = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => {
      drift101Checks++;
      if (drift101Checks === 1) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 't1' }, nodes: [{ isResolved: true }] },
          contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      return mkPage({
        headRefOid: sha,
        commitOid: sha,
        reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }] },
        contexts: { pageInfo: { hasNextPage: true, endCursor: 'chk101' }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
      });
    },
  });
  assert.equal(checksOverflow.ok, false, '翻 reviewThreads 页时 checks hasNextPage 变为 true 必须 fail-closed');

  let drift101Threads = 0;
  const threadsOverflow = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => {
      drift101Threads++;
      if (drift101Threads === 1) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }] },
          contexts: { pageInfo: { hasNextPage: true, endCursor: 'chk1' }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      return mkPage({
        headRefOid: sha,
        commitOid: sha,
        reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 't101' }, nodes: [{ isResolved: true }] },
        contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
      });
    },
  });
  assert.equal(threadsOverflow.ok, false, '翻 checks 页时 reviewThreads hasNextPage 变为 true 必须 fail-closed');

  // 8. R4-4：翻页期间 reviewThreads.totalCount 发生变化，或完整 checks 快照中 verify 意外消失 -> 均必须 fail-closed
  let driftTotalCalls = 0;
  const totalCountDrift = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => {
      driftTotalCalls++;
      if (driftTotalCalls === 1) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: { totalCount: 101, pageInfo: { hasNextPage: true, endCursor: 't1' }, nodes: [{ isResolved: true }] },
          contexts: { pageInfo: { hasNextPage: true, endCursor: 'chk1' }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      if (driftTotalCalls === 2) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: { totalCount: 101, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }] },
          contexts: { pageInfo: { hasNextPage: true, endCursor: 'chk1' }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      return mkPage({
        headRefOid: sha,
        commitOid: sha,
        reviewThreads: { totalCount: 102, pageInfo: { hasNextPage: true, endCursor: 't1' }, nodes: [{ isResolved: true }] },
        contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
      });
    },
  });
  assert.equal(totalCountDrift.ok, false, '翻页期间 reviewThreads.totalCount 变化必须 fail-closed');

  let verifyGoneCalls = 0;
  const verifyDisappeared = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => {
      verifyGoneCalls++;
      if (verifyGoneCalls === 1) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: { totalCount: 101, pageInfo: { hasNextPage: true, endCursor: 't1' }, nodes: [{ isResolved: true }] },
          contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      return mkPage({
        headRefOid: sha,
        commitOid: sha,
        reviewThreads: { totalCount: 101, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }] },
        contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
      });
    },
  });
  assert.equal(verifyDisappeared.ok, false, '完整 checks 快照中 verify 意外消失必须 fail-closed');

  // 9. R5-4：totalCount 与累计拉取条数不一致（或非法负数）以及翻页时首页 checks 指纹漂移 -> 均必须 fail-closed
  const countMismatch = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => mkPage({
      headRefOid: sha,
      commitOid: sha,
      reviewThreads: { totalCount: 5, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }] },
      contexts: fullContexts,
    }),
  });
  assert.equal(countMismatch.ok, false, 'totalCount=5 但仅拉取 1 条且无下一页必须 fail-closed');

  const invalidTotalCount = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => mkPage({
      headRefOid: sha,
      commitOid: sha,
      reviewThreads: { totalCount: -1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      contexts: fullContexts,
    }),
  });
  assert.equal(invalidTotalCount.ok, false, '非法负 totalCount 必须 fail-closed');

  let fpDriftCalls = 0;
  const fpDrift = checkRemotePrGate(project, {
    pr: 131,
    repo: 'owner/repo',
    execGh: () => {
      fpDriftCalls++;
      if (fpDriftCalls === 1) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 't1' }, nodes: [{ isResolved: true }] },
          contexts: { pageInfo: { hasNextPage: true, endCursor: 'chk1' }, nodes: [{ __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      if (fpDriftCalls === 2) {
        return mkPage({
          headRefOid: sha,
          commitOid: sha,
          reviewThreads: { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }] },
          contexts: { pageInfo: { hasNextPage: true, endCursor: 'chk1' }, nodes: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
        });
      }
      return mkPage({
        headRefOid: sha,
        commitOid: sha,
        reviewThreads: { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 't1' }, nodes: [{ isResolved: true }] },
        contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: 'CheckRun', name: 'lint2', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
      });
    },
  });
  assert.equal(fpDrift.ok, false, '翻 reviewThreads 页时首页 checks verify 指纹变化必须 fail-closed');
});
