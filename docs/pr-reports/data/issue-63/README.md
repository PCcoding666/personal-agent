# Issue #63 属性测试证据（第一轮）

本目录归档 issue #63「属性测试」第一轮的实测证据：零依赖种子化属性测试基础设施、8 个修复簇的生成式测试、3 个新增静态护栏。

- 分支：`codex/issue-63`，基于 `origin/main`（175505a）。
- 范围：本轮仅覆盖 8 个簇（a–h）与 3 个静态护栏；其余簇后续补充。
- 约束：零新增依赖、仅合成夹具、不修改产品代码（唯一可编辑的产品源码是 `src/verify/guards.ts` 及其在 `runAllGuards` 的接线）、不改动既有测试文件。

## 文件索引

| 文件 | 内容 |
| --- | --- |
| `clusters.md` | 8 个簇逐条：契约、锚点、种子、迭代数、状态 |
| `findings.md` | 新发现 W-1（等待提醒严格每片段一条）的最小反例与根因 |
| `guards.md` | 3 个新增静态护栏的设计、真实仓库结果与坏夹具拦截 |
| `test-results.md` | 定向测试与 typecheck/verify:guards 的实测汇总 |

## 基础设施设计（`test/property/kit.ts`）

零依赖、可复现、带收缩：

- **PRNG**：xorshift32，`state = (seed >>> 0) || 1`；提供 `nextUint32/nextFloat/int/nat/bool/pick/shuffle/fork`。
- **种子**：默认 `DEFAULT_SEED = 636363`，每个 `prop` 显式传入独立种子；环境变量 `PA_PROP_SEED` 可整体覆盖。
- **迭代数**：默认 `DEFAULT_ITERATIONS = 200`；环境变量 `PA_PROP_ITERATIONS` 可覆盖。
- **生成器**：`constant/int/nat/oneof/pickOf/map/chain/array/tuple/record/looseRecord/option/unicodeString/asciiString/jsonValue`。`unicodeString` 覆盖 ASCII、CJK、全角、零宽、emoji、组合字符。
- **收缩**：`shrinkCandidates`（数值向 0、字符串/数组向空）；`minimize` 仅接受 `assert.AssertionError` 作为「仍失败」判据（预算 400 步），避免把收缩过程中产生的 `TypeError` 误当成反例。
- **`prop(name, seed, iterations, gen, predicate, opts?)`**：包装 `node:test`；失败时先做确定性重放（`assert.deepEqual` 复现），再收缩，最后经 `t.diagnostic` 与 `assert.fail` 报告 `seed/iteration/minimized/original/originalError/error`。`opts.skip` 用于记录待确认发现。

## 运行方式

```sh
# 单簇
node --no-warnings --test test/property/<cluster>.test.ts
# 全部属性测试 + 既有 verify-pipeline
node --no-warnings --test test/property/*.test.ts test/verify-pipeline.test.ts
# 覆盖种子/迭代数（确定性重放）
PA_PROP_SEED=777 PA_PROP_ITERATIONS=15 node --no-warnings --test test/property/approval-binding.test.ts
# 静态护栏 / 类型
npm run verify:guards
npm run typecheck
```

本轮按约束未运行完整 `npm test`，未运行 Python 测试。

## 结果速览

- 属性测试：32 项中 31 通过、1 跳过（W-1 发现，待维护者确认）、0 失败。
- `npm run typecheck`：通过。
- `npm run verify:guards`：6 项护栏全绿（含新增 3 项）。
- 既有 `test/verify-pipeline.test.ts`：通过（`runAllGuards` 真实仓库全绿）。
