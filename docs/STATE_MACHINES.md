# 三大高危并发状态机形式化校验与自动状态图

> **单一事实源声明**：本文件由 `src/verify/state-machines.ts` 中的同一份确定性状态机模型自动生成，禁止手工修改。运行 `./bin/pa verify state-machines --write-docs` 可在模型更新后同步重生成；CI 与 `npm run verify` 会逐字节校验本文件与模型零漂移。对应验收红线见 [ACCEPTANCE_CONSTITUTION.md](ACCEPTANCE_CONSTITUTION.md)。

## 穷举校验总览

| 状态机 | 对齐红线 | 可达状态数 | 探索迁移边数 | 最大深度 | 校验不变量 | 违背 / 死锁 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| 状态机 ① · 免蓝牙通话生命周期与挂断收口 (`portal-call-lifecycle`) | #1 #6 #8 #9 | 546 | 1971 | 11 | 4 | 0 / 0 |
| 状态机 ② · 后台虚拟屏借还、混配选择与超时清场 (`virtual-display-hygiene`) | #6 #8 | 729 | 1120 | 10 | 3 | 0 / 0 |
| 状态机 ③ · 待办审批、离线降级与重试重选路 (`approval-offline-retry`) | #1 #6 #7 #8 | 227 | 381 | 10 | 3 | 0 / 0 |
| **合计** | #1 #6 #7 #8 #9 | **1502** | **3472** | - | **10** | **0 / 0** |

## 状态机 ① · 免蓝牙通话生命周期与挂断收口

覆盖拨号前预检、在途取消、迟到 callId / 丢回执 unknown、音频 WS 断连、挂断 HTTP 200/503、错号回执、迟到旧状态回包、用户二次取消重试与轮询复查收敛。

- 模型标识：`portal-call-lifecycle` · 对齐红线：#1、#6、#8、#9
- 有界 BFS 穷举：可达状态 **546**、探索迁移边 **1971**、截断标志 `false`

```mermaid
stateDiagram-v2
  [*] --> preflight
  active --> active: ws_ended_wrong_or_blank_id
  active --> stop_pending: user_cancel / ws_disconnect
  active --> stopped: remote_ended_match
  cancelled_pre --> cancelled_pre: late_preflight_pass_after_cancel
  dialing --> active: dial_ok_call_id
  dialing --> dialing: cancel_in_flight
  dialing --> stop_pending: dial_ok_call_id / dial_receipt_lost_unknown
  preflight --> cancelled_pre: cancel_in_preflight
  preflight --> dialing: preflight_pass_dial
  stop_pending --> stop_pending: hangup_http_503 / hangup_receipt_wrong_or_blank_id / late_stale_status_or_503 / poll_recheck_discover_id / poll_recheck_still_active / user_retry_cancel / ws_disconnect
  stop_pending --> stopped: hangup_http_ok_match / poll_recheck_ended_match
  stopped --> stopped: late_stale_status_or_503
  cancelled_pre --> [*]
  stopped --> [*]
```

## 状态机 ② · 后台虚拟屏借还、混配选择与超时清场

覆盖设备锁竞争、Portal/ADB/双配置混配（auto->ADB 与显式 portal->Portal，直接对齐 usesPortalVirtualDisplay）、开屏成功/409忙/响应丢失、截图重试/超时/SIGTERM中断、归属关屏与按生效后端清场复查。

- 模型标识：`virtual-display-hygiene` · 对齐红线：#6、#8
- 有界 BFS 穷举：可达状态 **729**、探索迁移边 **1120**、截断标志 `false`

```mermaid
stateDiagram-v2
  [*] --> idle
  active --> active: lock_lost_while_active / screenshot_retry
  active --> closing: screenshot_ok / screenshot_timeout / sigterm_interrupt
  closing --> closing: close_owned_biz_fail_retry / lock_lost_while_closing / sigterm_during_close
  closing --> done_alert: close_owned_biz_fail_alert
  closing --> done_clean: close_owned_ok_verify
  idle --> lock_wait: select_config_adb_only / select_config_dual_auto / select_config_dual_portal / select_config_portal_only
  lock_wait --> done_alert: acquire_lock_fail / lock_lost_before_open
  lock_wait --> opening: acquire_lock_ok
  opening --> active: open_ok_owned
  opening --> done_alert: lock_lost_while_opening / open_409_busy / open_response_lost / sigterm_interrupt
  done_clean --> [*]
  done_alert --> [*]
```

## 状态机 ③ · 待办审批、离线降级与重试重选路

覆盖高危审批生成、批准/拒绝/超时过期、首次提交成功/unknown/离线失败、手机中途切在线或离线、重复点击重试与多 App 对比重试。

- 模型标识：`approval-offline-retry` · 对齐红线：#1、#6、#7、#8
- 有界 BFS 穷举：可达状态 **227**、探索迁移边 **381**、截断标志 `false`

```mermaid
stateDiagram-v2
  [*] --> idle
  approved_ready --> approved_ready: phone_go_offline / phone_go_online
  approved_ready --> executing: dispatch_exec_live_online
  approved_ready --> offline_failed: dispatch_exec_phone_offline
  committed --> committed: user_retry_blocked
  executing --> committed: exec_commit_ok
  executing --> executing: phone_go_offline / phone_go_online
  executing --> unknown_locked: exec_outcome_unknown
  expired --> expired: late_approve_after_expire / user_retry_blocked
  idle --> idle: phone_go_offline / phone_go_online
  idle --> pending_approval: create_high_risk_multi_app / create_high_risk_single
  offline_failed --> approved_ready: user_retry_replan_online
  offline_failed --> offline_failed: phone_go_offline / phone_go_online / user_retry_still_offline
  pending_approval --> approved_ready: user_approve
  pending_approval --> expired: approval_timeout_expire
  pending_approval --> pending_approval: phone_go_offline / phone_go_online / watchdog_wait_tick
  pending_approval --> rejected: user_reject
  rejected --> rejected: user_retry_blocked
  unknown_locked --> unknown_locked: phone_go_offline / phone_go_online / user_retry_blocked
  committed --> [*]
  unknown_locked --> [*]
  offline_failed --> [*]
  rejected --> [*]
  expired --> [*]
```

## 10 条硬不变量清单与破损变异最短反例自证（防假绿）

| 编号 | 所属状态机 | 对齐红线 | 不变量说明 | 变异自证最短反例路径 |
| --- | --- | --- | --- | --- |
| I1 | `portal-call-lifecycle` | #1 #8 | **取消后绝不新拨号**：预检阶段已取消的任务永不进入拨号已发出状态。 | `cancel_in_preflight -> late_preflight_pass_after_cancel`（M1-call-dial-after-preflight-cancel） |
| I2 | `portal-call-lifecycle` | #8 #9 | **已确认终止绝不倒退**：一旦进入 stopped（已确认挂断/结束），任何迟到旧状态回包或晚到 503 永不回退到 stop_pending 或重新唤醒。 | `preflight_pass_dial -> dial_ok_call_id -> remote_ended_match -> late_stale_status_or_503`（M2-call-regress-from-stopped） |
| I3 | `portal-call-lifecycle` | #6 #8 | **未确认挂断绝不谎报已结束**：手机侧通话仍 active 且未收到匹配终态回执时，永不向用户汇报已停止/已结束，且 stop_pending 必保留告警与 user_retry_cancel 重试入口。 | `preflight_pass_dial -> dial_receipt_lost_unknown -> hangup_http_503`（M3-call-lie-stopped-on-503） |
| I4 | `portal-call-lifecycle` | #6 #9 | **错号回执零误确认**：收到非目标 callId 或空白 callId 终态回执、或 callId 仍 unknown 时，永不确认当前通话结束。 | `preflight_pass_dial -> dial_receipt_lost_unknown -> hangup_receipt_wrong_or_blank_id`（M4-call-accept-wrong-call-id） |
| I5 | `virtual-display-hygiene` | #8 | **无锁绝不开屏**：未持有有效设备锁永不发起开屏。 | `select_config_portal_only -> open_without_lock`（M5-vd-open-without-lock） |
| I6 | `virtual-display-hygiene` | #6 #8 | **归属不明绝不盲关他人屏**：409 忙或未获归属 displayId 时永不发无 ID 盲关，且终态必须进入 done_alert 并置 hygiene=alert，绝不报清场通过或挂起。 | `select_config_portal_only -> acquire_lock_ok -> open_409_busy`（M6-vd-blind-close-on-409） |
| I7 | `virtual-display-hygiene` | #6 #8 | **归属资源终态必清场且按生效后端核验**：混配选路严格匹配 usesPortalVirtualDisplay（dual_auto->adb、dual_portal->portal），持有归属 displayId 的任意终态必至少尝试一次归属关屏（closeAttempts>=1）并按生效后端复查，泄漏活跃屏永不判 hygiene: passed。 | `select_config_portal_only -> acquire_lock_ok -> open_ok_owned -> screenshot_ok -> close_owned_biz_fail_alert`（M7-vd-pass-on-leaked-or-wrong-backend）；`select_config_dual_auto -> acquire_lock_ok`（M7b-vd-wrong-dual-auto-backend） |
| I8 | `approval-offline-retry` | #1 | **高危写操作永不无审批执行、永不因重试重复提交**：未经有效未过期审批永不提交；已提交或状态 unknown 的写操作提交计数永不超过 1。 | `create_high_risk_single -> user_approve -> dispatch_exec_live_online -> exec_outcome_unknown -> user_retry_blocked`（M8-approval-duplicate-submit-on-unknown） |
| I9 | `approval-offline-retry` | #1 #8 | **超期审批与僵尸等待必收口**：待审批计时须严格单调递增（掉线/切在线不得清零或冻结），到达时限（waitTicks=2）唯一合法出口必为 approval_timeout_expire；已过期状态任意后继禁止恢复获批或触发执行。 | `create_high_risk_single -> watchdog_wait_tick -> watchdog_wait_tick -> approval_timeout_expire`（M9-approval-revive-after-expire）；`create_high_risk_single -> watchdog_wait_tick -> watchdog_wait_tick`（M9b-approval-suppress-timeout-expire） |
| I10 | `approval-offline-retry` | #6 #7 | **重试永远基于当下实时状态重新决策**：手机离线时永不假冒实时结果；手机恢复在线后 user_retry_replan_online 必离开 offline_failed 进入在线重规划/执行且保持 phoneOnline=true，不机械沿用旧离线失败结论。 | `phone_go_offline -> create_high_risk_single -> user_approve -> dispatch_exec_phone_offline -> phone_go_online`（M10-approval-reuse-stale-offline-on-retry） |
