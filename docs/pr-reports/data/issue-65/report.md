# Issue #65 — dead-code cleanup & consolidation evidence

Branch `codex/issue-65`, based on `origin/main` (175505a). All work done in the issue-65 worktree;
the main tree and other worktrees were not touched. Behavior is unchanged (pure refactor/deletion).

## 1. Deleted dead exports (Task 1)

Re-verified with a repo-wide grep **before** deleting (covers dynamic/string references, since the
pattern is a plain substring match over all text files):

```
grep -rn --exclude-dir=node_modules --exclude-dir=data --exclude-dir=.git \
  --exclude-dir=.claude --exclude-dir=.worktrees \
  -E 'hasLocalChromeBinary|slugToPath|hasArtifacts|listSmokeCasesDefault' .
```

Before deletion the only hits were the four definitions themselves:

```
src/bench/classify.ts:110:export function hasArtifacts(dir: string | null): dir is string {
src/context/connector.ts:200:export function slugToPath(slug: string): string | undefined {
src/verify/smoke.ts:146:export function listSmokeCasesDefault(): string[] {
src/verify/smoke.ts:150:export function hasLocalChromeBinary(): boolean {
```

After deletion the same grep returns **zero hits** (exit 1).

| Symbol | File | Removed |
| --- | --- | --- |
| `hasLocalChromeBinary` | `src/verify/smoke.ts` | 7-line function; `execFileSync` dropped from the import (`spawn` still used) |
| `listSmokeCasesDefault` | `src/verify/smoke.ts` | 3-line function; `DEFAULT_SMOKE_CASES` **kept** (still used by `inspectSmokePlan`) |
| `slugToPath` | `src/context/connector.ts` | 5 lines incl. doc comment |
| `hasArtifacts` | `src/bench/classify.ts` | 3-line function; `existsSync` dropped from the import |

## 2. Deleted orphaned assets (Task 2)

Re-verified zero inbound references by basename grep across the repo (excluding
`node_modules/data/.git/.claude/.worktrees`), patterns:
`workbench-2026-12-02|personal-agent-progress-2026-11-23|task-detail\.png|inbox-mobile\.png|preferences\.example`
and the individual jpg basenames (`01-expanded-light` … `08-mobile-sidebar`) plus `workbench-examples`.
Both greps returned **zero hits** (exit 1).

Deleted (12 files, all tracked, removed with `git rm`):

- `reports/workbench-2026-12-02/` — 8 jpgs (01-expanded-light, 02-collapsed-light, 03-phone-panel-docked,
  04-task-detail-docked, 05-new-chat-dark, 06-new-chat-dark-collapsed, 07-mobile, 08-mobile-sidebar)
- `reports/personal-agent-progress-2026-11-23.html` (649 lines)
- `docs/workbench-examples/task-detail.png`, `docs/workbench-examples/inbox-mobile.png` (directory now empty, gone)
- `config/preferences.example.md` — confirmed **byte-identical** to `DEFAULT_PREFERENCES_TEMPLATE` in
  `src/core/preferences.ts` via a Node string comparison of the template literal vs the file (`verbatim equal: true`).

Kept as instructed: `docs/HANDOFF.md`, all dated docs, everything under `docs/pr-reports`
(AGENTS.md-mandated, guard-scanned), and the other `reports/` directories.

## 3. LOC delta

`git diff --stat` (code + asset deletions, before this evidence folder): **20 files changed,
82 insertions(+), 732 deletions(-)** — full table in `diff-stat.txt` (binary assets count as Bin).

Tracked `*.ts *.js *.py` line count (`git ls-files … | xargs wc -l`): **40712 → 40716 (+4 net)**.
The new neutral reader module adds 41 lines; deletions/consolidation remove 37.

| File | before | after |
| --- | --- | --- |
| src/verify/smoke.ts | 156 | 145 |
| src/context/connector.ts | 231 | 226 |
| src/bench/classify.ts | 112 | 102 |
| src/mobile/phone-health.ts | 342 | 330 |
| src/mobile/runtime.ts | 474 | 471 |
| src/web/lab.ts | 545 | 549 |
| src/web/tasks.ts | 634 | 634 |
| src/mobile/artifacts.ts (new) | 0 | 41 |

## 4. Consolidation notes (Tasks 3 & 4)

### 4a. probePhone / probePhoneSnapshot (`src/mobile/phone-health.ts`)

Merged into a single `probePhone` implementation with a `snapshot` option (TypeScript overloads:
`snapshot: true` → `PhoneHealthSnapshot`, otherwise `PhoneHealth`). `probePhoneSnapshot` remains as a
one-line wrapper delegating with `snapshot: true`, so both public call sites are unchanged:
`pa mobile health` (`healthCommand` in `src/main.ts`) and the serve loop
(`watchPhoneHealth({ probe: () => probePhoneSnapshot(config.mobile, { now: app.now }) })`).

Preserved exactly: portal_connection.py spawn (25 s timeout, same stdin payload), adb read with one
reconnect retry (15 s timeout), result shaping and key order (`checkedAt` first in snapshots),
`portalReason` fallback regex, `installedApps` only when non-empty. The only internal difference is
that the plain probe now also retains the raw adb stdout string (previously snapshot-only); it is
unused unless `snapshot: true`, so no observable change. −12 lines.

### 4b. Shared run-artifact reader (`src/mobile/artifacts.ts`, new)

Placement checked against `checkArchitectureImports` in `src/verify/guards.ts`: the module imports
only `node:fs`; `src/web/tasks.ts` may import it (the only tasks.ts prohibition is
`src/control/service.ts`); no core/router layering rules are affected. Guards pass (93 TS files).

Exports: `readArtifactText` (missing/unreadable → undefined), `safeJsonParse` (malformed → undefined),
`readArtifactJson` (read + parse, any failure → undefined), `safeJsonObject` (malformed/null → {}),
`parseJsonlRows(text, onInvalidLine?)` (skips empty lines silently; other unparseable lines are
skipped and optionally counted).

Per-site outcome:

| Site | Outcome |
| --- | --- |
| `src/bench/classify.ts` | Fully consolidated: local `readJson` removed → `readArtifactJson` (result.json ×2, guard-version.json); trajectory read → `readArtifactText ?? ''`; line loop → `parseJsonlRows`. `node:fs` import removed entirely. Semantics identical (undefined fallback, skip-bad-lines). |
| `src/mobile/runtime.ts` (`summarizeMobileTrace`) | trajectory read → `readArtifactText ?? ''`; request.json → `readArtifactJson` + unchanged `isRequestId` guard; line loop → `parseJsonlRows(source, () => invalidRows++)`. The strict per-row validation stays local; invalid-row counting is provably preserved (empty lines were excluded by `filter(Boolean)` before and are skipped silently now; non-empty parse failures counted via callback; body exceptions still caught). |
| `src/web/lab.ts` | `runTrace` → `readArtifactJson` with `?.` (null/missing/malformed all yielded undefined before via catch). `runs()`: request.json → `readArtifactJson` + `!req` guard (before: throw/null-deref → outer catch skipped the run; same outcome); trajectory → `readArtifactText` + undefined guard + `parseJsonlRows`. The old `.trim()` before split is equivalent: `JSON.parse` tolerates per-line surrounding whitespace and trim only removes whole-text leading/trailing whitespace, so the parsed row sequence is identical. |
| `src/web/tasks.ts` | Partially consolidated: local `parsed` replaced by shared `safeJsonObject` (identical `JSON.parse ?? {}` / catch-{} semantics, used for request.json/result.json/event bodies); trajectory line mechanics → `parseJsonlRows(source, () => invalid++)` with the validation body and its try/catch unchanged. |

**Left unmerged (deliberate):**

1. `src/web/lab.ts` `runs()` **result.json line** — three-state semantics: missing file → `null`
   (run still listed, status 'running'), malformed JSON → throw → the **whole run is skipped** until
   the next refresh. `readArtifactJson` collapses both cases to undefined and would change behavior
   for malformed result.json; the `existsSync`-gated strict parse is kept verbatim.
2. `src/web/tasks.ts` **file reads** (`this.file`/`safePath`) — security boundary (no symlinks,
   realpath pinning, size caps, throw-on-missing mapped to 404/notices). The neutral reader must not
   bypass these checks, so only the parse/JSONL mechanics are shared, not the reads.
3. The **validating row loops** in runtime.ts/tasks.ts keep their own whitelist/regex validation and
   notice text; only the split/parse mechanics are shared (via the `onInvalidLine` callback), because
   the invalid-row counts and notices are part of their observable output.

## 5. Verification (targeted only, per task constraints)

- `npm run typecheck` — pass (log: `typecheck-guards.log`)
- `npm run verify:guards` — architecture-imports / hygiene-and-secrets / feature-map all ✓ (93 TS files)
- Anchor tests **before** any change: 75/75 pass (same 7 files).
- Anchor tests **after**: `node --no-warnings --test test/phone-health.test.ts test/runtime-health.test.ts
  test/lab.test.ts test/task-traces.test.ts test/mobile-runtime.test.ts test/bench.test.ts
  test/lab-shell.test.ts` — **75 pass / 0 fail** (`targeted-tests.log`). No assertions weakened; test
  files untouched.
- Extra coverage for the other touched files: `test/connectors.test.ts test/verify-pipeline.test.ts
  test/lab-workspace.test.ts` — **18 pass / 0 fail** (`extra-tests.log`).
- Not run (per constraints): full `npm test`, Python tests, network installs, push/PR.

## 6. Risks

- Pure refactor/deletion; all anchor tests green before and after. Residual risk concentrates in
  JSONL edge cases (empty/whitespace-only lines, `null` rows, partial writes) — each was analyzed for
  equivalence (see §4b) and is exercised by the trace/lab/bench suites.
- The plain phone probe now retains raw adb stdout internally; no output/shape change.
- Deleted assets remain recoverable from git history (`origin/main` and earlier).
- `docs/pr-reports` pr-gate HTML report is a PR-time requirement (AGENTS.md); this issue-65 branch
  carries the data evidence folder as requested, the visual E2E HTML archive is left to the PR stage.
