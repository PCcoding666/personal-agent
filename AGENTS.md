# personal-agent

只服务个人域的本机 Personal Agent（禁止接入公司侧系统）。架构、只读边界与配置契约统一以 `npm run verify` 及 Python 测试（`scripts/mobile`）为准。

## 人工协作与验收边界

1. Issue 按 `plan-proposed` → `in-progress` → `in-review` → `ready-to-merge` 流转；方案确认后在独立工作树 `codex/issue-<编号>` 开发，经独立审查与维护者确认后合并。
2. 代码/CI 变更 PR 须附自包含前后对比报告 `docs/pr-reports/pr-<编号>-<主题>.html`，并如实区分自动化测试与真机/渠道实测边界。
