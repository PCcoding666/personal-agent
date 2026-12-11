# Issue #64 证据（data/issue-64）

分支 `codex/issue-64`，基于 `origin/main`（175505a）。每项修复遵循「反例测试先失败 → 修复 → 通过」。

- `counterexample-repro.json` — 结构化汇总：每项修复的反例、before 失败断言摘录、after 通过结果、定向测试计数、变更文件与风险分析。
- `fix<N>-before.txt` / `fix<N>-after.txt` — 各修复的定向测试原始输出（before 为未修复代码上的失败输出）。
- `fix1b-before.txt` / `fix1b-after.txt` — 独立安全审查 Low 项补充轮：不可见字符剥离类扩展（软 hyphen、word joiner、LTR/RTL 标记、variation selectors）的反例先失败后通过证据。
- `fix1c-before.txt` / `fix1c-after.txt` / `fix1c-probe-before.txt` / `fix1c-probe-after.txt` / `fix1c-property-check.txt` — 审查第二轮 Medium：26 个不可见字符家族探针修复前全部漏检、修复后全部命中；剥离改用 Default_Ignorable_Code_Point 性质类（U+2800、U+FFF9-FFFB 为显式例外，附码点/范围核验）。
- `cli-guard-before.txt` / `cli-guard-after.txt` — 审查第二轮 Low：服务进程在跑但探测失败时 pa invite revoke 不再静默本地吊销（真实 CLI spawn 反例先失败后通过）。
- `fix4-repro-before.txt` / `fix4-repro-after.txt` — 访客任务执行中吊销邀请码的独立复现脚本输出（修复前任务继续跑且结果被采纳；修复后立即 cancelled 且 abort 触发）。
- `repro-guest-revoke.ts` — 上述复现脚本（合成夹具；`node --no-warnings docs/pr-reports/data/issue-64/repro-guest-revoke.ts`）。
- `run-<suite>.txt` — 14 个定向测试套件的完整输出（155 通过 / 0 失败）。
- `fix4-access-full.txt` — access.test.ts 全量输出（22/22，含排队/等待访客任务的既有 pinned 行为）。

所有证件号码、邀请码、设备标识均为合成夹具；日志中的本机绝对路径已脱敏。
按任务约束未运行完整 `npm test` 与 Python 测试（由 orchestrator 串行执行）；已运行 `npm run typecheck`、`npm run verify:guards`、`npm run verify:smoke`（dry-run）均通过。