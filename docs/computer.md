# 云电脑

云电脑是 Personal Agent 的一台云端 Linux 电脑。Agent 在上面用真实的 Chrome、终端和文件办事；任务在云端执行，Mac 合盖或断网后继续。你可以看实时画面，遇到登录或验证码时手动接管，做完再交还。

这是 [虚拟电脑 PRD](superpowers/specs/2026-11-16-virtual-computer-design.md) 的第一个可运行切片。验收记录见 [云电脑验收记录](computer-acceptance-2026-12-02.md)。

## 怎么用

**在对话里**（微信、工作台、`pa ask`）：以「用云电脑……」开头说要办的事。

> 用云电脑查一下阿里云 ECS 经济型实例现在的价格，给我来源链接

PA 建一个 `computer_task` 任务，审批后提交到云电脑，完成时回传结论和来源。Agent 需要你登录或确认时，会把问题转给你。

**命令行**：

```sh
pa computer status                  # 控制权、当前任务、模型和内存
pa computer run "<目标>"             # 提交并跟随进展；Ctrl-C 只断开，任务在云端继续
pa computer runs                    # 最近的任务
pa computer show <任务ID>            # 结论和完整轨迹
pa computer stop [任务ID]            # 停止，云端确认后才显示已停止
pa computer open                    # 打开实时画面
pa computer takeover | handback     # 手动接管 / 交还
```

**工作台**：`http://127.0.0.1:8787/computer`。左边是实时桌面和控制模式切换，右边是当前任务的步骤、每步之后的截图和结论。

## 接管和交还

桌面任何时刻只有一个输入控制者。

| 模式 | 你能做什么 | Agent |
| --- | --- | --- |
| 云端接管（Agent） | 只能观看 | 正常操作 |
| 手动接管（我） | 直接操作桌面 | 暂停，不操作、不截图，也不替你点页面弹窗 |

- 切到手动接管时，先等 Agent 正在执行的那一步结束，再打开你的鼠标键盘。它正在跑耗时的终端命令时，等 3 秒后会把命令打断。仍等不到（默认 20 秒）就保持原样并说明原因。
- 交还时先关掉你的输入，Agent 重新读取页面后才继续。你接管前它已经想好但还没执行的那一步会作废。
- 关掉观看页面、断网或云电脑服务重启，都不会把控制权交回 Agent。要交还必须明确切回「云端接管」。
- 开关在云端生效：Agent 接管时，即使观看端强行发送点击和按键，云端也不接受。

提示词要求 Agent 不自己登录账号，不输入密码、验证码和证件号，也不替你下单、付款、发帖或提交表单；遇到这些要停下来问你，需要你亲手操作的请你接管。这是提示层面的约束，不是技术上的限制：真实模型验证过「遇到登录页会停下来问」，提交和付款前是否一定先问还没有用真实网站验证。页面弹出确认框时它一律点取消。

Agent 提问后一小时没人回答，会按已有信息收尾并说明哪一步没做，不一直占着桌面。

## 部署

需要一台 Ubuntu 24.04 的云服务器（已测规格：2 核、约 2G 内存），能用 SSH 以 root 登录（隧道要连到只有 root 和服务用户能进的套接字）。在本机仓库根目录运行：

```sh
deploy/computer/deploy.sh -- <ssh 参数…>
# 例：deploy/computer/deploy.sh -- -i ~/.ssh/my_key root@203.0.113.10
```

脚本会传代码、生成访问令牌（存到本机 `data/computer/token`）、装好桌面和 Chrome，并启动服务。可以重复运行。

再把模型密钥写到云端（Agent 循环在云端跑，需要它调模型）：

```sh
DASHSCOPE_API_KEY=<你的密钥> deploy/computer/deploy.sh --with-model-key -- <ssh 参数…>
```

最后在本机 `config/config.json` 里启用：

```json
{
  "computer": {
    "enabled": true,
    "name": "云电脑",
    "ssh": { "target": "root@203.0.113.10", "args": ["-i", "~/.ssh/my_key"] }
  }
}
```

重启 PA 后用 `pa computer status` 确认在线。

| 配置项 | 默认值 | 含义 |
| --- | --- | --- |
| `computer.ssh.target` | 空 | SSH 目标，也可以是 `~/.ssh/config` 里的主机别名 |
| `computer.ssh.args` | `[]` | 额外的 ssh 参数（密钥、known_hosts 等） |
| `computer.localApiPort` / `localVncPort` | 18790 / 16080 | 隧道在本机的端口 |
| `computer.apiTarget` / `vncTarget` | `/run/pa-computer-ctl/api.sock` / `127.0.0.1:6080` | 隧道在云端连到哪里，一般不用改 |
| `computer.tokenFile` | `data/computer/token` | 访问令牌文件 |
| `computer.maxSteps` / `timeoutSec` | 40 / 1800 | 单个任务的步数和时间上限 |

云端的设置在 `/etc/pa-computer/config.json`（模型、看不看截图、端口），样例见 `deploy/computer/config.example.json`。

## 结构

```mermaid
flowchart LR
    U[本人：微信 / 工作台 / pa computer]
    subgraph MAC[本机 PA]
        R[Router] --> W[computer_task Worker<br/>审批 · 提交 · 定时回查]
        P[工作台 /computer 页]
        T[SSH 隧道 + 客户端]
    end
    subgraph ECS[云端 ECS（不开公网端口）]
        D[常驻服务 pa-ctl 用户<br/>Agent 循环 · 任务 · 控制权]
        H[桌面助手 pa-desk 用户<br/>shell · 文件 · 输入开关]
        C[Chrome + Xtigervnc + openbox<br/>pa-desk 用户]
        V[noVNC<br/>pa-ctl 用户]
    end
    M[(模型接口)]
    U --> R
    U --> P
    W --> T
    P --> T
    T -->|Unix 套接字 + 令牌| D
    P -->|实时画面| V --> C
    D -->|浏览器调试协议| C
    D -->|Unix 套接字| H
    D --> M
```

- **Agent 循环**（`src/computer/agent.ts`）：读页面 → 调模型 → 执行一个工具 → 再读页面。页面上可交互的元素带编号，点击和输入都用编号；模型支持看图时再附一张标了编号的截图。工具有 `browser_*`、`shell_exec`、`file_read`、`file_write`、`ask_user`、`finish`。
- **浏览器控制**（`browser.ts`、`cdp.ts`）：直接说 Chrome DevTools Protocol，不依赖 puppeteer 或 playwright。鼠标键盘走 Input 域，页面收到的是和真人一样的事件。
- **任务协议**（`service.ts`、`runs.ts`、`daemon.ts`）：提交后返回任务 ID，轨迹可以增量读取。一台桌面同时只跑一个任务，其余排队。提交带幂等键，重复提交拿到的是同一个任务。
- **本机这一侧**（`remote.ts`、`plugins/workers/computer.ts`）：Worker 提交后只保存任务 ID 并定时回查，不占着槽位等。本机重启或断线后按 ID 回查，不会重新提交。

`src/computer/` 整个目录会原样传到云端，只依赖 Node 内置模块。

## 安全边界

- **不开公网端口**。本机只经 SSH 隧道访问云端。
- **服务接口**。常驻服务监听的是一个 Unix 套接字，放在只有服务用户 `pa-ctl` 能进的目录里，每个请求还要带访问令牌。桌面用户没法顶替它来骗取令牌。令牌文件在云端只有 root 可读，由 systemd 交给服务。
- **密钥和桌面分开**。`pa-ctl` 持有模型密钥；浏览器和 Agent 的 shell 以另一个低权限用户 `pa-desk` 运行，读不到密钥文件和任务记录目录，不能登录，不能排计划任务。
- **出网范围**。`pa-desk` 只能访问公网（IPv4）和本机回环。不能进 tailnet（里面有你的 Mac 和手机），碰不到 tailscaled 的本地接口，不能访问内网和云元数据地址，IPv6 除回环外不放行。
- **实时画面**。noVNC 由 `pa-ctl` 运行，防火墙不让 `pa-desk` 在它的端口上应答，所以你浏览器里加载的页面不会来自桌面用户。VNC 有随机密码，只经带令牌的接口下发；观看地址把它放在 `#` 后面，不会发给任何服务器。
- **工作台**。云电脑页和它的接口只接受发给本机地址的同源请求，不能被别的网站嵌入；工作台里所有会改变状态的请求都校验来源。桌面画面的 iframe 关在沙箱里。
- **网页内容只是资料**。网页能控制的文字（标题、网址、弹窗文字、正文）都包在 `<page>` 标签里交给模型，其中出现的标签本身会被替换掉，提示词要求不执行里面的指令。这是提示层面的约束，真正的边界是上面几条权限和网络限制。
- **资源上限**。云电脑的进程都在一个 systemd slice 里，内存上限是整机的 65%。

同一台云电脑里的浏览器登录态、下载的文件和 Agent 的 shell 属于同一个信任范围。不要在上面登录你不愿意让 Agent 接触的账号。

## 已知限制

- 没有 ECS 的创建和销毁，需要一台现成的服务器。
- 每个任务开始前只保留最近的 4 个标签页（云端配置 `agent.keepTabs`），更早的会被关掉，避免小内存机器被撑满。
- 没有公网入口，手机上暂时看不了实时画面。
- 跨域 iframe 里的元素没有编号，只能在模型看图时按坐标点击。
- 接管时没有中文输入法，中文可以用 noVNC 侧边栏的剪贴板粘贴。
- 云电脑服务重启时，正在执行和排队中的任务都记为「中断」，不自动重跑。
- PA 常驻服务没在运行时，`pa computer open` 直接让浏览器打开观看地址，VNC 密码会留在浏览器历史里。经工作台打开没有这个问题。
- Router、微信和审批仍在 Mac 上：Mac 离线期间云端任务会继续，但新任务要等 Mac 回来才能接收，结果也是 Mac 回来后才发到微信。
- 测试机在中国大陆，访问不了 Google 等境外网站。

## 排查

| 现象 | 处理 |
| --- | --- |
| `pa computer status` 说连不上 | 先手动 `ssh <参数>` 试能否登录；再看云端 `systemctl status pa-computer` |
| 提示模型未就绪 | 运行 `deploy.sh --with-model-key` 写入密钥 |
| 画面黑屏或一直连接中 | 云端 `systemctl restart pa-desktop`（会连带重启 Chrome），再点页面上的「重连画面」 |
| 切换接管失败 | 页面和 `pa computer status` 会显示原因；控制权保持切换前的状态 |
| 云端解析不了域名（阿里云 + Tailscale） | Tailscale 的防火墙会丢掉阿里云内网服务的回包，安装脚本已自动放行；手动检查 `systemctl status pa-aliyun-tailscale-dns` |

云端日志：`journalctl -u pa-computer -u pa-chrome -u pa-desktop -u pa-desk-helper`。任务记录在 `/var/lib/pa-computer/runs/`。
