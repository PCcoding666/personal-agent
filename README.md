# Personal Agent

只服务个人本人的跨 Harness 与跨设备助手：统一只读采集本机编码助手会话上下文（入库前脱敏），通过本地工作台（`/lab`）、命令行（`./bin/pa`）或微信 ClawBot 调度本机 Harness、安卓真机（Portal）与云端 Linux 电脑（`src/computer/`）。禁止接入钉钉、公司邮箱等公司侧系统。

```bash
./bin/pa          # 启动常驻服务与本地工作台 http://127.0.0.1:8787/lab
npm run verify    # 运行类型检查、架构/安全/契约护栏、冒烟预检、审批变异与 Node 测试
```

配置契约见 `src/core/config.ts` 与 `config/config.example.json`；特性与入口映射见 `docs/feature-map.json`。

主人发起的纯只读手机预览默认免审批。主人明确要求的加购、结算预览和免付费预订会先核对预览，再告知并执行。设 `approval.previewAuto=false` 可恢复只读预览审批，设 `approval.writeAuto=false` 可恢复这三项写入的人工审批。取号和访客任务保留原有审批限制，访客不能执行上述三项写入，付款和定金仍由本人处理。

[验证与复评指南](docs/verification.md) 说明如何在本地检验审批逻辑、离线复核四道手机任务、排查待评结果，以及归档 PR 前后对比报告。

## 同一台手机自动切换连接

把 `mobile.device` 设为手机的 Portal 地址，配置对应的 `mobile.tokenFile`，把 `mobile.usbSerial` 设为这台手机的 USB 序列号。使用后台虚拟屏时，再设置 `mobile.virtualDisplay` 为 `true`、`mobile.adbSerial` 为同一手机的网络 ADB 地址。只配置 USB 序列号作为 `device` 的旧配置仍然固定走 USB。

每次任务开始时，PA 优先使用指定 USB 手机。拔线后尝试网络 ADB，核对序列号再创建虚拟屏。网络调试不可用时，PA 改用经过鉴权的 Portal 主屏，操作前需要解锁。序列号不匹配会停止操作。涉及写入的任务中途断线不会自动重做。
