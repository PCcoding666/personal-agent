# Issue 8 真机验收准备结论（归档）

结论时间：2026-12-26（本机时区）。代码基线：`f022f3b`（PR #120 合入 main 的 squash）。

## 最终处置

- Owner 拍板：**issue 8 降级，不再进行微信真机验收，issue 8 由协调者直接关闭**。
- 本次只完成**非设备准备、自动化基线、清理与归档**；没有进入真机阶段，没有连接或操控红米，没有启动 8789 测试服务，没有修改 8788 常驻服务及其数据。
- 因此本报告不构成“issue 8 真机验收通过”；issue 8 的锁屏续跑/附近餐厅候选等真机项均未在本轮实测。

## 模型映射（owner 要求：6.3 Astra + persistent + Fast）

- 注册表：`~/.codex/models_cache.json` 中唯一匹配 `slug = gpt-6.3-astra`。
  - persistent：`supported_reasoning_levels` 包含 `{"effort":"persistent","description":"Keep working on long-running tasks"}`。
  - Fast：`service_tiers` 为 `[{"id":"priority","name":"Fast",...}]`，另有 `additional_speed_tiers: ["fast"]`。
- 全局配置 `~/.codex/config.toml` 为 `model="gpt-6.3-astra"`、`service_tier="priority"`、`model_reasoning_effort="ultra"`；
  未修改全局配置。测试 adapter 每次调用显式传 `--effort persistent --service-tier priority`。
- 实测一次最小工具调用成功（9.76s，codex-cli 0.180.0-alpha.5.1）：返回工具调用 `answer({"value":"pong"})`；
  `model-calls.jsonl` 记录 `requestedModel=gpt-6.3-astra`、`reasoningEffort=persistent`、`serviceTier={id:priority,name:Fast}`、无错误。
- 测试服务配置将所有 LLM 调用统一指向该 adapter；Router 使用 `keyword` 确定性规则，不调用其他模型。
- 说明：为让本机 Codex CLI 访问 ChatGPT 计划，adapter 进程需带本机 ClashX 代理（`http://127.0.0.1:7890`）；代理地址不是密钥，未归档任何凭据。

## 已准备并在归档中保留的内容

- `TEST_PLAN.md`：TC-00..05 逐项用例、触发命令、通过标准、证据清单、owner 微信一步清单、清场步骤与已知风险。
- `issue8_ctl.mjs`：隔离测试服务的 health/state/tasks/session/chat/task/wait/pause/resume/answer/followup/approve/cancel/live-dispatch/proxy-mode/adapter 辅助命令。
- `astra_adapter.py` + `start_adapter.sh`：显式 `gpt-6.3-astra / persistent / priority(Fast)` 的 loopback chat-completions 适配器与启动脚本。
- `portal_fault_proxy.py`：故障注入代理（pass/drop/503/hang/slow/forward-drop/forward-503，按路径规则与 skip），用于网络失败、响应丢失与读取超时验证。
- `device_tools.py`：放行后才会执行的 preflight/status/cleanup（强制 `--confirm-released` 闸门；含 Tailscale、Portal token、鉴权 `/device_status`、`X-Request-ID`/`Server-Timing`、网络 ADB 序列号、scrcpy 基线、`target_display=0` 清理）。
- `snapshot_task.sh`：无头 Chrome 截取 `/tasks#<taskId>` 页面证据。
- `start_service.sh` / `stop_service.sh`：只操作隔离测试服务（8789/独立 DB），拒绝操作 8788。
- `config.test.json` / `config.portal.json` / `config.fault.json`：三种隔离配置模板（Tailscale-only，`usbSerial` 清空；`config.test.json` 指 `test.env` 与门户 token 的本机路径，归档中不含 `test.env`/`adapter.key`）。
- `evidence/prep-baseline.json`、`model-calls.jsonl`：模型解析、哈希基线、Tailscale peer 离线状态与模型探测审计（无凭据/屏幕内容）。

## 准备阶段实测结果

- 自动化基线（Node 24/26 + Python 3.13，f022f3b）：
  - TS 定向 83/83 通过（附近餐厅、附近卡片/发件箱/选择、mobile-runtime、follow-ups、phone-health、mobile-transport、two-phase-mobile、task-traces）。
  - Python 定向 93/93 通过（nearby_restaurants、scene_frame、portal_availability、trace、mobile_transport、policy）且 `test_run` 78/78 通过。
  - `npm run typecheck` 通过；`npm run verify:guards` 通过。
- 隔离测试服务：曾在 8789 用 `config.test.json`/`config.portal.json`/`config.fault.json` 依次启动验证 `/api/state` 正常；之后已停止并清理。
- 8788 基线：准备与收尾时 PID 21476 仍存活、`/api/state` 返回 200；未修改其进程、端口或数据。
- 受保护配置哈希在准备与收尾保持一致（`~/.codex/config.toml`、`~/.codex/models_cache.json`、`~/MyProject/personal-agent/config/config.json`）。
- Tailscale 实测（准备时）：本机 `100.72.103.47` 在线；红米 `100.86.1.119`（redmi-note-14-pro）offline（last seen `2026-12-25T04:51:59Z`）；8788 的 `phone-health.json` 显示 portal/adb unreachable。未尝试连接手机。

## 发现的差距与风险（未进入真机，未验证修复）

1. **回归测试缺口（代码层面确认）**：main（f022f3b）缺少锁屏提醒去重与同任务恢复的自动化测试；旧未合并分支 `codex/issue-8` 有 `test/screen-unlock.test.ts`，但未合入 main。PR #120 自身报告也把“完整回归测试与真机 Tailscale 验收”列为残留。
2. **微信通道冲突**：8788 常驻服务运行 d1c2bc7，独占当前唯一 PA 微信绑定凭证并持续长轮询；隔离服务若复用凭证会抢消息并可能双派单到同一设备。因 issue 8 降级，该问题不再处理。
3. **真机前置未完成**：红米 Tailscale 当时离线；Portal 的 `/device_status` 与 ProbeTrace 头需在设备上由 preflight 确认；未安装/清理任何 APK 或数据。
4. **未做事项**：锁屏实际续跑、附近餐厅真机候选、网络超时真机证据、手动接管/写保护真机、缺失字段/截图真机回归、Task 页与微信对照、清场脚本真机执行，均未发生。

## 收尾清理

- 已停止 8792 的 Astra adapter 进程并确认无残留 `astra_adapter` / `portal_fault_proxy` / `issue8-真机验收/src/main.ts`（8789）进程与监听端口。
- 已清理隔离运行临时产物：`pa.db*`、`pa.log`、`server.json`、`pa.pid`、`adapter.key`、`test.env`、`adapter.pid`、`adapter-port`、`adapter.log`、`proxy_mode.json`、`start-config.*.log`、`__pycache__`；未触碰 8788 与其数据目录。
- 未执行任何手机命令；未操作 GitHub issue（由协调者关闭）；未开 PR、未合入 main。
- 归档提交位于新分支 `archive/issue8-acceptance-prep`（仅保留准备材料，见该分支提交）；具体 commit 见协调者回报。
