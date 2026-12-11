# #75 Qoder 独立审查与 F1 修复重新核验

Qoder（DeepSeek-Flash 异家族）审查 PR #79 给出 **GO**：term cap/LRU/占用保护/GC finalize/close 语义全核验，双向变异精确复现，13/13 对抗探针、shape budget 68（60 headroom）、配对 A/B throughput ratio 1.0176 无回归、search semantics 9/9。完整报告 qoder-review.md。

## 发现处置
- **F1（Low）已修复**：`evictIdleStatements` 在全 128 条都被占用（openIterators>0）时，刚 prepare 的新条目（openIterators=0）是唯一闲置候选 → 被立即淘汰（size 仍 128），与注释「全部被占用时暂时超出上限」不符；未来 Node 暴露 StatementSync.close() 时 finalizeStatement 会在调用方执行前关闭刚准备的语句。实现者提交 **a3e9797**：`evictIdleStatements(excludeSql)` 跳过刚准备的新条目（`if (sql === excludeSql) continue`），prepare 传入新 sql；全占用时新条目存活、size 暂时=LIMIT+1（与修正后注释一致），释放迭代器后下次 prepare 恢复淘汰。注释同步修正。+28 行回归测试。
- F2（Info）：被遗弃迭代器永久钉住（已注释），内部无 iterate 调用方，今日不可达。
- F3（Info）：budget 注释「static≈10」，实测 68（11 static+1 MAX+48 LIKE+4 FTS+4 recentSessions），60 headroom，无语义影响。
- F4（Info）：`if(!oldest) break;` 在 size>LIMIT 时实际不可达（新条目恒闲置），无害防御代码。
- F5（Info）：MakeWeak→sqlite3_finalize 由 Node 内部断言，经验证（运行时无 close、WeakRef 子进程证明无残留引用）。

## 编排者重新核验（verify3 @ a3e9797+报告）
- F1 diff 确认：evictIdleStatements(excludeSql) + `if (sql === excludeSql) continue` + prepare 传 sql + 注释修正 + 28 行回归（2 files, +39/-4）。
- typecheck exit 0；定向 **18/18**（原 17 + 1 新 F1 回归「全占用时新准备语句不被立即淘汰：暂时超出上限，释放后恢复」，断言 has(newSql) + size===LIMIT+1）；verify:guards **6/6**。
- **亲手变异**：移除 `if (sql === excludeSql) continue` 保护 → F1 回归 **FAIL**（10/9 过/1 败，「全占用时刚准备的新形状被立即淘汰」）；edit 手工复原、git diff 干净、grep MUTATION=0、18/18 复绿。
- 此前已独立核验：双向变异（去 slice→cap 败；禁用淘汰→7/9 败）、探针无回归（16,326→29,144 rec/s，semantics 9/9）、串行全量 379/378/0/1。

## 结论
Qoder GO，F1 全占用保护修复经编排者变异确认（新条目存活、size 暂时+1、释放恢复）；F2–F5 Info 先存/无害/经验证，按披露口径保留。PR #79 审查意见处置完毕，推进 ready-to-merge。