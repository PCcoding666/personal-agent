# Personal Agent 架构（本人专用版）

## 系统架构

```mermaid
flowchart LR
    subgraph HS[本机 agent harness 的会话数据，只读]
        CC[Claude Code<br/>~/.claude/projects JSONL]
        CX[Codex<br/>thread_history SQLite / rollout zstd]
        DS[dsh<br/>zstd 事件流]
        QD[Qoder · CodeBuddy · WorkBuddy · Cursor<br/>JSONL]
        OC[OpenClaw · Hermes · opencode<br/>SQLite]
    end

    subgraph CS[控制服务（本机常驻进程）]
        IG[采集器<br/>增量读取 · 脱敏 · 归一化]
        CTX[(统一上下文库<br/>会话 / 记录 / 全文索引)]
        IN[事件持久化与去重]
        FL[程序过滤]
        SUB{已订阅话题?}
        DISP[任务编排<br/>最多 3 个 Worker]
        ST[(任务 / 检查点 / 审批<br/>操作记录 / 操作权)]
        MSG[消息发送]
        WX[微信渠道<br/>iLink 机器人接口长轮询]
    end

    R[Router 会话<br/>轻量模型 qwen-plus<br/>或离线规则版]
    W1[任务 Worker<br/>run / handoff / follow_up]
    W2[任务 Worker]
    WD[Watchdog<br/>独立定时检查]

    subgraph EX[本机 harness 执行器]
        E1[claude -p]
        E2[codex exec]
        E3[dsh --profile headless]
        E4[内置千问执行器]
    end

    MCP[MCP 只读服务<br/>context_search 等]
    UI[本地网页界面 127.0.0.1:8787<br/>命令行 pa ask]
    U((用户))

    CC & CX & DS & QD & OC --> IG --> CTX
    IG -- 会话事件：新建 / 空闲 / 恢复 / 出错 --> IN
    U --> UI --> IN
    IN --> FL --> SUB
    SUB -- 是：订阅直通 --> DISP
    SUB -- 否 --> R
    R -- 召回 --> CTX
    R -- 直接回复 / 新建 / 归入任务 --> DISP
    DISP --> W1 & W2
    W1 & W2 -- 读上下文 --> CTX
    W1 & W2 -- 审批后执行 --> E1 & E2 & E3 & E4
    W1 & W2 -- 检查点 / 审批 / 操作记录 --> ST
    DISP --> ST
    WD -. 检查进展 .-> ST
    WD -. 提醒 / 重新派发 .-> DISP
    MSG --> UI
    MSG --> WX
    WX -- 本人私聊 · 审批回复 --> IN
    WX <--> WC[微信 ClawBot<br/>腾讯 iLink 机器人接口]
    CTX --> MCP --> CC & CX & DS
```

## 时序图：跨 harness 召回并接续

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant UI as 网页界面 / pa ask
    participant CS as 控制服务
    participant R as Router 会话
    participant CTX as 统一上下文库
    participant W as Worker（handoff）
    participant H as dsh（执行器）

    Note over CS,CTX: 采集器持续把 Claude Code / Codex / dsh … 的会话增量入库
    U->>UI: 「上次 voice-bot 延迟是在哪个会话里查的，结论是什么」
    UI->>CS: 单聊事件（落库、去重）
    CS->>R: 候选事件 + 召回结果
    R->>CTX: 多词打分召回（命中提问时连带其后的回答）
    R->>U: 直接回复：Claude Code 会话「排查 voice-bot 延迟」(10-30)：静音判定 400ms…
    U->>UI: 「接续 claude 到 dsh 继续：把失败的 test_hangup 修好」
    UI->>CS: 单聊事件
    CS->>R: 候选事件
    R->>CS: 新建 handoff 任务（from=claude-code, to=dsh）
    CS->>W: 派发（占用 1 个 Worker 槽位）
    W->>CTX: 取 Claude Code 最近会话：最近记录 + 未解决错误
    W->>CS: 写接续说明到 data/handoffs/，申请审批（与执行计划哈希绑定）
    CS->>U: 审批卡片：让 dsh 在 ~/MyProject/voice-bot 执行 …
    U->>CS: 批准
    CS->>W: 从检查点继续
    W->>CS: 登记操作记录（结果不明前先标记）
    W->>H: dsh --profile headless "<接续说明 + 指令>"（该目录操作权独占）
    H-->>W: 最终回答
    W->>CS: 提交操作记录，任务完成
    CS->>U: 结果通知
```

## 时序图：会话出错后空闲 → 自动跟进

```mermaid
sequenceDiagram
    autonumber
    participant HS as Claude Code 会话文件
    participant IG as 采集器
    participant CS as 控制服务
    participant R as Router 会话
    participant W as Worker（follow_up）
    actor U as 用户

    HS->>IG: 新增记录：工具调用失败（is_error）
    IG->>CS: turn_error 事件（只入库，默认不路由）
    Note over IG: 20 分钟无新记录
    IG->>CS: session_idle 事件（errors=1，话题 ID=claude-code:<sid>）
    CS->>R: 候选事件
    R->>CS: 新建 follow_up 任务，订阅该话题
    CS->>W: 派发
    W->>U: 通知：会话「修一下 CI」已空闲，还有 1 个未解决错误；可接续到其他 harness
    W-->>CS: waiting_event，24 小时后唤醒
    HS->>IG: 用户回到会话继续修复
    IG->>CS: session_resumed → 订阅直通 → Worker 收件箱
    Note over IG: 再次空闲，errors=0
    IG->>CS: session_idle（errors=0）→ 订阅直通
    CS->>W: 从检查点继续
    W->>CS: 会话已正常结束，任务关闭
```

## 与公司版（v2 工程架构）的关系

2026-10-31 起本仓库只做本人专用版：去掉钉钉、公司邮箱、云电脑、审批流等公司侧来源与执行环境，用本机 harness 的会话数据和本机执行器替代。控制服务、Router、任务编排、审批与操作记录、Watchdog 的设计与公司版一致，后续若回到公司版，只需把来源 / 渠道 / 执行器换成相应插件。公司版的完整文档见 [Personal Agent v2 工程架构](https://claude.ai/artifact/8DHwP52sqGyeeVQZ2W5M1S)。

2026-12 起加入本人专用的云电脑：一台云端 Linux 桌面，Agent 在上面用浏览器、终端和文件执行 `computer_task`，本机经 SSH 隧道提交和回查。它是个人的执行环境，和上面说的公司侧云电脑无关，见 [云电脑](computer.md)。
