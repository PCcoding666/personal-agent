1 warning loading skill configs. Use /skills to see details.
# Independent review report — PR #77 / issue #74 static-guard hardening

## 1. Verdict

**GO** (merge-able). The four hardenings are real and correct on their intended axes: all four #74 regression fixtures fail against `origin/main`'s guards and pass at HEAD; `typecheck`, `verify:guards` 6/6, targeted guards 8/8, and verify-pipeline 5/5 all pass; the required mutation reproduces and restores cleanly. No critical or important defect was found. I found two small correctness **regressions introduced by this PR** (one new false negative, one new false positive) plus residual pre-existing tripwire limits — all minor, none blocking, all cheap to fix in a follow-up.

Working tree ended clean: `git hash-object src/verify/guards.ts` = `git rev-parse HEAD:src/verify/guards.ts` = `da0926db…`, `git diff` empty, only the pre-existing `?? node_modules` remains.

## 2. Findings (most severe first; all minor)

1. **NEW false negative introduced by #74d** — `src/verify/guards.ts:373-379` (`regexAllowed`). After a keyword-named *property* (`obj.return`, variable `of`), `prevWord` still reads as a keyword, so a division slash is parsed as a regex start and everything to the next `/` on the same line is swallowed. Probe: `const r = obj.return / 2; await setup({ weixin: { enabled: true } }); const q = z / 2;` → guard `ok=true`; `origin/main` **caught** it. Fix: never treat `/` as regex when `out` ends with `.` (or track "previous token was a property name"). Severity **minor** (contrived identifier, same-line only).

2. **NEW false positive introduced by #74b** — `src/verify/guards.ts:290`. The bound check requires the exact token sequence `interactive = Boolean(...)`; the idiomatic typed form `const interactive: boolean = Boolean(process.stdin.isTTY && process.stdout.isTTY);` is rejected, as are swapped operand order and a negated equivalent. `origin/main` accepted the typed form. Severity **minor** (safe refactor fails `verify:guards`).

3. **#74b "bound to assignment" is weaker than documented** — `src/verify/guards.ts:290-305`. The check runs on raw text and line-by-line: a **commented-out** or **string-literal** copy of the assignment satisfies it while the live `interactive` is single-isTTY; a block-shadowed `const interactive = Boolean(stdin.isTTY)` also escapes the line-wise ternary check. Probes C1/C2/C3 all `ok=true`. Severity **minor** (pre-existing weakness; contradicts the new claim; fix by running the check on comment/string-stripped code and resolving the nearest binding).

4. **False positive in #74d: regex after `)`** — `src/verify/guards.ts:374-379`. `if (x) /setup({ weixin: { enabled: true } })/.test(s);` is read as division, so the regex body leaks into "code" and is flagged as real WeChat binding. Pre-existing (old guard also flagged), not covered by fixtures. Severity **minor**.

5. **#74a still evadable for non-literal `enabled`** — `src/verify/guards.ts:438-455`. `weixin: { ['enabled']: true }`, `enabled: (true)`, `enabled: Boolean(true)`, aliased `const wx={enabled:true}; setup({weixin: wx})`, and spreading an object literals inside the body all pass. Template `${…}` interpolation is still stripped wholesale (B1). Partly documented in `guards.md` ("cannot resolve non-literal"), but the computed-key/parenthesized cases are one-line evasions the fixtures don't pin. Severity **minor**.

6. **#74c only tolerates whitespace, not standard shell reformatting** — `src/verify/guards.ts:319-334`. `shfmt`-style `if usable "$c"; then\n NODE="$c"\n break\n fi` (semantics identical, semicolons dropped) and compact `a<22` / `b<18` are still rejected. The docs call punctuation removal "correctly blocked"; I'd call a semicolon-less block a semantics-preserving false positive. Severity **minor** (fails closed, so safety impact none).

7. **#74c needles can be satisfied from shell comments/heredocs** — `src/verify/guards.ts:314-334`. A launcher whose real body is `exec node …` but that contains all needles inside `: <<'C' … C` passes (D3). Severity **minor** (pre-existing tripwire limit; requires deliberate text placement).

8. **`checkTestsWeixinIsolation` scan scope** — `src/verify/guards.ts:474-490`. Only `.ts` files are walked and only literal `setup(`/`createApp(` calls matched: `createApp?.(...)`, `createApp.apply(null, [{…}])`, and violations in `.mts`/`.tsx` test files evade (E1–E4). Severity **minor** (all test files in the repo are `.ts`; pre-existing).

No critical/important findings; nothing that should block this PR.

## 3. Commands run + key output

Repository: HEAD `8bdc470`, `origin/main` `85609a3`; Node v26.4.0 (brief said 26.3.0).

- `npm run typecheck` → `tsc --noEmit`, **exit 0, no diagnostics**.
- `npm run verify:guards` → **6/6**:
  `✓ [architecture-imports] … ✓ [hygiene-and-secrets] … ✓ [feature-map] … ✓ [sigttin-readline] … ✓ [fts5-launcher] … ✓ [tests-weixin-isolation] …`
- `CI=true node --no-warnings --test test/property/guards.test.ts` → **tests 8 / pass 8 / fail 0**.
- `CI=true node --no-warnings --test test/verify-pipeline.test.ts` → **tests 5 / pass 5 / fail 0**.
- `CI=true node --no-warnings --test test/property/*.test.ts` (extra) → **tests 31 / pass 30 / fail 0 / skipped 1**.
- Fixtures vs **pre-hardening** guards (copied `origin/main:src/verify/guards.ts` into /tmp, test imports rewritten):
  `tests 8 / pass 4 / fail 4`; the 4 failures were exactly #74a, #74b, #74c, #74d — fixtures are meaningful.
- `CI=true npm test` (full suite) → **hung, zero output after 10 min**, moved to background, stopped; the detached runner (`pid 39733`) was terminated. Consistent with the brief's known Chrome/CDP browser-test environment hang; guards/property/verify suites (which don't spawn Chrome) all pass in isolation, so this is not attributable to the PR. Docs' claim of a serial 374/373 pass run is plausible but not re-verified here.
- Mutation: see §4. Restore verified by `git diff` (empty) and blob hash equality with HEAD; targeted suite back to **8/8**.

## 4. Mutation reproduction

| Requirement | Introduced error (manual Edit) | Failing test | Result | Restore |
|---|---|---|---|---|
| #74a: nested-object `weixin enabled:true` must be caught | Replaced `if (weixinEnabledTrue(args))` with old `/weixin\s*:\s*\{[^}]*\benabled\s*:\s*true/.test(args)` | `checkTestsWeixinIsolation 拦截嵌套对象之后的 weixin enabled:true（配平括号递归扫描，#74a）` | **7 pass / 1 fail**; `runAllGuards` still passed (real repo has no violation), proving the fixture is what catches regressions | Manual Edit back; `git diff` empty; hash == HEAD; **8/8** |

## 5. Adversarial probes + supplementary test

### 5a. Probe table (fixtures built under `/tmp/qoder-74-probes/`; ran against HEAD and `origin/main`)

| # | Input shape | Expected | HEAD actual | `origin/main` | Verdict |
|---|---|---|---|---|---|
| A1 | strings/arrays in args before nested `weixin:{account:{…},enabled:true}` | catch | caught | missed | OK (fix works) |
| A2 | comments between `enabled:` and `true` | catch | caught | caught | OK |
| A3 | `weixin:{['enabled']:true}` | catch | **missed** | missed | pre-existing gap (F5) |
| A4 | `weixin:{enabled:(true)}` | catch | **missed** | missed | pre-existing gap (F5) |
| A5 | aliased `const wx={enabled:true}; setup({weixin:wx})` | catch | **missed** | missed | documented gap (F5) |
| A6 | `enabled:Boolean(true)` | catch | **missed** | missed | pre-existing gap (F5) |
| A7 | top-level `enabled:false`, child `account.enabled:true` | allow | allowed | **flagged** | OK (fix removes FP) |
| A8 | violation only inside regex literal | allow | allowed | **flagged** | OK (fix removes FP) |
| B1 | violation inside template `${…}` | catch | **missed** | missed | documented gap (F5) |
| B2 | regex right after `if (x)` → `/setup({weixin:{enabled:true}})/` | allow | **flagged** | flagged | pre-existing FP (F4) |
| B3 | `obj.return / 2; await setup({weixin:{enabled:true}}); z / 2;` | catch | **missed** | caught | **NEW FN (F1)** |
| B4 | escaped `/` in class `/[/'"]/` then real violation | catch | caught | missed | OK (fix works) |
| B5 | `v`-flag regex then real violation | catch | caught | caught | OK |
| B6 | postfix `x++ / 2` then real violation | catch | caught | caught | OK |
| B7 | `return /a/.test(...)` then real violation | catch | caught | caught | OK |
| C1 | commented-out double-isTTY + real single isTTY | catch | **missed** | missed | pre-existing (F3) |
| C2 | double-isTTY inside string literal + real single | catch | **missed** | missed | pre-existing (F3) |
| C3 | block-shadowed `interactive` | catch | **missed** | missed | pre-existing (F3) |
| C4 | alias variable used in ternary | allow | **flagged** | flagged | pre-existing FP (F3) |
| C5 | `const interactive: boolean = Boolean(…)` | allow | **flagged** | allowed | **NEW FP (F2)** |
| D0 | real-style launcher | allow | allowed | allowed | OK |
| D1 | shfmt-style semicolon-less if/break | allow | **flagged** | flagged | pre-existing FP (F6) |
| D2 | compact `a<22` / `b<18` | allow | **flagged** | flagged | pre-existing FP (F6) |
| D3 | all needles only in a shell heredoc comment | catch | **missed** | missed | pre-existing (F7) |
| E1 | `createApp?.({weixin:{enabled:true}})` | catch | missed | missed | scope gap (F8) |
| E2 | `createApp.apply(null,[{weixin:{enabled:true}}])` | catch | missed | missed | scope gap (F8) |
| E3 | violation in `test/p.test.mts` | catch | missed | missed | scope gap (F8) |
| E4 | violation in `test/p.test.tsx` | catch | missed | missed | scope gap (F8) |
| E5 | helpers pin satisfied only by a string literal | catch | missed | missed | pre-existing (helpers raw-text check) |

The supplementary file encodes these as 17 assertions: **3 LOCK (pass today), 9 GAP-C, 5 GAP-FP** → `tests 17 / pass 3 / fail 14`. The 3 LOCK cases pin behavior the repo fixtures don't cover (strings/arrays before nested objects; escaped-class-slash, `v`-flag, postfix-`++`, `return`-regex ordering).

### 5b. Supplementary test source (`/tmp/qoder-74-probes/guards-supplement.test.ts`, not committed)

```ts
// Supplementary probes for PR #77 static guards. Lives OUTSIDE the repo (not committed).
// Run: CI=true node --no-warnings --test /tmp/qoder-74-probes/guards-supplement.test.ts
//   [LOCK]  behavior correct today and worth pinning as extra regression fixtures
//   [GAP-C] bypass shapes the hardening does not catch (expected failure today)
//   [GAP-FP] legitimate shapes the hardening rejects (false positive; expected failure today)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkFts5Launcher,
  checkSigttinReadline,
  checkTestsWeixinIsolation,
} from '<repo>/src/verify/guards.ts';

const HELPERS = [
  "import { createApp } from '../src/app.ts';",
  'export async function setup(patch = {}) {',
  "  const config = { channel: 'console', weixin: { enabled: false, tokenSource: 'own' }, ...patch };",
  '  return createApp(config);',
  '}',
].join('\n');

function withRoot(sub: string, fn: (dir: string) => void, dirs: string[] = ['test']) {
  const dir = mkdtempSync(join(tmpdir(), `sup-${sub}-`));
  for (const d of dirs) mkdirSync(join(dir, d), { recursive: true });
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function weixinResult(src: string) {
  let result = { ok: true, details: [] as string[] };
  withRoot('wx', (dir) => {
    writeFileSync(join(dir, 'test', 'helpers.ts'), HELPERS);
    writeFileSync(join(dir, 'test', 'p.test.ts'), src);
    result = checkTestsWeixinIsolation(dir);
  });
  return result;
}
function sigttinCheck(main: string) {
  let result = { ok: true, details: [] as string[] };
  withRoot('sig', (dir) => {
    writeFileSync(join(dir, 'src', 'main.ts'), main);
    result = checkSigttinReadline(dir);
  });
  return result;
}
function fts5Check(src: string) {
  let result = { ok: true, details: [] as string[] };
  withRoot('fts', (dir) => {
    writeFileSync(join(dir, 'bin', 'pa'), src);
    result = checkFts5Launcher(dir);
  }, ['bin']);
  return result;
}

const BASE_HEAD = "import { createInterface } from 'node:readline';\n";

// ---------------- [LOCK]: correct today, pin it ----------------
test('[LOCK] unbalanced-args-safe: strings/arrays before nested weixin enabled:true are caught', () => {
  const r = weixinResult("import { setup } from './helpers.ts';\nconst tag = 'weixin: { enabled: true }';\nawait setup([1, ['x', { a: 2 }]], tag, { weixin: { account: { a: [1, 2] }, enabled: true } });\n");
  assert.equal(r.ok, false);
});

test('[LOCK] regex edge cases keep later violation visible: escaped class slash, v flag, postfix ++, return-regex', () => {
  for (const src of [
    "const re = /[/'\"]/;\nawait setup({ weixin: { enabled: true } });\n",
    'const re = /[a&&b]/v;\nawait setup({ weixin: { enabled: true } });\n',
    'let x = 1; const y = x++ / 2; await setup({ weixin: { enabled: true } }); const z = y / 2;\n',
    'function f() { return /a/.test("a"); }\nawait setup({ weixin: { enabled: true } });\n',
  ]) {
    assert.equal(weixinResult(src).ok, false, `should catch: ${src}`);
  }
});

test('[LOCK] no false positive: top-level enabled:false with nested enabled:true, and regex-only sample', () => {
  assert.equal(weixinResult("import { setup } from './helpers.ts';\nawait setup({ weixin: { account: { enabled: true }, enabled: false } });\n").ok, true);
  assert.equal(weixinResult('const re = /setup({ weixin: { enabled: true } })/;\nexport default re;\n').ok, true);
});

// ---------------- [GAP-C]: missed bypasses ----------------
test('[GAP-C] computed key weixin: { ["enabled"]: true } is not detected', () => {
  assert.equal(weixinResult("import { setup } from './helpers.ts';\nawait setup({ weixin: { ['enabled']: true } });\n").ok, false);
});

test('[GAP-C] parenthesized value weixin: { enabled: (true) } is not detected', () => {
  assert.equal(weixinResult("import { setup } from './helpers.ts';\nawait setup({ weixin: { enabled: (true) } });\n").ok, false);
});

test('[GAP-C] aliased config weixin: wx is not detected', () => {
  assert.equal(weixinResult("import { setup } from './helpers.ts';\nconst wx = { enabled: true };\nawait setup({ weixin: wx });\n").ok, false);
});

test('[GAP-C] binding inside template interpolation ${...} is swallowed as a string', () => {
  assert.equal(weixinResult('const f = `x ${await setup({ weixin: { enabled: true } })}`;\nexport default f;\n').ok, false);
});

test('[GAP-C] division misread as regex after keyword-named property (obj.return / 2) swallows same-line violation', () => {
  assert.equal(weixinResult('const r = obj.return / 2; await setup({ weixin: { enabled: true } }); const q = z / 2;\n').ok, false);
});

test('[GAP-C] sigttin bound regex satisfied by a commented-out assignment', () => {
  const r = sigttinCheck(BASE_HEAD +
    '// const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);\n' +
    'const interactive = Boolean(process.stdin.isTTY);\n' +
    'const rl = interactive ? createInterface({ input: process.stdin }) : null;\n');
  assert.equal(r.ok, false);
});

test('[GAP-C] sigttin bound regex satisfied by a string literal', () => {
  const r = sigttinCheck(BASE_HEAD +
    "const msg = 'interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)';\n" +
    'const interactive = Boolean(process.stdin.isTTY);\n' +
    'const rl = interactive ? createInterface({ input: process.stdin }) : null;\n');
  assert.equal(r.ok, false);
});

test('[GAP-C] sigttin block-shadowed interactive escapes the line-wise check', () => {
  const r = sigttinCheck(BASE_HEAD +
    'const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);\n' +
    '{\n  const interactive = Boolean(process.stdin.isTTY);\n' +
    '  const rl = interactive ? createInterface({ input: process.stdin }) : null;\n}\n');
  assert.equal(r.ok, false);
});

test('[GAP-C] fts5 needles present only inside a shell heredoc comment still pass', () => {
  assert.equal(fts5Check("#!/bin/sh\n: <<'C'\nusable() {} node:sqlite DatabaseSync fts5 a < 22 b < 18 if usable \"$c\"; then NODE=\"$c\"; break\nC\nexec node \"$DIR/src/main.ts\" \"$@\"\n").ok, false);
});

// ---------------- [GAP-FP]: legitimate shapes rejected ----------------
test('[GAP-FP] typed declaration const interactive: boolean = Boolean(...) is rejected', () => {
  const r = sigttinCheck(BASE_HEAD +
    'const interactive: boolean = Boolean(process.stdin.isTTY && process.stdout.isTTY);\n' +
    'const rl = interactive ? createInterface({ input: process.stdin }) : null;\n');
  assert.equal(r.ok, true, r.details.join('; '));
});

test('[GAP-FP] alias variable used in the ternary is rejected', () => {
  const r = sigttinCheck(BASE_HEAD +
    'const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);\n' +
    'const t = interactive;\nconst rl = t ? createInterface({ input: process.stdin }) : null;\n');
  assert.equal(r.ok, true, r.details.join('; '));
});

test('[GAP-FP] shfmt-style semicolon-less if/break block is rejected', () => {
  const launcher = [
    '#!/bin/sh', 'usable() {',
    '  [ -x "$1" ] || return 1',
    '  "$1" --no-warnings -e \'',
    '    const [a, b] = process.versions.node.split(".").map(Number);',
    '    if (a < 22 || (a === 22 && b < 18)) process.exit(1);',
    '    const { DatabaseSync } = require("node:sqlite");',
    '    new DatabaseSync(":memory:").exec("CREATE VIRTUAL TABLE t USING fts5(x)");',
    '  \' >/dev/null 2>&1',
    '}',
    'NODE=""',
    'for c in "${PA_NODE:-}" "$(command -v node 2>/dev/null || true)"; do',
    '  [ -n "$c" ] || continue',
    '  if usable "$c"; then',
    '    NODE="$c"',
    '    break',
    '  fi',
    'done',
    'exec "$NODE" --no-warnings "$DIR/src/main.ts" "$@"',
  ].join('\n');
  assert.equal(fts5Check(launcher).ok, true);
});

test('[GAP-FP] compact version comparison a<22 / b<18 is rejected', () => {
  const launcher = [
    '#!/bin/sh', 'usable() {',
    '  [ -x "$1" ] || return 1',
    '  "$1" --no-warnings -e \'const [a,b]=process.versions.node.split(".").map(Number);if(a<22||(a===22&&b<18))process.exit(1);const{DatabaseSync}=require("node:sqlite");new DatabaseSync(":memory:").exec("CREATE VIRTUAL TABLE t USING fts5(x)")\' >/dev/null 2>&1',
    '}',
    'NODE=""',
    'for c in "${PA_NODE:-}" "$(command -v node 2>/dev/null || true)"; do',
    '  [ -n "$c" ] || continue',
    '  if usable "$c"; then NODE="$c"; break; fi',
    'done',
    'exec "$NODE" --no-warnings "$DIR/src/main.ts" "$@"',
  ].join('\n');
  assert.equal(fts5Check(launcher).ok, true);
});

test('[GAP-FP] regex literal in if(...) statement position is misread as division', () => {
  assert.equal(weixinResult('if (globalThis.x) /setup({ weixin: { enabled: true } })/.test("s");\n').ok, true);
});
```

## 6. Uncertainties

- **Full suite not re-verified**: `CI=true npm test` produced zero output for 10 minutes and was stopped (leftover runner killed). This matches the brief's known Chrome/CDP hang, and all non-browser suites pass, but I cannot independently confirm the docs' 374/373 serial result.
- Node is **v26.4.0**, not the brief's v26.3.0; no behavior here is version-sensitive.
- Static review only: I did not execute `bin/pa` against a real alternate Node, nor inspect the E2E HTML contents (out of scope, skimmed existence only).
- Some GAP-C expectations encode "should catch" for shapes the maintainers may consciously accept as static-analysis limits (documented in `guards.md`); F1 and F2 are the two I'd prioritize because they are **regressions versus `origin/main`**, not accepted limits.
- Red lines respected: no commits/branches/push; only one deliberate mutation + manual Edit restore; all scratch in `/tmp/qoder-74-probes/`; no tests weakened or deleted.
qoder exit=0
