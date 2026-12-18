# Personal Agent

只服务个人本人的跨 Harness 与跨设备助手：统一只读采集本机编码助手会话上下文（入库前脱敏），通过本地工作台（`/lab`）、命令行（`./bin/pa`）或微信 ClawBot 调度本机 Harness、安卓真机（Portal）与云端 Linux 电脑（`src/computer/`）。禁止接入钉钉、公司邮箱等公司侧系统。

```bash
./bin/pa          # 启动常驻服务与本地工作台 http://127.0.0.1:8787/lab
npm run verify    # 运行类型检查、架构/安全/契约护栏、冒烟计划与 Node 测试
```

配置契约见 `src/core/config.ts` 与 `config/config.example.json`；特性与入口映射见 `docs/feature-map.json`。

审批策略：`approval.auto=false`（默认）下，主人发起的**纯只读**手机预览默认免审批（`approval.previewAuto=true`，请求即授权）；写入（加购/结算预览/免付费预订）仍经两阶段审批闸，取号（`takeTicket`，会在账号留排队记录）与访客任务保留审批卡。设 `approval.previewAuto=false` 可恢复主人只读预览的人工审批。
