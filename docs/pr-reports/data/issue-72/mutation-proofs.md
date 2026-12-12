## 编排者亲手变异证明
| 要求 | 故意改错 | 失败测试与反例 | 复原 |
|---|---|---|---|
| zstd 多帧拼接逐字节还原（7241） | connector.ts zstdDecompressAll 首帧后插 break（单帧化） | ✖ 4/4 zstd props 全败；7241 收缩反例 **{lines:[774487181],cuts:[2133]} 与实现者表逐字一致**（确定性重放真实性信号） | edit 手工复原，git diff 干净、grep MUTATION=0、4/4 复绿 |

