# #74 实现者报告（DSH qwen4-max，worker_done msg_36a06065a281，编排者归档）

## Summary
- DID: Hardened all 4 bypass boundaries in src/verify/guards.ts (weixin nested-object via balanced braces; sigttin double-isTTY bound to the `interactive` assignment; fts5 conservative whitespace normalization; stripCode regex-literal awareness), added 4 permanent bypass/regression fixtures (#74a–#74d) plus positive/negative cases, and rewrote the guards.md "已知边界" notes. 2 local commits.
- FOUND: typecheck clean; verify:guards 6/6 on the real repo; targeted guards tests 8/8 (existing main-form bad fixtures still blocked, no false positives). Each bypass fixture FAILS against the pre-hardening guard and passes after hardening; reverting each hardening to its weak form makes the corresponding test fail (mutation-proof). Full-suite failures are ONLY the pre-existing browser/desk environment flakes (Chrome sandbox/Crashpad + spawn/ps), which pass when run serially in isolation — no NEW failures from this change.
- LEFT: Nothing for the worker; orchestrator handles E2E/HTML/independent review/PR.

## Commits
- 426a0d0 fix(verify): 静态护栏四处绕过加固 + 永久回归夹具 (#74) — src/verify/guards.ts, test/property/guards.test.ts
- 0608279 docs(verify): 护栏已知边界更新为 #74 加固后状态与剩余固有局限 (#74) — docs/pr-reports/data/issue-63/guards.md
Only these 3 files changed; working tree clean; no leftover deliberate breakage.

## Commands run + results
- npm run typecheck → clean (before and after).
- npm run verify:guards → 6/6 green on real repo.
- node --no-warnings --test test/property/guards.test.ts → pre-hardening: 4 pass / 4 new FAIL (the misses); post-hardening: 8/8.
- test/verify-pipeline.test.ts (uses runAllGuards) → 5/5.
- CI=true npm test (parallel): baseline 370 tests / 366 pass / 3 fail / 1 skip; final 374 / 361 pass / 12 fail / 1 skip. ALL failures are computer-browser (10) + computer-desk (2) environment tests; every guards/property/verify test passes.
- Serial isolation: computer-browser 10/10 then 9/10 (only the same known-flaky tab test that failed in baseline), computer-desk 7/7. Confirms load flakes, not regressions.

## Mutation-proof table (each weak form restored manually via edit; NO git stash/reset/checkout; git diff verified clean)
| Requirement | Deliberately introduced error (weak form) | Test that FAILED |
|---|---|---|
| #74a weixin nested enabled:true | reverted call to weak /weixin\s*:\s*\{[^}]*\benabled\s*:\s*true/ | #74a 嵌套夹具 |
| #74b bind double-isTTY to interactive | reverted anchored regex to existence-only | #74b 未绑定夹具 |
| #74c fts5 whitespace normalization | reverted to exact content.includes(needle) | #74c 重格式误报夹具 |
| #74d stripCode regex awareness | disabled regex branch (if(false && …)) | #74d 引号正则吞代码夹具 |
| #74d division ≠ regex (negative) | over-eager regexAllowed → return true | #74d 除法夹具 |

## Uncertainties / remaining inherent limits (documented in guards.md)
- stripCode regex/division discrimination is a heuristic, not a full JS lexer; extreme ambiguities could theoretically misjudge. Template ${…} interpolation still stripped wholesale (pre-existing).
- weixin guard cannot resolve non-literal weixin values (variable/spread).
- sigttin guard is static text match; indirect alias/function assignment not recognized.
- fts5 still requires the semantic needles; reformatting that removes punctuation or rewrites probe logic is (correctly) blocked.
- Full-suite browser/desk tests are environment-flaky in this sandbox; failure count varies with load but they pass serially in isolation and do not import guards.

## 编排者核验补充
- 逐行 diff 审查通过；typecheck/guards 6/6/定向 8/8 复跑通过。
- 亲手复现 2 项变异（#74a 弱正则回退、#74d regexAllowed 恒 true），均对应夹具失败、手工复原复绿（见 mutation-proofs.md）。
- 编排者空闲串行全量（CI=true）：374/373 过/0 败/1 跳过（W-1），37.4s，exit 0——无环境抖动。
- E2E after-74：task_6b6f66d8，traceLinked=true，三页实拍齐全；与 before-85609a3（task_0f2a4225）对比渲染一致。