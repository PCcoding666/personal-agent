# `personal-agent` 交付与验收手册（单一事实源）

本文档定义本仓库从开发、自动审码、跨模型独立验收到合并的 3 道硬闸门与 PR 体积标准；产品级 12 条核心验收红线见 [ACCEPTANCE_CONSTITUTION.md](ACCEPTANCE_CONSTITUTION.md)。

## 一、PR 体积与分层标准（硬守卫自动拦截）

- **纯生产代码上限**：单 PR 相对 `origin/main` 的 `src/**` 与 `scripts/**` 改动总增删行数 **`<= 600` 行**，涉及顶层生产模块数（`src/<module>` / `scripts/<module>`）**`<= 3` 个**。
- **自动排除项**：`test/**`、`scripts/**/test_*.py`、`docs/**`、`*.md`、`*.html`、`package-lock.json`、fixtures/snapshots 不计入体积上限。
- **唯一豁免通道**：确实无法拆分的超大变更须由维护者审批并在 GitHub PR 添加 **`large-pr-approved`** 标签（CI 通过 `GITHUB_EVENT_PATH`、`--pr <n>` 通过 GraphQL 核验，严禁本地环境变量绕过）。
- **修复必带回归测试**：标题或提交前缀为 `fix` 且修改生产代码时，必须附带至少 1 个 `test/` 或 `test_*.py` 回归测试（先红后绿）。

## 二、3 道硬闸门交付流程

### 闸门 1 · 作者提测（Author）
1. Issue 按 `plan-proposed` → `in-progress` → `in-review` → `ready-to-merge` 流转；方案确认后在独立工作树（如 `codex/issue-<编号>` 或主题分支）开发，先写失败测试再修复，遵守倒金字塔静态守卫（架构跨层隔离、零泄漏/零公司侧耦合、只读/审批不变量、`no-silent-catch` 禁新增/删日志变空与空借口 `intentional:` 注释、`silent-catch-ceiling` 全仓封顶棘轮、`no-new-any-escape` 禁新增 `any` 逃生舱、`no-hardcoded-app-playbook` 禁写死具体 App 剧本）。
2. 全量跑通本地验证：`npm run verify` + `python -m unittest discover -s scripts/mobile -p 'test_*.py'`。
3. 生成前后对比自包含视觉报告 `docs/pr-reports/pr-<编号>-<主题>.html` 并通过 `./bin/pa verify html-check <报告路径> --json`。
4. 推送并提 PR：正文**必须**包含对照 `ACCEPTANCE_CONSTITUTION.md` 的红线打勾条目（标明「已验 / 未验」）与完整 3 句验真说明（真外部依赖、Mock 环节、上线 1～2 处踩坑点）。
5. 提测自检：`./bin/pa verify pr-gate --base origin/main --pr <PR号> --no-require-verifier --json`（显式跳过独立签章，先确认其余门禁全绿）。

### 闸门 2 · 自动审码与 CI（CI + Review Bot）
1. GitHub Actions `CI/verify` 在最新 HEAD 必须全绿（`typecheck`、`verify:guards`、`verify:state-machines`、`verify:smoke`、`verify:mutations`、`pr-gate` 含 `pr-body-contract`、Node 与 Python 全量单测）。PR 正文或标签更新（`edited`/`labeled`/`unlabeled`）会自动重跑。
2. 独立工作流 `.github/workflows/pr-verifier-gate.yml` 仅检出默认分支，在 `pull_request_target` 与 `issue_comment` 上调用 `pa verify pr-gate --pr <PR号> --only-verifier --json`，将 `verifier-gate` 状态直接打到 PR 最新 `headRefOid`。
3. 若 `chatgpt-codex-connector` 等自动审查提出有效意见，逐条先红后绿修复、刷新视觉报告并解决所有审查线程，直至未解决审查线程数为 `0`。

### 闸门 3 · 跨模型独立非作者验收官签章（Non-Author Verifier）
1. 独立验收官（非本 PR 作者）对最新 HEAD 独立复测核心行为、边界与红线后，在 PR 评论严格按顶格双行协议（第 1 个非空行列 0 为签章，紧随其后的第 2 个非空行列 0 为结论，禁止前导空格、列表符、围栏或注释包裹）写入：

```markdown
<!-- pa-non-author-verifier:v1 sha=<40位完整HEAD_SHA> agent=<agent_id> -->
Verdict: PASS
```

2. 允许放行的结论仅限独立行 **`Verdict: PASS`** 或 **`Verdict: PASS+NOTES`**；`Verdict: FAIL`、旧提交 SHA、缺签章、非受信任仓库角色（须为 `OWNER`/`MEMBER`/`COLLABORATOR`，且非 `OWNER` 协作者不可自签本人 PR）、自称 `agent=author`/`self`，或同一 SHA 后又追加 `Verdict: FAIL` 均会被门禁严格拦截（以目标 HEAD 最新一条验收评论为准）。
3. **严禁越权**：单人仓库下多 Agent 共用维护者 `OWNER` 账号鉴权，由独立跨模型验收官写入自身 `agent_id`；作者绝不允许自行合并 PR，也绝不允许伪造 `pa-non-author-verifier` 评论。

## 三、合并前终检命令

维护者或验收官合并前执行默认开启 `--require-verifier` 的终检命令：

```sh
./bin/pa verify pr-gate --base origin/main --pr <PR号> --json
```

仅当视觉报告、体积与静态守卫、PR 正文契约、`0` 未解决审查线程、最新 HEAD `CI/verify` 全绿、以及针对当前 HEAD 的独立非作者验收签章**全部通过**时，命令才返回退出码 `0`。

## 四、合后真实世界探活与每日防腐巡检

- **合后真实世界回验（红线 #10/#11/#12）**：涉及核心路由、手机、通话或网页入口的 PR 合并到 `main` 后及升级 8788 生产服务前后，在 `main` 上执行 `./bin/pa verify live-gate --json`；缺真实依赖时诚实返回 `inconclusive`（退出码 `2`），仅全项真调通过才返回 `0`。
- **每日只读防腐巡检**：定期运行 `./bin/pa verify anti-rot --json` 校验文档、技能、`docs/feature-map.json`、CLI 子命令、测试基线与 CI 门禁零漂移（严格只读，零漂移返回 `0`，检出漂移返回 `1`）。

## 五、三级 PR 合并分级、自动化信任指标与过夜决策账本

- **三级 PR 合并分级（`pa verify pr-gate` 自动输出 `mergeTier` 与 `autoMergePolicy: disabled_until_14d_zero_leak`）**：
  - `tier3_high_risk`（高危档，永不自动合，强制人工深审）：改动触及 `src/control/`、`src/plugins/workers/phone.ts`、`portal-realtime`、`portal-call`、`weixin`、`wechat`、`private`、`auth`、`redact`、`policy`、`.github/workflows/`、`docs/ACCEPTANCE_CONSTITUTION.md`，或生产代码 `> 600` 行 / 顶层模块 `> 3` 个。
  - `tier1_low_risk`（低危档，两周零漏网后自动合并候选）：纯文档/纯测试/纯报告，或未触及高危路径且生产代码 `< 200` 行且顶层模块 `<= 1` 个。
  - `tier2_standard`（中危档，独立验收 + 探活后由主人确认）：其余 `200–600` 行常规功能或性能优化 PR。
- **自动化信任指标周报**：运行 `./bin/pa verify trust-metrics --days 30 --json`（支持 `--markdown`）只读统计 48 小时返工率、未解决审查线程漏合数、PR 生产代码体积分布与独立验收覆盖率，并按「窗口 `>= 14` 天、合入 `>= 5` PR、零未解决线程、100% 独立验收、48h 返工率 `<= 10%`」输出只读准入建议（绝不自动修改仓库 `allow_auto_merge` 设置）。
- **过夜决策账本审计**：运行 `./bin/pa verify audit-ledger <path-to-tsv> --markdown`（支持 `--json`）严格校验 TSV 表头、列对齐、单调时间戳、非空理由与证据及零密钥/个人路径泄露，输出 2 分钟晨间 Attention 摘要并置顶异常项。
