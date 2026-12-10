# personal-agent

只服务个人域的本机 Personal Agent（禁止接入任何公司侧 IM / 邮箱 / 内部系统）。架构分层、云端独立包边界、只读连接器、配置与工具链契约统一由 `npm run verify` 与 Python 单元测试机械化校验。

## 协作与合并边界（自动化无法替代的判断）

1. **阶段流转**：Issue 按 `plan-proposed` → `in-progress` → `in-review` → `ready-to-merge` 单标签流转；先确认方案再在独立工作树 `codex/issue-<编号>` 开发，经独立代码审查与维护者确认后 squash 合并。
2. **实测与证据**：涉及代码/CI 变更的 PR 必须随附真实运行前后对比自包含报告 `docs/pr-reports/pr-<编号>-<主题>.html`（由 `pa verify pr-gate` 校验），并在 PR 中如实区分「自动化测试通过」与「真机 / 微信 / 云端实测未覆盖边界」。

## 领域约束索引

- 手机与小米 HyperOS 硬件边界：`docs/mobile.md`
- 云电脑权限隔离与提示级边界：`docs/computer.md`
- 私密表单离线填充边界：`docs/private-profile.md`
- 公网访客网关耦合说明：`deploy/gateway/README.md`
