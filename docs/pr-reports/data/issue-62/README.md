# Issue #62 性能优化基准证据

分支 `codex/issue-62`（基于 `origin/main` 175505a）。汇总见 [`bench.json`](./bench.json)：三项优化的前后对比、加速比、定向测试结果与语义边界。

## 测量方法

基线在**未改动的 origin/main 工作树**上先行测得，随后实现优化，再用同一脚本复测（同一台 Mac，Node v26.4.0）。`before-*` / `after-*` 为原始输出。

## 探针（可复跑）

```sh
node --no-warnings docs/pr-reports/data/issue-62/probe-desk.mjs             # 20 次 desk.exec('echo ok')
node --no-warnings docs/pr-reports/data/issue-62/probe-ingest.mjs           # 2 万条事务入库，跑两次取第二次
node --no-warnings docs/pr-reports/data/issue-62/probe-search.mjs           # 10 万条零命中短词检索
node --no-warnings docs/pr-reports/data/issue-62/probe-desk-fallback.mjs    # 快照失败回退 -lc、多行环境变量
node --no-warnings docs/pr-reports/data/issue-62/probe-search-semantics.mjs # harness/since/limit/排序语义
```

`dataset.mjs` 为入库/检索探针共用的确定性数据集（不含「量子」「纠缠」，保证零命中）。

## 定向测试

`node --no-warnings --test test/<file>.test.ts`，文件：computer-desk、computer-web、computer-daemon、connectors、control、recall-perf。前后均 53/53 通过；日志 `*-<file>.log`，耗时 `*-<file>.time`，汇总 `before-tests.txt` / `after-tests.txt`。VNC 开关测试位于 computer-desk.test.ts，另用 `--test-name-pattern='桌面输入开关'` 单独计时（`*-vnc-only.*`）。

## 独立审查修复（review fix）

审查发现快照采集的 spawnSync 继承了未脱敏环境（捕获期 profile 可见密钥）。按「先反例后修复」流程处理：

- 反例测试先行：`review-fix-test-before.log` —— 修复前 7 测 6 过 **1 败**（profile dump 含密钥值）。
- 修复后：`review-fix-test-after.log` —— computer-desk 7/7 通过；其余五个文件复跑全过（合计 54/54），typecheck 与 verify:guards 复跑通过，汇总 `review-fix-tests.txt`、日志 `review-fix-<file>.log`。
- desk 探针在修复后复测（`after-desk.json` 已更新），steady 2.73ms 与修复前一致，无性能回归。
- bench.json 同步更正：prepare 位点计数（14+1=15）、语句缓存无上限增长披露、「strictly safer」不实表述撤回、补充「快照只还原导出环境变量」的取舍。详见 bench.json 的 `reviewFixes`。
