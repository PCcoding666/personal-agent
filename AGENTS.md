# personal-agent

只服务个人域的本机 Personal Agent（禁止接入公司侧系统）。架构、只读边界与配置契约统一以 `npm run verify` 及 Python 测试（`scripts/mobile`）为准。

## 人工协作与验收边界

1. Issue 按 `plan-proposed` → `in-progress` → `in-review` → `ready-to-merge` 流转；方案确认后在独立工作树 `codex/issue-<编号>` 开发，经独立审查与维护者确认后合并。
2. 代码/CI 变更 PR 须附自包含前后对比报告 `docs/pr-reports/pr-<编号>-<主题>.html`，并如实区分自动化测试与真机/渠道实测边界。

## 核心验收红线与交差规矩

- 全项目最高验收标准以 [12 条核心验收红线表（`docs/ACCEPTANCE_CONSTITUTION.md`）](docs/ACCEPTANCE_CONSTITUTION.md) 为准（5 条安全死红线 + 4 条系统级不变量 + 3 条真实世界探活）。
- 凡核心功能大改动或发版交差，禁止只报自动化测试全绿，必须按该表列出本次涉及的红线条目并标明「已验 / 未验」。
- 同时必须附固定 3 句验真说明：① 碰了哪些真外部依赖（没碰直写 `0`）；② 哪些关键外部环节仍用了假数据/Mock；③ 因这些 Mock 上线真用最可能在哪 1～2 处踩坑。
