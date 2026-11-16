# Redmi mobile execution implementation plan

> For agentic workers: use superpowers:executing-plans; implement in this session and review the whole branch.

**Goal:** Connect Personal Agent to Mobilerun and verify the Meituan booking preview on the attached Redmi.

**Architecture:** TypeScript worker and CLI start an isolated Python Mobilerun process using a JSON request/result contract. Portal supplies UI state and actions; guarded tools enforce preview-only operation. Evidence is local and excluded from Git.

**Tech Stack:** Node TypeScript, Python 3.13, Mobilerun 0.7.4, Android Portal.

**Spec:** ../specs/2026-11-16-mobile-meituan-design.md

## Global constraints
- No booking submission, payment, calls, login automation, or alcohol-purchase test.
- No credentials in logs or tracked files; no unrelated app inspection.
- Explicit device selection, bounded runtime, cross-process exclusive device lock.
- USB and wireless results reported separately.

## Review focus
- Device disappearance or timeout must not cause automatic replay.
- Concurrent tasks must not operate the same phone.
- Missing or changed UI nodes must fail before clicking.
- Model completion without form evidence must remain incomplete.
- Local HTTP tokens must not be exposed in results or command arguments.

## Tasks
- [x] Test router routing and worker outcomes, then implement mobile_task and CLI integration.
- [x] Test preview policy with recorded-style UI fixtures; implement guarded Mobilerun runner, evidence capture, and setup documentation.
- [x] Run full Node suite, typecheck, Python tests; verify real Redmi/Meituan flow and record artifacts.
- [x] Review changes and address important findings; document remaining wireless or user-action gates.

## Execution notes
- Baseline: npm test 32/32; typecheck has three existing errors (builtin auto_approved union, phone approvalId narrowing).
- Ruling: retain current checkout on codex/mobile-mobilerun, leave existing .claude files untouched; user authorized autonomous development.
- User narrowed testing to Meituan preview only. Wireless support added; same Wi-Fi unavailable.
- Scope update: user subsequently requested parallel USB testing; explicitly accepted replacing beer with mineral water. Added taobao_water scenario; only one subtask operates phone at a time.
- Verification: Node tests 38/38 and typecheck pass after token-file redaction and scenario-routing tests were observed failing then passing. Original phone/builtin typecheck baseline errors fixed.
- Final review: fresh reviewer identified retry-after-uncertain-action, partial-form confirmations, search-field identity, false form evidence, and unrelated-app observation. USB subtask is fixing all five with regression tests before live execution. Stable lock and token-file redaction included.
- Setup: official Portal 0.7.28 SHA-256 verified, installed on Redmi Android 16; accessibility service enabled. Tailscale Android 1.104.7 official checksum verified and installed. Mac online, phone not yet enrolled; this is not wireless acceptance.
- Live checks: actual Portal tree validation passed. Initial Meituan run encountered CAPTCHA and stopped without gestures; user then completed verification. Initial Taobao run read home but had no guarded gestures and ended with model service 429 after 14 model steps; not a product-flow success. Added bounded event metadata to distinguish response parsing, waits, and action execution.
- Authorization update: user explicitly requested Meituan login using the phone's current number. One-time visible carrier login is authorized setup; SMS and human verification remain user-handled. The reusable preview Agent still has no general account-operation permission.
- Ruling: apply the user's current-number login authorization to the two requested app tests, including Taobao's search login gate; user was informed before the attempt. This permits visible carrier login only, not arbitrary account changes or identity challenges.
- Meituan actual acceptance: Agent navigated 美食 → 搜索 → 中文输入订座 → 四合粤菜（深圳湾店） → 订座. Reached visible date/time/party chips before 下一步，填写预订信息; no contact entry, reservation, or payment. Original detector returned incomplete because this page uses numeric chips; a new structural fixture and read-only verification now pass. Historical run result retained. Clean proof: data/mobile/runs/form-verification-2026-11-16/verified.png and result.json.
- Model compatibility fixed using native Chat Completions tool calls supported by the installed Mobilerun adapter pattern; Kimi's unsupported temperature parameter omitted. Existing model/provider unchanged. Native call and actual gesture success observed.
- Final verification: Node 38/38, Python 29/29, typecheck and diff checks pass. Reviewer findings addressed with regression tests; actual device evidence additionally exposed and fixed native-call adapter, search-toolbar identity, numeric booking chips, and synthesized-label issues.
- Taobao acceptance: native Agent searched矿泉水整箱 and opened百岁山570mL×24瓶; specification/price/shipping visible. Final run 8f25ec22 preview_ready; companyVisible=false because account has no delivery addresses. No cart/order/payment/address changes. Final automatic USB keyboard restoration is regression-tested; actual phone was restored and verified manually after live tests.
- Remaining acceptance: Tailscale app installed and login page handed to user, Mac has no Android peer yet. Cross-network wireless navigation/Chinese input and unplugged operation are not claimed as passed.
