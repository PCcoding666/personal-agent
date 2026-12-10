# personal-agent

## 从 Issue 到合并

流程沿用 [Super_Error_Log](https://github.com/PCcoding666/Super_Error_Log/blob/ce36306d9a9685182d6a1ab1922210fa232175b5/AGENTS.md#issue-流程)。

1. **方案待确认 `plan-proposed`**
   在 Issue 写清问题理解、方案、影响范围、测试计划和风险，等维护者确认开工。缺陷和需求可用 GitHub 模板。提交前把标题、正文、日志和截图脱敏。
2. **开发中 `in-progress`**
   在独立工作树里从最新的 `origin/main` 开 `codex/issue-<编号>`，运行下述测试，向 `main` 开 PR。**每次提交 PR 都必须**：基于变更前（`origin/main`）与变更后（当前 PR 分支）分别构建隔离运行环境，为每项核心改动运行独立的端到端（E2E）前后对比测试，并使用无头浏览器实拍**真实运行的过程截图、结果截图及任务轨迹页面截图**（内嵌压缩图，自包含离线可看），将结构化结果归档为单文件自包含 HTML（放到 `docs/pr-reports/pr-<编号>-<主题>.html`；若首次建目录需附带 `README.md`），并在 PR 正文附上该 HTML 报告路径与实测边界。正文同时用 `Closes #<编号>` 关联 Issue（或说明无对应 Issue），分别记录本地测试、Actions、实际运行和用户验收。安排另一名助手独立验证关键回归，把结果写进 PR。
3. **待审查 `in-review`**
   看 Codex 自动审查结果（需要仓库启用 GitHub 集成），另安排独立代码审查。修复有效意见后重新验证受影响的部分（含更新前后对比 HTML 归档），把结果写进 PR。
4. **待合并 `ready-to-merge`**
   PR 的 `verify` 通过、前后对比 E2E HTML 报告已归档且审查完成后，请维护者确认。确认后 squash 合并并跟踪 `main` 的 CI。涉及实际任务时，按 Issue 的验收标准验证真实入口、结果以及任务页的日志和截图。

阶段标签贴在 Issue，每次流转时替换上一阶段标签。GitHub 计划支持分支保护时，将 `verify` 设为 `main` 的必过检查，并要求通过 PR 合并。仓库计划无法配置分支保护时，由维护者在 GitHub 上检查这些条件。

## 本地验证与 CI

使用 Node.js 官方发行版 24 和 Python 3.13。运行 `npm ci`、`npm run typecheck`、`npm run verify:guards`、`npm run verify:smoke`、`npm test`，用 Python 虚拟环境安装 `scripts/mobile/requirements.txt`，再运行 `python -m unittest discover -s scripts/mobile -p 'test_*.py'`。涉及前后对比视觉验收时运行 `pa verify visual` / `pa verify html-check`。GitHub Actions 在 PR 和 `main` 运行相同的验证任务（其中 PR 事件会强制执行 `pa verify pr-gate` 校验 HTML 归档与内嵌断言）。变更 GitHub Actions 时另运行 `actionlint`。

CI 使用测试数据。ClawBot 发布、重启和真实设备验收独立记录。

## 新 Issue 通知

人类作者的新 Issue 可通过 GitHub Actions 通知 Grok Bot。维护者在仓库的 Actions Secrets 配置 `GROKBOT_ISSUE_WEBHOOK_URL` 和 `GROKBOT_ISSUE_WEBHOOK_AUTH`，后者是完整的 Authorization 头值。工作流发送仓库、Issue 编号、标题、链接和作者，缺少任一 Secret 时会在 Actions 中记录跳过。通知接通前，维护者或代理可直接在 Issue 贴方案并维护状态标签。


## 合并后通知（deploy-notify）

`main` 上由 push 触发的 CI 结束后，`.github/workflows/deploy-notify.yml` 把 `{event: "deploy", sha, run_id, run_attempt, conclusion, pr_number, run_url}` POST 给 Grok Bot（与 issue-notify 同一组 secrets）。Grok Bot 只读核对 CI / 健康，在 PR 与关联 issue 下评论，格式以 `<!-- grokbot:deploy v1 status=… -->` 开头；不重试、不回滚、不改 `approval.auto` 或其它运行时配置。方案复核评论以 `<!-- grokbot:plan-review v1 verdict=… -->` 开头。完整指令见 `docs/agents/grok-bot-prompt.md`。
