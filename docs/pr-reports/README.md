# PR 前后对比 E2E 归档目录（`docs/pr-reports/`）

- **用途**：归档每次 Pull Request 在改动前（基于 `origin/main`）与改动后（当前 PR 分支）的独立端到端（E2E）对比测试结果 HTML 报告，供维护者与后续协作 agent 直观验收行为变化与真实运行边界。
- **来源**：按仓库 `AGENTS.md` 与 `.github/PULL_REQUEST_TEMPLATE.md` 规范，由各 PR 开发者或协作 agent 在各自独立工作树运行 Before/After E2E 对比脚本后生成并随 PR 提交。
- **时间**：2026-12-09 建立，随每次 PR 持续追加。
- **保留策略**：永久随 Git 仓库保留；禁止人工覆盖历史 PR 报告，禁止写入个人身份隐私、手机私密截屏、密钥或未脱敏 Token。
- **维护者**：项目维护者（`PCcoding666`）及按 `AGENTS.md` 执行开发/审查的协作 agent。
