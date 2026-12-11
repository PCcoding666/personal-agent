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

---

# #72 附录：剩余历史修复簇（i–p）

来源：52 提交审计（`c00a4b5..175505a`）中 PR #71 未覆盖的修复簇。8 簇共 25 个属性，全部 `pass`（无新发现，`findings.md` 不变）。种子统一用 72xx 族，避免与已交付 8 簇冲突；`PA_PROP_SEED` / `PA_PROP_ITERATIONS` 覆盖实测有效（seed=777、iterations=15 重跑通过）。

每个属性都做了变异证明：临时破坏对应源码 → 属性失败并收缩出最小反例 → 手工还原（不用 git stash/reset/checkout）→ `git diff` 确认 tracked 文件零改动。24 次变异覆盖 25 个属性（空闲去重一次变异同时覆盖两个属性），见下方变异证明表。

## i. 取号单次（765d101 + 7b08597）— `take-once.test.ts`

锚点：`test/mobile.test.ts`（美团取号）、`test/follow-ups.test.ts`。契约：明确取号才带 `takeTicket`；取号任务在任何环境/权限/次数下都没有跟进路径（不重试不换路）；只读任务 retry 原样保留参数、绝不加上 `takeTicket`；取号 ack 写明「只取一次」；只问排队或明确拒绝取号不带 `takeTicket`。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| takeTicket 任务在任何环境/权限/次数下都没有跟进路径 | 7211 | 200 | pass |
| 只读任务 retry 原样保留参数、缺 goal 才补、绝不加上 takeTicket | 7212 | 200 | pass |
| 明确取号文本路由：takeTicket + 唯一店名 + ack 含「只取一次」 | 7213 | 200 | pass |
| 只问排多久或明确拒绝取号：不带 takeTicket | 7214 | 200 | pass |

要点：店名用 `测试餐厅-${n.toString(36)}店` 逐条唯一；Router 用关键词版 + ctx stub（search/recentSessions/runners 全空），不触模型。

## j. 脱敏幂等（c00a4b5 起 redact.ts）— `redaction-idempotency.test.ts`

锚点：`test/control.test.ts`（redact 测试）。契约：`redact(redact(t)) === redact(t)`；8 类密钥（sk/ak/pk/rk、GitHub、Slack、AWS、LTAI、JWT、私钥块、kv）整体消失并留对应标记；安全文本零误伤；kv 大小写/引号/Bearer 变体全脱敏。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| redact(redact(t)) === redact(t)，多层叠加不二次改写 | 7221 | 200 | pass |
| 每类唯一密钥整体消失并留下对应标记 | 7222 | 200 | pass |
| 安全文本（含 token 字样、短前缀、中文）零误伤 | 7223 | 200 | pass |
| kv 变体（大小写键名/引号/Bearer/分隔符）全脱敏 | 7224 | 200 | pass |

要点：密钥值逐条随机唯一；7222/7224 谓词带前置守卫（非法收缩输入抛 TypeError 不算反例），保证最小反例仍是合法密钥输入。

## k. 执行器回退（fd9055b + 56800a7 + b4c7fbf + a9009c5）— `executor-fallback.test.ts`

锚点：`test/control.test.ts`（执行器测试）。契约：无 DeepSeek 密钥且有 DashScope 密钥且未禁用时回退 dsh；`resolveDsh` 叠加 `--patch` 与 `PA_DSH_MODEL` 且幂等；glob 多命中取 mtime 最新；工作目录不存在先创建再运行；命令缺失的 ENOENT 给可读提示。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| 执行器回退：密钥/禁用开关全组合判定正确，resolveDsh 幂等 | 7231 | 200 | pass |
| 执行器定位：glob 多命中取最新修改，展开与排序逐条对应 | 7232 | 100 | pass |
| 执行器运行：任意不存在的嵌套工作目录先创建再运行 | 7233 | 30 | pass |
| 命令缺失时错误提示指明「命令不存在」 | 7234 | 20 | pass |

要点：真实 spawn 只用 `/bin/echo` 与临时目录；7233/7234 迭代数取小（每迭代含真实进程）；7233 谓词守卫「目录已存在」的退化收缩。

## l. zstd 多帧（fd9055b）— `zstd-multiframe.test.ts`

锚点：`test/connectors.test.ts`（dsh zstd 事件流）。契约：任意切分的多帧拼接逐字节还原；尾部半帧/垃圾字节静默丢弃只留完整前缀；可跳过帧穿插不影响数据帧；`decodeMaybeZstd` 扩展名或 magic 任一命中即解压。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| 任意字节切分的多帧拼接逐字节还原，行序与内容一一对应 | 7241 | 200 | pass |
| 尾部半帧/前置垃圾静默丢弃，只返回完整帧前缀 | 7242 | 200 | pass |
| 可跳过帧（0x184d2a50–5f）穿插其间不影响数据帧 | 7243 | 200 | pass |
| decodeMaybeZstd：扩展名或 magic 任一命中即解压，普通文本透传 | 7244 | 150 | pass |

要点：生成器产纯数据（行 token、切点、截断位、垃圾字节、skippable 参数），谓词内用 `zstdCompressSync` 确定性重建帧，收缩可重放；切点可落在 UTF-8 字符中间。

## m. 空闲去重（24a0915）— `idle-dedup.test.ts`

锚点：`test/control.test.ts`（空闲事件测试）。契约：空闲事件 externalId 用会话最后记录时间（`harness:sid:idle:${lastAt}`），服务重启后重新观测同一次空闲不重复产生事件；真正的新活动产生新键；多会话各键逐条对应自己的最后记录时间。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| 重启后重新观测同一次空闲：去重兜底，不重复入库 | 7251 | 80 | pass |
| 多会话空闲键逐条对应各自最后记录时间，新活动产生新键 | 7252 | 60 | pass |

要点：夹具 `Ingestor + ContextStore(:memory:) + ClaudeCodeConnector + control Store(:memory:, fake clock)`；重启用「移位副本」（前缀加一个空格行使行号 +16）模拟重新观测，时间戳不变故键不变。

## n. 检索降级（dbb8928，#39/#41）— `search-fallback.test.ts`

锚点：`test/search-fallback.test.ts`。契约：搜索序列恰为 [主模型] 或 [主模型, 降级模型]；仅 429/5xx/超时/网络/额度 403 触发降级，4xx/鉴权 403 不降级；降级关闭或同模型只搜一次；成功结论逐条对应；双败错误写明「改用 X 后仍未完成」与两个原因；密钥绝不残留（含轨迹证据）。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| 仅可降级错误触发换模型，序列恰好一次降级，成功结论逐条对应 | 7261 | 150 | pass |
| 双败错误写明两个原因与降级模型，密钥绝不残留 | 7262 | 150 | pass |

要点：mock `globalThis.fetch`（finally 还原），请求全指向 example.test；密钥嵌在 429/鉴权 403 错误体里，经 `errorDetail` 脱敏后进入轨迹证据——用记录型 trace 断言轨迹 JSON 不含密钥（组合错误本身丢弃 detail，只查 message 会漏）。

## o. Router 无效输出（24a0915）— `router-invalid-output.test.ts`

锚点：`test/weixin.test.ts`（Router 解析）、`test/control.test.ts`（输出解析）。契约：非 dm 事件（harness/schedule/system）的无效输出一律 `ignore(router_output_invalid)`，绝不回原始 JSON；dm 无效 JSON 给固定提示，纯文本/非 JSON 原样回复；kind-in-action 归一为 new_task（标题/ack/别名/subscribe 逐条对应）；append 仅任务列表里的 taskId 生效。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| 非 dm 事件一律 ignore，绝不把原始 JSON 回给用户 | 7271 | 200 | pass |
| dm 无效 JSON 给固定提示，纯文本/非 JSON 原样回复 | 7272 | 200 | pass |
| kind-in-action 视为 new_task，标题/ack/别名/subscribe 逐条对应 | 7273 | 200 | pass |
| append 仅任务列表里的 taskId 生效，未知 taskId 视为无效 | 7274 | 150 | pass |

要点：无效输出族区分「完整花括号但结构非法」（dm 给提示）与「非 JSON」（dm 按纯文本原样回复），两类对非 dm 都忽略。

## p. 微信 quiet 与无令牌暂存（24a0915 + 4c55f4a）— `weixin-quiet.test.ts`

锚点：`test/weixin.test.ts`（quiet 跳过、无令牌暂存）。契约：quiet 内部回执被微信渠道跳过（控制台照常），绝不暂存/补发；无令牌时问题/审批卡全留、普通通知只留最近 3 条；本人入站后按暂存顺序补发，每条带入站 context_token；被丢弃与 quiet 的唯一标记永不出现。

| 属性 | 种子 | 迭代 | 状态 |
| --- | --- | --- | --- |
| quiet 永不进微信，问题全留、普通通知只留最近 3 条，入站后按序补发 | 7281 | 40 | pass |

要点：fakeApi 模拟 iLink（与锚点同法），`setup({channel:'console+weixin'}, [weixinChannelPlugin(channel)])`；每迭代 4–12 条混合消息，标记逐条唯一；迭代数取 40（每迭代含完整 setup/teardown）。

## 变异证明表（24 次变异 → 25 个属性全部失败并收缩）

| 属性种子 | 临时变异（均已手工还原） | 最小反例（收缩后） |
| --- | --- | --- |
| 7211 | follow-ups.ts 删 `if (args.takeTicket === true) break;` | `{env:{mobile:true}, state:'failed', shop:0}` |
| 7212 | follow-ups.ts retry 分支注入 `args.takeTicket = true` | `{scenario:'meituan_queue', shop:0, instrToken:0}` |
| 7213 | router.ts 取号 ack 删「只取一次」 | `{shop:0}` |
| 7214 | router.ts 删取号否定词检查 | `{shop:0, neg:'取号'}` |
| 7221 | redact.ts kv 替换追加新可脱敏密钥（二遍再改写） | `{text:'api-key:R9m3I-Ol'}` |
| 7222 | redact.ts 注释掉 AKIA 模式 | `{text:'AKIA[已脱敏]', secrets:[aws]}`（AWS key 形反例，值已脱敏） |
| 7223 | redact.ts 加 `token` 单词过度脱敏 | `'token'` |
| 7224 | redact.ts kv 正则去 /i（大小写敏感） | `{key:'Secret', sep:':', value:'NxxgRI4a'}` |
| 7231 | runners dshUsesDashscope 删 `cfg.dashscope !== false` | `{dashscope:'present', disabled:true, …}` |
| 7232 | runners locate 排序反向（取最旧） | `{cmdToken:0, vA:0, hA:0}` |
| 7233 | runners 删 `mkdirSync(req.cwd)` | `{runToken:0, segs:[105653835]}`（spawn ENOENT） |
| 7234 | runners ENOENT 提示置空 | `{runToken:0}` |
| 7241 | connector zstdDecompressAll 改单帧解压 | `{lines:[774487181], cuts:[2133]}`（两帧丢一帧） |
| 7242 | connector 不完整帧原样输出尾部字节 | `{lines:[], cuts:[], tailCut:4}` |
| 7243 | connector 禁用 skippable 帧分支 | `{lines:[], cuts:[], skipPayload:[]}` |
| 7244 | connector decodeMaybeZstd 只看扩展名 | `{doc:{lines:[], cuts:[]}}`（.jsonl 路径装 zstd） |
| 7251+7252 | ingest.ts lastAt 回退为进程观测时间 | 7251：`{n:1, idleMinutes:1, seed:0}`；7252：`{counts:{a:1,b:1,c:1}, …}` |
| 7261 | models searchWithFallback 删 shouldFallBack 条件 | `{primary:'bad400', enabled:true, sameModel:false, …}` |
| 7262 | models errorDetail 删 apiKey 脱敏 | `{primary:'timeout', second:'auth403', qToken:0, urlToken:0}`（轨迹含密钥） |
| 7271 | router parseDecision 删 eventKind 守卫 | `{n:0, idx:0}`（'{broken json' 回给了 harness） |
| 7272 | router parseDecision 无效 JSON 原样回显 | `{n:0, idx:0, mode:'invalid-json'}` |
| 7273 | router parseDecision 删 kind-in-action 归一 | `{n:0}` |
| 7274 | router parseDecision append 无条件接受 taskId | `{n:0}`（未知 taskId 竟成功） |
| 7281 | weixin send 删 quiet 跳过 | `{msgs:[{kind:'plain', quiet:true, …}], seed:0}` |

收缩质量说明：kit 只认 AssertionError，谓词里对「收缩产生的非法输入」抛 TypeError 作前置守卫（7224/7233/7251/7252/7261/7262），避免最小反例退化成空输入；7222 不用 TypeError 守卫，而是以 `continue` 跳过无效候选（空值/已被收缩掉的密钥），收缩质量典型仍合理，但「最小反例恒为合法 secret」非严格保证；7262 另需记录型 trace 才能暴露 errorDetail 泄密（组合错误丢弃 detail）。

## 本轮未覆盖簇（延期原因）

| 簇 | 修复提交 | 延期原因 |
| --- | --- | --- |
| phone_call 补充号码重审 | eaa91c9 | 核心在 `src/plugins/workers/phone.ts` / `builtin.ts` / `router.ts`（该提交未触禁改的 `service.ts`）；行为已被 `test/phone.test.ts:76` 锚点端到端覆盖（缺号码→提问→答案合并→审批卡），本轮不重复 property 化（已覆盖类延期） |
| 召回 FTS5 / 点名 harness 加分 | 209749b / a9009c5 / fd9055b | 依赖 FTS5 launcher 与真实召回排序，夹具边界大；a9009c5 的执行器部分已由簇 k 覆盖 |
| 无线空闲截屏地址 | 56f1385 / 016237d | 涉及真实设备/截屏路径，本轮禁设备调用 |
| 手机运行器门禁 / 离开 App 不结束 | 93b5b98 / d16f7b7 | Python mobilerun 本机不可解析（已知环境边界） |
| Router 接续判定 | 2a1e682 | 审批绑定核心契约已由簇 a 覆盖 |
| 服务地址发现 / 探测超时 | fd9055b / a9009c5 | 涉及真实网络探测，本轮禁真实 API |
| 失败重试上限（通用） | 7b08597 | takeTicket 无跟进边界已由簇 i 覆盖；通用重试上限属跟进选项枚举，留待后续 |

## 验证记录（#72）

- `npm run typecheck`：exit 0。
- `npm run verify:guards`：6/6 通过。
- `node --no-warnings --test test/property/{take-once,redaction-idempotency,executor-fallback,zstd-multiframe,idle-dedup,search-fallback,router-invalid-output,weixin-quiet}.test.ts`：25 pass / 0 fail。
- `PA_PROP_SEED=777 PA_PROP_ITERATIONS=15` 重跑 3 文件：12 属性全部以 seed=777、iterations=15 通过。
- `CI=true npm test`：395 tests / 394 pass / 0 fail / 1 skip（既有 W-1），exit 0，无新增失败；其中 47 个 prop ok（22 已交付 + 25 新增）。
- 变异后 tracked 源码 `git diff` 为空；新增仅 8 个 `test/property/*.test.ts` 与本附录。
