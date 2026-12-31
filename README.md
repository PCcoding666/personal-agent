<div align="center">

**简体中文** · [English](README.en.md)

# Personal Agent

**只服务本人的全栈个人 AI 助手 —— 全双工实时语音 · 跨 10 大编码助手统一记忆 · 后台虚拟屏操控安卓真机 · 云端 Linux 桌面 · 微信 / Web 工作台**

**[🤖 一句话交给 Agent 自动配置](#one-sentence-setup)** · **[🚀 快速上手](#quick-start)** · **[🎙️ 全双工语音工作台](#live-workbench)** · **[🛡️ 安全与审批护栏](#safety-and-privacy)**

[![CI](https://github.com/PCcoding666/personal-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/PCcoding666/personal-agent/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](#prerequisites-and-limits)
[![Python](https://img.shields.io/badge/Python-3.13-3776AB?style=for-the-badge&logo=python&logoColor=white)](#prerequisites-and-limits)
[![MCP](https://img.shields.io/badge/MCP-personal--context-0969da?style=for-the-badge)](#use-with-ai-agents)

[一句话配置](#one-sentence-setup) · [核心能力](#core-capabilities) · [架构原理](#architecture) · [快速上手](#quick-start) · [接入 AI Agent (MCP)](#use-with-ai-agents) · [手机连接与安全护栏](#safety-and-privacy) · [评测与验证体系](#bench-and-verify) · [命令参考](#command-reference) · [环境要求与限制](#prerequisites-and-limits) · [常见问题](#faq)

</div>

---

<a id="one-sentence-setup"></a>

## 🤖 一句话交给 Agent 自动配置

复制下面这句话发给 Codex、Claude Code 或 Antigravity，即可在本地克隆、自检环境并启动工作台：

```text
帮我克隆并启动 https://github.com/PCcoding666/personal-agent：检查本机 Node.js 24+ 与 Python 3.13，执行 npm ci，复制 .env.example 为 .env（如未填写 DASHSCOPE_API_KEY 先提醒我），运行 npm run verify 确认护栏与本地单测通过，用 ./bin/pa status 查看本机已接入的编码助手会话，最后启动 ./bin/pa 并告诉我 http://127.0.0.1:8787/lab 是否就绪。
```

> [!IMPORTANT]
> **个人域红线：** 本项目**只服务个人本人**，统一只读采集本机编码助手会话上下文（入库前自动脱敏），仓库级护栏（`npm run verify:guards`）强制禁止接入公司侧系统。
>
> **默认带安全护栏：** 不同于不做拦截的裸控工具，Personal Agent 内置两阶段预览-审批协议、私密证件防落库与本机 Keychain 代理、访客权限隔离，以及付款/定金/注销硬拦截。

更偏好手动执行？按下方[快速上手](#quick-start)四步操作即可。

---

<a id="core-capabilities"></a>

## ✨ 核心能力

<a id="live-workbench"></a>

### 1. 全双工实时语音工作台（`/lab/live`）+ 语音输入润色（`/lab`）

- **全双工实时语音前脑（`/lab/live`）**：仅本机管理员可用，纯真实 PA 链路（无 Mock），支持三大实时语音 Provider 自由切换：
  - **OpenAI Live**（`gpt-live-1.2` / `gpt-live-1.2-quip`）
  - **Gemini Live**（`gemini-live-duplex-1` / `gemini-4-live`）
  - **百炼 WebRTC**（`qwen3.8-omni-flash-realtime` / `qwen3.5-omni-flash-realtime` / `qwen3.5-omni-plus-realtime`，自动拦截将 `sk-sp-` Token Plan 密钥误用于实时语音）
- **边聊边异步派活**：前脑通过非阻塞工具桥直连 `ControlService`（`recall_context`、`dispatch_task`、`get_task_status`、`cancel_task`、`resume_task`、`get_phone_screen`），真实任务状态与出站事件通过 SSE 实时回灌语音会话。
- **类 ChatGPT 语音输入与 Typeless 二遍去口水词（`/lab`）**：在文字工作台口述指令时，自动清理语气词、口吃重复并合并口头改口（如「查明天，不对，后天去杭州的机票」→「查后天去杭州的机票」），绝不擅自替你回答；离线或超时自动回退确定性规则清理（[`src/web/lab-voice-polish.ts`](src/web/lab-voice-polish.ts)）。

### 2. 跨 10 大编码助手的统一只读记忆

自动探测并只读索引本机 **10 种** Agent Harness 的历史会话到 SQLite FTS5，随时回答「我之前在哪讨论/改过 X」：

- `claude-code` · `codex` · `dsh` · `qoder` · `codebuddy` · `workbuddy-ai` · `cursor` · `hermes` · `opencode` · `openclaw`
- 仓库静态护栏校验所有外部连接器**只读零写盘**，入库前自动脱敏密钥与私密文本。
- 个人生活偏好（`./bin/pa prefs`）仅向主人 Router 注入，与访客会话及私密凭据严格隔离。

### 3. 后台虚拟屏操控安卓真机 + 跨应用编排

- **后台虚拟屏运行**：通过 `scrcpy` 虚拟屏在后台操控真实安卓 App，**锁屏可跑、不占手机主屏**；遇到登录页、行为分析滑块或支付页时自动停机并移交人工处理。
- **跨应用多步 Orchestrator**：串联手机 App、云电脑与公开检索，结合运行时健康探测（`runtime-health`）与已安装 App 感知，在手机离线或 Portal 超时时阻止盲派。
- **多端统一触达**：同一套 `ControlService` 同时接通本地工作台（`/lab`）、全双工语音（`/lab/live`）、任务轨迹页（`/tasks`）、命令行（`./bin/pa`）与 **微信 ClawBot**（`./bin/pa weixin login` 扫码绑定，结果可渲染结构化卡片回传）。

<details>
<summary>查看真机结果卡片示例（微信侧 / Web 工作台）</summary>

<div align="center">
<img src="docs/superpowers/specs/nearby-card-examples/weixin.png" alt="微信侧结果卡片示例" width="320" loading="lazy" />
<img src="docs/superpowers/specs/nearby-card-examples/workbench.png" alt="Web 工作台结果卡片示例" width="420" loading="lazy" />
<br />
<sub>左：微信侧结果卡片示例 · 右：本地工作台结果卡片示例</sub>
</div>

</details>

### 4. 云端 Linux 桌面（`src/computer/`）

可选部署一台云端 Ubuntu 桌面（[`deploy/computer/`](deploy/computer/)），让 Agent 通过真实 Chrome（CDP）与终端在云端执行长耗时任务，本机合盖或断网后继续运行；工作台 `/computer` 支持查看实时画面，遇到登录或验证码时随时 **手动接管 / 交还**（`takeover` / `handback`），并硬拦截回环、RFC1918、Tailscale CGNAT 与云元数据私网地址。

---

<a id="architecture"></a>

## ⚙️ 系统架构与工作原理

```mermaid
flowchart LR
  subgraph ENTRY["1 · 多端入口"]
    LAB["Web 工作台 (/lab + 语音润色)"]
    LIVE["全双工语音前脑 (/lab/live)"]
    WX["微信 ClawBot (扫码绑定)"]
    CLI["命令行 (./bin/pa)"]
    MCP["MCP 服务 (personal-context)"]
  end

  subgraph CORE["2 · 控制、记忆与隐私内核"]
    CTRL["ControlService · 审批闸门 · req_12hex 追踪"]
    RTR["Router + 跨应用 Orchestrator + Watchdog"]
    CTX["SQLite FTS5 上下文库 (10 Harness 只读采集 + 脱敏)"]
    PRIV["私密过滤 (DICP ∪ Cf ∪ U+2800) + Keychain 代理"]
  end

  subgraph EXEC["3 · 多设备执行层"]
    MOB["Android 真机 (USB / 无线虚拟屏 / Portal + policy.py)"]
    CMP["云电脑 Linux 桌面 (Chrome CDP + 接管/交还)"]
    HRN["本机 Harness Runner / 公开检索"]
  end

  subgraph VER["4 · 评测与验证闭环"]
    BENCH["pa bench (redmi-40 真机 GUI · miu-23 API 仿真)"]
    GUARD["pa verify (guards · smoke · mutations · visual E2E)"]
  end

  LAB --> CTRL
  LIVE --> CTRL
  WX --> CTRL
  CLI --> CTRL
  MCP --> CTX

  CTRL --> PRIV
  CTRL --> RTR
  RTR <--> CTX
  RTR --> MOB
  RTR --> CMP
  RTR --> HRN

  MOB -.-> BENCH
  CTRL -.-> GUARD
```

| 核心能力 | 实现机制 | 带来的价值 |
| :--- | :--- | :--- |
| **全链路可观测性** | 每次请求分配 `req_<12hex>`，贯穿入库、Router、多轮追问与手机产物目录；支持 `/tasks`、`/api/requests` 与 `./bin/pa trace` 只读检索。 | 任一任务失败可在秒级回溯到具体 UI 快照、工具调用与步骤耗时。 |
| **通用手机安全 Policy 下沉** | [`scripts/mobile/policy.py`](scripts/mobile/policy.py) 统一承载受保护控件拦截、弹窗/登录墙分类、支付/定金硬拦截、位移重绑与跨应用白名单；[`scripts/mobile/gui_verification.py`](scripts/mobile/gui_verification.py) 与 [`scripts/mobile/run.py`](scripts/mobile/run.py) 处理行为滑块与验证屏障直接移交。 | 避免把安全约束散落在提示词里，模型换代或换用弱模型时底线不漂移。 |
| **私密资料零落库** | `looksLikePrivateIdentity` 覆盖 NFKC 全角、空格拆号与完整不可见字符剥离面（`Default_Ignorable_Code_Point ∪ Cf ∪ {U+2800}`）及 `parseIdentity(normalized)`；实名填写走 macOS 原生弹窗 + Keychain 代理。 | 身份证、护照号、密码、验证码在落 `events` 表前直接过滤，不进历史库也不给模型留明文。 |
| **三级自适应手机传输** | 按 USB → 网络 ADB 虚拟屏 → 鉴权 Portal 主屏自动降级，并强校验设备序列号。 | 拔线或切无线仍可继续执行，且绝不误操作另一台手机。 |
| **可复现双模评测与护栏** | `pa bench` 统一管理真机 GUI（40 题）与 API 仿真（23 题）；`pa verify` 强控静态架构、审批变异与双侧无头 Chrome 视觉回归。 | 每次改动都能用同一把尺子验证“没把护栏改坏、没把通过率改退”。 |

更多入口与验收契约见 [`docs/feature-map.json`](docs/feature-map.json)。

---

<a id="quick-start"></a>

## 🚀 快速上手

### 1. 环境与安装

需要 **Node.js 24+**（原生 TypeScript 执行与 `node:sqlite`）；如需操控安卓真机，另需 **Python 3.13** 与 `adb`。

```bash
git clone https://github.com/PCcoding666/personal-agent.git
cd personal-agent
npm ci
```

如需启用安卓真机控制，按默认配置路径（`mobile.python = data/mobile/venv/bin/python`）创建 Python 3.13 虚拟环境并安装手机端依赖：

```bash
python3.13 -m venv data/mobile/venv
data/mobile/venv/bin/pip install -r scripts/mobile/requirements.txt
```

### 2. 配置密钥与配置文件

密钥**只放在环境变量**中，绝不写入配置文件：

```bash
cp .env.example .env
# 在 .env 中填入 DASHSCOPE_API_KEY
# 如需启用 /lab/live 全双工语音：
#   - bailian-webrtc：需标准 DASHSCOPE_API_KEY（非 sk-sp-）+ DASHSCOPE_WORKSPACE_ID（或 PA_REALTIME_API_KEY / PA_REALTIME_WORKSPACE_ID）
#   - openai-live / gemini-live：按需配置 OPENAI_API_KEY / GEMINI_API_KEY
```

如需自定义端口、手机连接、审批策略或云电脑，复制模板并编辑 `config/config.json`（不创建时自动使用内置默认值；完整字段契约见 [`src/core/config.ts`](src/core/config.ts) 与 [`config/config.example.json`](config/config.example.json)）：

```bash
cp config/config.example.json config/config.json
```

### 3. 启动常驻服务与本地工作台

```bash
./bin/pa          # 启动常驻服务：采集本机 Harness 上下文 + 本地工作台 + Watchdog
```

启动后默认开放：
- **本地工作台**：`http://127.0.0.1:8787/lab`（对话、语音输入润色、审批卡、偏好管理）
- **全双工语音工作台**：`http://127.0.0.1:8787/lab/live`（仅本机管理员）
- **任务与全链路轨迹**：`http://127.0.0.1:8787/tasks`
- **云电脑控制台**：`http://127.0.0.1:8787/computer`

也可用单次命令行快速验证：

```bash
./bin/pa status                  # 查看已发现的本机 Harness、会话数与执行器
./bin/pa ask "我最近在做什么？"   # 向运行中的服务提问（服务未开时单次回答）
```

### 4. 可选：绑定微信 ClawBot

```bash
./bin/pa weixin login            # 扫码绑定微信 ClawBot（凭证存本地 data/weixin/）
./bin/pa weixin status           # 查看连接状态
```

---

<a id="use-with-ai-agents"></a>

## 🤖 接入其他 AI Agent（MCP 服务）

内置 stdio JSON-RPC 2.0 MCP 服务 [`src/mcp/server.ts`](src/mcp/server.ts)（`serverInfo.name: personal-context`），让 Claude Code、Codex、Cursor 等任意 MCP 客户端直接检索你本机跨 10 大编码助手的历史上下文：

```bash
# 注册到 Claude Code
claude mcp add personal-context -- node --no-warnings /path/to/personal-agent/src/mcp/server.ts

# 或直接本地调试启动
npm run mcp
```

| MCP 工具 | 功能说明 | 写入权限 |
| :--- | :--- | :---: |
| `context_search` | 跨本机所有已采集 Agent Harness 的历史会话做 FTS5 检索（支持按 `harness` 与 `limit` 过滤） | 只读 |
| `context_recent_sessions` | 列出最近的跨 Harness 会话清单（支持按 `harness` 和工作目录前缀 `cwd` 过滤） | 只读 |
| `context_session` | 读取指定或最近一个会话的尾部记录与未解决错误，渲染为可接续的上下文说明 | 只读 |

---

<a id="safety-and-privacy"></a>

## 🛡️ 手机连接与安全护栏

### 同一台手机自动切换连接

把 `mobile.device` 设为手机的 Portal 地址，配置对应的 `mobile.tokenFile`，把 `mobile.usbSerial` 设为这台手机的 USB 序列号。使用后台虚拟屏时，再设置 `mobile.virtualDisplay` 为 `true`、`mobile.adbSerial` 为同一手机的网络 ADB 地址。只配置 USB 序列号作为 `device` 的旧配置仍然固定走 USB。

每次任务开始时，PA 优先使用指定 USB 手机。拔线后尝试网络 ADB，核对序列号再创建虚拟屏。网络调试不可用时，PA 改用经过鉴权的 Portal 主屏，操作前需要解锁。序列号不匹配会停止操作。涉及写入的任务中途断线不会自动重做。

### 两阶段预览-审批-受限写入协议

| 操作类型 | 主人默认行为 | 开关与访客边界 |
| :--- | :--- | :--- |
| **纯只读手机预览** | 默认免审批直接执行 | 设 `approval.previewAuto=false` 恢复人工审批；访客不享受免审批（保留审批卡片确认，写入与非手机任务仍需主人审批） |
| **主人明确要求的加购 / 结算预览 / 免付费预订** | 先核对预览结果，再告知并执行 | 设 `approval.writeAuto=false` 恢复人工审批；**访客硬禁止** |
| **餐厅取号（`takeTicket`）** | 保留人工审批 | 访客仅允许只读查询，不能取号 |
| **付款 / 定金 / 叫车下单 / 抢票 / 注销 / 密码输入** | **始终硬拦截**，移交本人处理 | 不可通过配置绕过 |

### 隐私防线与访客隔离

- **私密信息不落库**：私信和指令在进入数据库前经过 `looksLikePrivateIdentity` 过滤，覆盖全角字符、空格拆号以及全部 4207 个不可见格式码点（`DICP ∪ Cf ∪ {U+2800}`）插在号码或「姓名|证件种类|号码」字段间的绕过手法。
- **访客邀请码隔离**：通过 `./bin/pa invite create` 颁发一次性访客码，按访客粒度控制有效期、允许打开的手机 App 白名单及上下文访问权限；吊销（`invite revoke`）后立即踢线并取消其进行中的任务。

---

<a id="bench-and-verify"></a>

## 📊 评测体系与仓库验证

### 双 Runner 评测集（共 63 题）

| Suite | Runner | 题数 | 说明 |
| :--- | :--- | :---: | :--- |
| **`redmi-40`**（[`benchmarks/mobile/redmi-40/`](benchmarks/mobile/redmi-40/suite.json)） | `gui`（安卓真机） | 40 题 | 覆盖 B 站、微博、今日头条、美团、大众点评、京东、淘宝、携程、高德地图、QQ、汽车之家等单 App 与跨 App 真机任务 |
| **`miu-23`**（[`benchmarks/life/miu-23/`](benchmarks/life/miu-23/README.md)） | `api-sim`（接口仿真） | 23 题 | 接入上游 `MiuLifeBench-Lite`（含 19 个国内生活仿真 App，本仓 `suite.json` 映射 18 个）与分寸裁判，无真机也可复现；默认 `--judge`/`--sim` 为 `gpt-6.2-sol`，仅用百炼密钥时需显式传 `--judge`/`--sim` 指定百炼支持的模型；设 `PA_NO_JUDGE=1` 仅跳过模型裁判走纯规则计分，仍需传 `--sim` 指定用户模拟器模型 |

```bash
# 运行评测 / 独立复评 / 查看汇总
./bin/pa bench run --suite redmi-40 --cases OL-01,RM-02 --name demo-run
./bin/pa bench verify demo-run --json
./bin/pa bench report demo-run

# 生成全集离线 review HTML（零外部依赖，stdlib-only）
python3 scripts/bench-review-report.py     # 输出 docs/bench-review.html
```

### 仓库级验证管道（`npm run verify`）

```bash
npm run verify
# 依次执行：
#   1. npm run typecheck         — TypeScript 严格类型检查
#   2. npm run verify:guards     — 10 项静态护栏（分层边界、零泄露、只读连接器、Feature Map、题集契约、微信测试隔离等）
#   3. npm run verify:smoke      — 四题冒烟预检（--dry-run，不连真机不扣费）
#   4. npm run verify:mutations  — 审批策略变异测试（确认漏掉任一默认写入授权均能被检出）
#   5. npm test                  — 全量 Node 单元、集成与零依赖性质测试
```

完整的本地验证、四题离线复核、审批变异及 PR 前后对比无头 Chrome 视觉回归规范见 [验证与复评指南（`docs/verification.md`）](docs/verification.md) 与 [`AGENTS.md`](AGENTS.md)。

---

<a id="command-reference"></a>

## 📖 命令参考

全局可选参数：`--config <路径>`（默认读取 `config/config.json`，不存在时使用内置默认配置）。

### 常驻服务、对话与追踪

- **`./bin/pa`** / **`./bin/pa serve`** — 启动常驻服务、本机 Harness 采集器、Watchdog 与本地工作台（默认 `http://127.0.0.1:8787/lab`）。
- **`./bin/pa ask "<问题或任务>"`** — 向运行中的服务提问或派任务（服务未开时在本进程单次回答）。
- **`./bin/pa status`** — 查看已接入的本机 Harness、会话数与可用执行器。
- **`./bin/pa approve <审批ID>`** / **`./bin/pa reject <审批ID>`** — 批准或拒绝待审批任务。
- **`./bin/pa prefs [show|init|path|add <内容>|set <全文>]`** — 查看或编辑个人生活与工具偏好（自动拦截敏感凭据）。
- **`./bin/pa trace <ID> [--json]`** / **`./bin/pa trace --recent [N] [--json]`** — 按 `requestId` / `taskId` / `traceId` / 手机运行目录只读检索全链路轨迹。
- **`./bin/pa events list|track <任务ID>|stop <任务ID>`** — 查看或启停跟踪事项。

### 微信与访客管理

- **`./bin/pa weixin login|status|logout`** — 扫码绑定、查看状态或解除微信 ClawBot 绑定。
- **`./bin/pa invite create <备注名> [--days N] [--context] [--no-screen] [--apps 美团,淘宝]`** — 生成访客邀请码（仅展示一次）。
- **`./bin/pa invite list`** / **`./bin/pa invite revoke <邀请ID>`** / **`./bin/pa invite apps <邀请ID> <应用,应用>`** — 查看、即时吊销访客或调整其手机应用白名单。

### 安卓真机

- **`./bin/pa mobile doctor`** / **`health`** / **`watch-portal`** — 检查手机连接、Portal/ADB/无障碍/省电策略健康状态或持续巡检无线 Portal。
- **`./bin/pa mobile run "<目标>" [--app "<应用名称>" | --current]`** — 在真机上执行自然语言任务（遵循安全与两阶段写入协议）。
- **`./bin/pa mobile queue "<目标>" --restaurant "<门店>" [--party-size 4]`** — 只读查餐厅等位。
- **`./bin/pa mobile form [--app "<应用名称>"]`** — 填写手机当前表单（实名信息走本机私密代理）。

### 云电脑

- **`./bin/pa computer status|run|show|open|takeover|handback|stop`** — 查看云端 Linux 桌面状态、派发浏览器/终端任务、打开实时画面或手动接管/交还（`./bin/pa computer help` 查看完整参数）。

### 评测与验证

- **`./bin/pa bench run|pending|grade|verify|report|import|list`** — 运行真机或仿真评测、独立复评、评分与生成对照报告。
- **`./bin/pa verify guards|pr-gate|smoke|visual|html-check`** — 运行仓库护栏、PR 报告门禁、四题冒烟预检或无头 Chrome 前后对比视觉回归。

---

<a id="prerequisites-and-limits"></a>

## ⚠️ 环境要求与限制

- **运行时版本**：强制 **Node.js 24+**（依赖内置 TypeScript 与 `node:sqlite` FTS5）及 **Python 3.13**（手机端执行脚本）。
- **macOS 原生组件**：Keychain 私密代理（[`scripts/private/`](scripts/private/)）与缩略图压缩（`sips`）依赖 macOS；纯 Web/MCP/仿真评测链路在 Linux CI 同样可运行。
- **国产安卓 ROM 安全限制**：在小米 / Redmi / POCO 设备上需在开发者选项开启 *USB 调试（安全设置）*；银行、支付、密码页受 Android `FLAG_SECURE` 限制会呈黑屏，系统会自动停机并移交你在手机上亲自完成。
- **百炼 WebRTC 实时语音密钥**：`/lab/live` 的 `bailian-webrtc` 同时需要标准 DashScope API Key 与 `DASHSCOPE_WORKSPACE_ID`（或 `PA_REALTIME_API_KEY` / `PA_REALTIME_WORKSPACE_ID`），不支持将 `sk-sp-` Token Plan 密钥直接用于实时语音（后端会主动拦截并给出清晰提示）。
- **个人域边界**：严禁接入公司侧办公系统，仓库 CI 与本地 `verify:guards` 会对此执行自动检查。

---

<a id="faq"></a>

## ❓ 常见问题

<details>
<summary><strong>Personal Agent 和纯手机投屏/裸控工具（如 SkyPhone）有什么区别？</strong></summary>

两者定位互补：SkyPhone 专注极低延迟的零转码 WebRTC 音视频直通控机（无内置拦截）；Personal Agent 面向**个人多端总控与日常安心托管**——把跨 10 大编码助手的长期上下文、`/lab/live` 全双工语音前脑、微信入口、云电脑和安卓真机统一在同一个带审批与隐私护栏的 `ControlService` 里，强调后台虚拟屏运行、两阶段受限写入、私密证件零落库以及可复现评测验证。

</details>

<details>
<summary><strong>为什么遇到滑块、验证码或支付页时会自动停下来？</strong></summary>

这是刻意设计的安全与体验边界：弹窗/登录墙和支付/定金页由 `policy.py` 拦截，行为分析滑块与短信验证码等验证屏障由 `gui_verification.py` 与 `run.py` 直接识别并暂停移交人工，既避免反复无效点击触发账号风控，也确保资金与账号操作始终由你本人确认。

</details>

<details>
<summary><strong>可以让 Claude Code / Codex 直接查我之前在别的工具里聊过的内容吗？</strong></summary>

可以。先启动 `./bin/pa` 让后台只读采集器建好本地 SQLite FTS5 索引，再按上方 [接入 AI Agent (MCP)](#use-with-ai-agents) 注册 `src/mcp/server.ts`，Claude Code / Codex 即可调用 `context_search`、`context_recent_sessions` 和 `context_session` 跨工具检索历史上下文。

</details>

<details>
<summary><strong>没有安卓手机或云服务器，可以先在本地体验吗？</strong></summary>

完全可以。默认配置下 `mobile.enabled` 和 `computer.enabled` 均为 `false`：只需 Node.js 24+ 与 `DASHSCOPE_API_KEY`，即可直接运行跨 Harness 记忆采集、`/lab` 工作台与语音润色、MCP 服务，以及 `miu-23` 仿真评测（仅用百炼时传入 `--judge`/`--sim`，或设 `PA_NO_JUDGE=1` 跳过模型裁判并同时传 `--sim` 指定模拟器模型）；补上 `DASHSCOPE_WORKSPACE_ID`（或 `OPENAI_API_KEY` / `GEMINI_API_KEY`）即可进一步开启 `/lab/live` 全双工实时语音。

</details>

<details>
<summary><strong>为什么开启百炼 WebRTC 实时语音时提示密钥不可用？</strong></summary>

如果你在环境变量里配置的是 `sk-sp-` 前缀的 Token Plan 密钥，它不能用于百炼 WebRTC 实时语音接口，服务端会主动拦截报错。换用标准 DashScope API Key，或在 `/lab/live` 切换到 `openai-live` / `gemini-live` 即可。

</details>

---

<a id="contributing"></a>

## 🤝 开发与验证

提交 PR 前请遵循 [`AGENTS.md`](AGENTS.md) 流程，并运行与 [GitHub Actions CI](.github/workflows/ci.yml) 一致的检查：

```bash
npm ci
npm run verify
data/mobile/venv/bin/python -m unittest discover -s scripts/mobile -p 'test_*.py'
```

涉及代码或评测改动时，需按 `AGENTS.md` 归档前后对比无头 Chrome 视觉回归报告并通过 `./bin/pa verify pr-gate` 校验。
