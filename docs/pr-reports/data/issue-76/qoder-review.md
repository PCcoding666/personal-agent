1 warning loading skill configs. Use /skills to see details.
# Independent review — Issue #76: Cf-superset invisible strip

## 1. Verdict

**GO.**

The change is minimal and correct: adding `\p{Cf}` to the existing strip class closes exactly the 29 exotic residuals, preserves the explicit extras, introduces no over-blocking, and both mutation directions are caught by the added tests. I reproduced 29/29 → 0/29 independently, verified the set algebra in the runtime, and confirmed the documented parseIdentity gap is pre-existing and unchanged. Two non-blocking notes (one Low test-portability issue, one out-of-scope follow-up) are below.

## 2. Findings

| # | Severity | Location | Scenario |
|---|---|---|---|
| 1 | Info (positive) | `src/private/identity.ts:42` | Set algebra verified in-runtime: `Cf \ DICP = 32`; minus the already-explicit `U+FFF9–FFFB` leaves exactly 29, so `\p{Cf}` adds precisely the residuals and nothing else. All 170 Cf are NFKC-stable and 0 non-Cf code points NFKC-normalize into Cf, so normalize-before-strip is safe. U+2800 (So, not Cf) still needs and has its explicit entry. |
| 2 | Low (test portability) | `test/private-inbox.test.ts:467` | `assert.ok(exoticCfResidual.length>=29, ...)` is Unicode-version dependent. The 7 Egyptian controls U+13439–1343F arrived in Unicode 16; on a runtime with older ICU (e.g. Node 22.x/ICU 75 ≈ Unicode 15.1) the residual set is 22 and this assertion fails even though the fix is correct. CI pins Node 24 (Unicode 16), where it is 29, so CI is unaffected. Suggest lowering to `>=22` or asserting the dynamically enumerated set without a hard floor. |
| 3 | Low (out-of-scope, documented) | `src/private/identity.ts:12-13,46` | Confirmed pre-existing gap: for the parseIdentity-only form (`name + recognized document kind + non-18-digit number`, e.g. `张三 外国人永久居留身份证 G12345678`), an invisible char between kind and number breaks the separator and evades. Identical for U+200B (DICP, handled before #76) and for exotic Cf (U+0600, U+13430) both before and after. #76 neither introduced nor closed it; follow-up only. |
| 4 | Info | `src/private/identity.ts:42` | The `\ufff9-\ufffb` range is redundant now that `\p{Cf}` covers it. Harmless and explicitly documented as "kept single-listed to preserve the exception"; no action needed. |
| 5 | Info (test quality) | `test/private-inbox.test.ts:477-496` | The 216-item no-over-block set is meaningful and load-bearing: per-residual baits (5 topics + order + phone), 3 hyphenated-order tripwires, and 5 representative script anchors (Arabic-Indic, U+06DD, Kaithi, hieroglyph, Syriac) plus CJK/emoji/fullwidth/VS/combining. Mutation B proves it detects over-stripping (3/216 FPs). Script anchors are representative rather than all 29; my probe covered all 29 in detection, and all 29 are Cf controls with identical behavior, so coverage is adequate. |
| 6 | Info (positive) | `test/property/identity-cf.test.ts:45,56,67` | Property seeds are fixed (760001/2/3; 300/300/400 iters), but the deterministic per-codepoint test (all 29 × 3 vectors) plus the completeness property over all 170 Cf remove reliance on random coverage. No weakened/deleted tests; diff is purely additive in tests. |

## 3. Commands + outputs

**Scoped diff** — only the strip line/comments in `src/private/identity.ts` plus additive tests; no other source touched:
```
$ git diff --stat origin/main..HEAD
 src/private/identity.ts                            | 16 +-
 test/private-inbox.test.ts                         | 47 +++
 test/property/identity-cf.test.ts                  | 72 +++
 (+ docs/pr-reports/data/issue-76/*, docs/pr-reports/pr-76-cf-strip.html)
```

**Typecheck:**
```
$ npm run typecheck
> tsc --noEmit            # clean, exit 0
```

**Targeted tests (18/18):**
```
$ CI=true node --no-warnings --test test/private-inbox.test.ts test/property/identity-cf.test.ts
✔ exotic Cf（非 Default_Ignorable）夹在数字间必须被识别：裸号/带标签/护照号
✔ exotic Cf 家族不得过度拦截正常文本（诱饵 + 合法上下文锚点 + 连字符订单号）
✔ exotic Cf 夹在数字间必须被识别（裸号/带标签/护照号）      prop ok: seed=760001 iterations=300
✔ exotic Cf 夹在普通文本/连字符订单号里不得误判             prop ok: seed=760002 iterations=300
✔ 整个 Cf 剥离面（含 DICP 与显式例外）夹在数字间必须被识别  prop ok: seed=760003 iterations=400
ℹ tests 18  ℹ pass 18  ℹ fail 0
```

**Archived probe (`docs/pr-reports/data/issue-76/cf-probe.ts`), after = HEAD, before = `git show origin/main:src/private/identity.ts` copied to /tmp:**
```
after : total: 29 evaded(any-vector): 0
before: total: 29 evaded(any-vector): 29
```

**Runtime enumeration (this box):**
```
node v26.4.0  unicode 17.0  icu 78.3
Cf=170  DICP=4174  Cf\DICP=32  RESIDUAL(excl exceptions)=29
U+0600..U+0605 U+06DD U+070F U+0890 U+0891 U+08E2 U+110BD U+110CD U+13430..U+1343F
property violations among residuals: 0   (all NFKC-stable, non-whitespace, non L/M/N)
Cf not NFKC-stable: none;  non-Cf chars NFKC->Cf: 0
```
Cross-check on `node v23.10.0` (Unicode 16.0 / ICU 76.1): also 29. CI uses Node 24 (`.github/workflows/ci.yml:31`).

**Final tree state (manual restores, no git checkout/reset/stash):**
```
$ git diff --stat      # empty
$ git status --short
?? node_modules        # pre-existing untracked, not created by me
```

## 4. Mutation tables (both directions)

**Mutation A — remove `\p{Cf}` (revert strip surface):**
```
$ CI=true node --no-warnings --test test/private-inbox.test.ts test/property/identity-cf.test.ts
ℹ tests 18  ℹ pass 15  ℹ fail 3
```
| Failing test | Evidence |
|---|---|
| `exotic Cf（非 Default_Ignorable）夹在数字间必须被识别` | AssertionError: `U+0600 裸号数字间应识别` |
| `exotic Cf 夹在数字间必须被识别（裸号/带标签/护照号）` (prop 760001) | seed=760001, iteration 0; original `U+0601`, minimized to U+0031 |
| `整个 Cf 剥离面（含 DICP 与显式例外）夹在数字间必须被识别` (prop 760003) | seed=760003, iteration 0; `U+0891 裸号数字间应识别（剥离面完备）` |
| Negative/over-block tests | ✅ still pass (expected — removal only loses detection) |

Restore by manual edit → `git diff` empty → 18/18 green.

**Mutation B — add `\p{Pd}` (over-strip hyphens):**
```
ℹ tests 18  ℹ pass 16  ℹ fail 2
```
| Failing test | Evidence |
|---|---|
| `exotic Cf 家族不得过度拦截正常文本（诱饵 + 合法上下文锚点 + 连字符订单号）` | `AssertionError: exotic Cf 正常文本误判 3/216` (the 3 hyphenated-order anchors) |
| `exotic Cf 夹在普通文本/连字符订单号里不得误判` (prop 760002) | seed=760002, iteration 0; `U+0601 连字符订单号不得误判` → `订单 110101-19901921-001X 共4件` |
| Positive/completeness tests | ✅ still pass (expected) |

Restore by manual edit → `git diff` empty → 18/18 green (verified with the same command).

## 5. Probe table + supplementary source

Independent probe: `/tmp/qoder-76-probes/probe.ts` (imports HEAD identity and the pre-change copy).

| Probe | Before | After | Verdict |
|---|---|---|---|
| Full-plane `Cf \ (DICP ∪ {2800,FFF9-FFFB})` | — | 29, exact documented list | ✅ matches issue |
| Per-residual NFKC-stable / non-WS / non-LMN | — | 0 violations | ✅ |
| 3-vector every-char insertion (bare/labeled/passport) | 29/29 evaded | 0/29 evaded | ✅ closed |
| Single insertion between 2 digits (3 vectors) | 29/29 evaded | 0/29 evaded | ✅ closed |
| Cf between label and colon (`护照号<Cf>：E…`) | 29/29 evaded | 0/29 evaded | ✅ closed |
| Cf inside space-separated bare ID (`110101 1990<Cf>0212 001X`) | 29/29 evaded | 0/29 evaded | ✅ closed |
| Exceptions U+2800, U+FFF9/FFFA/FFFB | caught | caught | ✅ preserved |
| Over-block: 19 legit anchors (Arabic-Indic, U+06DD, Kaithi, hieroglyph incl. U+13440, Syriac, U+0890/91/08E2, hyphen orders, CJK/emoji, fullwidth, VS, combining, soft hyphen, <18-digit groups) | — | 0/19 false positives | ✅ no over-strip |
| True positives (bare/labeled/fullwidth/space-separated/parseIdentity-kind) | — | 6/6 | ✅ no regression |
| Documented gap: `张三 外国人永久居留身份证 <U+200B|U+0600|U+13430>G12345678` | false | false (`parseIdentity` undefined) | ✅ pre-existing, out of #76 scope |

Supplementary scratch tests (`/tmp/qoder-76-probes/supplementary.test.ts`, not committed) — **6/6 pass**:
```
✔ residual set is exactly the 29 documented code points
✔ Cf inserted between label characters is closed after strip
✔ Cf inserted between label and separator is closed after strip
✔ Cf inside whitespace-separated bare id is closed via compact branch
✔ no over-block: legit scripts using the newly stripped Cf are not flagged
✔ KNOWN GAP: parseIdentity-only form evades with invisible char between kind and number
ℹ tests 6  ℹ pass 6  ℹ fail 0
```
Source:
```ts
// Supplementary scratch tests for issue #76 (NOT committed; run against the repo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { looksLikePrivateIdentity, parseIdentity }
  from '<repo>/src/private/identity.ts'; // 审查时为本克隆绝对路径，归档脱敏为 <repo>

const hex = (cp: number) => 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
const residual: number[] = [];
for (let cp = 0; cp <= 0x10ffff; cp++) {
  const ch = String.fromCodePoint(cp);
  if (/\p{Cf}/u.test(ch) && !/\p{Default_Ignorable_Code_Point}/u.test(ch)
    && cp !== 0x2800 && !(cp >= 0xfff9 && cp <= 0xfffb)) residual.push(cp);
}
const between = (s: string, ch: string) => [...s].join(ch);
const ID = '11010119900212001X';
const PP = 'E12345678';

test('residual set is exactly the 29 documented code points', () => {
  assert.deepEqual(residual, [
    0x0600, 0x0601, 0x0602, 0x0603, 0x0604, 0x0605, 0x06dd, 0x070f, 0x0890, 0x0891, 0x08e2,
    0x110bd, 0x110cd,
    0x13430, 0x13431, 0x13432, 0x13433, 0x13434, 0x13435, 0x13436, 0x13437, 0x13438,
    0x13439, 0x1343a, 0x1343b, 0x1343c, 0x1343d, 0x1343e, 0x1343f,
  ]);
});

test('Cf inserted between label characters is closed after strip', () => {
  for (const cp of residual) {
    const ch = String.fromCodePoint(cp);
    assert.ok(looksLikePrivateIdentity('证件号' + ch + '码：' + ID), `${hex(cp)} 标签字符间`);
    assert.ok(looksLikePrivateIdentity('护照' + ch + '号：' + PP), `${hex(cp)} 护照标签字符间`);
  }
});

test('Cf inserted between label and separator is closed after strip', () => {
  for (const cp of residual) {
    const ch = String.fromCodePoint(cp);
    assert.ok(looksLikePrivateIdentity('护照号' + ch + '：' + PP), `${hex(cp)} 标签与冒号间`);
    assert.ok(looksLikePrivateIdentity('证件号码' + ch + '：' + ID), `${hex(cp)} 标签与冒号间`);
  }
});

test('Cf inside whitespace-separated bare id is closed via compact branch', () => {
  for (const cp of residual) {
    const ch = String.fromCodePoint(cp);
    assert.ok(looksLikePrivateIdentity('110101 1990' + ch + '0212 001X'), `${hex(cp)} 空格分组裸号`);
  }
});

test('no over-block: legit scripts using the newly stripped Cf are not flagged', () => {
  const cases = [
    '\u0600\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u0660',
    'مبلغ \u0600١٢٣٤٥٦٧٨٩٠ ريال',
    '\u06dd\u0661\u0662\u0663',
    '\u{110bd}\u{11066}\u{11067}\u{11068}',
    '\u{110cd}\u{11066}\u{11067}',
    '\u{13430}\u{13000}\u{13431}\u{13001}\u{13440}',
    '\u070f\u0710\u0712\u0713',
    '\u0890\u0891\u08e2\u0661\u0662',
    '订单 110101-19900212-001X 共3件',
    '快递单号 110101-1990-0212-001X',
    '订单 110101-19900212-0019 共1件',
    '🍜📱✅ 今天天气不错',
    '第１名，１００元',
    '\ufe0f🍜 价格 100 元',
  ];
  for (const text of cases) assert.equal(looksLikePrivateIdentity(text), false, `误判: ${JSON.stringify(text)}`);
});

// KNOWN GAP (pre-existing, out of scope of #76): detection relies solely on parseIdentity(text) over RAW
// text for the name+kind+number form; a Cf/DICP char between kind and number breaks its separator rule.
// Identical for U+200B and exotic Cf. If this starts failing, the follow-up fix landed — update the pin.
test('KNOWN GAP: parseIdentity-only form evades with invisible char between kind and number', () => {
  const base = '张三 外国人永久居留身份证 G12345678';
  assert.ok(looksLikePrivateIdentity(base), '无不可见字符时应命中');
  for (const ch of ['\u200b', '\u0600', '\u{13430}']) {
    const text = '张三 外国人永久居留身份证 ' + ch + 'G12345678';
    assert.equal(parseIdentity(text), undefined, `${hex(ch.codePointAt(0)!)} parseIdentity 原文不剥离`);
    assert.equal(looksLikePrivateIdentity(text), false, `${hex(ch.codePointAt(0)!)} 现有已知缺口（未闭合）`);
  }
});
```

## 6. Uncertainties

- **Unicode 15.1 exact Cf set not verifiable offline.** Finding 2's Node-22 example is conditional; I confirmed 29 on Unicode 16.0 (Node 23.10/ICU 76.1) and 17.0 (Node 26.4/ICU 78.3), and CI is Node 24. I could not obtain a Unicode 15.1 build locally (Python here reports 13.0; Perl 13.0).
- **Environment differs slightly from the brief:** Node v26.4.0 (reported v26.3.0), same Unicode 17.0 behavior.
- **Full `npm test` not run**, per the brief's scope and the documented parallel-load browser/desk flake; only the two required files were run (18/18). The change is confined to a pure function plus additive tests, so broader regression risk is minimal.
- **Property tests are seed-fixed**; coverage robustness rests on the deterministic 29-codepoint test and the all-Cf completeness property, which I independently validated.
- Probe/supplementary artifacts remain in `/tmp/qoder-76-probes/` (`probe.ts`, `supplementary.test.ts`, `identity-before.ts`, `cf-probe-before.ts`); nothing was committed, and the repo tree is unchanged (`git diff` empty; only pre-existing untracked `node_modules`).
qoder exit=0
