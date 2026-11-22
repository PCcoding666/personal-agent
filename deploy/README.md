# 用 launchd 托管 Personal Agent（崩了自动拉起、开机自启）

安装（先停掉手动起的进程，再注册）：

    pkill -f 'personal-agent/src/main.ts'
    cp deploy/com.chengpeng.personal-agent.plist ~/Library/LaunchAgents/
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.chengpeng.personal-agent.plist

查看 / 重启 / 卸载：

    launchctl print gui/$(id -u)/com.chengpeng.personal-agent | head -20
    launchctl kickstart -k gui/$(id -u)/com.chengpeng.personal-agent   # 改完代码后重启
    launchctl bootout gui/$(id -u)/com.chengpeng.personal-agent        # 卸载

日志仍在 data/pa.log，Router 原始输出在 data/router.log。

## Redmi 无线连接检查

在 Mac 登录会话里运行 `bin/pa mobile watch-portal` 可每分钟通过任务所用的驱动连接 Portal。它使用当前设备配置和令牌，只检查连接，不读取屏幕。连续三次失败和恢复时各写一次日志，并请求 macOS 桌面通知。Mac 唤醒后继续检查。

如需随登录启动，确认 plist 中的仓库与日志路径指向本机部署目录，再运行：

    cp deploy/com.chengpeng.personal-agent.portal-watch.plist ~/Library/LaunchAgents/
    launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.chengpeng.personal-agent.portal-watch.plist

日志在 `data/portal-watch.log`。修改设备配置后可用 `launchctl kickstart -k gui/$(id -u)/com.chengpeng.personal-agent.portal-watch` 重载检查进程。
