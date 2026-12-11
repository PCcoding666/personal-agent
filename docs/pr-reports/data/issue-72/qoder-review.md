1 warning loading skill configs. Use /skills to see details.
# Independent Review — PR #72 (property clusters i–p)

## 1. Verdict

**GO.** Pure test/docs addition, no product code. All 25 new properties pass, typecheck is clean, the full serial suite is 395/394/0-fail/1-preexisting-skip, and I independently reproduced two mutations with counterexamples matching the archive **verbatim**. Findings are documentation/justification nits only; no product or test defect found.

Scope verified: `git diff 85609a3..9d0d271` = **9 files, +1145/−0** (8 × `test/property/*.test.ts` + clusters.md appendix); full `origin/main..HEAD` = 15 files, +1447/−0 (adds orchestrator evidence commit). No deletions, no product change.

## 2. Findings

| # | Severity | Location | Finding |
|---|---|---|---|
| F1 | Low | `docs/pr-reports/data/issue-63/clusters.md:244` | The `phone_call` deferral says “核心在 `src/control/service.ts`”. `eaa91c9` touches only `src/plugins/workers/phone.ts`, `builtin.ts`, `router.ts` and `test/phone.test.ts`; `service.ts` is untouched. The behavior is already exercised end-to-end by `test/phone.test.ts:76` (missing phone → question → answer merged → approval card), so coverage is not lost — but the stated reason is inaccurate and `applyAnswers`/`phoneCall` look property-testable without forbidden files. |
| F2 | Low | `clusters.md:238` vs `test/property/redaction-idempotency.test.ts:85` | The appendix lists **7222** among properties with a `TypeError` pre-guard; the code uses a `continue` skip instead (`if (!s.value \|\| !text.includes(s.value)) continue`). Green/violation detection is unaffected; only the “minimal counterexample always a valid secret” claim is overstated for 7222. |
| F3 | Info | `test/property/zstd-multiframe.test.ts:55` | 7242 only places garbage **after** complete frames. Inter-frame garbage and truncated skippable tails were untested; my supplementary probes for both pass (product holds the prefix contract), so this is an under-pin, not a defect. |
| F4 | Info | `docs/pr-reports/data/issue-72/worker-report.md:12` vs `clusters.md:257` | Evidence inconsistency: worker report says seed override “覆盖 8/8”; appendix says “3 文件：12 属性”. I reproduced the appendix version exactly (zstd + redaction + take-once = 12/12 at seed=777, iterations=15). |
| F5 | Info | `test/property/executor-fallback.test.ts:116` | 7234 varies only `runToken` across 20 iterations, so semantic coverage equals one iteration. Harmless (test is ~55 ms), just not adding diversity. |

No Medium/High findings. No new defects; nothing meets the “TODO+skip” bar.

## 3. Commands + outputs

```
$ npm run typecheck
> tsc --noEmit            → exit 0

$ CI=true node --no-warnings --test test/property/{take-once,redaction-idempotency,executor-fallback,zstd-multiframe,idle-dedup,search-fallback,router-invalid-output,weixin-quiet}.test.ts
ℹ tests 25  pass 25  fail 0  skipped 0

$ PA_PROP_SEED=777 PA_PROP_ITERATIONS=15 CI=true node --no-warnings --test \
    test/property/zstd-multiframe.test.ts test/property/redaction-idempotency.test.ts test/property/take-once.test.ts
ℹ tests 12  pass 12  fail 0   (each logs "prop ok: seed=777 iterations=15")

$ npm run verify:guards
✓ architecture-imports ✓ hygiene-and-secrets ✓ feature-map ✓ sigttin-readline ✓ fts5-launcher ✓ tests-weixin-isolation   (6/6)

$ env -u NODE_USE_ENV_PROXY -u ALL_PROXY -u HTTP_PROXY -u HTTPS_PROXY CI=true \
    node --no-warnings --test --test-concurrency=1 test/*.test.ts test/property/*.test.ts
ℹ tests 395  pass 394  fail 0  skipped 1  duration 135.6s  EXIT=0
 skipped: "等待提醒（严格每片段一条…）"—TODO(#63 finding W-1), pre-existing
 47 × "prop ok" (22 delivered + 25 new)

$ git diff --stat        → empty (0 lines)
```

Additional checks:
- All 17 cited fix SHAs exist and match the cluster descriptions (`765d101, 7b08597, c00a4b5, fd9055b, 56800a7, b4c7fbf, a9009c5, 24a0915, dbb8928, 4c55f4a, eaa91c9, 209749b, 56f1385, 016237d, 93b5b98, d16f7b7, 2a1e682`).
- Seeds are globally unique: new props use 7211–7281; delivered clusters use 24xx/45xx/50xx/53xx/60xx/70xx/80xx/90xx. Only pre-existing duplicate is 5001 (pass + W-1 skip pair).
- Imports in all 8 files are Node builtins + repo modules only — zero third-party deps; no `skip`/`only`.
- `findings.md` is unchanged in the diff, as claimed.

## 4. Mutation table (my reproductions)

| # | Manual mutation (restored by edit) | Run | Observed |
|---|---|---|---|
| 1 | `src/context/connector.ts` `zstdDecompressAll`: inserted `break;` after `pos = end;` (single-frame) | 4 zstd props | **4/4 fail**; 7241 minimized **`{lines:[774487181],cuts:[2133]}`** — byte-for-byte the documented counterexample. Other props: 7242 `{lines:[148146192],cuts:[299],garbage:[]}`, 7243 `{lines:[228188008],cuts:[1241],skipPayload:[]}`, 7244 `{lines:[821500107],cuts:[2365]}` |
| 2 | `src/context/redact.ts`: appended `[/token/gi,'[已脱敏]']` | redaction props | 7223 fails, minimized **`'token'`** — exactly the documented counterexample; 7221/7222/7224 still pass |

Restore + re-verify after both cycles: `git diff --stat` empty, 8-file run **25/25 pass**, zstd **4/4**, redaction **4/4**. This also confirms deterministic replay/shrink and the “TypeError pre-guard → AssertionError-only shrink” design works as documented (except the 7222 nit above).

## 5. Non-tautology, deferrals, supplementary

**Non-tautology (spot-check line-by-line):**
- **zstd-multiframe** — predicates rebuild expected bytes independently (`lineTexts`/`originalBuf`), frames are freshly compressed, and 7241 asserts both byte equality and per-line identity; 7244 asserts extension-vs-magic paths against hardcoded expectations (`isZstd('a.ZSTD') === true`). Mutation-proven; not tautological.
- **redaction-idempotency** — asserts `redact∘redact = redact`, per-family marker + value disappearance with per-generation-unique values, safe-text identity, and kv case/quote/Bearer variants. 7224 guards shrink with `TypeError`; 7222 uses a skip. Meaningful contracts, mutation-proven (7223 reproduced).
- **search-fallback** — independent `FALLS_BACK` outcome table (not read from product code), mocked `globalThis.fetch` restored in `finally`, asserts exact model sequence, per-case success text/URL tokens, dual-failure message with both reasons, and absence of the API key in message/detail/trace (the trace check is what catches 7262’s `errorDetail` leak). Strong.
- Remaining files assert exact keys/values (not shape-only): router aliases/subscribe/append, idle externalId `claude-code:sid:idle:<lastAt>`, DSH arg/env/idempotency, weixin stash order/count/context_token. Generators are diverse; iteration counts are justified (200 pure; 150/100 mocked; 80/60/40 DB/full-setup; 30/20 real spawn).

**Deferrals (7):** six are legitimate boundaries — forbidden `service.ts`, device/screenshot, network probing, Python mobilerun unresolvable locally, FTS5/recall scope, already-covered approval binding. Only F1 (`phone_call`) has an unsupported reason; the behavior is nonetheless covered by an existing anchor test, so there is no coverage hole.

**Supplementary** (`/tmp/qoder-72-probes/zstd-extra.test.ts`, not committed) — two stricter readings of the zstd contract, both **pass**:
```ts
// A: frame1 + garbage + frame2 → only first frame's bytes
prop('probe A: 帧间垃圾字节 → 只保留垃圾前的完整帧前缀', 9901, 200, genDoc, (doc) => {
  const { frames, chunks } = split(doc);
  if (frames.length < 2) return;
  const garbage = Buffer.from([0x00, ...doc.garbage]); // cannot start zstd/skippable magic
  const out = zstdDecompressAll(Buffer.concat([frames[0], garbage, ...frames.slice(1)]));
  assert.equal(Buffer.compare(out, chunks[0]), 0);
});
// B: data frames + truncated skippable header → truncated tail silently dropped
prop('probe B: 尾部截断的可跳过帧 → 静默丢弃', 9902, 200, …,
  ({ doc, variant, payloadLen, headCut }) => {
    const { frames, chunks } = split(doc);
    const head = Buffer.alloc(8);
    head.writeUInt32LE(0x184d2a50 | variant, 0); head.writeUInt32LE(payloadLen, 4);
    const out = zstdDecompressAll(Buffer.concat([...frames, head.subarray(0, headCut)]));
    assert.equal(Buffer.compare(out, Buffer.concat(chunks)), 0);
});
```
Output: `tests 2, pass 2, fail 0`. This closes F3 as “under-pinned but correct”.

## 6. Uncertainties

- I reproduced 2 of the 24 documented mutations independently; the other 22 remain backed only by the archive’s table (I checked it is internally coherent and the anchors exist).
- I did not re-run the E2E before/after flows; `pr-72-property-clusters-rest.html` is 968 KB and self-contained (inline base64 images, no external `src`/`href`), but it is orchestrator evidence, outside test-review scope.
- Environment was Node **v26.4.0**, not the repo-standard 24. Two local quirks surfaced: (a) with `NODE_USE_ENV_PROXY=1` + `ALL_PROXY=http://127.0.0.1:7890`, Node routes `fetch` to localhost through the proxy and 20/22 access tests fail with `SocketError`; unsetting the proxy vars makes them pass (22/22) and the full suite green. This is my machine’s env, not a PR issue. (b) The first suite attempts I launched overlapped and hung in browser/desk tests; the clean serial run above completed normally.
- F2 means 7222’s minimized counterexample is not strictly guaranteed to be a valid secret under a hypothetical failure; observed shrink quality (documented and typical) was still sensible.
qoder exit=0
