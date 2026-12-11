# #73 实现者报告（DSH qwen4-max，worker_done msg_e27fe2703b11 / msg_1b47eee76d46，编排者归档）

Fixed W-1 with option ① (commit 0e22efa): ControlService now notifies the Watchdog when a wait reminder is actually delivered (including restart recovery), seeding the remindOnce throttle so the post-restart tick no longer re-delivers the same episode inside the remindMinutes window, while by-design periodic re-reminders still fire; I unskipped the W-1 property (corrected to a spacing contract) and added a periodic-re-reminder property, with mutation proofs showing the W-1 prop fails on revert and the periodic prop fails on over-suppression.

Verified typecheck and verify:guards clean, the W-1 prop fails pre-fix with the shrunk counterexample [wait-long,restart,tick] seedLegacy=1 seedStale=0 and passes post-fix, and the full CI=true suite passes 371/371 serially (the parallel-run browser/desk/mobile failures were load-induced timing flakes that vanish serially and live in modules that do not import the changed code).

Nothing is left for this task; no push or PR was made and only the three in-scope files were committed.

## 补充（Re: 编排者 steer 邮件）
- 本地提交 0e22efa，分支 PCcoding666/w1-reminder-fix，工作树干净，仅改 3 个范围内文件。
- 实现者空闲串行 CI=true 全量：371 测试 / 371 过 / 0 败 / 0 跳过（W-1 解除 skip 并通过，新增周期性再提醒属性通过）。
- 并行下 12 个 computer-browser/computer-desk 失败按已知环境项归类，依据：导入图证明（src/computer 不引用被改模块）+ 最小 diff + 变异证明（回退修复→W-1 属性失败；过度抑制→周期性属性失败）。未做任何环境项修改。

## 编排者核验补充
- 产品 diff 与实现者预存 intended-fix.diff 逐字一致；方案①单一方案两端（service.ts 订阅 + watchdog 注册），~25 行。
- 定向 11/11 过 0 跳过；typecheck 干净。
- 亲手变异：移除钩子注册 → W-1 prop 失败（seed=5001 第 34/150 迭代，收缩反例恰为原始发现 steps=[wait-long,restart,tick]/seedLegacy=1/seedStale=0，间隔 1 分钟<5）+ 周期 prop 失败（应 3 实 4）；edit 手工复原 → git diff 干净、复绿。
- 编排者全量：并行首跑/复跑各 371/370 过/1 败（唯一失败=已知 flaky 新标签页 computer-browser:190），该文件单独串行复跑两次 10/10 绿；串行全量（--test-concurrency=1）结果见 full-73-serial.log 与 HTML 报告。