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
