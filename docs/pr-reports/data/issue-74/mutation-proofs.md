# #74 变异证明（编排者亲手复现 2 项 + 实现者 5 项）

## 编排者亲手复现（verify 克隆，CI=true，edit 手工改错/复原，未用 git checkout/reset/stash）

| 要求 | 故意引入的错误 | 失败的测试 | 复原后 |
|---|---|---|---|
| #74a 嵌套 weixin enabled:true 必须拦截 | guards.ts:477 `weixinEnabledTrue(args)` 改回旧 `/weixin\s*:\s*\{[^}]*\benabled\s*:\s*true/.test(args)` | ✖ #74a「嵌套对象之后的 weixin enabled:true 必须被拦截」（7 过 1 败，其余不受影响） | git diff 干净，8/8 复绿 |
| #74d 除号不得被当正则（负例） | stripCode 的 `regexAllowed` 首行插 `return true;`（每个 / 都当正则开头） | ✖ #74d「除法之间的真实 weixin 违规必须被拦截」（7 过 1 败） | git diff 干净、grep MUTATION=0，8/8 复绿 |

## 实现者报告的实现者自证（5 项，均 edit 手工复原）

| 要求 | 弱化形态 | 失败测试 |
|---|---|---|
| #74a 嵌套拦截 | 回退 `[^}]*` 弱正则 | #74a 嵌套夹具 |
| #74b 双 isTTY 绑定 interactive | 回退存在性正则 | #74b 未绑定夹具 |
| #74c 空白归一化 | 回退精确 `content.includes(needle)` | #74c 重格式误报夹具 |
| #74d 正则感知 | 禁用正则分支（`if(false && …)`） | #74d 引号正则吞代码夹具 |
| #74d 除法负例 | `regexAllowed` 恒 true | #74d 除法夹具 |

主证明：4 个绕过夹具在加固前（origin/main 护栏）全部失败（漏报实证），加固后 8/8。