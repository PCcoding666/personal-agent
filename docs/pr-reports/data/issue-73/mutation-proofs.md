## 编排者亲手变异证明
| 要求 | 故意改错 | 失败测试与反例 |
|---|---|---|
| 恢复投递必须同步初始化节流（W-1 核心） | watchdog.ts 构造器移除 onWaitReminderDelivered 注册 | ✖ W-1 严格 prop：seed=5001 第 34/150 迭代，**收缩最小反例恰为原始发现 steps=[wait-long,restart,tick], seedLegacy=1, seedStale=0**，「窗口内重复投递（间隔 1 分钟 < 5）」；✖ 周期 prop：原错误「应 3 条实际 4 条」（重启窗口重复）；核心去重 prop 不受影响（1 过 2 败） |
| 复原 | edit 手工改回（未用 git 操作） | git diff 干净、grep MUTATION=0、typecheck 干净、11/11 复绿 0 跳过 |

