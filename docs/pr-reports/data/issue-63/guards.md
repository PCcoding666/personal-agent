# 新增静态护栏（`src/verify/guards.ts`）

3 个新增检查已接入 `runAllGuards`（`src/verify/cli.ts` 经 `runAllGuards` 通用调用，无需改动）。真实仓库全绿；坏夹具拦截见 `test/property/guards.test.ts`（模式沿用 `test/verify-pipeline.test.ts`：真实仓库 ok + 临时目录坏夹具）。

## 1. `sigttin-readline`（`checkSigttinReadline`）

防回归：后台/管道模式下 readline 触发 SIGTTIN 停进程。

- 要求 `src/main.ts` 把 `Boolean(process.stdin.isTTY && process.stdout.isTTY)` 双 isTTY **绑定到 `interactive` 的赋值**（仅 stdin 会在输出被重定向时误判；#74b 起不再认可未绑定的存在性表达式）。
- 要求每处非 import 的 `createInterface(` 都由 `interactive ? createInterface(…) : null` 守卫。
- 真实仓库：通过（`src/main.ts` 第 577–578 行符合）。
- 坏夹具：① 无守卫直接 `createInterface`；② 仅 `stdin.isTTY` 单判定。均被拦截。

## 2. `fts5-launcher`（`checkFts5Launcher`）

防回归：启动器选到不带 SQLite FTS5 的 node 导致运行期崩溃。

- 要求 `bin/pa` 含 `usable()` 探测函数、`node:sqlite`、`DatabaseSync`、`fts5` 虚拟表探针、版本闸门（`a < 22`、`b < 18`）、以及 `if usable "$c"; then NODE="$c"; break` 选择循环。#74c 起这些语义针在**保守空白归一化**（连续空白折叠为单空格）后匹配，容忍无害重格式。
- 真实仓库：通过。
- 坏夹具：缺失 FTS5 探测的极简启动器 → 拦截（报缺 FTS5 与 usable()）。

## 3. `tests-weixin-isolation`（`checkTestsWeixinIsolation`）

防回归：测试绑定真实微信。

- 钉住 `test/helpers.ts` 约定：`channel: 'console'` 且 `weixin: { enabled: false`。
- 递归扫描 `test/**/*.ts`，先剥离注释与字符串/模板/正则字面量（`stripCode`，#74d 起含正则识别），再对每个 `setup(`/`createApp(` 调用取配平括号实参（`balancedArgs`），用配平花括号取 `weixin: { … }` 对象体并检测其**顶层** `enabled: true`（#74a 起跨嵌套对象）。
- 剥离字符串是为避免护栏测试自身夹具（违规样例写在字符串/模板里）误伤真实仓库扫描。
- 真实仓库：通过（无任何测试向 setup/createApp 传 weixin enabled:true）。
- 坏夹具：① 测试向 `setup` 传 `weixin enabled:true`；② `createApp` 直接绑定 weixin；③ helpers 漂移成 weixin 通道。均被拦截。
- 正例：违规样例仅出现在模板字面量里 → 剥离后不误报。

## 运行结果

```
✓ [architecture-imports] 已检查 92 个 TS 文件，跨层导入边界干净
✓ [hygiene-and-secrets] 已检查 92 个源码文件与 20 个报告/CI 文件，零逃生舱与敏感泄露
✓ [feature-map] 已校验 7 项特性契约（源码、测试、HTTP、CLI、冒烟题号全部对齐）
✓ [sigttin-readline] src/main.ts 的 readline 仅在 stdin+stdout 均为 TTY 时创建，后台模式安全
✓ [fts5-launcher] bin/pa 按版本与 FTS5 能力探测并选择可用 node
✓ [tests-weixin-isolation] 测试统一走 ConsoleChannel 且 weixin 关闭，无真实微信绑定
```

`test/property/guards.test.ts`：8 项通过（3 个护栏各 1 项 + runAllGuards 包含性 1 项 + #74 加固回归 4 项 #74a–#74d）。

## 已知边界与 #74 加固

独立审查曾演示 4 处静态护栏固有局限。#74 已对四处逐一加固，各留一条永久回归夹具（`test/property/guards.test.ts` 的 #74a–#74d）：先证明旧护栏漏报/误报，加固后通过；主回归形态拦截与真实仓库全绿均不回退。Qoder 异家族独立审查（PR #77）又发现 2 处由 #74 引入的回归，均已修复并各补回归夹具：F1 属性名恰为关键字（`obj.return`）其后的除号被误当正则起始而吞掉同行违规（夹具 #74-F1）；F2 带类型注解的 `const interactive: boolean = …` 双 isTTY 绑定被误拒（夹具 #74-F2）。

- `tests-weixin-isolation`（#74a，已加固）：旧 `weixinTrue` 的 `[^}]*` 不跨嵌套对象，`setup({ weixin: { account: { a: 1 }, enabled: true } })` 可绕过。现复用 `balancedArgs` 的配平思路（`balanced`）取 `weixin: { … }` 对象体，只认**顶层** `enabled: true`，跨任意深度嵌套；同时跳过嵌套子对象，避免把 `account.enabled:true` 误判为开启微信。剩余固有局限：`weixin` 值若非对象字面量而是变量/展开（`setup({ weixin: cfg })`、`...patch`），静态无法解析，仍判不了。
- `sigttin-readline`（#74b，已加固）：旧双 isTTY 正则只查 main.ts 存在性，未绑定 `interactive`，可用 unused 双 isTTY 表达式 + 单 isTTY 的 interactive 赋值绕过。现锚定到 `interactive = Boolean(stdin.isTTY && stdout.isTTY)` 赋值。剩余固有局限：仍是静态文本匹配，双 isTTY 结果若经别名/函数间接传给 `interactive`（非直接赋值）识别不了；`createInterface` 守卫仍按行匹配 `interactive ? … : null`。
- `fts5-launcher`（#74c，已加固）：旧精确子串针（含 `if usable "$c"; then NODE="$c"; break`）对无害重格式脆弱。现对内容与各针做保守空白归一化（连续空白折叠为单空格）后匹配，容忍缩进/换行/多余空格，但保留全部语义针（token 与标点不变）。剩余固有局限：仍要求这些语义针存在；若重格式删改标点（如去掉 `;`）或改写探测逻辑本身，仍会（正确地）拦截。
- `stripCode`（#74d，已加固）：旧实现不理解正则字面量，含引号的正则（如 `/['"]/`）会把后续真实代码误当字符串吞掉（漏报），正则内的违规样例也可能误报。现按“前一记号”区分正则 `/` 与除号 `/`（表达式开头位置才是正则），扫描处理字符类 `[…]` 与转义，遇未转义换行回落为除号以防误吞。剩余固有局限：正则/除号判别是启发式（非完整 JS 词法），极端歧义（`}` 后、后缀 `++` 等复杂组合）理论上仍可能误判；模板 `${…}` 内插仍整段按字符串剥离（沿用旧行为）。

其余独立审查 minor 发现多为**先存静态分析极限**（非 #74 回归），本轮不修、仅披露：F3 绑定/双 isTTY 检查读原始文本，注释或字符串里的样例理论上可满足检查；F4 正则/除号判别为启发式，正则紧跟 `)` 等极端组合仍可能误判；F5 `weixin`/`enabled` 为非字面量（变量/展开）时静态判不了（见上）；F6 fts5 仅容忍空白重格式，shfmt 式重排/改写超出空白归一化范围；F7 以 heredoc 等非针形态书写的探测逻辑不被语义针匹配；F8 扫描仅覆盖 `.ts`，`.mts`/`.tsx` 测试文件不在 `tests-weixin-isolation` 扫描范围。

加固验证：4 条绕过夹具对旧护栏均失败、加固后全部通过；另对每处做“改回弱形态”变异并确认对应测试失败（变异表见 PR 报告）。F1/F2 回归夹具同样先对修复前代码失败、修复后通过，并各自变异回退证明判别力。真实仓库 `npm run verify:guards` 仍 6/6。
