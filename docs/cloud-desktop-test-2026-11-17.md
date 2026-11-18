# 云桌面与任务轨迹验收记录

日期：2026-11-17（Asia/Singapore）

## 当前结论

- 任务轨迹页面已实现，并在本机独立启动：<http://127.0.0.1:8789/tasks>。读取现有数据库中的 92 个任务，支持按任务查看轨迹、状态、耗时、等待原因和手机操作证据。
- 新加坡 ECS 创建预检被阿里云测试账号地域限制拒绝。本次没有创建 ECS，尚未完成云桌面连接、人工接管切换及 Mac 离线持续执行验收。
- 本次创建的安全组、交换机、VPC 和云端 SSH 公钥均已删除；针对这些资源的最终查询结果均为 0。

## 任务轨迹页面

入口支持任务分页、状态筛选、任务深链接及定时读取。详情展示控制流程、手机执行步骤、历史截图、审批和回传记录。没有详细历史轨迹的任务会明确说明缺失；不会按同一会话或时间接近程度猜测归属。未结束的步骤不代表设备仍在执行，任务总时长包含等待。

当前独立查看服务只读数据库，不启动任务或设备操作。主工作台已加入 `/tasks` 路由及入口；现有主服务没有为此次改动重启，立即可用的是上述 8789 端口。

重新启动查看页：

```sh
cd /Users/chengpeng/MyProject/personal-agent
node --no-warnings scripts/task-traces.ts
```

验证结果：

- 全部 74 项自动测试通过；类型检查与补丁格式检查通过。
- 浏览器实测真实任务 `task_55ea30e5`：9 条控制步骤，以及独立关联的手机执行记录、步骤和截图。
- 验证状态筛选、切换任务、翻页、刷新后恢复任务深链接、390px 手机宽度布局；没有浏览器脚本错误或横向溢出。
- [桌面截图](../reports/task-traces-2026-11-17/desktop.png)；[手机宽度截图](../reports/task-traces-2026-11-17/mobile.png)。截图展示真实历史任务，状态以当时保存的记录为准。

## 阿里云创建预检

| 项目 | 实测值 |
| --- | --- |
| 配置 | 用户指定的 `default`，使用隔离配置，未修改原有 CLI 配置 |
| 主账号 UID | `1012254377847272` |
| 调用身份 | RAMUser，PrincipalId（已脱敏） |
| 地域 | 新加坡 `ap-southeast-1` |
| 拟测试规格 | `ecs.e-c1m2.xlarge`，4 vCPU / 8 GiB，40 GiB 系统盘 |
| 当次报价 | 计算与系统盘约 ¥0.80438/小时；流量另计，仅为查询报价 |
| 实例创建调用 | `RunInstances`，`DryRun=true` |
| 拒绝时间 | 2026-11-17 18:10:11（新加坡时间） |
| 错误码 | `OperationDenied.TestAccountRetricted` |
| RequestId | `01A1E8FC-4892-32CF-9E16-E17784BD8EDE` |

阿里云返回：`Test-account for testing has been prohibited from creating instance in this region. Please contact 400181.`

预检之后没有发起实际实例创建。最终查询实例列表另返回 `Forbidden.RAM`，详情为账号级策略显式拒绝 `ecs:DescribeInstances`；因此没有声称已枚举该账号的全部存量实例。上述“没有创建 ECS”指本次操作记录。

继续测试需要账号管理员允许该账号在新加坡创建 ECS，并开放相应查询权限，或用户指定另一个允许新加坡测试的账号。解除限制后再重新创建测试网络与实例，验收真实桌面、Agent/人工互斥接管、断开连接保持人工接管，以及 Mac 离线后云端继续执行。

设计依据见 [虚拟电脑 PRD](superpowers/specs/2026-11-16-virtual-computer-design.md)。
