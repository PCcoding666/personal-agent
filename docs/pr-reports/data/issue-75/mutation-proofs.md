## 编排者亲手变异证明（2 项）
| 要求 | 故意改错 | 失败测试 | 复原 |
|---|---|---|---|
| search 词数封顶 12 | store.ts:268 移除 .slice(0, MAX_SEARCH_TERMS) | ✖「13 词查询保留前 12 词」（8 过 1 败，其余不受影响） | edit 手工复原，git diff 干净，9/9 复绿 |
| LRU 淘汰必须发生 | evictIdleStatements 首行插 return（整体禁用淘汰） | ✖ 7/9 败：对抗形状≤128、LRU 顺序、迭代器占用、return 释放、参数错不泄漏、role-IN 有界、GC finalize | edit 手工复原，git diff 干净、grep MUTATION=0，9/9 复绿 |

