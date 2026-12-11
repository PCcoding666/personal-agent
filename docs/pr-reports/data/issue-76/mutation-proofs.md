## 编排者亲手变异证明（2 项，双向）
| 要求 | 故意改错 | 失败测试与反例 | 复原 |
|---|---|---|---|
| exotic Cf 夹数字间必须命中（检测侧） | 移除 \p{Cf}（回退剥离面） | ✖ 3/18 败：逐码点三向量回归 + 2 正向 property；15 过（no-over-block 不受影响） | edit 手工复原，git diff 干净、grep MUTATION=0、18/18 复绿 |
| 不得过度拦截（no-over-block 侧） | 追加 \p{Pd}（过度剥离连字符） | ✖ no-over-block 回归败（U+0601 连字符订单号/普通文本误判）+ 负向 property 败——与实现者 mutation-B 表一致 | edit 手工复原，git diff 干净、18/18 复绿 |

