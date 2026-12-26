# Issue 8 真机验收计划与准备记录（f022f3b，PR #120）

状态：**非设备准备已完成，等待协调者放行红米（74061835）**。准备阶段未连接、未操作手机；未改动 8788 常驻服务与其数据目录；未改动生产模型代理配置（`~/.codex/config.toml`、`~/.codex/models_cache.json`、`~/MyProject/personal-agent/config/config.json` 哈希已记录，测试结束复核）。

## 1. 模型要求解析结果（owner：统一「6.3 Astra」的 persistent + Fast）

在 PA 使用的 Codex 模型注册表与配置中解析到唯一匹配：

- 注册表：`~/.codex/models_cache.json`
  - `slug`: `gpt-6.3-astra`（`display_name`: `GPT-6.3-Astra`）
  - persistent 开关：`supported_reasoning_levels` 中存在
    `{"effort":"persistent","description":"Keep working on long-running tasks"}`
  - Fast 开关：`service_tiers` = `[{"id":"priority","name":"Fast","description":"2x speed, increased usage"}]`，
    同时 `additional_speed_tiers: ["fast"]`
- 配置：`~/.codex/config.toml` 中 `model = "gpt-6.3-astra"`、`service_tier = "priority"`；
  **当前 `model_reasoning_effort` 为用户全局的 `ultra`，不是 `persistent`**。
- 统一用于本次测试的方式：不改全局配置，所有测试模型调用通过
  `data/acceptance/issue8/astra_adapter.py` 显式传入
  `-m gpt-6.3-astra --effort persistent --service-tier priority`
  （`codex-cli 0.180.0-alpha.5.1`，`--ignore-user-config --ephemeral -s read-only`，禁用工具）。
- 已实测一次最小工具调用（经本机 ClashX 代理，9.76s，HTTP 200）：
  返回 `{"value": "pong"}` 工具调用，审计记录
  `requestedModel=gpt-6.3-astra / reasoningEffort=persistent / serviceTier={id:priority,name:Fast}`。
- 说明：PA 的 Router 在测试服务中设为 `keyword` 规则（不调用任何模型；附近的简单查询由确定性规则分派），
  手机执行器模型为 `gpt-6.3-astra`，因此本次测试中所有 LLM 调用均走 6.3 Astra persistent + Fast，没有替换模型。
- 认证/网络：Codex 走本机已登录的 ChatGPT 计划（`~/.codex/auth.json` `auth_mode=chatgpt`）；
  `chatgpt.com/openai.com` 需经本机 ClashX（`http://127.0.0.1:7890`），测试服务 env 文件已配置
  proxy 且仅本机回环/`no_proxy` 放行；未写入任何凭据到配置或日志。

## 2. 隔离的测试 PA 服务（f022f3b）

- worktree：`/Users/chengpeng/orca/workspaces/personal-agent/issue8-真机验收`（HEAD `f022f3b`）。
- 独立目录：`data/acceptance/issue8/`（被 `.gitignore` 的 `/data/` 忽略；不提交）。
- 配置：`config.test.json`（默认 Tailscale-only 后台虚拟屏）与 `config.portal.json`
  （Tailscale-only 主屏 Portal，用于锁屏识别/恢复）；`config.fault.json` 用于故障注入代理。
- 关键隔离点：
  - `web.port = 8789`，只监听 `127.0.0.1`；独立 `dbPath = data/acceptance/issue8/pa.db`、
    `artifactsDir = data/acceptance/issue8/runs`、`control.json`。
  - `weixin.enabled=false`、`channel=console`（避免抢占 8788 的微信长轮询）。
  - `context.harnesses` 全关，`computer.enabled=false`，`runners` 全关，`phone.dialer=mock`。
  - `approval = {auto:false, previewAuto:true, writeAuto:false}`：只读预览自动放行，写入仍停在审批/确认前。
  - `mobile.model=gpt-6.3-astra`，`apiBase=http://127.0.0.1:8792/v1`，
    `apiKeyEnv=PA_ASTRA_ADAPTER_KEY`（值仅在 0600 的 `test.env`）。
  - `mobile.usbSerial=""`（**有意清空**）：即使红米 USB 仍插在 Mac 上，也不会走 USB；`device` 与
    `adbSerial` 均为 Tailscale 地址 `100.86.1.119`，保证“沿用 Tailscale”。生产配置未被修改。
  - `mobile.tokenFile` 只读引用既有 `~/MyProject/personal-agent/data/mobile/portal-token`，不复制到别处。
  - `mobile.healthCheck=false`：准备阶段及测试期间不让测试服务巡检/发通知。
- 启动/检查：
  - 已启动验证通过，但**当前暂停止测试服务**（`stop_service.sh`），避免等待设备放行期间 Mac 唤醒触发 `watchMacWake` 重拨手机 ADB；
    放行后运行 `./start_service.sh [config.test.json|config.portal.json|config.fault.json]` 即可在 8789 启动。
  - Astra adapter **保持运行**：`start_adapter.sh`，端口 8792，PID 记于 `adapter.pid`；`/health` 返回
    `model=gpt-6.3-astra, reasoningEffort=persistent, serviceTier={priority, Fast}`，不接触手机。
  - 8788 常驻服务保持原进程 PID 21476、仍监听 8788/8790；未调用其状态修改接口。
  - 启动脚本：`start_service.sh`/`stop_service.sh`/`start_adapter.sh` 仅操作隔离目录的测试服务/适配器，拒绝操作 8788。

## 3. Tailscale / 手机前置检查（放行后第一步）

**准备阶段实测（只读、未接触手机）**：
- `tailscale status`：本机 `100.72.103.47` 在线；红米 `redmi-note-14-pro 100.86.1.119`
  **offline（last seen 2026-12-25T04:51:59Z）**。
- 8788 的 `phone-health.json`（11:02Z 快照）：`portal=unreachable, adb=unreachable`。
- 结论：放行时需确认红米已接入同一 Tailscale 且 Portal/网络 ADB 可用；否则 TC-01/02/05 无法“沿用 Tailscale”。
  放行后立即运行（脚本默认拒绝执行，必须显式确认设备已释放）：

```sh
cd data/acceptance/issue8
./device_tools.py preflight --confirm-released
```

`preflight` 会记录并校验：
1. Tailscale peer `100.86.1.119` online；
2. `GET http://100.86.1.119:8080/version` 用既有 token 返回 200（同时验证 pa5 装 APK 后既有 Portal 数据/令牌保留）；
3. 发送固定 `X-Request-ID` 到 `/version`，核对 Portal 回显同一 ID 与 `Server-Timing`（手机侧脱敏请求时间通路）；
4. `GET /device_status` 鉴权后 200 且返回布尔 `interactive/keyguardLocked`；未鉴权请求被拒绝；
5. 网络 ADB `100.86.1.119:5555` 的 `ro.serialno` 等于 `74061835`；
6. 记录 USB 是否存在（测试配置已强制走 Tailscale）、scrcpy 基线 PID、`target_display` 当前值。

若 Tailscale 离线/Portal 不可达/`/device_status` 不可用，则暂停真机阶段并报告缺哪一项，不擅自改手机设置或装 APK。

## 4. 逐项用例与触发

通用工具（均在 `data/acceptance/issue8/`）：
- `issue8_ctl.mjs`：`health|state|tasks|session-new|chat|chat-web|session|task|wait|pause|resume|answer|followup|approve|cancel|adapter`
- `device_tools.py`：`preflight|status|cleanup`（均需 `--confirm-released` 才碰手机）
- `portal_fault_proxy.py` + `proxy_mode.json`：故障代理（127.0.0.1:18080 → 100.86.1.119:8080）
- `snapshot_task.sh <taskId> <out.png>`：无头 Chrome 截 `/tasks#<taskId>` 真实页面
- `astra_adapter.py`、`model-calls.jsonl`：模型设置与调用审计

### TC-00 前置与基线
- 运行 `preflight`，保存 `evidence/preflight-latest.json`。
- 记录 8788 进程/`/api/state` 与本机配置哈希，测试结束复核未变。
- 若 USB 在线，确认测试配置 `usbSerial=""` 使任务仍走 Tailscale；不放宽生产配置。

### TC-01 锁屏识别、同任务恢复、提醒去重（issue 8 核心）
使用 `config.portal.json`（主屏 Portal over Tailscale；确保 `virtualDisplay=false`）：
1. 停止 8789 测试服务，换 `config.portal.json` 启动；确认 `device_tools.py status --confirm-released`。
2. 锁屏：`adb -s 100.86.1.119:5555 shell input keyevent 26`（若已亮屏则熄屏；用 `/device_status` 确认
   `interactive=false` 或 `keyguardLocked=true`）。
3. 触发自动化路径（无需微信即可测控制面）：
   `S=$(node issue8_ctl.mjs session-new | jq -r .id)`（无 jq 时用 node 取值）
   `node issue8_ctl.mjs chat "$S" "查一下附近的粤菜"`
   （owner 微信路径：见 §6；同一条指令应创建同一 `scenario=nearby_restaurants, nearbyQuery=粤菜` 任务。）
4. 期望（锁屏在启动前）：
   - 任务进入 `waiting_user` / `waitingFor=screen_unlock` / `checkpoint.waitReason=screen_unlock`，
     `unlockBeforeLaunch=true`；**任务 ID 不变**；
   - 轨迹只有 `device_connect/check_lock` 等对 `/device_status` 的 GET，无 `launch_app/click/screenshot`；
   - 只发一条 `screenUnlockNotice=true` 的解锁提醒（console/DB message record 中该 taskId 文本含“解锁手机”只出现 1 次）。
5. 提醒去重：保持锁屏 40–70 秒（跨过多个 10s `refreshScreenUnlock` 轮询），再次核对：
   - 仍只有 1 条解锁提醒；任务仍 waiting_user；未新建第二个任务；未出现盲目重试。
6. 放行人工解锁（owner 步骤：点亮并解锁红米；锁屏在启动前时留在桌面即可）。观察 ≤15s：
   - 同一任务自动恢复（`screenResumeAttempt=1`，第二次 run 主屏执行），最终 `done` 并返回附近餐厅候选；
   - 轨迹出现 `screen_unlock_wait` 结束（`screen_unlocked`）与第二次执行；提醒总数仍为 1。
7. 可选补充（中途锁屏/应用不可读门槛）：保持解锁打开美团，触发同一查询；任务 running 后 1–3s 执行
   `input keyevent 26` 熄屏；期望 `ScreenUnlockWait(before_launch=false)` 保存原任务并提醒一次。解锁后**先停在桌面/其他 App**，
   确认 watcher 不会在 `wrong_app` 时恢复；回到美团（应用可读）后同一任务才继续完成。
- 通过标准：以上全部满足；无“笼统失败”、无重复任务/重复提醒、无锁屏期间操作。
- 证据：`session`/`task` JSON、`runs/*/{request,result,evidence,trajectory}.json(l)*`、任务页截图、DB message records。
- 已知覆盖缺口：main 上未找到 `refreshScreenUnlock`/`screenUnlockNotice`/`screenResumeAttempt` 的回归测试
  （旧未合并分支 `codex/issue-8` 的 `test/screen-unlock.test.ts` 不在 main）。真机通过后仍应记录此测试缺口。

### TC-02 附近餐厅查询、候选证据与分派（不改走订位预览）
使用 `config.test.json`（后台虚拟屏 over Tailscale）：
1. 触发 `chat "$S" "查一下附近的粤菜"`（或 `"帮我查一下我现在位置附近的粤菜聚餐地点"`）。
2. 期望：
   - 任务 `kind=mobile_task`，args `scenario=nearby_restaurants, nearbyQuery=粤菜`；不是 `meituan_booking`；
   - 最终 `done`，`submitted=false`，无审批/写入；结果包含 1–5 家候选，每行有门店名及页面显示的距离/人均/评分，
     缺失字段显示“未显示”；
   - 手机最终页面是美团搜索结果页，没有进入订位日期/人数预览；
   - `evidence.json` 的 `query/candidates` 与最终截图/页面一致（用 `read_image` 或人工核对截图内容）；
   - `preview_ready` 校验通过（`validNearbyCandidates`），无“截图尺寸与手机界面尺寸不符”。
3. 分派回归：运行 `test/nearby-restaurants.test.ts`（附近 vs 订位/等位/电话/外卖/大众点评）与
   `test_nearby_restaurants.py`、`test_run.py`；可选真实触发“用美团帮我订位，附近粤菜馆”确认分派为
   `meituan_booking`（只读预览，停在提交前；如时间不足则以自动化测试为准并注明）。
4. 截图/虚拟屏回归：核对虚拟屏 run 的截图帧尺寸（如 540x1200）与 `screen_bounds`（如 1220x2712）不导致 abort；
   运行 `test_scene_frame.py`（移动窗口、偏移弹窗验证码、frame_size 回退）与 `test_nearby_restaurants.py`
   （缺失字段/外卖卡片/OCR）；把尺寸检查写进证据 JSON。
- 证据：`task` 导出目录（detail.json、raw run、PNG）、任务页截图、`evidence.json`、自动化测试日志。

### TC-03 网络超时/连接失败证据与手机侧请求时间
使用 `portal_fault_proxy.py`（监听 18080 → Tailscale 手机 Portal）与 `config.fault.json`（主屏 Portal、`device=http://127.0.0.1:18080`、`usbSerial=""`）：
- 启动代理并保持 `proxy_mode.json={"mode":"pass"}`；先确认经代理的一次正常查询或 `/version` 可达。
- 3a 连接/响应前失败（手机未收到）：`proxy_mode.json={"mode":"drop"}`；触发 nearby（或 `/version` 阶段失败）。
  期望：任务失败但不崩溃，summary 给出可操作原因；`task` detail trace 中 `connect`/失败 span 有 `durationMs`，
  保留 artifact 目录/最后证据；代理 `proxy-access.log` 记录对应请求；手机 logcat 无同一 requestId（区分网络故障）。
- 3b 手机已处理但客户端失败（响应丢失）：`proxy_mode.json={"rules":[{"path":"/version","action":"forward-503"}]}`
  或对 `/device_status`/`/state_full` 使用 `forward-503`；触发查询。
  期望：trace 记录 `portalPath`、`requestId`、`errorPhase=response`、`durationMs`、以及失败前 artifact；
  用同一 `requestId` 在手机侧日志（`adb -s 100.86.1.119:5555 logcat -d`）找到 `probe id=<id> route=... receivedMs=... finishMs=... totalMs=...`，
  且日志不含 token/界面内容；从而区分“手机未收到/网络失败”与“手机已处理但回包失败”。
- 3c 读取超时（可选但建议）：`proxy_mode.json={"rules":[{"path":"/state_full","action":"hang","hangSec":75}]}`
  （或对 `/device_status` hang）；触发查询；等待 `PortalReadFailure`（约 2×60s）：
  期望 summary 明确“读取 /state_full 时等待手机响应超时”，trace 中每次尝试各有 `requestId/errorPhase=read/durationMs`，
  保留最后证据；任务不会盲目成功/重复手势。
- 3d 保留最后证据：在已保存页面帧后（如 `/screenshot` 首帧放行、之后 `skip:1` 后 drop/503）触发失败，
  核对结果/任务页仍展示此前证据，且不自动重试写操作。
- 接口字段说明：当前实现把接口/阶段/耗时记录在手机执行轨迹（`portalPath/requestId/errorPhase/durationMs/portalTimingMs`）
  与 `result.json`、任务页；若连接阶段（`connect`）用户可见 summary 未写具体接口（仅 trace 阶段），按实测记录为部分/差距。
- 清理：故障测试后恢复 `proxy_mode.json={"mode":"pass"}`，停代理，切回 `config.test.json`。

### TC-04 手动接管与结果不明写操作保护
1. 手动接管（真机）：
   - 启动一个可观察的只读手机任务（优先 `meituan_booking` 预览或 `live dispatch_task` 的只读通用任务，确保模型调用走 Astra；
     也可用 nearby 在虚拟屏运行中操作）；
   - 任务 running 时 `POST /api/lab/sessions/:id/pause`（或工作台“暂停，手动接管”）；期望 worker 在当前安全点停下，
     task `waiting_user/manual_takeover`（或 mobile_paused 过渡后稳定），不再有后续点击/滑动，设备锁释放；
     此时 `phone.manualPaused=true`、其他手机任务不执行；
   - 等待/人工在手机查看后 `POST /resume`，再 `answer <session> <taskId> 好了`（带 `waitToken`）；期望重新读取页面后继续原任务，
     不新建重复任务；若恢复后页面不匹配，则安全暂停/失败而不是盲点。
2. 结果不明写操作保护（真机尽量安全覆盖 + 自动化）：
   - 自动化：`test/two-phase-mobile.test.ts`（`writeAuto=false` 审批卡绝不自动放行、审批后受限写入、幂等保护）、
     `test/mobile-runtime.test.ts`（runner 被杀/结果不明不自动重试）、`scripts/mobile/test_preview_safety.py`、
     `test_run.py`（`submissionUncertain`/`_ticketPressed`/`_writePressed`/ManualTakeover）；
   - 真机（可选、零提交）：用 `/api/live/tool` 只做写入准备阶段/触发人工审批卡后**不批准**，确认写入停在确认前
     （不发送、不取号、不提交订单；不点击最终按钮），或对只读任务验证 `writeAuto=false` 下写入路径等待审批；
     若无法在不产生真实写入的前提下触发，则记录为“仅自动化覆盖”，不计入真机通过。
- 通过标准：手动接管可停可续、无越权操作/无自动重试；写操作在确认/审批前停止，无真实提交。

### TC-05 缺失字段与截图回归
- 缺失字段：真实候选中若出现 `null` 字段，核对摘要/任务页/微信卡片显示“未显示”；同时运行
  `test/nearby-restaurants.test.ts`（`validNearbyCandidates`/`nearbySummary`）与 `test_nearby_restaurants.py`
  （缺失堂食标记/价格/距离、错误页面不输出候选）。
- 截图回归：核对本次真机 run 的 `evidence.json` 帧、`final.png`、任务页截图画廊可读；
  运行 `test_scene_frame.py`、`test_nearby_restaurants.py`、`test_run.py`、`test_portal_availability.py`；
  确认虚拟屏与主屏两种模式下没有尺寸/帧错配导致的盲目 abort。
- 通过标准：缺失字段不编造、不以空值/未知当完成；截图证据与页面候选一致，回归测试全过。

## 5. 自动化回归基线（准备阶段已跑，全部通过）
- TS 定向 83/83 通过：
  `test/nearby-restaurants.test.ts test/nearby-card-journey.test.ts test/nearby-outbox.test.ts test/nearby-selection.test.ts test/mobile-runtime.test.ts test/follow-ups.test.ts test/phone-health.test.ts test/mobile-transport.test.ts test/two-phase-mobile.test.ts test/task-traces.test.ts`
- Python 定向 93/93 通过（`scripts/mobile`，`test_nearby_restaurants test_scene_frame test_portal_availability test_trace test_mobile_transport test_policy`）+ `test_run` 78/78 通过。
- 这些覆盖：附近/订位分派、缺失字段、截图帧/偏移验证码/移动窗口、Portal 读写错误与耗时、两阶段写保护、任务轨迹脱敏。
- **未覆盖（需在结论中注明）**：main 分支缺少锁屏提醒去重、同任务恢复的自动化测试（旧分支有但未合入）；
  PR #120 自身报告也把“完整回归测试与真机 Tailscale 验收”列为残留。

## 6. 需要 owner 微信配合的一步清单（待协调者转达）
1. **（首选单步）** 在微信里给本次测试绑定的 ClawBot 发一句：`查一下附近的粤菜`；若 PA 回复“手机已熄屏或锁屏…解锁手机…”，
   请点亮并解锁 Redmi（如任务是中途锁屏则同时回到美团页面），然后等待候选结果回到微信。
   （若协调者选择由 8788 生产 bot 作为微信入口，则微信里发给现有 PA 机器人同一句；核心 f022f3b 验证仍由 8789 测试服务/任务页完成。）
2. 仅在需要扫码绑定独立测试 bot 时：扫描测试服务 `pa --config data/acceptance/issue8/config.test.json weixin login`
   输出的二维码完成绑定（不会覆盖生产 bot 凭证，凭证落在隔离目录）。

## 7. 测试后清场与复核
1. 停测试服务/代理（不动 8788）；`config.fault.json` 切回 `config.test.json`（如仍在运行）。
2. `device_tools.py cleanup --confirm-released`：`target_display=0`、无新增残留 scrcpy（对比 preflight 基线）、
   记录清理后 `/device_status`。
3. 若测试中改过手机设置（当前计划不改任何系统设置/输入法/锁屏密码），按基线恢复；本脚本只做 `target_display=0` 与清理 scrcpy。
4. 复核 `~/.codex/config.toml`、`config/config.json` 哈希未变；8788 PID/健康检查正常；
   测试服务 DB/artifacts 保留在 `data/acceptance/issue8/` 作为证据（不提交、不 push）。
5. 生成逐项结论与证据索引；给出是否建议关闭 issue 8 与差距清单。

## 8. 待协调者决定的阻塞/风险
- **WeChat 通道冲突**：当前唯一 PA 微信绑定凭证由 8788 常驻服务（d1c2bc7）持续长轮询；测试服务若用同一凭证会抢消息并可能双派单到同一台手机。
  可选方案：
  (a) 仅在做微信对照时暂停/切换 8788 的微信入口（需协调者明确授权，且不能影响 pa5）；或
  (b) 由 owner 扫码把新 bot 绑定到测试服务隔离目录（不覆盖生产凭证）；或
  (c) 微信只用于 8788 参考对照，f022f3b 核心验收用隔离 API/任务页自动化完成，并在结论中如实标注。
- **Tailscale 当前状态**：红米 peer offline（last seen 昨日）；需放行时接通 Tailscale + Portal/网络 ADB。
- **Portal APK 能力**：preflight 将验证 `/device_status` 与 ProbeTrace 响应头是否在 pa5 测试 APK 中；若缺失，相关真机用例将记为阻塞/失败，不擅自降级或换 APK；不清理应用数据。
- 模型与配置未改动；所有模型调用均按 `gpt-6.3-astra / persistent / Fast(priority)` 记录审计。
