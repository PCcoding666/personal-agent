# #74 F1/F2 回归修复 — 编排者重新核验（Qoder 独立审查后）

Qoder（DeepSeek-Flash 异家族）审查 PR #77 给出 GO，发现 2 个相对 origin/main 的新回归（minor）。编排者独立复现确认后派回实现者（DSH qwen4-max）修复，提交 df3fb04（guards.ts +20/-5、guards.test.ts +32、guards.md +6/-2）。编排者重新核验如下。

## 修复内容
- **F1 新假阴性**（stripCode regexAllowed）：关键字作属性名（obj.return）后 prevWord 仍读作关键字，除号被当正则起始吞同行违规。修复：新增 afterDot + identIsProperty 状态，关键字规则改为 `if (prevWord && regexKeywords.has(prevWord) && !identIsProperty) return true;`——属性名后的 `/` 是除号。语句 `return /re/` 仍正确（identIsProperty=false）。
- **F2 新假阳性**（checkSigttinReadline 绑定）：原要求精确 `interactive = Boolean(...)`，拒带类型注解形式。修复：`\binteractive(?:\s*:[^=;\n]*)?\s*=\s*Boolean\(stdin.isTTY && stdout.isTTY\)` 容忍可选类型注解。真实 main.ts（无注解）仍匹配；单 isTTY/未使用双 isTTY 绕过仍被拦。
- F3–F8 先存静态分析极限在 guards.md 披露（非 #74 回归，本轮不修）。

## 编排者独立核验（verify 克隆 @ df3fb04+报告）
- typecheck exit 0；verify:guards 6/6；定向 guards **10/10**（原 8/8 + 2 新夹具 #74-F1/#74-F2）；verify-pipeline 5/5（实现者）。
- **F1/F2 探针复跑（编排者脚本，修复前后对照）**：
  - F1 `const r = obj.return / 2; await setup({ weixin: { enabled: true } }); const q = z / 2;` → 修复前 ok=true（漏报）→ **修复后 ok=false（捕获）** ✓
  - F2 `const interactive: boolean = Boolean(process.stdin.isTTY && process.stdout.isTTY);` + 三元 → 修复前 ok=false（误拒）→ **修复后 ok=true（接受）** ✓
- **亲手变异 ×2（回退修复→对应夹具败）**：
  | 要求 | 故意改错 | 失败夹具 | 复原 |
  |---|---|---|---|
  | F1 属性名除号 | 关键字规则去掉 `&& !identIsProperty` | ✖ #74-F1「obj.return 除号后同行违规必须被拦截」（9/1） | edit 手工复原，git diff 干净、grep MUTATION=0、10/10 复绿 |
  | F2 注解容忍 | interactiveBound 去掉 `(?:\s*:[^=;\n]*)?` | ✖ #74-F2「接受带类型注解的双 isTTY 绑定」（9/1） | edit 手工复原，git diff 干净、10/10 复绿 |
- 新夹具判别力：实现者证明两夹具对 pre-fix 代码均失败、修复后通过；编排者回退变异各自复现失败。

## 结论
F1/F2 两个新回归已修复并经编排者独立探针+变异双重确认；其余 F3–F8 为先存极限已披露。PR #77 审查意见处置完毕，可推进 ready-to-merge。