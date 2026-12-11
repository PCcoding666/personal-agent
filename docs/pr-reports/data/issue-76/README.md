# Issue #76 证据（data/issue-76）

分支 `PCcoding666/cf-strip`（公开仓库 worktree），基于 `85609a3`。修复遵循「反例先失败 → 修复 → 通过」，并附变异证明。

## 背景

PR #70（issue #64）把 `looksLikePrivateIdentity` 的不可见字符剥离改为 Unicode `Default_Ignorable_Code_Point`（DICP）性质类 + 显式例外 U+2800、U+FFF9-FFFB。残留：**Cf（格式字符）中不属于 DICP 的码点**未被剥离，理论上可夹在数字间绕过检测。本任务枚举该残差集、逐码点验证可绕过性、仅把可证明绕过的码点并入剥离面。

## Cf 残差集枚举（Node 性质逃逸计算）

`Cf \ (Default_Ignorable_Code_Point ∪ {U+2800, U+FFF9-FFFB})`，全 Unicode 平面扫描（U+0000–U+10FFFF）：

- Cf 总数 170；DICP 总数 4174；残差 **29** 个码点：

| 码点 | 名称 | 家族 |
|---|---|---|
| U+0600–U+0605 | ARABIC NUMBER SIGN / SIGN SANAH / FOOTNOTE MARKER / SIGN SAFHA / SIGN SAMVAT / NUMBER MARK ABOVE | 阿拉伯数字标记（6） |
| U+06DD | ARABIC END OF AYAH | 阿拉伯经文结束符 |
| U+070F | SYRIAC ABBREVIATION MARK | 叙利亚缩写标记 |
| U+0890–U+0891 | ARABIC POUND MARK ABOVE / PIASTRE MARK ABOVE | 阿拉伯货币标记（2） |
| U+08E2 | ARABIC DISPUTED END OF AYAH | 阿拉伯争议经文结束符 |
| U+110BD | KAITHI NUMBER SIGN | 卡伊提数字标记 |
| U+110CD | KAITHI NUMBER SIGN ABOVE | 卡伊提数字标记（上） |
| U+13430–U+1343F | EGYPTIAN HIEROGLYPH 格式控制（vertical/horizontal joiner、insert、overlay、segment、enclosure、combine、lost sign） | 埃及圣书体格式控制（16） |

## 逐码点绕过可行性评估

29 个残差码点性质完全一致，逐项核验（`cf-probe.ts`）：

- **NFKC 稳定**：29/29 经 `normalize('NFKC')` 不变 → 归一化不会消除它们。
- **非空白**：29/29 不匹配 `/\s/u` → `compact` 分支的 `\s+` 去除不会消除它们。
- **非字母/组合符**：29/29 不匹配 `/[\p{L}\p{M}]/u` → 不在 `parseIdentity` 姓名合法类、也不在号码字符类 `[A-Za-z0-9()-]` 内。
- **非 DICP**：定义即残差 → 现行剥离不消除它们。

因此把任一残差码点**夹在数字间**会同时打断：`BARE_ID`（normalized 与 compact 两支的 18 位连续数字）、`LABELED_DOC` 的号码段、`parseIdentity` 的 `numberMatch`。实测三向量（裸号 / 带标签 18 位 / 护照号非 18 位）：

- **修复前**：29/29 码点在全部三向量绕过（`cf-probe-before.txt`：`total: 29 evaded(any-vector): 29`）。
- **修复后**：0/29 绕过（`cf-probe-after.txt`：`total: 29 evaded(any-vector): 0`）。

结论：**29 个残差码点全部可证明启用绕过**，无一应排除；通过并入 `\p{Cf}` 性质类一次性剥离（与 fix1c「性质完备、不维护枚举黑名单」一致）。显式例外 U+2800（So，非 Cf）、U+FFF9-FFFB（属 Cf，单列保持例外不变）原样保留。

### 「姓名与号码之间」向量的边界（先于 #76 的独立残留，不在本次范围）

把不可见字符夹在「姓名|证件种类|非18位号码」的分隔符与号码之间时，仅 `parseIdentity` 能命中该格式；而 `looksLikePrivateIdentity` 调用的是 `parseIdentity(text)`（原文，不做不可见剥离），故剥离面扩展无法闭合此向量。核验：已处理的 DICP 字符 U+200B 同样绕过该格式（`looksLike=false`），证明这是**对所有不可见字符共有的先存缺口**，非 exotic Cf 残差特有，超出本次「Cf 残差剥离面扩展」范围。本次仅闭合「夹在数字间」向量（高频、可证明、剥离面扩展即可闭合）。

## 修复

`src/private/identity.ts`：剥离正则由
`/[\p{Default_Ignorable_Code_Point}\u2800\ufff9-\ufffb]/gu`
扩展为
`/[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800\ufff9-\ufffb]/gu`。
`\p{Cf}` 恰好新增上述 29 个残差码点（Cf 中其余 138 个已属 DICP、3 个 FFF9-FFFB 已显式列出）。注释同步说明剥离面 = DICP ∪ Cf ∪ {U+2800}。

## 测试

- `test/private-inbox.test.ts` 新增 2 项：
  - exotic Cf 残差集（性质逃逸动态枚举，自维护）逐码点用**独立合成号码**验证裸号/带标签/护照号三向量必须命中（修复前失败）。
  - exotic Cf 家族不得过度拦截：诱饵（普通文本/普通数字组夹 exotic Cf）+ 合法上下文锚点（阿拉伯-印度数字/卡伊提数字/埃及圣书体/叙利亚文）+ 连字符订单号 + CJK/emoji/全角/合法标点/variation selector 锚点，全部不得误判。
- `test/property/identity-cf.test.ts` 新增（复用 `kit.ts`，零依赖）3 条性质：
  1. 正向：exotic Cf 夹在数字间（裸号/带标签/护照号）必须命中；
  2. 负向：exotic Cf 夹在普通文本/连字符订单号不得误判，`parseIdentity` 也不得接受；
  3. 完备：整个剥离面（全部 Cf + U+2800 + U+FFF9-FFFB）夹在数字间必须命中。
- 所有证件号码/护照号均为合成夹具（区划码固定、出生年月日与顺序码随种子变化，逐条唯一），非真实证件。

## 变异证明（故意引入错误 → 对应测试失败 → 手动恢复，无 git stash/reset/checkout）

| 需求 | 故意引入的错误 | 失败的测试 |
|---|---|---|
| R1 exotic Cf 夹裸号数字间须命中 | 撤销 `\p{Cf}` 扩展（剥离面退回 DICP+例外） | 回归「exotic Cf…裸号/带标签/护照号」（U+0600 裸号数字间应识别）；性质 1 |
| R2 exotic Cf 夹带标签数字间须命中 | 同上 | 同上回归（带标签向量）；性质 1 |
| R3 exotic Cf 夹护照号数字间须命中 | 同上 | 同上回归（护照号向量）；性质 1 |
| R5 整个 Cf 剥离面完备 | 同上 | 性质 3「整个 Cf 剥离面…」（U+0891） |
| R4 正常文本不得过度拦截 | 过度剥离合法标点：并入 `\p{Pd}`（连字符） | 回归「不得过度拦截」（连字符订单号误判 3/216）；性质 2 |

- 变异 A 证据：`mutation-A-revert.txt`（检测回归 + 性质 1/3 失败；负向性质 2 仍通过，证明撤销扩展不会造成过度拦截）。
- 变异 B 证据：`mutation-B-overstrip.txt`（无过度拦截回归 + 性质 2 失败；正向性质 1/3 仍通过，证明过度剥离连字符制造误判而非漏检）。
- 每次变异后手动恢复，`git diff src/private/identity.ts` 仅含预期注释 + `\p{Cf}`，无残留破坏。

## 命令与结果

- `npm run typecheck`：通过（exit 0）。
- `npm run verify:guards`：6 项护栏全绿（exit 0）。
- `node --no-warnings --test test/private-inbox.test.ts`：15/15 通过（13 既有 + 2 新增）。
- `node --no-warnings --test test/property/identity-cf.test.ts`：3/3 通过。
- 修复前反例：`regression-before.txt`（检测回归失败 U+0600）、`property-before.txt`（性质 1/3 失败，负向性质 2 通过）。
- 修复后：`regression-after.txt`、`property-after.txt` 全绿。
- `CI=true npm test`（并行）：375 测试，370 通过 / 3 失败 / 1 取消 / 1 跳过；3 失败 + 1 取消均为**负载时序抖动**（computer-browser 真实浏览器 ×2、computer-desk `pid>0`、mobile-runtime 5s 超时），逐一串行/单独重跑全部通过，且均不导入 private identity。
- `CI=true node --no-warnings --test --test-concurrency=1 test/*.test.ts test/property/*.test.ts`（串行重跑）：**375 测试，374 通过 / 0 失败 / 1 跳过**（exit 0）。跳过项为 `test/property/wait-reminders.test.ts` 先存有意跳过（#63 finding W-1，待维护者确认），与本次无关。
- 结论：相对基线无新增失败（已知环境抖动串行复跑排除）。

## 文件

- `cf-probe.ts` — 残差集枚举 + 三向量绕过探针（合成夹具；`node --no-warnings docs/pr-reports/data/issue-76/cf-probe.ts`）。
- `cf-probe-before.txt` / `cf-probe-after.txt` — 修复前 29/29 绕过、修复后 0/29。
- `regression-before.txt` / `regression-after.txt` — 检测回归修复前失败/后通过。
- `property-before.txt` / `property-after.txt` — 性质测试修复前失败/后通过。
- `mutation-A-revert.txt` / `mutation-B-overstrip.txt` — 变异证明原始输出。
- `run-private-inbox.txt` — 定向套件 15/15。
- `run-full-suite.txt` / `run-full-suite-serial.txt` — 全量并行（含负载抖动）与串行（0 失败）输出。

所有号码均为合成夹具；日志中的本机绝对路径已脱敏为 `<worktree>`。按任务约束未构建 HTML PR 报告、未运行 E2E 截图（由 orchestrator 处理）。
