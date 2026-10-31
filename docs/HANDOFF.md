# Personal Agent 交接说明（2026-10-31 18:50 UTC）

方向：只服务本人、跑在非工作数据区域的 Personal Agent。不接钉钉和任何公司侧系统；核心是**打通本机所有 agent harness 的会话上下文**（采集 → 统一库 → 跨 harness 召回 → 派任务 / 接续 / 跟进 → 通过 MCP 回供给各 harness）。

## 代码在哪

- `/mnt/project-files/personal-agent/src-snapshot/`：当前源码快照（不含 node_modules、.git、data）
- `/mnt/project-files/personal-agent/personal-agent.bundle`：git bundle，两个提交（`git clone personal-agent.bundle personal-agent`）
- 用户 Mac 上**尚未部署代码**，只写了摸底结果 `/Users/chengpeng/MyProject/personal-agent-probe/harness-inventory.md`
- GitHub 仓库尚未创建（会话无权建库，需用户手动新建私有仓库 `PCcoding666/personal-agent`）

## 技术选型

TypeScript，Node ≥ 22.18 直接运行 `.ts`（strip-types：不能用参数属性、enum 等非可擦除语法），运行时零依赖，`node:sqlite`（含 FTS5）存储。用户 Mac 的 node 是 v26.4.0，没问题。

## 目录结构

```
src/core/        types.ts（事件/任务/决策）、plugin.ts（插件接口与注册表）、config.ts（配置 + .env 读取）
src/control/     store.ts（事件去重、任务、订阅、审批哈希绑定、操作记录、操作权租约、待发消息）
                 service.ts（控制服务：过滤、订阅直通、Router 调用、每次最多 3 个 Worker、检查点、消息）
                 filter.ts（程序过滤：本人单聊；harness 事件按信号类型 + watchPaths）
src/context/     types.ts、redact.ts（入库前脱敏）、store.ts（统一上下文库 + FTS + 游标 + renderBundle）
                 recall.ts（中英文多词打分召回）、connector.ts（HarnessConnector 接口 + 工具）
                 ingest.ts（按字节偏移增量读 JSONL，历史回灌不产生事件，会话 started/idle/resumed/error 信号）
src/router/      router.ts（LlmRouter：千问/DeepSeek，OpenAI 兼容接口；KeywordRouter：离线规则版；parseDecision）
src/watchdog/    watchdog.ts（卡住检测、提醒去重、重新派发）
src/plugins/harness/   claude-code.ts、codex.ts、generic.ts、index.ts（按配置注册）
src/plugins/runners/   CLI 执行器：claude -p / codex exec，PATH 里找到才注册
src/plugins/workers/   builtin.ts：run（审批后执行）、handoff（整理接续说明 → 可选交给另一 harness）、follow_up
src/plugins/models/    dashscope / deepseek / mock
src/plugins/channels/  console（macOS 上同时发系统通知）
src/web/         server.ts + index.html：127.0.0.1:8787 聊天界面、待审批、任务、会话列表、SSE
src/mcp/         server.ts：stdio MCP 只读服务（context_search / context_recent_sessions / context_session）
src/app.ts       组装；src/main.ts 启动入口（npm start）
scripts/demo.ts  端到端演示（全 mock）；test/*.test.ts 13 个测试
```

## 当前状态

- `npx tsc --noEmit` 通过
- `npm test`：13 个中 **10 通过，3 失败**（都是今晚刚写、未调通的，不是设计问题）：
  1. `queryTerms('voice-bot 的延迟')`：3 字中文串 "的延迟" 没切成二字词，期望 weak=['延迟']，实际 ['的延迟']。recall.ts 里 `run.length <= 3` 分支要改成也去掉首尾虚词或统一切 bigram
  2. Router 离线版测试：很可能同一原因导致召回为空（`/silence_duration_ms/` 断言失败），修 1 后再看
  3. 会话空闲→跟进→恢复后自动关闭：demo 第 7 步显示 follow_up 任务没建出来；怀疑 `Ingestor.onActivity` 的 `newFile` 判断或 `checkIdle` 后 KeywordRouter 对 `session_idle` 事件的 `payload.errors` 取值。需单步看 `control.logLines`
- `npm run demo` 前 6 步正常（采集、召回、派任务审批执行、接续到 codex）
- 本机真实会话、真实模型、真实 `claude -p` 都**没有实测**（云端容器访问不到 DashScope，也没有 harness 命令）

## Mac 上各 harness 的真实存储（摸底结论，详见 harness-inventory.md）

| harness | 位置 | 格式 | 规模 | 当前连接器 |
|---|---|---|---|---|
| Claude Code | `~/.claude/projects/<slug>/<sid>.jsonl`（+ `<sid>/subagents/agent-*.jsonl`） | JSONL | 157 文件 435M | ✅ claude-code.ts（已排除 agent-* 文件，可考虑纳入） |
| Codex | `~/.codex/sessions/.../rollout-*.jsonl.zst`（963/1081 是 **zstd 压缩**）；更好的来源 `~/.codex/thread_history_1.sqlite` 的 `thread_items`（已结构化）和 `state_5.sqlite` 的 `threads` | zstd JSONL + SQLite | 2.4G | ⚠️ codex.ts 只能读未压缩 `.jsonl`；建议改为读 SQLite（只读 `?mode=ro`） |
| DeepSeek dsh 0.2.1 | `~/.dsh/sessions/<slug>/session-<uuid>/session[.v4].jsonl.zstd`；`storages/session_projcache/sessions/*.json` 有标题/todos/plan | zstd 事件流 `{type,seq,time,data}` | 3 会话（2 空） | ❌ 需 zstd 解压 + 专用解析（user/message、assistant/message、tool/call、tool/result） |
| Qoder CLI | `~/.qoder/projects/<slug>/<uuid>.jsonl` | 与 Claude Code 同构 | 763 文件 430M | 可直接复用 ClaudeCodeConnector（换 root） |
| CodeBuddy / WorkBuddy | `~/.codebuddy/projects/`、`~/.workbuddy-ai/projects/` | Responses item JSONL（message/function_call/function_call_result） | 41 / 21 文件 | 需一个新 adapter |
| OpenClaw | `~/.openclaw/agents/<agent>/agent/openclaw-agent.sqlite` 的 `transcript_events`（event_json 或 zstd BLOB） | SQLite | 1.9G | 需 SQLite adapter；排除 secret/auth 表 |
| Hermes | `~/.hermes/state.db`（sessions / messages，自带 FTS） | SQLite | 37 会话 | 需 SQLite adapter；排除 request_dump_* |
| Cursor | `~/.cursor/projects/<slug>/agent-transcripts/*.jsonl`（无时间戳/ID） + `state.vscdb` | JSONL + KV | 6 文件 | 低优先 |
| opencode | `~/.local/share/opencode/opencode.db` | SQLite | 18 会话 | 低优先 |
| Gemini CLI、Antigravity、Kiro（1 月停用） | — | — | 无有效对话 | 不接 |

Node zstd：Node 22.15+ 有 `zlib.zstdDecompressSync`，Mac 的 v26 可用，不需要外部依赖。

必须排除：`auth.json*`、`.credentials.*`、`oauth_creds.json`、`*.key`、`keyblob`、`Cookies`、`request_dump_*`、各 SQLite 的 secret/auth/credential/account 表。不要扫 `~/.openclaw/logs/`（63G）和 `~/.codex/logs_2.sqlite`。

## 下一步（建议顺序）

1. 修 3 个失败测试；把代码放到 Mac `~/MyProject/personal-agent`，`npm install && npm test && npm start` 实测真实 `~/.claude` 采集
2. Codex 连接器改读 `thread_history_1.sqlite`（只读模式）；dsh 连接器（zstd + 事件流）；Qoder 复用 Claude 连接器
3. 真实 Router：Mac 上 `DASHSCOPE_API_KEY`（`envFiles` 默认会读 `./.env` 和 `../voice-bot/.env`）；没有就自动用离线规则版
4. 验证 `claude -p ... --output-format json` 与 `codex exec` 的真实参数（runners/index.ts 里是按记忆写的，`claude`/`codex` 在用户 shell PATH 里**不存在**，由 App 内置二进制提供，要找实际路径或在 `config.runners` 里指定 `command`）
5. MCP 注册：`claude mcp add personal-context -- node --no-warnings ~/MyProject/personal-agent/src/mcp/server.ts`
6. 建 GitHub 私有仓库并推送

## 已知设计假设（写进 README 时要说明）

- 只有一个 owner（`config.owner`），无多租户
- 默认只把 `session_idle` 信号交给 Router；`session_started`/`turn_error` 只入库
- 所有 run/handoff 执行前都要审批（审批与执行计划哈希绑定，30 分钟过期）；操作记录先标 unknown 再 commit，重启后不自动重跑
- 同一工作目录同时只允许一个任务运行 harness（`workspace:<cwd>` 租约）
