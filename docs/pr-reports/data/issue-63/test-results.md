# 定向测试实测汇总

环境：Node.js v26.4.0（TS 经 type stripping 直接运行）。按本轮约束未运行完整 `npm test`，未运行 Python 测试，未安装任何依赖。

## 聚合：全部属性测试 + 既有 verify-pipeline

命令：

```sh
node --no-warnings --test test/property/*.test.ts test/verify-pipeline.test.ts
```

结果：

```
ℹ tests 32
ℹ suites 0
ℹ pass 31
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms ≈ 18500
```

唯一 skipped 为 W-1 发现项（`wait-reminders.test.ts` 第二个 prop，`TODO + skip`，见 `findings.md`）。

## 逐文件

| 文件 | 通过 | 跳过 | 失败 |
| --- | --- | --- | --- |
| `approval-binding.test.ts` | 4 | 0 | 0 |
| `wait-reminders.test.ts` | 1 | 1（W-1） | 0 |
| `retry-redaction.test.ts` | 3 | 0 | 0 |
| `ingest-mutations.test.ts` | 2 | 0 | 0 |
| `event-dedup.test.ts` | 3 | 0 | 0 |
| `routing-normalization.test.ts` | 5 | 0 | 0 |
| `two-phase-writes.test.ts` | 2 | 0 | 0 |
| `guest-isolation.test.ts` | 2 | 0 | 0 |
| `guards.test.ts` | 4 | 0 | 0 |
| `verify-pipeline.test.ts`（既有） | 5 | 0 | 0 |

## 类型检查

```sh
npm run typecheck   # tsc --noEmit → 通过，无错误
```

## 静态护栏

```sh
npm run verify:guards   # 6 项全绿（含新增 sigttin-readline / fts5-launcher / tests-weixin-isolation）
```

## 确定性重放 / 环境覆盖

```sh
PA_PROP_SEED=777 PA_PROP_ITERATIONS=15 node --no-warnings --test test/property/approval-binding.test.ts
# 4 项通过，诊断输出 seed=777 iterations=15，确认覆盖生效且可复现
```

每个 `prop` 失败时会先确定性重放再收缩，报告 seed/iteration/最小反例/原始错误，便于离线复现。
