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
