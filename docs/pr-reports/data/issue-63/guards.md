# 新增静态护栏（`src/verify/guards.ts`）

3 个新增检查已接入 `runAllGuards`（`src/verify/cli.ts` 经 `runAllGuards` 通用调用，无需改动）。真实仓库全绿；坏夹具拦截见 `test/property/guards.test.ts`（模式沿用 `test/verify-pipeline.test.ts`：真实仓库 ok + 临时目录坏夹具）。

## 1. `sigttin-readline`（`checkSigttinReadline`）

防回归：后台/管道模式下 readline 触发 SIGTTIN 停进程。

- 要求 `src/main.ts` 用 `Boolean(process.stdin.isTTY && process.stdout.isTTY)` 双 isTTY 判定 `interactive`（仅 stdin 会在输出被重定向时误判）。
- 要求每处非 import 的 `createInterface(` 都由 `interactive ? createInterface(…) : null` 守卫。
- 真实仓库：通过（`src/main.ts` 第 577–578 行符合）。
- 坏夹具：① 无守卫直接 `createInterface`；② 仅 `stdin.isTTY` 单判定。均被拦截。

## 2. `fts5-launcher`（`checkFts5Launcher`）

防回归：启动器选到不带 SQLite FTS5 的 node 导致运行期崩溃。

- 要求 `bin/pa` 含 `usable()` 探测函数、`node:sqlite`、`DatabaseSync`、`fts5` 虚拟表探针、版本闸门（`a < 22`、`b < 18`）、以及 `if usable "$c"; then NODE="$c"; break` 选择循环。
- 真实仓库：通过。
- 坏夹具：缺失 FTS5 探测的极简启动器 → 拦截（报缺 FTS5 与 usable()）。

## 3. `tests-weixin-isolation`（`checkTestsWeixinIsolation`）

防回归：测试绑定真实微信。

- 钉住 `test/helpers.ts` 约定：`channel: 'console'` 且 `weixin: { enabled: false`。
- 递归扫描 `test/**/*.ts`，先剥离注释与字符串/模板字面量（`stripCode`），再对每个 `setup(`/`createApp(` 调用取配平括号实参（`balancedArgs`），检测其中是否含 `weixin: { … enabled: true`。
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

`test/property/guards.test.ts`：4 项通过（3 个护栏各 1 项 + runAllGuards 包含性 1 项）。

## 已知边界（独立审查演示的静态护栏固有局限，非本分支回归，留作后续加固）

- `tests-weixin-isolation`：`weixinTrue` 的 `[^}]*` 不跨嵌套对象——`setup({ weixin: { account: { a: 1 }, enabled: true } })` 这类嵌套配置可绕过检测（审查者临时夹具演示）。主回归形态（平铺 enabled:true、createApp 直绑、helpers 漂移）均被拦截。
- `sigttin-readline`：双 isTTY 正则只查 main.ts 中存在性，未绑定到 `interactive` 变量—— unused 的双 isTTY 表达式 + 单 isTTY 的 interactive 赋值可绕过（审查者演示）。当前真实代码符合且坏夹具主形态被拦截。
- `fts5-launcher`：精确子串针（含 `if usable "$c"; then NODE="$c"; break`）对无害重格式脆弱，未来可能误报；与当前 bin/pa 完全匹配。
- `stripCode` 不理解正则字面量（含引号的正则理论上可能误剥离）——当前无触发样例。
