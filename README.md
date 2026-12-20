# Personal Agent

只服务个人本人的跨 Harness 与跨设备助手：统一只读采集本机编码助手会话上下文（入库前脱敏），通过本地工作台（`/lab`）、命令行（`./bin/pa`）或微信 ClawBot 调度本机 Harness、安卓真机（Portal）与云端 Linux 电脑（`src/computer/`）。禁止接入钉钉、公司邮箱等公司侧系统。

```bash
./bin/pa          # 启动常驻服务与本地工作台 http://127.0.0.1:8787/lab
npm run verify    # 运行类型检查、架构/安全/契约护栏、冒烟计划与 Node 测试
```

配置契约见 `src/core/config.ts` 与 `config/config.example.json`；特性与入口映射见 `docs/feature-map.json`。

## 同一台手机自动切换连接

把 `mobile.device` 设为手机的 Portal 地址，配置对应的 `mobile.tokenFile`，把 `mobile.usbSerial` 设为这台手机的 USB 序列号。使用后台虚拟屏时，再设置 `mobile.virtualDisplay` 为 `true`、`mobile.adbSerial` 为同一手机的网络 ADB 地址。只配置 USB 序列号作为 `device` 的旧配置仍然固定走 USB。

每次任务开始时，PA 优先使用指定 USB 手机。拔线后尝试网络 ADB，核对序列号再创建虚拟屏。网络调试不可用时，PA 改用经过鉴权的 Portal 主屏，操作前需要解锁。序列号不匹配会停止操作。涉及写入的任务中途断线不会自动重做。
