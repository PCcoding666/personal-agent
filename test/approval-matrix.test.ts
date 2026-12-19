// 由真实 Control 决策并落库，只替换手机 I/O。三项产品预期独立于生产白名单。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { setup } from './helpers.ts';
import { builtinWorkerPlugin } from '../src/plugins/workers/builtin.ts';
import type { MobileOptions } from '../src/mobile/runtime.ts';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')

// 预期按场景逐行写死。这里没有复制 service.autoApprove 或调用生产白名单来计算期望。
const cases = [
  ['add_to_cart',     '加入购物车',    {auto:false},                  'done',         true],
  ['checkout_preview','查看结算页',    {auto:false},                  'done',         false],
  ['free_booking',    '免付费订座',    {auto:false},                  'done',         true],
  ['add_to_cart',     '加入购物车',    {auto:true, writeAuto:false},  'waiting_user', true],
  ['checkout_preview','查看结算页',    {auto:true, writeAuto:false},  'waiting_user', false],
  ['free_booking',    '免付费订座',    {auto:true, writeAuto:false},  'waiting_user', true],
] as const;
for (const [writeAction,goal,approval,wantBeforeDecision,submitted] of cases) {
  test('主人 · '+writeAction+' · '+JSON.stringify(approval)+' → '+wantBeforeDecision, async t => {
    const app = await setup({approval})
    t.after(async () => {
      await app.close()
      rmSync(app.fx.root,{force:true,recursive:true})
    })
    const artifactsDir = join(app.fx.root,'runs')
    const artifactDir = join(artifactsDir,'2026-12-10T02-00-00-000Z-1234abcd')
    mkdirSync(artifactDir,{recursive:true})
    writeFileSync(join(artifactDir,'final.png'),pixel)
    const modes:string[]=[]
    Object.assign(app.config.mobile,{enabled:true,device:'fixture',artifactsDir})
    const mobile:MobileOptions = {...app.config.mobile, run: async req => {
      modes.push(req.mode)
      const common={artifactDir,steps:1,device:'fixture',model:'fixture'}
      if (req.mode==='preview') return {...common,status:'preview_ready',summary:'模拟目标，免付费',submitted:false}
      assert.equal(req.mode,'commit_action')
      assert.equal(req.writeAction,writeAction)
      return {...common,status:'action_completed',writeAction,summary:'模拟操作完成',submitted}
    }}
    await app.ctx.use(builtinWorkerPlugin({defaultCwd:app.fx.root,handoffDir:app.fx.root,mobile}))
    const id = app.store.createTask('me',goal,'mobile_task','dm').id
    const args={scenario:'generic_mobile',appName:'测试',goal,writeAction}
    app.store.updateTask(id,{checkpoint:{args}})
    app.control.dispatch(id)
    await app.control.idle()
    const task=()=>app.store.getTask(id)!
    const receipts=()=>app.store.db.prepare("SELECT state FROM actions WHERE task_id=? AND kind='mobile_commit_action'").all(id).map(r=>r.state)
    const approvals=()=>app.store.db.prepare("SELECT state FROM approvals WHERE task_id=?").all(id).map(r=>r.state)
    assert.equal(task().state,wantBeforeDecision, 'approval-state-'+writeAction+'-'+wantBeforeDecision)
    if (wantBeforeDecision==='waiting_user') {
      assert.deepEqual(modes,['preview'])
      assert.deepEqual(receipts(),[])
      assert.deepEqual(approvals(),['pending'])
      const approvalId=(task().checkpoint as {commitApprovalId:string}).commitApprovalId
      assert.ok(approvalId)
      await app.control.command('me',{type:'approval',approvalId,approve:true,cmdId:'test-'+id})
      await app.control.idle()
      assert.deepEqual(approvals(),['approved'])
    } else {
      assert.deepEqual(approvals(),[])
    }
    assert.deepEqual(modes,['preview','commit_action'])
    assert.deepEqual(receipts(),['committed'])
    assert.equal(task().state,'done')
  })
}
