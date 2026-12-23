<div align="center">

[简体中文](README.md) · **English**

# Personal Agent

**A full-stack personal AI assistant built strictly for yourself — full-duplex realtime voice · unified read-only memory across 10 coding harnesses · background virtual-display Android control · cloud Linux desktop · WeChat & Web workbench**

**[🤖 One-Sentence Agent Setup](#one-sentence-setup)** · **[🚀 Quick Start](#quick-start)** · **[🎙️ Full-Duplex Voice Workbench](#live-workbench)** · **[🛡️ Safety & Approval Guardrails](#safety-and-privacy)**

[![CI](https://github.com/PCcoding666/personal-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/PCcoding666/personal-agent/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](#prerequisites-and-limits)
[![Python](https://img.shields.io/badge/Python-3.13-3776AB?style=for-the-badge&logo=python&logoColor=white)](#prerequisites-and-limits)
[![MCP](https://img.shields.io/badge/MCP-personal--context-0969da?style=for-the-badge)](#use-with-ai-agents)

[One-Sentence Setup](#one-sentence-setup) · [Core Capabilities](#core-capabilities) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Use with AI Agents (MCP)](#use-with-ai-agents) · [Mobile & Safety Guardrails](#safety-and-privacy) · [Benchmarks & Verification](#bench-and-verify) · [Command Reference](#command-reference) · [Prerequisites & Limits](#prerequisites-and-limits) · [FAQ](#faq)

</div>

---

<a id="one-sentence-setup"></a>

## 🤖 One-Sentence Setup via Coding Agent

Paste this prompt into Codex, Claude Code, or Antigravity to clone, verify, and boot the local workbench automatically:

```text
Clone and start https://github.com/PCcoding666/personal-agent for me: check Node.js 24+ and Python 3.13, run npm ci, copy .env.example to .env (remind me if DASHSCOPE_API_KEY is not set), run npm run verify to confirm all guards and unit tests pass, run ./bin/pa status to inspect discovered local agent harnesses, and launch ./bin/pa so http://127.0.0.1:8787/lab is ready. Report the URL and discovered harness count when done.
```

> [!IMPORTANT]
> **Personal-domain boundary:** Built strictly for personal use. Local coding-agent sessions are collected read-only and redacted before indexing; repository static guards (`npm run verify:guards`) strictly forbid corporate workplace integrations.
>
> **Safety guardrails built in by default:** Unlike unguarded raw remote-control tools, Personal Agent enforces a two-phase preview-and-approval protocol, zero-DB-leak private identity filtering with macOS Keychain proxying, per-guest permission isolation, and hard blocks on payments, deposits, and account deletion.

Prefer manual setup? Follow the four steps in [Quick Start](#quick-start).

---

<a id="core-capabilities"></a>

## ✨ Core Capabilities

<a id="live-workbench"></a>

### 1. Full-Duplex Realtime Voice Workbench (`/lab/live`) + Voice Input Polish (`/lab`)

- **Full-duplex realtime front-brain (`/lab/live`)**: Local-admin only, pure production PA pipeline (no mocks), supporting three realtime voice providers:
  - **OpenAI Live** (`gpt-live-1.2` / `gpt-live-1.2-quip`)
  - **Gemini Live** (`gemini-live-duplex-1` / `gemini-4-live`)
  - **Alibaba Cloud Bailian WebRTC** (`qwen3.8-omni-flash-realtime` / `qwen3.5-omni-flash-realtime` / `qwen3.5-omni-plus-realtime`, with automatic guardrails rejecting `sk-sp-` Token Plan keys)
- **Async tool delegation while talking**: A non-blocking tool bridge connects directly to `ControlService` (`recall_context`, `dispatch_task`, `get_task_status`, `cancel_task`, `resume_task`, `get_phone_screen`), streaming live task status and outbound events back to the voice session via SSE.
- **ChatGPT-style voice input with Typeless two-pass filler cleanup (`/lab`)**: Dictated prompts are cleaned of filler words, stutters, and mid-sentence self-corrections (e.g., *"check tomorrow, no wait, the day after tomorrow flights to Hangzhou"* → *"check flights to Hangzhou the day after tomorrow"*) without ever answering the prompt prematurely; falls back to deterministic rule-based cleanup offline or on timeout ([`src/web/lab-voice-polish.ts`](src/web/lab-voice-polish.ts)).

### 2. Unified Read-Only Memory Across 10 Local Coding Harnesses

Automatically discovers and indexes local session history across **10** AI agent harnesses into SQLite FTS5 so you can ask *"where did I discuss or fix X earlier?"*:

- `claude-code` · `codex` · `dsh` · `qoder` · `codebuddy` · `workbuddy-ai` · `cursor` · `hermes` · `opencode` · `openclaw`
- Static guards verify all external harness connectors are **strictly read-only** (zero writes to external harness storage), with automatic redaction before ingestion.
- Personal lifestyle preferences (`./bin/pa prefs`) are injected only into the owner's Router and strictly isolated from guest sessions and private credentials.

### 3. Background Virtual-Display Android Control + Cross-App Orchestration

- **Background virtual display**: Controls real Android apps on a `scrcpy` virtual display — **works while locked without taking over the main phone screen**. Automatically pauses and hands over to you on login walls, behavioral sliders, or payment screens.
- **Cross-app multi-step Orchestrator**: Chains mobile apps, cloud desktop, and public web lookups with runtime health probing (`runtime-health`) and installed-app awareness, preventing blind dispatch when the phone is offline or Portal times out.
- **Multi-surface delivery**: One `ControlService` powers the local Web workbench (`/lab`), full-duplex voice (`/lab/live`), task trace inspector (`/tasks`), CLI (`./bin/pa`), and **WeChat ClawBot** (`./bin/pa weixin login` QR binding with structured result cards).

<details>
<summary>View real-device result card examples (WeChat / Web Workbench)</summary>

<div align="center">
<img src="docs/superpowers/specs/nearby-card-examples/weixin.png" alt="WeChat result card example" width="320" loading="lazy" />
<img src="docs/superpowers/specs/nearby-card-examples/workbench.png" alt="Web workbench result card example" width="420" loading="lazy" />
<br />
<sub>Left: WeChat result card example · Right: Local workbench result card example</sub>
</div>

</details>

### 4. Cloud Linux Desktop (`src/computer/`)

Optionally deploy a remote Ubuntu Linux desktop ([`deploy/computer/`](deploy/computer/)) where the agent executes long-running browser (real Chrome via CDP) and terminal tasks even after your laptop lid closes. View live frames in `/computer` and smoothly **take over / hand back** (`takeover` / `handback`) for logins or CAPTCHAs, with hard network blocks against loopback, RFC1918, Tailscale CGNAT, and cloud metadata endpoints.

---

<a id="architecture"></a>

## ⚙️ Architecture & How It Works

```mermaid
flowchart LR
  subgraph ENTRY["1 · Multi-Surface Entry"]
    LAB["Web Workbench (/lab + Voice Polish)"]
    LIVE["Full-Duplex Voice (/lab/live)"]
    WX["WeChat ClawBot (QR Bound)"]
    CLI["CLI (./bin/pa)"]
    MCP["MCP Server (personal-context)"]
  end

  subgraph CORE["2 · Control, Memory & Privacy Core"]
    CTRL["ControlService · Approval Gate · req_12hex Tracing"]
    RTR["Router + Cross-App Orchestrator + Watchdog"]
    CTX["SQLite FTS5 Context Store (10 Harnesses · Read-Only + Redacted)"]
    PRIV["Private Filter (DICP ∪ Cf ∪ U+2800) + Keychain Broker"]
  end

  subgraph EXEC["3 · Multi-Device Execution"]
    MOB["Android Device (USB / Wireless Virtual Display / Portal + policy.py)"]
    CMP["Cloud Linux Desktop (Chrome CDP + Takeover/Handback)"]
    HRN["Local Harness Runner / Public Lookup"]
  end

  subgraph VER["4 · Evaluation & Verification Loop"]
    BENCH["pa bench (redmi-40 Real GUI · miu-23 API-Sim)"]
    GUARD["pa verify (guards · smoke · mutations · visual E2E)"]
  end

  LAB --> CTRL
  LIVE --> CTRL
  WX --> CTRL
  CLI --> CTRL
  MCP --> CTX

  CTRL --> PRIV
  CTRL --> RTR
  RTR <--> CTX
  RTR --> MOB
  RTR --> CMP
  RTR --> HRN

  MOB -.-> BENCH
  CTRL -.-> GUARD
```

| Core Capability | Implementation Mechanism | Value Delivered |
| :--- | :--- | :--- |
| **End-to-End Request Tracing** | Every request gets a `req_<12hex>` ID threaded through ingestion, Router, follow-ups, and mobile artifact folders; queryable read-only via `/tasks`, `/api/requests`, and `./bin/pa trace`. | Pinpoint any task failure down to exact UI snapshots, tool calls, and per-step timing in seconds. |
| **Code-Enforced Mobile Safety Policy** | [`scripts/mobile/policy.py`](scripts/mobile/policy.py) enforces protected controls, promo/login-wall classification, payment/deposit hard blocks, displacement rebinding, and cross-app whitelists; [`scripts/mobile/gui_verification.py`](scripts/mobile/gui_verification.py) & [`scripts/mobile/run.py`](scripts/mobile/run.py) handle behavioral slider and verification barrier handoffs. | Safety guarantees live in deterministic code rather than fragile prompts and hold steady across model swaps. |
| **Zero-DB-Leak Private Identity** | `looksLikePrivateIdentity` covers NFKC fullwidth normalization, space-split IDs, all 4,207 invisible format code points (`Default_Ignorable_Code_Point ∪ Cf ∪ {U+2800}`), and `parseIdentity(normalized)`; real-name form filling runs via native macOS prompts + Keychain broker. | IDs, passports, passwords, and OTPs are filtered before hitting `events` — never stored in SQLite or leaked into chat history. |
| **3-Tier Adaptive Phone Transport** | Automatically falls back across USB → wireless ADB virtual display → authenticated Portal main display, with strict device serial verification. | Unplugging USB or switching networks keeps tasks moving without ever touching the wrong device. |
| **Reproducible Dual-Runner Bench & Guards** | `pa bench` runs both real-device GUI (`redmi-40`, 40 cases) and API-sim (`miu-23`, 23 cases); `pa verify` enforces static architecture guards, approval mutation tests, and headless Chrome before/after visual E2E reports. | Every PR proves it did not weaken safety invariants or regress real-world pass rates. |

See [`docs/feature-map.json`](docs/feature-map.json) for the full feature-to-entry contract map.

---

<a id="quick-start"></a>

## 🚀 Quick Start

### 1. Prerequisites & Installation

Requires **Node.js 24+** (built-in TypeScript stripping and `node:sqlite` FTS5). For Android device control, also install **Python 3.13** and `adb`.

```bash
git clone https://github.com/PCcoding666/personal-agent.git
cd personal-agent
npm ci
```

If you plan to enable Android device control, create the Python 3.13 virtual environment at the default path (`mobile.python = data/mobile/venv/bin/python`):

```bash
python3.13 -m venv data/mobile/venv
data/mobile/venv/bin/pip install -r scripts/mobile/requirements.txt
```

### 2. Configure Environment Variables & Config

Secrets live **only in environment variables**, never in JSON config files:

```bash
cp .env.example .env
# Set DASHSCOPE_API_KEY in .env
# Optional for /lab/live full-duplex realtime voice:
#   - bailian-webrtc: standard DASHSCOPE_API_KEY (non sk-sp-) + DASHSCOPE_WORKSPACE_ID (or PA_REALTIME_API_KEY / PA_REALTIME_WORKSPACE_ID)
#   - openai-live / gemini-live: OPENAI_API_KEY / GEMINI_API_KEY
```

To customize ports, mobile transport, approval policies, or cloud desktop, copy the example config (defaults apply automatically if omitted; full schema in [`src/core/config.ts`](src/core/config.ts) and [`config/config.example.json`](config/config.example.json)):

```bash
cp config/config.example.json config/config.json
```

### 3. Start the Daemon & Local Workbench

```bash
./bin/pa          # Starts daemon: harness context collector + local web UI + Watchdog
```

Default local endpoints:
- **Web Workbench**: `http://127.0.0.1:8787/lab` (chat, voice-input polish, approval cards, personal preferences)
- **Full-Duplex Voice Workbench**: `http://127.0.0.1:8787/lab/live` (local admin only)
- **Tasks & Request Traces**: `http://127.0.0.1:8787/tasks`
- **Cloud Desktop Console**: `http://127.0.0.1:8787/computer`

Quick CLI sanity checks:

```bash
./bin/pa status                      # Show discovered local harnesses, sessions, and runners
./bin/pa ask "What was I working on?" # Ask running daemon (or run one-shot if stopped)
```

### 4. Optional: Bind WeChat ClawBot

```bash
./bin/pa weixin login                # Scan QR to bind WeChat ClawBot (credentials stored locally in data/weixin/)
./bin/pa weixin status               # Check binding status
```

---

<a id="use-with-ai-agents"></a>

## 🤖 Use with AI Agents (MCP Server)

Personal Agent ships a stdio JSON-RPC 2.0 MCP server at [`src/mcp/server.ts`](src/mcp/server.ts) (`serverInfo.name: personal-context`), letting Claude Code, Codex, Cursor, or any MCP client search your unified history across all 10 local coding harnesses:

```bash
# Register with Claude Code
claude mcp add personal-context -- node --no-warnings /path/to/personal-agent/src/mcp/server.ts

# Or run directly for local debugging
npm run mcp
```

| MCP Tool | Description | Access |
| :--- | :--- | :---: |
| `context_search` | FTS5 search across all collected local agent harness sessions (filterable by `harness` and `limit`) | Read-only |
| `context_recent_sessions` | List recent cross-harness sessions (filterable by `harness` and working directory prefix `cwd`) | Read-only |
| `context_session` | Render recent turns and unresolved errors of a specific or latest session as a resumable handoff bundle | Read-only |

---

<a id="safety-and-privacy"></a>

## 🛡️ Mobile Transport & Safety Guardrails

### Automatic 3-Tier Connection Switching for One Phone

Set `mobile.device` to your phone's Portal URL, configure `mobile.tokenFile`, and set `mobile.usbSerial` to the phone's USB serial. For background virtual-display execution, also set `mobile.virtualDisplay: true` and `mobile.adbSerial` to the same phone's wireless ADB address. Legacy configs that put only a USB serial in `mobile.device` stay pinned to USB.

At the start of each task, PA prefers the configured USB phone. When unplugged, it attempts wireless ADB, verifies the exact serial before spawning a virtual display, and falls back to authenticated Portal main-screen control (requiring an unlocked screen) if wireless ADB is unavailable. Any serial mismatch halts execution immediately. Write tasks that disconnect mid-flight are never auto-retried.

### Two-Phase Preview, Approval & Restricted-Write Protocol

| Action Class | Default Owner Behavior | Overrides & Guest Limits |
| :--- | :--- | :--- |
| **Read-only mobile preview** | Runs automatically without approval | Set `approval.previewAuto=false` to require manual approval; guests do not get auto-preview (approval card retained; writes & non-mobile tasks require owner approval) |
| **Owner-requested add-to-cart / checkout preview / free reservation** | Verifies preview first, then notifies and executes | Set `approval.writeAuto=false` to require manual approval; **hard-blocked for guests** |
| **Restaurant queue ticket (`takeTicket`)** | Requires manual approval | Guests may query wait times read-only, never take tickets |
| **Payment / deposit / ride booking / ticket scalping / account deletion / password entry** | **Always hard-blocked** and handed over to you | Cannot be bypassed via config |

### Privacy Defense & Guest Isolation

- **Pre-ingestion private filtering**: Incoming DMs and prompts pass through `looksLikePrivateIdentity` before touching SQLite, neutralizing NFKC fullwidth tricks, space-split numbers, and all 4,207 invisible format code points (`DICP ∪ Cf ∪ {U+2800}`) injected inside numbers or structured `name|doc_type|number` lines.
- **Scoped guest invite codes**: Issue one-time invite codes via `./bin/pa invite create` with per-guest expiration, allowed Android app whitelists, and context permissions. Revoking (`invite revoke`) disconnects the guest immediately and cancels any running tasks.

---

<a id="bench-and-verify"></a>

## 📊 Benchmarks & Repository Verification

### Dual-Runner Benchmark Suites (63 Structured Cases)

| Suite | Runner | Cases | Description |
| :--- | :--- | :---: | :--- |
| **`redmi-40`** ([`benchmarks/mobile/redmi-40/`](benchmarks/mobile/redmi-40/suite.json)) | `gui` (real Android device) | 40 | Single-app and cross-app real-device tasks across Bilibili, Weibo, Toutiao, Meituan, Dianping, JD, Taobao, Ctrip, Amap, QQ, Autohome, etc. |
| **`miu-23`** ([`benchmarks/life/miu-23/`](benchmarks/life/miu-23/README.md)) | `api-sim` (API simulation) | 23 | Integrates upstream `MiuLifeBench-Lite` (19 simulated Chinese lifestyle apps; 18 mapped in `suite.json`) with discretion/consent judging; reproducible without a phone. Defaults `--judge`/`--sim` to `gpt-6.2-sol`; pass explicit `--judge`/`--sim` or `PA_NO_JUDGE=1` when using DashScope only. |

```bash
# Run benchmarks, independently verify, and view reports
./bin/pa bench run --suite redmi-40 --cases OL-01,RM-02 --name demo-run
./bin/pa bench verify demo-run --json
./bin/pa bench report demo-run

# Generate self-contained offline review HTML (stdlib-only, zero network)
python3 scripts/bench-review-report.py     # outputs docs/bench-review.html
```

### Repository Verification Pipeline (`npm run verify`)

```bash
npm run verify
# Executes in sequence:
#   1. npm run typecheck         — strict TypeScript checking
#   2. npm run verify:guards     — 10 static guards (layer boundaries, zero leaks, read-only connectors, feature-map, suites, WeChat test isolation)
#   3. npm run verify:smoke      — 4-case smoke preflight (--dry-run, no phone/API charges)
#   4. npm run verify:mutations  — approval policy mutation tests (verifies dropping any authorized write fails fast)
#   5. npm test                  — full Node unit, integration, and zero-dependency property tests
```

See [Verification & Review Guide (`docs/verification.md`)](docs/verification.md) and [`AGENTS.md`](AGENTS.md) for offline 4-case verification, approval mutations, and headless Chrome before/after visual regression contracts.

---

<a id="command-reference"></a>

## 📖 Command Reference

Global optional flag: `--config <path>` (defaults to `config/config.json`, falling back to built-in defaults if absent).

### Daemon, Chat & Tracing

- **`./bin/pa`** / **`./bin/pa serve`** — Start the resident daemon, local harness collector, Watchdog, and Web UI (default `http://127.0.0.1:8787/lab`).
- **`./bin/pa ask "<prompt>"`** — Ask or dispatch a task to the running daemon (runs one-shot if stopped).
- **`./bin/pa status`** — Display discovered harnesses, indexed session counts, and available runners.
- **`./bin/pa approve <id>`** / **`./bin/pa reject <id>`** — Approve or reject a pending action.
- **`./bin/pa prefs [show|init|path|add <text>|set <text>]`** — View or edit personal lifestyle/tool preferences (blocks sensitive credentials).
- **`./bin/pa trace <ID> [--json]`** / **`./bin/pa trace --recent [N] [--json]`** — Query full-chain traces read-only by `requestId`, `taskId`, `traceId`, or mobile run directory.
- **`./bin/pa events list|track <taskId>|stop <taskId>`** — Inspect or toggle tracked follow-up registrations.

### WeChat & Guest Access

- **`./bin/pa weixin login|status|logout`** — Bind via QR, inspect status, or unbind WeChat ClawBot.
- **`./bin/pa invite create <label> [--days N] [--context] [--no-screen] [--apps 美团,淘宝]`** — Mint a one-time guest invite code.
- **`./bin/pa invite list`** / **`./bin/pa invite revoke <id>`** / **`./bin/pa invite apps <id> <apps>`** — List guests, immediately revoke access + cancel active tasks, or update per-guest app whitelists.

### Android Mobile

- **`./bin/pa mobile doctor`** / **`health`** / **`watch-portal`** — Diagnose device connection, inspect Portal/ADB/Accessibility/battery-optimization health, or monitor wireless Portal continuity.
- **`./bin/pa mobile run "<goal>" [--app "<appName>" | --current]`** — Execute a natural-language task on the phone under full safety & two-phase policies.
- **`./bin/pa mobile queue "<goal>" --restaurant "<name>" [--party-size 4]`** — Query restaurant wait queues read-only.
- **`./bin/pa mobile form [--app "<appName>"]`** — Fill the active phone form using the local private identity broker.

### Cloud Desktop

- **`./bin/pa computer status|run|show|open|takeover|handback|stop`** — Check cloud Linux desktop state, run browser/terminal tasks, open the live viewer, or take over / hand back input (`./bin/pa computer help` for all options).

### Benchmarks & Verification

- **`./bin/pa bench run|pending|grade|verify|report|import|list`** — Run real-device or simulated benchmarks, independently verify attempts, grade, and build comparison reports.
- **`./bin/pa verify guards|pr-gate|smoke|visual|html-check`** — Run static repository guards, PR report gates, 4-case smoke checks, or headless Chrome before/after visual regressions.

---

<a id="prerequisites-and-limits"></a>

## ⚠️ Prerequisites & Limits

- **Runtime versions**: Requires **Node.js 24+** (native TypeScript execution + `node:sqlite` FTS5) and **Python 3.13** (mobile execution scripts).
- **macOS native components**: Keychain private broker ([`scripts/private/`](scripts/private/)) and thumbnail resizing (`sips`) rely on macOS; Web, MCP, and API-sim benchmark pipelines run cleanly on Linux CI as well.
- **Android ROM security settings**: Xiaomi / Redmi / POCO devices require *USB debugging (Security settings)* in Developer Options. Banking, payment, and password screens render black under Android `FLAG_SECURE`; PA automatically pauses and hands control back to you.
- **Bailian WebRTC realtime voice credentials**: `/lab/live` `bailian-webrtc` requires both a standard DashScope API Key and `DASHSCOPE_WORKSPACE_ID` (or `PA_REALTIME_API_KEY` / `PA_REALTIME_WORKSPACE_ID`). `sk-sp-` Token Plan keys are rejected with an explicit diagnostic message.
- **Personal-domain boundary**: Strictly forbids corporate office integrations; enforced automatically by `verify:guards` locally and in CI.

---

<a id="faq"></a>

## ❓ FAQ

<details>
<summary><strong>How does Personal Agent compare to raw phone-control / streaming tools like SkyPhone?</strong></summary>

They are complementary: SkyPhone focuses on ultra-low-latency zero-transcode WebRTC video/audio direct control (with no built-in action blocking). Personal Agent is designed as a **unified personal control plane** — bringing together read-only memory across 10 coding harnesses, `/lab/live` full-duplex voice, WeChat ClawBot, cloud Linux desktop, and background virtual-display Android control behind one guarded `ControlService` with two-phase approvals, zero-DB-leak private identity protection, and reproducible benchmarks.

</details>

<details>
<summary><strong>Why does the agent pause automatically on sliders, CAPTCHAs, or payment screens?</strong></summary>

By design. `policy.py` blocks promo/login walls and payment/deposit controls, while `gui_verification.py` and `run.py` detect behavioral sliders and SMS verification barriers to hand over immediately — avoiding fruitless clicks that trigger account risk controls and keeping all financial/auth decisions strictly in your hands.

</details>

<details>
<summary><strong>Can Claude Code or Codex query what I discussed earlier in other coding agents?</strong></summary>

Yes. Start `./bin/pa` so the background read-only collector indexes your local harness logs into SQLite FTS5, then register `src/mcp/server.ts` per [Use with AI Agents (MCP)](#use-with-ai-agents). Any MCP client can then call `context_search`, `context_recent_sessions`, and `context_session`.

</details>

<details>
<summary><strong>Can I try Personal Agent locally without an Android phone or cloud server?</strong></summary>

Yes. Both `mobile.enabled` and `computer.enabled` default to `false`. With Node.js 24+ and `DASHSCOPE_API_KEY`, you can immediately run cross-harness memory indexing, the `/lab` workbench with voice polish, the MCP server, and `miu-23` (`MiuLifeBench-Lite`) simulation benchmarks (pass `--judge`/`--sim` or `PA_NO_JUDGE=1` when using DashScope only). Add `DASHSCOPE_WORKSPACE_ID` (or `OPENAI_API_KEY` / `GEMINI_API_KEY`) to unlock `/lab/live` full-duplex voice.

</details>

<details>
<summary><strong>Why does Bailian WebRTC realtime voice reject my API key?</strong></summary>

If your environment variable holds a Token Plan key with the `sk-sp-` prefix, Bailian's WebRTC realtime voice endpoint does not accept it and the backend blocks it early with a clear hint. Switch to a standard DashScope API Key (with `DASHSCOPE_WORKSPACE_ID`), or choose `openai-live` / `gemini-live` in `/lab/live`.

</details>

---

<a id="contributing"></a>

## 🤝 Development & Verification

Follow [`AGENTS.md`](AGENTS.md) before opening a PR and run the same checks enforced by [GitHub Actions CI](.github/workflows/ci.yml):

```bash
npm ci
npm run verify
data/mobile/venv/bin/python -m unittest discover -s scripts/mobile -p 'test_*.py'
```

PRs touching code or benchmarks must archive a self-contained headless Chrome before/after visual regression HTML report verified by `./bin/pa verify pr-gate`.
