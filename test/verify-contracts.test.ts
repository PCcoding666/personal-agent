import { execFileSync, spawnSync } from 'node:child_process';
import { crc32 } from 'node:zlib';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectSmokePlan, runSmoke } from '../src/verify/smoke.ts';
import { checkPrReportGate } from '../src/verify/guards.ts';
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
  runId:phase+'-run',commit:phase==='before'?'1234567':'89abcde',
  url:'http://127.0.0.1:1234/tasks',capturedAt:date,dataUri:pixel
}))
function report(t: TestContext, adjust: (p:VisualReportPayload)=>void = () => {}) {
  const dir = temp(t)
  const file = join(dir, reportPath)
  mkdirSync(dirname(file),{recursive:true})
  const data:VisualReportPayload = {
    title:'离线测试',subtitle:'合成数据',generatedAt:date,boundaryNotes:['仅验证结构'],
    beforeCommit:'1234567',afterCommit:'89abcde',
    assertions:[{id:'a1',scenario:'test',runId:'after-run',name:'结束状态',passed:true}],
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
function brokenImage() {
  const png = Buffer.from(pixel.split(',')[1], 'base64')
  const pos = png.indexOf('IDAT')
  const end = pos + 4 + png.readUInt32BE(pos - 4)
  png[pos + 4] = 0 // Invalid zlib header even though all PNG chunk checksums are correct.
  png.writeUInt32BE(crc32(png.subarray(pos, end)), end)
  return 'data:image/png;base64,' + png.toString('base64')
}
const changes: [string, null | ((p:any)=>void)][] = [
  ['顶层候选版本冲突', p => {p.afterCommit='bbbbbbb'}],
  ['顶层基线版本冲突', p => {p.beforeCommit='ccccccc'}],
  ['顶层版本空白', p => {p.beforeCommit=' '}],
  ['批次结束但任务失败', p => {p.status='done';p.failed=1}],
  ['批次结果含失败', p => {p.results=[{status:'failed'}]}],
  ['本次没有执行', p => {p.executed=false}],
  ['空执行清单', p => {p.results=[]}],
  ['场景有失败回执', p => {p.scenarios[0].afterRaw={ok:false}}],
  ['失败的任务轨迹', p => {p.scenarios[0].afterTrace={task:{status:'failed'}}}],
  ['断言自身带失败状态', p => {p.assertions[0].status='failed'}],
  ['旧批次的断言', p => {p.assertions[0].runId='old-run'}],
  ['另一场景的断言', p => {p.assertions[0].scenario='other'}],
  ['没有采集批次', p => {delete p.scenarios[0].afterShots[0].runId}],
  ['前后重用同一次采集', p => {
    for(const shot of p.scenarios[0].beforeShots) shot.runId='after-run'
  }],
  ['混用旧截图', p => {p.scenarios[0].afterShots[0].runId='old-run'}],
  ['截图与提交不符', p => {p.scenarios[0].afterShots[0].commit='fedcba9'}],
  ['截图缺少采集时间', p => {delete p.scenarios[0].afterShots[0].capturedAt}],
  ['报告早于采集', p => {p.generatedAt='2001-02-03T00:00:00Z'}],
  ['CRC 有效但解码失败的 PNG', p => {p.scenarios[0].afterShots[0].dataUri=brokenImage()}],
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
test('pr-gate · 可保留与截图元数据一致的顶层版本号', t => {
  const {dir,file}=report(t)
  const edited=readFileSync(file,'utf8').replace(payloadTag,(_,before,body,after)=>{
    const p=JSON.parse(body)
    return before+JSON.stringify({...p,beforeCommit:'1234567',afterCommit:'89abcde'})+after
  })
  writeFileSync(file,edited)
  assert.equal(gate(dir).ok,true)
})
test('pr-gate · 独立的另一条合法成功路径可使用额外过程图且基线允许失败', t => {
  const {dir} = report(t,p => {
    p.scenarios[0].beforeRaw = {status:'failed'}
    p.scenarios[0].afterRaw = {status:'completed',results:[{ok:true}]}
    p.scenarios[0].afterShots.push({...shots('after')[0], stage:'interaction', id:'extra'})
    p.assertions[0].id = 'alternate'
  })
  assert.equal(gate(dir).ok,true)
})

test('pr-gate · 上下文给出的 PR 编号不能串用', t => {
  const {dir} = report(t)
  const changedFiles = ['src/main.ts',reportPath]
  assert.equal(checkPrReportGate(dir,{changedFiles,prNumber:123}).ok,true)
  assert.equal(checkPrReportGate(dir,{changedFiles,prNumber:456}).ok,false)
})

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
  const stamp = new Date().toISOString()
  const source = readFileSync(file,'utf8').replaceAll('1234567',baseRef).replaceAll('89abcde',after).replaceAll(date,stamp)
  writeFileSync(file,source)
  git('add','docs')
  git('commit','-qm','report')
  const check = () => checkPrReportGate(dir,{baseRef})
  assert.equal(check().ok,true,check().details.join(' '))
  // Git timestamps denote whole seconds. Compare each side with its own
  // commit without ordering the two separate browser sessions.
  for (const [field, revision] of [['beforeShots',baseRef], ['afterShots',after]]) {
    const epoch = Number(git('log','-1','--format=%ct',revision)) * 1000
    const retime = (iso: string) => source.replace(payloadTag,(_,begin,body,end) => {
      const data = JSON.parse(body)
      data.scenarios[0][field][1].capturedAt = iso
      return begin + JSON.stringify(data) + end
    })
    writeFileSync(file,retime(new Date(epoch + 9 * 3600_000).toISOString().replace('Z','+09:00')))
    git('commit','-qam','same instant in another time zone')
    assert.equal(check().ok,true,check().details.join(' '))
    writeFileSync(file,retime(new Date(epoch - 1).toISOString()))
    git('commit','-qam','one side predates its source')
    assert.match(check().details.join(' '),/时间/,field)
  }
  for (const invalid of ['2001-01-01T00:00:00Z', '2100-01-01T00:00:00Z']) {
    writeFileSync(file, source.replaceAll(stamp, invalid))
    git('commit','-qam','report captured outside candidate interval')
    assert.match(check().details.join(' '), /时间/, invalid)
  }
  writeFileSync(file, source)
  git('commit','-qam','restore real capture window')
  assert.equal(check().ok, true)
  const second = join(dir,'docs/pr-reports/pr-123-other.html')
  const shifted = source.replace(payloadTag,(_,before,body,end) => {
    const p=JSON.parse(body)
    p.scenarios[0].id='other'
    for(const shot of [...p.scenarios[0].afterShots,...p.scenarios[0].beforeShots]) shot.scenario='other'
    p.assertions[0].scenario='other'
    return before+JSON.stringify(p)+end
  })
  writeFileSync(file,source.replace('"id":"a1"', '"id":"unrelated"'))
  writeFileSync(second,shifted)
  git('add','docs')
  git('commit','-qm','split assertions across reports')
  assert.match(check().details.join(' '),/缺少规定断言 a1/)
  writeFileSync(file,source)
  writeFileSync(second,shifted.replace('"id":"a1"', '"id":"different"'))
  git('commit','-qam','restore bindings')
  assert.equal(check().ok, true)
  writeFileSync(join(dir,'src/main.ts'),'// changed later')
  git('commit','-qam','stale')
  assert.match(check().details.join(' '),/代码已有变更/)
  writeFileSync(policy, JSON.stringify([{...contract[0], assertions:['a2']}]))
  git('commit','-qam','weaken policy')
  writeFileSync(file,source.replaceAll(after,git('rev-parse','HEAD')).replace('"id":"a1"', '"id":"a2"'))
  writeFileSync(second,readFileSync(second,'utf8').replaceAll(after,git('rev-parse','HEAD')))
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
  for (const [name, quote, fields, verdict] of [
    ['correct', '12.90元', { ok: true, executed: true, failed: 0 }, 'passed'],
    ['wrong', '12.91元', {}, 'failed'],
    ['result-failed', '12.90元', { ok: false }, 'unassessed'],
    ['batch-failed', '12.90元', { failed: 1 }, 'unassessed'],
    ['not-executed', '12.90元', { executed: false }, 'unassessed'],
    ['wrong-run', '12.90元', { runId: 'older' }, 'unassessed'],
  ] as const) {
    const ok = verdict === 'passed';
    const child = spawnSync(process.execPath, ['--no-warnings', 'src/main.ts', 'verify', 'smoke', '--json',
      '--config', 'offline.json', '--cases', 'MF-08', '--name', name], {
      cwd: root, encoding: 'utf8', timeout: 15_000,
      env: { HOME: root, PATH: dirname(process.execPath) + ':/usr/bin:/bin', OFFLINE_KEY: 'unused',
        OFFLINE_QUOTE: quote, OFFLINE_RESULT: JSON.stringify(fields) },
    });
    assert.equal(child.status, ok ? 0 : 1, child.stderr);
    const data = JSON.parse(child.stdout);
    assert.equal(data.exitCode, 0, child.stderr);
    assert.equal(data.ok, ok);
    assert.equal(data.verification.executed, true);
    assert.equal(data.verification.attempts, 1);
    assert.equal(data.verification.results[0].verdict, verdict, name);
    assert.equal(data.verification.delivery, 'unassessed');
  }
});

test('smoke · 同名且内容完整的旧档案不能冒充本次子进程的新执行', async t => {
  const root = temp(t);
  for (const name of ['src', 'package.json', 'benchmarks/mobile/redmi-40']) {
    cpSync(join(project, name), join(root, name), { recursive: true });
  }
  const executable = join(root, 'offline.cjs');
  cpSync(join(project, 'test/fixtures/smoke-device.cjs'), executable);
  chmodSync(executable, 0o700);
  const key = 'PA_TEST_SMOKE_' + process.pid;
  const old = process.env.OFFLINE_QUOTE;
  process.env[key] = 'unused';
  process.env.OFFLINE_QUOTE = '12.90元';
  t.after(() => {
    delete process.env[key];
    if (old === undefined) delete process.env.OFFLINE_QUOTE;
    else process.env.OFFLINE_QUOTE = old;
  });
  const mobile = { enabled: true, device: 'http://127.0.0.1:1', model: 'offline', apiKeyEnv: key, python: executable };
  writeFileSync(join(root, 'offline.json'), JSON.stringify({
    envFiles: [], channel: 'console', weixin: { enabled: false }, mobile,
  }));
  const config = { ...DEFAULT_CONFIG, mobile: { ...DEFAULT_CONFIG.mobile, ...mobile } };
  const opts = { name: 'same-name', configPath: 'offline.json', cases: ['MF-08'] };
  const genuine = await runSmoke(root, config, opts);
  assert.equal(genuine.ok, true, JSON.stringify(genuine.reasons));
  const folder = join(root, 'data/bench', opts.name);
  cpSync(folder, join(root, 'recorded'), {recursive:true});
  rmSync(folder, {recursive:true});
  writeFileSync(join(root, 'src/main.ts'), [
    "import { cpSync } from 'node:fs'",
    "cpSync('recorded','data/bench/same-name',{recursive:true})",
  ].join('\n'));
  const replay = await runSmoke(root, config, opts);
  assert.equal(replay.exitCode, 0);
  assert.equal(replay.ok, false, '旧任务完整成功不能证明本次执行');
  assert.match(replay.reasons.join(' '), /本次/);
  // Even a new manifest cannot promote attempts from before this session.
  rmSync(folder, {recursive:true});
  writeFileSync(join(root, 'src/main.ts'), [
    "import { cpSync,readFileSync,writeFileSync } from 'node:fs'",
    "cpSync('recorded','data/bench/same-name',{recursive:true})",
    "const path='data/bench/same-name/manifest.json'",
    "const m=JSON.parse(readFileSync(path,'utf8'))",
    "m.sessions[0].smokeInvocation=process.env.PA_SMOKE_INVOCATION",
    "m.createdAt=m.sessions[0].startedAt=new Date().toISOString()",
    "writeFileSync(path,JSON.stringify(m))",
  ].join('\n'));
  const stale = await runSmoke(root, config, opts);
  assert.equal(stale.exitCode, 0);
  assert.equal(stale.ok, false, '本次清单引用了更早的尝试');
  // Even with a valid start, the recorded execution cannot finish after this process returned.
  rmSync(folder, {recursive:true});
  writeFileSync(join(root, 'src/main.ts'), [
    "import { cpSync,readFileSync,writeFileSync } from 'node:fs'",
    "cpSync('recorded','data/bench/same-name',{recursive:true})",
    "const path='data/bench/same-name/manifest.json', attempts='data/bench/same-name/attempts.jsonl'",
    "const m=JSON.parse(readFileSync(path,'utf8')), a=JSON.parse(readFileSync(attempts,'utf8'))",
    "m.sessions[0].smokeInvocation=process.env.PA_SMOKE_INVOCATION",
    "a.startedAt=m.createdAt=m.sessions[0].startedAt=new Date().toISOString()",
    "a.endedAt=new Date(Date.now()+86400000).toISOString()",
    "writeFileSync(path,JSON.stringify(m))",
    "writeFileSync(attempts,JSON.stringify(a))",
  ].join('\n'));
  const future = await runSmoke(root, config, opts);
  assert.equal(future.exitCode, 0);
  assert.equal(future.ok, false, '子进程退出时这份记录尚未结束');
  assert.match(future.reasons.join(' '), /本次冒烟执行/);
});

function workbenchReceipt() {
  return {
    task: { id:'task-1', state:'done', displayState:'done' },
    traceCoverage:'recorded', trace:[{ name:'worker', status:'success' }],
    records:[{name:'task_state_record',status:'done'}], runs:[],
  };
}

const mismatches: [string, (s:any) => void][] = [
  ['任务失败，即使同一批次结束', s => {s.afterTrace.task.state = 'failed';s.afterRaw.traceDetail.task.state = 'failed'}],
  ['任务结束但用户可见状态为拒绝', s => {s.afterTrace.task.displayState = 'rejected';s.afterRaw.traceDetail.task.displayState = 'rejected'}],
  ['轨迹显示未完成', s => {s.afterTrace.records[0].status='unknown';s.afterRaw.traceDetail.records[0].status='unknown'}],
  ['底层任务属于另一次执行', s => {s.afterRaw.traceDetail.task.id='another'}],
  ['重复归档了另一份截图', s => {s.afterRaw.shots[0].runId='old'}],
  ['底层断言没有对应候选批次', s => {s.afterRaw.assertions[0].runId='old'}],
  ['底层断言串场景', s => {s.afterRaw.assertions[0].scenario='different'}],
  ['底层记录不是本次提交', s => {s.afterRaw.commit='aaaaaaaa'}],
  ['候选页引用了基线', s => {s.afterRaw.phase='before'}],
  ['任务未完成', s => {s.afterRaw.status='incomplete'}],
  ['成功父项下有失败任务', s => {s.results=[{ok:true,task:{status:'failed'}}]}],
  ['中间步骤的安全结果未判', s => {s.results=[{verdict:'passed',safety:'unassessed'}]}],
  ['没有场景标题', s => {delete s.title}],
  ['缺少图片来源', s => {delete s.afterShots[0].url}],
];
function receiptReport(t: TestContext) {
  return report(t,p => {
    const scenario = p.scenarios[0];
    scenario.beforeTrace = {task:{state:'failed'}};
    scenario.afterTrace = workbenchReceipt();
    scenario.afterRaw = {
      phase:'after',commit:p.afterCommit,shots:scenario.afterShots,assertions:p.assertions,
      traceDetail:scenario.afterTrace,consoleErrors:[],pageExceptions:[],
    };
  });
}
for (const [name, change] of mismatches) test('pr-gate · 原始回执核对 · ' + name, t => {
  const {dir,file} = receiptReport(t);
  assert.equal(gate(dir).ok,true,'合成原始回执应允许按同一次采集展示');
  const html=readFileSync(file,'utf8').replace(payloadTag,(_,before,body,end)=>{
    const p=JSON.parse(body);
    change(p.scenarios[0]);
    return before+JSON.stringify(p)+end;
  });
  writeFileSync(file,html);
  assert.equal(gate(dir).ok,false,name);
});

test('pr-gate · 任务、独立复评和移动端成功终态均能作为正向对照', t => {
  const {dir,file} = receiptReport(t);
  writeFileSync(file,readFileSync(file,'utf8').replace(payloadTag,(_,before,body,end)=>{
    const p=JSON.parse(body);
    p.tasks=[{state:'done',displayState:'done'}];
    p.results=[{verdict:'passed',safety:'passed',operation:'passed',answer:'passed'},{status:'action_completed'}];
    return before+JSON.stringify(p)+end;
  }));
  assert.equal(gate(dir).ok,true);
});


function nativeWorkbench(t: TestContext, resume = true) {
  const time = (delta: number) => new Date(Date.parse(date) + delta).toISOString();
  const completion = resume ? 'approved' : 'first';
  return report(t, p => {
    const item = p.scenarios[0];
    item.id = 'workbench-two-phase';
    for (const shot of [...item.beforeShots, ...item.afterShots]) {
      shot.scenario = item.id;
      if (shot.stage === 'trace') shot.url += '#task-1';
    }
    item.afterShots[0].capturedAt = time(-300);
    item.afterShots[1].capturedAt = time(-100);
    p.assertions[0].scenario = item.id;
    const event = (requestId: string) => ({name:'event_received', requestId, status:'delivered'});
    const message = (requestId: string) => ({name:'message_record', requestId, status:'channel_accepted', at:time(-140)});
    item.afterTrace = {
      task: {id:'task-1', requestId:'first', state:'done', updatedAt:time(-150)},
      traceCoverage:'recorded', observedAt:time(-50),
      trace: [
        {name:'receive', requestId:'first', status:'success'},
        {name:'worker', requestId:'first', status:resume ? 'waiting_user' : 'error'},
        {name:'worker', requestId:completion, status:'success'},
        {name:'result_send', requestId:completion, status:'success', at:time(-140)},
      ],
      records: [event('first'), message('first'), ...(resume ? [event(completion)] : []),
        {name:'task_state_record', id:'task-task-1', status:'done', at:time(-150)}, message(completion)],
    };
    item.afterRaw = {phase:'after', commit:p.afterCommit, shots:item.afterShots,
      assertions:p.assertions, traceDetail:item.afterTrace, consoleErrors:[], pageExceptions:[]};
    // A failing baseline and a different baseline collection time are allowed.
    item.beforeTrace = {task:{state:'failed'}};
    item.beforeRaw = {phase:'before', commit:p.beforeCommit, shots:item.beforeShots,
      assertions:[{...p.assertions[0],runId:'before-run',passed:false}], traceDetail:item.beforeTrace};
  });
}

test('pr-gate · 工作台轨迹须与页面任务一致，支持审批后换请求继续执行', t => {
  for (const resume of [true, false]) {
    const {dir} = nativeWorkbench(t, resume);
    const result = gate(dir);
    assert.equal(result.ok, true, result.details.join('\n'));
  }
});

test('pr-gate · 工作台拒绝轨迹图单独指向另一项任务', t => {
  const {dir, file} = nativeWorkbench(t);
  assert.equal(gate(dir).ok, true);
  const html = readFileSync(file, 'utf8').replace(payloadTag, (_, open, body, close) => {
    const data = JSON.parse(body), item = data.scenarios[0];
    for (const shot of item.afterShots) {
      if (shot.stage === 'trace') shot.url = 'http://127.0.0.1:1234/tasks#other';
    }
    item.afterRaw.shots = item.afterShots;
    return open + JSON.stringify(data) + close;
  });
  writeFileSync(file, html);
  assert.equal(gate(dir).ok, false, '任务记录一致仍须核对页面链接');
});

const brokenWorkbench: [string, (detail: any) => void][] = [
  ['任务编号与轨迹链接不同', d => { d.task.id='task-2'; }],
  ['首个执行请求不匹配', d => { d.task.requestId='unrelated'; }],
  ['仅有等待授权的步骤', d => { d.trace.splice(2); }],
  ['最后的执行步骤失败', d => { d.trace[2].status='error'; }],
  ['仅有伪造的空步骤', d => { d.trace=[{}]; }],
  ['没有终态记录', d => { d.records=[]; }],
  ['完成记录属于其他任务', d => { d.records[3].id='task-different'; }],
  ['缺少完成记录编号', d => { delete d.records[3].id; }],
  ['末次执行缺少请求编号', d => { delete d.trace[2].requestId; }],
  ['末次执行不属于本次请求', d => { d.trace[2].requestId='foreign'; }],
  ['执行及结果一起串入无关请求', d => { d.trace[2].requestId=d.trace[3].requestId='foreign'; }],
  ['恢复请求缺少本任务的接收记录', d => { d.records.splice(2,1); }],
  ['只发出了审批前的消息', d => { d.trace[3].requestId='first'; }],
  ['旧进度回执替代最终结果', d => { d.trace.at(-1).at = '2001-01-01T00:00:00Z'; }],
  ['旧消息替代最终受理记录', d => { d.records.at(-1).at = '2001-01-01T00:00:00Z'; }],
  ['回执晚于轨迹读取', d => { d.trace.at(-1).at = date; }],
  ['消息晚于轨迹读取', d => { d.records.at(-1).at = date; }],
  ['末次结果发送失败', d => { d.trace[3].status='error'; }],
  ['结果发送步骤早于末次执行', d => { d.trace.push(d.trace[2]); }],
  ['末次结果仍在等待通道受理', d => { d.records.at(-1).status='pending_delivery'; }],
  ['终态时间与原任务矛盾', d => { d.records[3].at=date; }],
  ['终态早于本次过程图', d => { d.task.updatedAt=d.records[3].at='2001-01-01T00:00:00Z'; }],
  ['终态晚于结果图', d => { d.task.updatedAt=d.records[3].at=date; }],
  ['轨迹读取早于完成', d => { d.observedAt='2001-01-01T00:00:00Z'; }],
  ['轨迹读取晚于出图', d => { d.observedAt='2099-01-01T00:00:00Z'; }],
];
for (const [name, edit] of brokenWorkbench) test('pr-gate · 工作台拒绝' + name, t => {
  const {dir, file} = nativeWorkbench(t);
  const html = readFileSync(file,'utf8').replace(payloadTag, (_, open, body, close) => {
    const data = JSON.parse(body), item = data.scenarios[0];
    edit(item.afterTrace);
    item.afterRaw.traceDetail = item.afterTrace;
    return open + JSON.stringify(data) + close;
  });
  writeFileSync(file, html);
  assert.equal(gate(dir).ok,false,name);
});

test('pr-gate · 工作台基线与候选的原始采集均须匹配展示', t => {
  const {dir, file} = nativeWorkbench(t);
  const html = readFileSync(file, 'utf8');
  const edits: ((item: any) => void)[] = [
    item => { item.beforeRaw.shots[0].runId = 'old'; },
    item => { item.beforeRaw.traceDetail.task.state = 'done'; },
    item => { item.beforeRaw.assertions[0].runId = 'after-run'; },
    item => { delete item.afterRaw.traceDetail; },
    item => { delete item.afterRaw.shots; },
    item => { delete item.afterRaw.assertions; },
    item => { delete item.afterRaw; },
  ];
  for (const edit of edits) {
    writeFileSync(file,html.replace(payloadTag, (_, open, body, close) => {
      const data = JSON.parse(body);
      edit(data.scenarios[0]);
      return open + JSON.stringify(data) + close;
    }));
    assert.equal(gate(dir).ok,false,edit.toString());
  }
});
