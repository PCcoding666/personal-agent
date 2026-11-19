# 手机操作：美团订位与淘宝矿泉水预览

当前实现使用 Mobilerun 本地框架，不需要 Mobilerun Cloud 账号。手机安装 Portal，Mac 执行 Agent。模型明确使用 `mobile.model`，留空继承 `worker.model`，不会自动切换供应商。默认百炼兼容接口；页面文字会发给所配置的模型。遇到图形验证码时，当前截图也会发送给同一模型用于 GUI 操作；截图和操作证据另存本机。

## 验证码处理（2026-11-18）

`RestrictedProvider._get_state()` 每次读界面仍检查验证码，发现图形、点选或滑块验证时先进入 GUI 看图尝试。只使用当前配置模型和普通点击、拖动、图形码输入；每一步后重新读取页面，验证码消失才把新页面交回原任务。每次手机运行最多 6 个处理步骤，从首次验证码开始最多 90 秒，不无限重试。普通任务的坐标点击权限不因此开放。

短信、密码、人脸和身份验证仍暂停交给本人；模型不支持图片、输出无效、动作失败或预算耗尽也回到 `waiting_user`。人工暂停始终优先。处理后回复“好了”或在工作台继续，重新读取界面。`verification-XX.png/json` 保存各次尝试前的证据；截图仅发给现有模型，不自动换模型或使用外部验证码服务。合成回归测试不代表真实网站验证码已通过。

实际观察结果、人工接管与尚未通过的部分见 [Redmi 真机测试记录](mobile-acceptance-2026-11-16.md)。

## 安装

```sh
uv venv --python 3.13 data/mobile/venv
uv pip install --python data/mobile/venv/bin/python -r scripts/mobile/requirements.txt
adb devices -l
data/mobile/venv/bin/mobilerun setup --device YOUR_SERIAL
```

首次允许手机 USB 调试和 Portal 无障碍服务。不要关闭手机上其他无障碍服务。确认 Portal 连接后运行：

```sh
./bin/pa mobile doctor
./bin/pa mobile meituan
./bin/pa mobile taobao-water
./bin/pa mobile run "在美团找支持在线订座的餐厅，进入日期和人数选择页，不提交"
```

`config/config.json` 示例（密钥仅环境变量）：

```json
{
  "mobile": {
    "enabled": true,
    "device": "YOUR_SERIAL",
    "python": "data/mobile/venv/bin/python",
    "model": "YOUR_MODEL",
    "apiBase": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "apiKeyEnv": "DASHSCOPE_API_KEY",
    "maxSteps": 35,
    "timeoutSec": 600,
    "artifactsDir": "data/mobile/runs"
  }
}
```

服务重启后，自然语言“在美团测试订位”或“在淘宝测试一箱矿泉水”会分派 `mobile_task`，分别选择 `meituan_booking` 和 `taobao_water`。沿用现有执行审批设置；这只授权界面预览，不授权交易。直接运行 `pa mobile` 是一次性本机任务，不发送微信消息，也不需要重启常驻服务。

## 无线和跨网络

Portal 提供带令牌的 HTTP 控制接口，不需要一直插 USB。可将 `mobile.device` 配为 `http://PHONE_PRIVATE_IP:8080`，`mobile.tokenFile` 指向本地权限为 0600 的令牌文件。也可以临时使用 `--device <URL>`。运行时的 HTTP-only driver 不依赖 ADB，不自动退回 USB。

同一 Wi-Fi 是一种连接方法。手机使用移动网络时，可让手机和 Mac 加入同一 Tailscale 私网，再使用手机的私网地址。手机加入私网需要本人登录、确认 VPN 请求；不要把 Portal 的端口直接暴露到公网，不启用公共隧道。Mac 已有私网连接不代表手机已接入。

USB 运行会保存原输入法，结束时仅在当前仍为 Portal 输入法的情况下还原，保留用户中途手动切换。HTTP 模式不会调用 ADB 设置输入法；无线中文输入需要单独验收。

首次安装、取得 Portal 令牌可以通过 USB 完成。令牌不要粘贴到聊天、写入跟踪配置或放进命令行参数。

## 测试边界与证据

这版只验证美团订位界面和淘宝矿泉水商品信息，不会提交订单或预订、支付、拨号、自动登录或填写联系人。淘宝只检查整箱规格、价格和配送信息；“立即购买”和“加入购物车”也禁止，订单确认页不在本版自动测试范围内。目标公司地址只核对已有信息，不自动修改地址。动作前核对当前应用、目标文字及位置；未知或变化的目标停止。只开放带检查的索引点击、搜索输入、返回和纵向滚动，坐标点击、长按、任意应用启动、MCP 扩展都没有开放。

运行目录位于 `data/mobile/runs/`（不提交 Git），包含请求、步骤页面、截图、最终页面和结构化结果。美团的 `preview_ready` 表示检测到不同的日期、时间、人数等表单控件；淘宝表示商品详情中检测到矿泉水、整箱规格、价格和配送信息。都不是商家接单或交易成功。`incomplete`、`blocked` 和执行异常不会报告业务成功。重启后结果不明的任务不会自动重放。

微信和工作台发起的手机任务按创建顺序等待 Redmi。忙时回执显示等候队位，正在执行的任务不计入队位。前一个任务结束后，队首自动接续。工作台的「查看全局任务」显示实时队位、等待原因和执行步骤，任务详情保留排队耗时。

USB 和 HTTP 两种地址共用本机进程锁（`~/.local/state/personal-agent/mobile-device.lock`）。其他进程占用锁时，只有确认尚未接触设备的任务才会回到队首等待重试。

## 检查

```sh
npm test
npm run typecheck
data/mobile/venv/bin/python -m unittest discover -s scripts/mobile -p 'test_*.py'
```
# 本地手机工作台（2026-11-17）

测试入口：服务启动后打开 `http://127.0.0.1:8787/lab`，根地址也会跳转到此。旧控制台保留在 `/console`。

- 左侧新建对话，或“接续最近餐厅对话”导入最近本人微信记录作为上下文；不会重放旧指令。
- 中间直接输入任务或补充要求，历史落库，刷新后仍在。连续消息按会话顺序交给同一个 Router/Worker。
- 右侧查看每5秒采集的手机画面；黑屏时点“点亮”，安全锁屏仍需本人处理。页面截图只读，不是远程点击器。
- “暂停，手动接管”先等待实际 Worker 和手机设备锁释放；显示已停止后再在 Redmi 上操作。“继续执行”重新读取页面。审批不会因此跳过。
- “执行记录”区分控制层与手机步骤，展示耗时、尝试次数、规则原因和历史页面证据。
- 工作台消息标记为本地发送，即使将来恢复微信配置也不会转发到微信。测试阶段配置 `channel=console`、`weixin.enabled=false`；保留微信绑定凭据。

当前支持只读搜索/排队/订位信息核对，以及经用户单独确认的美团取号。联系人填写、提交预订与取消排队尚未实现，明确授权也不会把这些未实现动作自动变成可执行动作。

美团取号（`meituan_queue` + `args.takeTicket=true`，仅在用户明确说“帮我取号/拿号/排个号”时）：先跑一次只读查询；距离太远、未开放或证据不全则不取号。核对通过后发单独的确认卡，显示门店、人数、桌型和刚查到的等待情况；`approval.auto=true` 也不跳过。确认后以 `mode=take_ticket` 再跑一次：普通 `click` 仍不能点取号，只有 `take_queue_ticket` 工具能按下目标门店页面上唯一的取号按钮，最多再确认一次弹窗。图形验证码先尝试 GUI；未通过、付费或需要手机号时停止。页面上读到号码才报“已取号”；已按下但没读到号码时报“结果不明”，动作记录保持 unknown，绝不自动重试或取消。最终以美团短信或 App 排队记录为准。

工作台显示能力缺口，PA 不应再承诺正在填写/提交。

验收见 `docs/mobile-harness-acceptance-2026-11-17.md`。人工暂停的活动任务边界已有回归；本轮真机只验证只读任务和空闲时暂停/继续，没有声称验证过所有中途接管情形。
