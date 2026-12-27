# pa5 单 APK 红米真机验收报告 (task_18310d25e64f)

日期：2026-12-26；设备：Redmi 24115RA8EC（USB 序列号 `74061835`，Android 16 / HyperOS `V816`）；
worktree：`personal-agent` `PCcoding666/pa5-真机验收`（基于 `codex/pa5-portal-call-and-vd`，`c1bc974`）。

## 1. APK 与升级安装
- APK：`/Users/chengpeng/MyProject/mobilerun-portal-pa-pa5/app/build/outputs/apk/debug/com.mobilerun.portal-0.7.28-pa5-debug.apk`
  - 66MB；SHA-256 `6d8f00b6ef1ec7df5dbd5e7cd3e9761fb383c7eb64ea5a73f8700fc46d230952`
  - `mobilerun-portal-pa-pa5` HEAD `5739155`（分支 `codex/pa5-call`）。
- 升级安装：`adb -s 74061835 install -r <APK>` **通过**；版本 `0.7.28-pa4`（versionCode 557）→ `0.7.28-pa5`（versionCode 559）。
- 现有数据保留（通过）：Portal token 哈希与升级前一致（`2b9d7294…`），无障碍服务设置保留。

## 2. 模型解析（6.3 Astra persistent + Fast）
- 注册表 `~/.codex/models_cache.json`：
  - `slug: gpt-6.3-astra` / `display_name: GPT-6.3-Astra`；
  - `supported_reasoning_levels` 含 `effort: persistent`；
  - `service_tiers: [{id: priority, name: "Fast", description: "2x speed, increased usage"}]`；`additional_speed_tiers: ["fast"]`。
  - `~/.codex/config.toml` 也配置 `model = "gpt-6.3-astra"`、`service_tier = "priority"`。
- 解析结果：模型 id `gpt-6.3-astra`；persistent = `--effort persistent`（`model_reasoning_effort`）；Fast = `--service-tier priority`（注册表 id=priority/name=Fast）。
- PA 仓库 `config/config.json` 的 `mobile.model` 仍是 `qwen4-max`，本次未改动 8788 常驻服务配置；验收用测试本地适配器（基于 `data/bench/gpt/adapter.py` 复制，固定用 `-m gpt-6.3-astra --effort persistent --service-tier priority`，端口 8891，已停止）对接 PA 的移动 Agent / 验收 Agent；`model-calls.jsonl` 每条记录均记录 `model=gpt-6.3-astra, effort=persistent, serviceTier=priority`（证据：`10-astra63-adapter-calls.jsonl`）。

## 3. 逐项验收结论
### 3.1 升级安装与数据保留：通过
见上；版本名、versionCode、token 哈希证据；截图/日志在 `device-runtime` 之前记录。

### 3.2 手机 uid 2000 自举本地虚拟屏：部分通过 / 存在阻断缺陷
- **配对服务**：`PortalPairingService` 通过 mDNS 自动发现无线调试配对端口并发布通知（含 `Enter code` action 与 HyperOS 双指展开提示）；实测端口曾为 37307/42295/36227/44215，通知文本正确。
  - 但 adb 自动化无法完成 HyperOS 双指展开通知（`input` 不支持双指；`sendevent` 被 SELinux 拒绝）；改为提取 Portal 自己生成的 ADB key，用 `adb pair` 以该 key 完成配对，并通过 `run-as` 写入 `paired=true`（测试专用绕过）。**通知栏 action 回复路径未端到端验证**。
- **Portal 自身启动 uid 2000 底座**：**失败**。多次调用 `POST /pa/shell/ensure` 返回 `shell_start_failed: uid 2000 底座服务未在超时内就绪`；adbd 日志显示命令确实下发：
  `pkill -f '^portal_pa_shell'; sleep 0.3; nohup env CLASSPATH='…base.apk' app_process /system/bin --nice-name=portal_pa_shell com.mobilerun.portal.shell.PortalShellServerMain 47812 '<token>' 1798283200192 </dev/null >/dev/null 2>&1 &`
  但进程未存活。把**同一条命令**通过 `adb shell` 手动执行则稳定启动：`portal_pa_shell` uid `shell(2000)`、PPID 1，`/pa/shell/status` 返回 `paired=true, running=true, uid=2000, version=1798283200192, capabilities=[core,virtual_display,call_audio]`。→ 底座服务代码本身可用，但 Portal 经 libadb shell stream 的自启动路径在本机型失败，阻断“点一下 App 即可完全免电脑自举”。
- **本地虚拟屏**：通过。手动启动 uid 2000 底座后，`POST /pa/virtual-display/open`（610x1356/240）成功：`displayId=680, targetDisplayId=680`；手机内 `portal_pa_shell(uid 2000) → app_process` 子进程运行本地 scrcpy，无电脑 scrcpy/adb forward（证据 `04-shell-status.json`、`05-vd-status.json`、`07-device-runtime.txt`、`09-mac-no-scrcpy.txt`）。
- 虚拟屏操作验证：
  - `/pa/virtual-display/launch` 启动 `com.android.settings` 通过；
  - `/pa/virtual-display/input` tap / keyevent 通过；
  - `/keyboard/input`（base64 中文）写入“蓝牙”并触发搜索结果通过；
  - `/state_full` 读取 target display 控件树通过。
- **缺陷**：`GET /pa/virtual-display/screenshot` 返回 `surface_id_unavailable: Unable to resolve SurfaceFlinger display id for scrcpy`。原因是本机虚拟屏 SurfaceFlinger id 为 `11529215049188585916`（> `Long.MAX_VALUE`），`VirtualDisplayParsers.parseScrcpySurfaceId` 用 `toLongOrNull()` 溢出返回 null。证据截图改用 `adb exec-out screencap -p -d 11529215049188585916` 捕获成功（610x1356，`08-vd-search-results.png`）。
- 另发现：Portal 普通 `/screenshot` 使用 `Display.DEFAULT_DISPLAY`（主屏 1220x2712），`GestureController.tap/swipe` 也默认主屏；PA 现有 `scripts/mobile/run.py` 的 Portal-only 模式因此视觉/坐标点击会落到主屏，而 `state_full`/`keyboard/input` 走 target display。实测 `run.py`（gpt-6.3-astra persistent+Fast, currentApp, 10 步）未能完成任务（`status=incomplete, Reached max step count`），因为模型看到的是主屏画面。分支新增的 `PortalManagedVirtualDisplay` 客户端尚未接入 `run.py`。
- **Agent 只读操作**：通过（使用本分支 pa5 端点 + 自建轻量 Agent harness，非 `run.py`）：
  - 模型 gpt-6.3-astra / persistent / priority，6 次模型调用完成：`read_controls` → `tap_text("搜索系统设置项")` → `read_controls` → `type_text("蓝牙")` → `read_controls`（读到 11 条搜索结果）→ `finish`。
  - 结论：设置主页显示蓝牙已开启；搜索“蓝牙”找到蓝牙、蓝牙/蓝牙、蓝牙设备黑名单、显示没有名称的蓝牙设备、“控制中心”蓝牙关闭时、蓝牙状态栏图标、蓝牙设备解锁、蓝牙扫描、蓝牙网络共享、蓝牙 HCI 信息收集日志过滤、蓝牙 HCI 信息收集日志过滤 PBAP 等条目；未点击任何开关、未修改任何设置。
  - 证据：`agent-virtual-display-astra63/agent-events.jsonl`、`agent-virtual-display-astra63/result.json`、`agent-virtual-display-astra63/final-state.json`、`08-vd-search-results.png`、`10-astra63-adapter-calls.jsonl`。

### 3.3 可选 ROLE_DIALER 静音双向通话：未执行（未授予敏感授权）
- `/pa/call/status`：`defaultDialer=false, shellRunning=true, callAudioReady=true, activeCall=null`；`CALL_PHONE` 权限 `granted=false`（证据 `06-call-status.json`）。
- 若 owner 要测，需要：① 授予 Portal `CALL_PHONE` 运行时权限；② 在 Portal 设置/主界面点击“申请设为默认电话应用”，由用户确认 `ROLE_DIALER`（或系统设置默认电话应用）；③ 确认 `/pa/call/status.defaultDialer=true`；④ 再用非真实号码/测试流程验证静音双向音频（本任务纪律要求零真实拨号，需 owner 另行授权与给测试号码）。本次未擅自授予。

### 3.4 服务侧
- 8788 常驻服务未被触碰：PID 21476 仍在监听（`node …release-d1c2bc75…/src/main.ts`），`http://127.0.0.1:8788/` 返回 302。
- 未另起 PA 服务端；测试适配器只在临时端口 8891 运行并已停止；未触碰其他 agent 的 8792 适配器。

## 4. 残留问题
1. **Portal 自身 `/pa/shell/ensure` 无法启动 uid 2000 底座**（adbd 已执行命令但进程未存活；adb shell 同命令可启动）——阻断完全免电脑的一键自举，需要排查 libadb shell stream 关闭与后台 app_process 的进程组/信号关系。
2. **`/pa/virtual-display/screenshot` 对 SurfaceFlinger id > Long.MAX_VALUE 溢出失败**（`parseScrcpySurfaceId` 用 `toLongOrNull()`）。
3. **Portal 普通 `/screenshot` 与手势 `/tap`/swipe 仍指向主屏**，PA `run.py` 未接入 `PortalManagedVirtualDisplay`；纯 Portal-only Agent 任务会看到/点击错屏。
4. **配对通知 action 未端到端验证**：adb 无法完成 HyperOS 双指展开，测试用 Portal 自身 key 的 `adb pair` + `run-as` 注入 `paired=true` 绕过；Portal key 已留在设备 `adb_keys`（无 root 无法撤回），Settings 搜索历史可能记录了关键字“蓝牙”。
5. 手动验证时 `pm grant WRITE_SECURE_SETTINGS` 曾被 pa5 启动路径授予；清理时已撤销并恢复 `paired=false`。

## 5. 设备清场确认（已释放）
- 虚拟屏已 `POST /pa/virtual-display/close`，并 `content insert target_display=0`；`/pa/virtual-display/status`：`active=false, shellRunning=false, targetDisplayId=null`；`/pa/shell/status`：`paired=false, running=false`。
- 手机无 `portal_pa_shell` / scrcpy / 测试 app_process 残留；`dumpsys SurfaceFlinger --display-id` 仅剩主屏 Display 0。
- 本机无 scrcpy 进程；`adb forward --list` 为空。
- 已恢复：`adb_wifi_enabled=0`（基线 0）；Portal `POST_NOTIFICATIONS` 撤销（基线 false）；`WRITE_SECURE_SETTINGS` 撤销；`enabled_accessibility_services` 恢复为基线两项且 Mobilerun Portal 无障碍已重新绑定；测试 pref `pa_shell_server.xml` 与测试 key 文件目录已删除；Portal 已重启为 `0.7.28-pa5` 运行态。
- 设备已释放，可供 issue 8 验收线使用。
