# 8 个修复簇：契约、锚点、种子与状态

状态说明：`pass` = 当前 `origin/main` 代码下属性成立；`skip(finding)` = 发现疑似缺陷，按本轮约束不改产品代码，以 `TODO + skip` 记录待维护者确认。

计数口径：8 簇共 23 个测试（22 pass + 1 skip）；另有 `guards.test.ts` 4 pass、`verify-pipeline.test.ts` 5 pass，合计 32 测试 / 31 pass / 1 skip（guards 的 4 个在 31 之内，不另计）。

基建已知边界（Info）：谓词返回布尔 false 产生普通 Error，能被检出但不收缩（收缩仅认 AssertionError）；本轮 8 簇全部使用 assert.*，无影响。

## a. 审批内容绑定（#45 / 2a1e682）— `approval-binding.test.ts`

锚点：`test/control.test.ts`（审批测试）。契约：审批与内容哈希绑定，键序/JSON 往返不改变有效性，任何语义变更立即失效；过期边界精确。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| contentHash：JSON 往返与深度键置换后哈希稳定（含 undefined 值键） | 4501 | 200 | pass |
| contentHash：任何语义变更都改变哈希 | 4502 | 200 | pass |
| 审批绑定：置换/往返内容仍有效，语义变更立即失效 | 4503 | 200 | pass |
| 审批过期边界：恰好到期仍有效，过 1ms 失效；待审批过期同边界 | 4504 | 200 | pass |

要点：`createApproval` 的 ttl 单位为毫秒；`decideApproval` 返回行（取 `.state`）；`isApprovalValid` 在 `now == expires_at` 时仍有效，`expirePendingApprovals` 用严格 `<`。

## b. 等待提醒（#5）— `wait-reminders.test.ts`

锚点：`test/wait-reminder.test.ts`。契约：失配/过期提醒不投递；发件箱每任务至多一条当前提醒；重启清理重复。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| 等待提醒：失配/过期提醒不投递，发件箱每任务至多一条当前提醒，重启清理重复 | 5001 | 150 | pass |
| 等待提醒（严格每片段一条，含恢复+watchdog 交互） | 5001 | 150 | skip(finding W-1) |

发现 W-1 详见 `findings.md`。周期性超过 `remindMinutes` 的再提醒属设计行为，不在严格契约范围内。

## c. 连接重试退避 + 脱敏（#53）— `retry-redaction.test.ts`

锚点：`test/mobile-runtime.test.ts`、`test/task-traces.test.ts`。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| 发件箱退避：延迟单调不减、封顶 30 分钟、退避期内不尝试、恢复后补发 | 5301 | 200 | pass |
| runMobile：token-file 与 env 密钥不外泄到进度/摘要/日志/请求快照 | 5302 | 30 | pass |
| 轨迹 errorCause：安全字符集保留，超集丢弃，含密钥的根因永不出现 | 5303 | 200 | pass |

要点：退避 `min(30000 * 2^(failures-1), 1800000)`，下限 30s；runMobile 用 fake-runner spawn，env 密钥名随机；errorCause 白名单 `/^[A-Za-z0-9_.\s()>-]{1,120}$/`，经 `TaskTraces(app).lookupById(taskId)` 验证。runMobile 迭代数取 30（每迭代含真实 spawn，约 0.6s）。

## d. 采集文件变更 — `ingest-mutations.test.ts`

锚点：`test/control.test.ts` 采集测试。契约：append/truncate/rotate/touch/restart 序列下不丢不重、游标精确、历史回灌静默；半行不消费。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| append/truncate/rotate/touch/restart 序列下不丢不重、游标精确、回灌静默 | 6001 | 150 | pass |
| 半行不消费，补全后才入库且游标停在完整行边界 | 6002 | 100 | pass |

要点：直接用 `Ingestor + ContextStore + ClaudeCodeConnector`（内存 SQLite）。建模约定：truncate 表示回滚到已消费前缀，其后不再对同一会话 append（行号复用按 seq 去重属设计行为），续写须经 rotate 换新会话。

## e. 事件去重 / 幂等 — `event-dedup.test.ts`

锚点：`test/request-id.test.ts`。契约：同 `source + externalId` ⇒ 同结果（公共去重契约）。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| Store.insertEvent：重放/乱序外部 ID 恰好入库一次 | 7001 | 200 | pass |
| ControlService.ingest：重放返回 duplicate 且原 requestId，路由恰好一次 | 7002 | 200 | pass |
| 命令按 cmdId 去重：answer 重放不重复执行，approval 重放报错且不二次执行 | 7003 | 150 | pass |

边界：另一分支正在修 `insertEvent` 的 requestId 碰撞缺陷；本测试只验证公共去重契约，所有事件省略 requestId（自动唯一），不构造也不钉死「不同事件共享 requestId」的碰撞行为。

## f. 路由归一化（#60 / #61）— `routing-normalization.test.ts`

锚点：`test/nearby-restaurants.test.ts`、`test/follow-ups.test.ts`。契约：复杂附近查询误派归一化为 `generic_mobile` 且 goal 非空；简单查询保留 `nearby_restaurants` 且补齐 goal；orchestrate 子步与 follow-up 重试同样归一化。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| 复杂附近查询：模型误派 nearby_restaurants 归一化为 generic_mobile 且 goal 非空 | 8001 | 200 | pass |
| 简单当前定位查询：保留 nearby_restaurants 且 goal 非空 | 8002 | 100 | pass |
| orchestrate 子步：复杂 nearby_restaurants 子步归一化为 generic_mobile 且 goal 非空 | 8003 | 150 | pass |
| orchestrate 简单子步缺失 goal：补齐为非空 | 8004 | 100 | pass |
| follow-up 重试：遗留复杂 nearby_restaurants 归一化为 generic_mobile 且 goal 非空 | 8005 | 150 | pass |

要点：文本采用锚点风格，地标以「饭店/酒店/宾馆」结尾，避免被 `nearbyDecision` 的地标后缀（塔/路/站/广场…）快捷拦截，从而走到 `LlmRouter` 的模型归一化分支。

## g. 两阶段受限写入（#45）— `two-phase-writes.test.ts`

锚点：`test/two-phase-mobile.test.ts`。契约：commit 仅在「有效预览 + 新鲜本人审批」后执行；访客永不写入；auto 审批不绕过第二阶段；变更应用名须重审；已提交动作幂等。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| commit 仅在有效预览+新鲜审批后执行；访客不写；变更应用须重审 | 9001 | 200 | pass |
| auto 审批不绕过第二阶段，批准后执行一次且幂等 | 9002 | 100 | pass |

要点：直接驱动 `mobileTask`，用真实 `Store` 支撑审批/操作记录（`prepareAction/setActionState/retryUnstartedAction`），fake clock；fixture run 目录含 `final.png` 以供预览快照。commitPlan 含 appName，故 mutate-app 会使旧审批哈希失配。

## h. 访客隔离基础（#24）— `guest-isolation.test.ts`

锚点：`test/access.test.ts`（复用 setup + createInvite + lab_sessions.principal 模式，服务层轻量，不起 web）。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| 来源/任务映射不串，访客上下文为空，owner 可召回 | 2401 | 150 | pass |
| 跨访客 append 被拒，访客任务不订阅 owner 话题 | 2402 | 100 | pass |

要点：2 访客 + owner 事件/任务交错；`guestOfSource/guestOfTask` 映射不串；无上下文权限访客的 `routerContext` search/trackedCases/recentSessions 为空、routerModel 显示 `PA`；访客 worker 工具带 `guestTask/guestApps` 且上下文召回为空；跨访客 append 抛「不属于这段对话的任务」；访客任务不订阅 owner 话题。
