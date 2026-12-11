# 新发现

## W-1：等待提醒「同一片段同进程至多一条投递」在重启恢复 + watchdog 交互下不成立

- 簇：b（等待提醒，#5）
- 测试：`test/property/wait-reminders.test.ts` 第二个 `prop`，已以 `TODO(#63 finding W-1) + skip` 标记。
- 状态：待维护者确认是缺陷还是「重启后重新提醒」的预期行为。本轮按约束未修改产品代码。

### 最小反例（seed=5001 收缩得到）

```
steps = [wait-long, restart, tick]
seedLegacy = 1
seedStale = 0
```

### 复现过程

1. `wait-long`：建立等待片段（`waiting_user` 问题），长等待越过 `remindMinutes` 阈值。
2. `restart` 前：塞入 1 条持久化 legacy 提醒（`seedLegacy=1`）。
3. `restart`：新进程恢复并投递该 legacy 提醒（片段 T0），`sent=1`。
4. `tick`：watchdog 触发——新进程的 `remindOnce` 节流表为空、idle 仍 `> remindMinutes`，且 legacy 已 `sent` 不在发件箱；`control.send` 的去重只查 `pending` 行，于是又投递一条同片段提醒。
5. 结果：同一片段同一进程共 2 条投递，违反严格「至多一条」。

### 根因

恢复投递与 watchdog 重启后首次提醒未协调：

- `remindOnce` 节流表随进程重置，重启后丢失「已提醒」记忆；
- 发件箱去重仅覆盖 `pending` 行，已 `sent` 的 legacy 提醒不再参与去重。

### 范围界定

- 周期性超过 `remindMinutes` 的再提醒属设计行为，不在本严格契约范围内。
- 核心契约（失配/过期提醒不投递、发件箱每任务至多一条当前提醒、重启清理重复）由第一个 `prop`（seed=5001，150 迭代）覆盖并通过。

### 建议

请维护者确认预期：若「重启后应重新提醒」是预期，则严格契约应放宽为「每进程每片段至多一条 watchdog 提醒 + 至多一条恢复提醒」；若不应重复，则需在恢复投递时同步初始化 `remindOnce` 节流表，或让发件箱去重覆盖已发送的当前片段提醒。
