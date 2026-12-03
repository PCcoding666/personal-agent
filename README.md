# Personal Agent

只服务本人、跑在本机的 Personal Agent。核心是**打通本机所有 agent harness 的会话上下文**：

- 采集 Claude Code、Codex、DeepSeek Harness（dsh）、Qoder、CodeBuddy、WorkBuddy、Cursor、Hermes、opencode、OpenClaw 的会话记录，归一成统一上下文库（SQLite + 全文索引）
- 在本地网页界面或命令行里向常驻的 **Router 会话** 提问，跨 harness 召回"我之前在哪做过 / 讨论过什么"
- 需要动手时派 **任务 Worker**：让某个 harness 在某个目录执行一段任务、把一个 harness 的会话接续到另一个 harness、跟进出错后空闲的会话。执行前先审批
- 通过 **MCP 只读服务** 把统一上下文回供给各 harness
- **Watchdog** 独立检查任务进展，卡住时提醒或重新派发

不接钉钉、公司邮箱、云电脑等任何公司侧系统（那部分设计见 `docs/architecture.md` 末尾的说明）。

架构图与时序图：[docs/architecture.md](docs/architecture.md)

手机界面操作与 Redmi 美团订位预览：[docs/mobile.md](docs/mobile.md)。支持本地 USB 和可达私网中的 Portal 无线连接；预览模式不会提交预订。

## 快速开始

只需要 Node.js ≥ 22.18（运行时零依赖，直接运行 TypeScript，不用构建）。

```bash
./bin/pa                 # 启动常驻服务：采集 + 网页界面 http://127.0.0.1:8787 + 命令行
```

另开一个终端：

```bash
./bin/pa status                                   # 已接入的 harness、会话数、可用执行器
./bin/pa ask "上周我在哪个会话里调过 voice-bot 的延迟"   # 跨 harness 召回
./bin/pa ask "让 codex 在 ~/MyProject/LCT 下把 README 的安装步骤补全"   # 派任务 → 返回审批 ID
./bin/pa approve appr_xxxxxxxx                    # 批准后才真正执行
```

常驻服务里也可以直接输入问题；`/help` 查看命令。

把 `pa` 加到 PATH（可选）：`ln -s "$PWD/bin/pa" /opt/homebrew/bin/pa`。

### 模型

默认 Router 用千问（DashScope OpenAI 兼容接口，`qwen-plus`）。密钥只从环境变量读取：启动时按顺序读 `./.env` 和 `../voice-bot/.env`（已存在的环境变量不覆盖），取 `DASHSCOPE_API_KEY`。

- 读到密钥：Router 为千问；同时启用内置的千问小型执行器 `qwen`（没有任何 harness 命令时也能派一个真实小任务）
- 没读到：自动退化为**离线规则版** Router（关键词匹配 + 本地召回），所有功能仍可用，只是不理解复杂表述

### 开发

```bash
npm install        # 只装 typescript 用于类型检查
npm test           # 19 个测试（控制服务、Router、Worker、各 harness 连接器）
npm run typecheck
npm run demo       # 端到端演示：全部 mock，不碰本机真实数据
```

## 已接入的 harness

| harness | 数据位置 | 格式 | 连接器 |
| --- | --- | --- | --- |
| Claude Code（CLI / Claude Desktop Code 标签） | `~/.claude/projects/<slug>/<sid>.jsonl` | JSONL，增量读 | `claude-code.ts` |
| Codex（CLI / VS Code / Desktop） | `~/.codex/thread_history_*.sqlite` + `state_*.sqlite`（标题、目录） | SQLite 只读分批 | `codex-sqlite.ts`；兜底 `codex.ts` 读 `sessions/rollout-*.jsonl[.zst]` |
| DeepSeek Harness（dsh） | `~/.dsh/sessions/<slug>/session-<id>/session[.v4].jsonl.zstd` | zstd 事件流，整文件解压 | `dsh.ts` |
| Qoder CLI | `~/.qoder/projects/<slug>/<sid>.jsonl` | 与 Claude Code 同构 | 复用 `claude-code.ts` |
| CodeBuddy / WorkBuddy AI | `~/.codebuddy/projects/`、`~/.workbuddy-ai/projects/` | Responses item JSONL | `responses.ts` |
| Cursor Agent | `~/.cursor/projects/<slug>/agent-transcripts/` | JSONL（无时间戳，取文件修改时间） | `cursor.ts` |
| Hermes Agent | `~/.hermes/state.db` | SQLite | `sqlite-generic.ts` |
| opencode | `~/.local/share/opencode/opencode.db` | SQLite | `sqlite-generic.ts` |
| OpenClaw | `~/.openclaw/agents/<agent>/agent/openclaw-agent.sqlite` | SQLite（事件 JSON 或 zstd BLOB） | `sqlite-generic.ts` |

所有连接器默认 `enabled: "auto"`：本机存在对应目录才接入。只读：SQLite 以 `mode=ro` 打开，JSONL 按字节偏移增量读，不修改任何 harness 的文件。

入库前**脱敏**（私钥、各类 API key / token、JWT、`password=` 等），凭据类文件（`auth.json`、`.credentials.*`、`oauth_creds.json`、`*.key`、`request_dump_*` 等）与表（`secret_store_entries`、`credential`、`account` 等）一律不读。OpenClaw 系统注入的心跳不入库。

微信只收你自己发起的事：你在微信/控制台说的任务，其审批卡、提问、结果、提醒会发到微信；本机 harness 会话空闲等自动跟进（以及历史遗留任务）的进展只在控制台和网页里看。

后台常驻：`nohup ./bin/pa >> data/pa.log 2>&1 &`（输出不是终端时自动进入后台模式，不读命令行；用微信或网页 http://127.0.0.1:8787 交互）。

测试阶段跳过审批：config/config.json 里加 `"approval": { "auto": true }`，Router 建的任务不发审批卡直接执行，微信只收一条「测试模式，跳过审批：让 dsh 在 … 执行」；真拨电话（dialer 不是 mock）不受此开关影响，仍要审批。上线前把它改回 false。

排查分派：Router 每次调用的原始输出和解析结果按行追加在 `data/router.log`（JSONL，含事件原文、模型原始回复、最终决策、第几次尝试）。审批到期没人处理的任务会自动关闭并告知，不再反复提醒；用户没说「继续 / 刚才那个任务」时 Router 不会把新指令追加进旧任务。

首次启动会扫描历史会话（Claude Code 约 435M、Codex SQLite、OpenClaw 约 1.9G 等），SQLite 类数据源按每轮 4000 条在后台分批接入，不阻塞使用；历史回灌不产生事件。之后每 10 秒增量采集一次。

## 能做什么

| 你说 | 发生什么 |
| --- | --- |
| 「上次 voice-bot 延迟的结论是什么」 | Router 跨 harness 召回相关记录（命中的提问会连带其后的回答），回复时注明 harness、会话标题、时间 |
| 「让 codex 在 ~/MyProject/LCT 下补全 README」 | 新建 `run` 任务 → 审批卡片 → 批准后以 `codex exec` 在该目录执行 → 回报结果 |
| 「接续 claude 到 dsh 继续：把失败的测试修好」 | 新建 `handoff` 任务：整理 Claude Code 最近会话的上下文（最近记录 + 未解决错误）成接续说明，写入 `data/handoffs/`，审批后交给 dsh 继续 |
| 「帮我给 XX 酒家打电话问今晚六点两位有没有位，电话 020xxxxxxxx」 | 新建 `phone_call` 任务 → 审批卡（只问不订）→ 调 voice-bot 的电话工具（`POST /calls`）→ 每 15 秒查进度 → 把通话结论发回来。缺号码会先问你。线路（mock / redmi / sip）由 voice-bot 服务端决定 |
| 某个 harness 会话出错后空闲 20 分钟 | 产生 `session_idle` 事件 → Router 判断 → `follow_up` 任务：通知你，并订阅该会话；会话恢复并正常结束后自动关闭 |
| 在 Claude Code 里问「我在 Codex 里是怎么处理 X 的」 | Claude Code 通过 MCP 工具 `context_search` 查统一上下文库 |

执行器（按优先级）：`claude-code`（`claude -p`）→ `codex`（`codex exec --full-auto`）→ `dsh`（`dsh --profile headless`）→ `qwen`（内置）。命令不在 PATH 上时会到 App 内置位置查找（Claude Desktop、Codex Desktop、`~/.npm-global/bin`）；你没点名 harness 时取第一个可用的。`claude -p` 以 `--allowedTools Bash,Edit,Write,Read,Glob,Grep` 运行：任务已经过你审批，所以放行文件编辑与命令执行，危险命令仍由 claude 自身拦截；要收紧就在 `config.runners['claude-code'].args` 里改。

`dsh` 执行器的模型：有 `DEEPSEEK_API_KEY` 时用 dsh 自己的 DeepSeek 配置；没有但有 `DASHSCOPE_API_KEY` 时，自动加 `--patch config/dsh-dashscope.cordis.yml` 让这一次调用改用 DashScope 的千问（默认 `qwen-plus`，可在 `config.runners.dsh.model` 里改，设 `"dashscope": false` 可禁用）。这个叠加只作用于本次 `dsh` 进程，不改 `~/.dsh` 下的任何文件；dsh 会话仍照常落在 `~/.dsh/sessions`，随后被采集进上下文库。

### 把上下文回供给各 harness（MCP）

```bash
claude mcp add personal-context -- node --no-warnings ~/MyProject/personal-agent/src/mcp/server.ts
```

工具：`context_search`（跨 harness 检索）、`context_recent_sessions`（最近会话）、`context_session`（某个会话的接续说明）。Codex、dsh 等支持 stdio MCP 的 harness 同样可以注册这条命令。

### 让受邀的人使用（访客）

网页界面默认只有本机能用。要让别人用，先给他发一个邀请码：

    pa invite create 小林              # 生成邀请码，只显示这一次
    pa invite create 小林 --days 7     # 7 天后失效
    pa invite create 小林 --apps 美团,chrome   # 指定手机任务可用的应用（别名或 Android 包名）
    pa invite apps inv_xxxxxxxx 美团,淘宝      # 改已有邀请码的应用名单，下一个任务起生效
    pa invite list                     # 查看
    pa invite revoke inv_xxxxxxxx      # 吊销，对方立即掉线

访客用邀请码在 `/login` 登录后进入工作台，能做的事：

- 发起对话和任务，只看得到自己的对话、任务、审批和截图。
- 看自己的手机任务在执行期间留下的画面（`--no-screen` 可关）。访客拿不到手机主屏的实时截图，也不能暂停、恢复或点亮手机。
- 放行自己的只读手机界面任务，回答自己手机任务里的提问。访客发起的云电脑任务要你批准，执行中云端 Agent 在登录、提交、付款前的提问也只能由你回答。
- 打电话、在本机运行 harness 这类动作只有你能批准，`approval.auto` 对访客的这类任务不生效。
- 访客的手机任务只读：排队只查询不取号，不能操作“手机当前应用”（必须指明应用），也不能订阅你的 harness 会话。
- 访客的手机任务只能打开邀请码白名单里的应用，默认是美团、大众点评、淘宝。名单里的应用是以你手机上登录的账号打开的，看到的内容会回给访客，所以放开微信这类应用前想清楚。任务执行中一旦跳到名单外的应用（包括桌面），会立即停止，不读取也不返回那个页面，这次执行的截图也不给访客看。`--apps none` 表示一个应用都不给。
- 默认用不到你的 harness 会话上下文和私人档案。加 `--context` 才允许 PA 在回答这位访客时使用会话上下文；跟踪事项和私人档案始终只给你自己。

付款、下单、提交、发送一类的按钮在手机执行层对所有人都不点，访客也一样。

本机直连（`127.0.0.1`，不经过任何代理）仍然是管理员，不用登录，能看到所有访客的会话。访客从公网进来的方式见下一节。

如果这台 Mac 上有任何东西把外部流量转到这个端口（反向代理、`ssh -R`、frp、socat 等），必须在配置里设 `"web": {"localAdmin": false}`：服务只监听回环地址，经转发进来的请求看起来也来自本机，不加转发头的转发器会让对方被当成管理员。关掉以后，`pa ask`、`pa approve`、`pa status`、`pa computer answer|stop` 这些命令行照常可用（凭服务写在 `data/server.json` 里的令牌），但网页上不再有管理员入口：任务轨迹、控制台和访客会话的总览都打不开，访客任务里需要你批准的动作只能用 `pa approve <审批ID>`。

### 公网入口

访客经一台公网服务器上的网关访问，网关通过 Tailscale 把请求转到这台 Mac。部署和排查见 [deploy/gateway/README.md](deploy/gateway/README.md)。

```
访客浏览器 ──HTTPS──▶ 网关（服务器上 Docker 里的 Caddy）──tailnet──▶ Mac 上 PA 的公网入口监听
```

在配置里打开公网入口：

```json
"web": {
  "port": 8788,
  "public": { "host": "<本机 tailnet 地址>", "port": 8790, "allowFrom": ["<网关的 tailnet 地址>"] }
}
```

- 这是和本机界面分开的另一个监听，只接受 `allowFrom` 里的地址连进来，其他来源（包括 tailnet 里的其他设备和本机自己）连上就被断开。
- 从这里进来的请求一律不当管理员，带什么头都一样；访客必须凭邀请码登录。
- Tailscale 没连上时监听会失败，本机界面不受影响，每分钟自动重试。
- Mac 休眠或断网时，网关给访客显示「PA 暂时不可用」。

### 从微信操作（微信 ClawBot）

微信里的「微信 ClawBot」是腾讯官方的机器人通道（与 OpenClaw 微信插件 `@tencent-weixin/openclaw-weixin` 同一套接口，不是逆向协议）。绑定后，微信里发给 ClawBot 的消息直达本服务，回复、审批卡、任务结果发回微信：

```bash
pa weixin login     # 终端给出一个链接（macOS 自动用浏览器打开），用微信扫码并在手机上确认
pa weixin status    # 绑定情况与收消息状态
pa weixin logout    # 删除本地凭证
```

- 凭证只存在 `data/weixin/account.json`（0600），不读写 OpenClaw 的文件。一个微信号同时只能绑一个机器人：这里扫码后，OpenClaw 那边的微信渠道会失效。
- 只接受绑定时扫码的那个微信号发来的私聊；其他人发来的一律丢弃。不能进群，不能代你给别人发消息。
- 审批仍须明确回复：「同意 appr_xxx」/「拒绝 appr_xxx」；任务提问回「回答 task_xxx 内容」；「任务」看进行中的任务；「帮助」看命令。
- 微信只有在你给机器人发过消息后才允许机器人主动发消息（需要回传会话令牌）；在那之前产生的通知先暂存，收到你的第一条消息后补发。
- 凭证会过期（接口返回会话超时 -14），届时服务会在控制台提示重新 `pa weixin login`；运行中的服务每 30 秒检查一次新凭证，扫码后不用重启。
- 图片、文件、视频暂不处理（语音若带转写文字则按文字处理）。
- 消息内容经腾讯 iLink 服务器传输，跟 ClawBot 本身一样；除此之外不发往任何新的第三方服务。

## 配置

默认值在 `src/core/config.ts`，可用 `config/config.json` 覆盖（见 `config/config.example.json`），常用项：

```jsonc
{
  "router": { "provider": "auto", "model": "qwen-plus" },      // auto：有密钥用 dashscope，否则离线规则版
  "worker": { "maxConcurrent": 3, "defaultHarness": "claude-code", "model": "qwen-plus" },
  "context": {
    "harnesses": { "openclaw": { "enabled": false } },           // 关掉某个来源
    "watchPaths": ["/Users/chengpeng/MyProject"],               // 只把这些目录下的会话事件交给 Router；留空=全部
    "routeSignals": ["session_idle"],                           // 哪些会话事件交给 Router：session_started / session_idle / session_resumed / turn_error
    "idleMinutes": 20
  },
  "runners": { "claude-code": { "command": "/path/to/claude" } }, // 指定命令路径；false 表示禁用
  "phone": { "baseUrl": "http://127.0.0.1:8765", "pollSec": 15, "maxMinutes": 12 }, // voice-bot 电话工具（bridge.py）
  "channel": "auto",                                            // auto：绑定了微信就 console+weixin，否则 console
  "weixin": { "enabled": "auto", "tokenSource": "own" },        // tokenSource=openclaw：只读 OpenClaw 微信插件的凭证（需先停掉 OpenClaw 的微信渠道）
  "web": { "port": 8787 }
}
```

数据都在 `./data/`：`pa.db`（事件、任务、审批、上下文库）、`handoffs/`（接续说明）、`weixin/`（微信凭证、同步游标、会话令牌）。删掉 `data/` 即重置。

## 设计假设（当前版本自行取的默认值）

1. **单用户**：只有一个 owner，无多租户、无鉴权；网页界面只监听 `127.0.0.1`。
2. **所有执行都先审批**：`run` / `handoff` 任务在调用 harness 前出审批卡片；审批与执行计划的哈希绑定（改了指令要重批），30 分钟过期。
3. **结果不明不重跑**：每次执行先登记操作记录，进程重启后发现上次结果不明的任务会暂停并询问，不自动重复执行。
4. **同一目录互斥**：同一工作目录同时只允许一个任务运行 harness。
5. **会话事件只路由 `session_idle`**：新会话、出错、恢复只入库不打扰；空闲 20 分钟且仍有错误才产生跟进任务。
6. **Router 用轻量模型（qwen-plus），Worker 内置执行器也用 qwen-plus**；强模型的真正工作由各 harness 自己的模型完成。
7. **harness 的非交互命令行参数按各自文档的当前形式写死**（`claude -p --output-format json`、`codex exec --full-auto`、`dsh --profile headless`），可在 `config.runners` 里覆盖。
8. **记录长度上限**：对话记录 4000 字、工具调用 / 结果 1200 字，超出截断；不存 thinking / reasoning。
9. **Codex 优先读 SQLite**，`thread_items.item_json` 的字段按常见结构尽力提取；若 Codex 升级改了结构，可在配置里切回 `"source": "jsonl"`。
10. 没有密钥时的离线规则版 Router 只识别固定句式（「让/用/派 X 在 … 下 …」「接续 A 到 B 继续：…」，其余当作召回提问）。

## 目录结构

```
bin/pa                 启动器
src/core/              领域模型、插件接口与注册表、配置（.env 读取）
src/control/           控制服务：事件去重、过滤、订阅直通、任务编排（最多 3 个 Worker）、审批、操作记录、操作权租约
src/context/           统一上下文库（SQLite + FTS5）、采集器（文件增量 / 整文件 zstd / SQLite 分批）、召回、脱敏
src/router/            Router 会话：千问版 + 离线规则版
src/watchdog/          Watchdog
src/plugins/harness/   各 harness 连接器
src/plugins/runners/   harness 执行器（claude / codex / dsh 命令行）+ 内置千问执行器
src/plugins/workers/   内置 Worker：run / handoff / follow_up
src/plugins/models/    dashscope / deepseek / mock
src/plugins/channels/  控制台（macOS 同时发系统通知）、组合渠道、微信 ClawBot（weixin.ts：iLink 机器人接口收发 + 扫码登录）
src/web/               本地网页界面与 HTTP 接口
src/mcp/               MCP 只读服务
src/app.ts、src/main.ts 组装与入口
scripts/demo.ts        端到端演示（mock）
test/                  单元测试
docs/                  架构图、时序图、交接说明
```

## 已知限制

- 启动器 `bin/pa` 会自动挑一个 ≥ 22.18 且带 SQLite FTS5 的 node（顺序：PATH → /opt/homebrew/bin → /usr/local/bin → nvm）。个别第三方构建的 node 不带 FTS5，直接用 PATH 上 node 的命令（如 `npm test`）会报错，此时把 Homebrew 的 node 放到 PATH 前面，或用 `PA_NODE=/opt/homebrew/bin/node ./bin/pa`。
- 真实的 `claude -p` / `codex exec` 需要各 harness 自己已登录；`dsh` 需要 DEEPSEEK_API_KEY 或 DASHSCOPE_API_KEY；执行超时 15 分钟。
- Cursor 的 transcripts 没有时间戳和真实目录，只能取文件修改时间、从路径推断目录。
- OpenClaw 转写量大（约 1.9G），首次后台接入需要几分钟；可在配置里关闭。
- 召回是关键词打分（中文二字词 + 英文整词），不是向量检索；问题里带上具体名词（项目名、文件名、报错片段）效果最好。
- Claude Desktop 的会话标题（`~/Library/Application Support/Claude/claude-code-sessions/`）尚未关联进来，Claude Code 会话标题取首条用户消息或 `custom-title`。
