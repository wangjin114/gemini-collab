<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
  <img alt="Gemini Collab Edge Pro Banner" src="./assets/banner-dark.svg" width="100%" />
</picture>

<br />

[![Release](https://img.shields.io/badge/release-v3.1.0-0284C7?style=flat-square)](https://github.com/wangjin114/gemini-collab/releases)
[![License](https://img.shields.io/badge/license-MIT-059669?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20Edge-0891B2?style=flat-square)](#quick-start)
[![MCP](https://img.shields.io/badge/MCP-11%20Tools-0EA5E9?style=flat-square)](#mcp-tools-reference)
[![Node](https://img.shields.io/badge/node-%3E%3D20-10B981?style=flat-square)](#quick-start)

<p>
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <strong>Turn Antigravity and Gemini Web into a real dual-agent engineering team.</strong><br />
  Sign in once in an isolated Microsoft Edge profile, then offload drafting, multimodal UI inspection, and independent code/diff reviews to your separate Gemini Web quota—without blocking local coding.
</p>

<p>
  <a href="#why-gemini-collab">Why It Matters</a> ·
  <a href="#core-capabilities">Capabilities</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#mcp-tools-reference">MCP Tools</a> ·
  <a href="#security--boundaries">Security</a> ·
  <a href="./CHANGELOG.md">Changelog</a>
</p>

</div>

---

## Why Gemini Collab?

| Dimension | Manual Copy-Paste | Pay-As-You-Go API Key | Gemini Collab (Edge Pro) |
| :--- | :--- | :--- | :--- |
| **Quota Source** | Gemini Web subscription | Extra per-token API billing | Uses your existing Gemini Web quota separately from Antigravity |
| **Windows Login Persistence** | Manual tab switching | Static API key | Native Edge session persistence in an isolated profile (no cookie scraping) |
| **Parallelism & Context** | Blocks workflow, manual copy | Fast, manual prompt assembly | Up to 3 async Edge tabs + auto `git_diff` / `context_files` packing & redaction |
| **Multimodal Attachments** | Manual drag-and-drop | Requires base64 / upload code | Direct local PNG/PDF/CSV/code upload via `attachments` |

---

## Core Capabilities

- **Persistent Native Edge Login**: Runs a dedicated `--user-data-dir` profile on loopback-only CDP (`127.0.0.1:9333`). Sign in once in a normal visible Edge window; Edge naturally maintains and rotates cookies without touching your daily browser.
- **Race-Free 3-Tab Async Pool**: Dispatch background tasks via `gemini_web_task_start` while Antigravity keeps editing and running tests locally. Serialized lock allocation prevents tab collisions, and excess idle tabs auto-reclaim after 10 minutes.
- **Auto `git_diff` & `context_files` Packing + Secret Redaction**: Pass `git_diff: { cwd, mode }` or `context_files: ["file.ts:1-120"]` so the MCP server reads files locally (zero Antigravity output-token burn), blocks symlinks to sensitive files, `.ssh`/`.aws`/`.kube`/`edge-gemini-profile`, and binary files, and masks API keys, JWTs, DB URIs, and PEM private keys before anything reaches the browser.
- **Native Multimodal File & Screenshot Uploads**: Pass local images, mockups, PDFs, or CSVs via `attachments` to unlock Gemini Web's vision and large-file analysis directly.
- **Neon High-Thinking Defaults + Stall Auto-Fallback**: Defaults to `neon` with `high` thinking on new chats, inherits the bound model when resuming a `session_key`, and optionally falls back to `auto` or `helium` if thinking stalls with zero output.
- **One-Call Diagnostics (`gemini_web_doctor`)**: Verifies Node >= 20, Edge binary, CDP `Edg/` ownership, login readiness, and runs a live DOM selector canary.
- **7 Built-In Collaboration Presets**: `draft_code`, `draft_tests`, `draft_docs`, `review_diff`, `arch_critique`, `bug_diagnosis`, `multimodal_ui`.

---

## Architecture

```mermaid
flowchart TB
    subgraph LOCAL["Local Control Plane (Antigravity + MCP)"]
        direction LR
        AGY["Antigravity<br/>Sole Local Writer · Shell · Tests · Git"]
        MCP["gemini-collab_edge MCP<br/>11 Tools · Singleton CDP"]
        PACK["context-packer.mjs<br/>git_diff · Line Slicing · Secret Redactor"]
        STORE["session-store.mjs<br/>session_key Map · Async Task Queue"]
        AGY <--> MCP
        MCP --> PACK
        MCP --> STORE
    end

    subgraph EDGE["Isolated Edge Runtime (127.0.0.1:9333)"]
        direction LR
        POOL["Race-Free 3-Tab Pool<br/>Idle Tab Auto-GC"]
        WEB["gemini.google.com<br/>Neon High · Vision Upload · 2026 Markdown Extractor"]
        POOL <--> WEB
    end

    MCP <-->|Loopback CDP| POOL
```

---

## Quick Start

### Prerequisites

- Windows 10 / 11
- Node.js 20+
- Microsoft Edge (pre-installed on Windows)

### 1. Install or Upgrade (Non-Destructive)

```powershell
git clone https://github.com/wangjin114/gemini-collab.git
cd gemini-collab
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

`install.ps1` verifies Node >= 20, deploys the plugin to `%USERPROFILE%\.gemini\config\plugins\gemini-collab`, writes a UTF-8 (no BOM) `mcp_config.json`, preserves any custom `env` overrides on upgrade, and installs runtime dependencies without downloading extra browser binaries.

### 2. Sign In Once

1. Restart Antigravity (or toggle **Gemini Collab** off and on in Plugins) to load `gemini-collab_edge`.
2. Launch the isolated Edge window and sign in to `https://gemini.google.com/app` once:

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\gemini-collab\scripts\launch-gemini-edge.ps1"
```

### 3. 30-Second First Verification

In any Antigravity chat, paste this prompt:

```text
Run gemini_web_doctor to verify my Gemini Collab Edge connection, login state, and live DOM selectors.
```

To uninstall cleanly (keeping your Edge login profile by default):

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

---

## Dual-Agent Division of Labor

Bundled rules ([`rules/AGENTS.md`](./rules/AGENTS.md)) and runbook ([`skills/gemini-collab/SKILL.md`](./skills/gemini-collab/SKILL.md)) establish a clear, practical split:

| Agent | Responsibilities |
| :--- | :--- |
| **Gemini Web** (Separate Web Quota) | Draft new modules & unit tests from `context_files`, write specs & READMEs, inspect attached UI screenshots (`multimodal_ui`), review `git_diff` before delivery, run parallel background side-tasks |
| **Antigravity** (Sole Local Executor) | Break down requirements, handle quick 1–2 file edits directly, select redacted context, review and write all local code/docs to disk, run builds & tests, manage Git, and perform final verification |

---

## MCP Tools Reference

Registered server name: `gemini-collab_edge`

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| `gemini_web_doctor` | Full environment self-check & live DOM selector canary | None |
| `gemini_web_status` | Edge CDP status, login state, active model, tabs, tasks, optional PNG capture | `screenshot_path` |
| `gemini_web_launch` | Launch or reuse the isolated Edge window | `url` |
| `gemini_web_ask` | Synchronous turn (Neon High default; inherits bound `session_key` model) | `prompt`, `preset`, `context_files`, `git_diff`, `attachments`, `session_key`, `model`, `thinking_level`, `fallback_model` |
| `gemini_web_task_start` | Async background task using the 3-tab pool | Same as above + `dedicated_tab`, `wait_seconds` |
| `gemini_web_task_status` | Poll `task_id` (long-poll up to 25s) or list recent tasks | `task_id`, `wait_seconds` |
| `gemini_web_task_cancel` | Cancel a running task and click Stop in its Edge tab | `task_id` |
| `gemini_web_list_chats` | Search recent sidebar chats + bound `session_key` registry | `keyword`, `limit` |
| `gemini_web_read_chat` | Read last N turns by `conversation_url` or `session_key` as Markdown | `conversation_url`, `session_key`, `max_turns` |
| `gemini_web_read_last` | Read the latest reply on the active tab | None |
| `gemini_web_new_chat` | Open a clean new chat and optionally clear a `session_key` | `session_key` |

### Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GEMINI_EDGE_PORT` | `9333` | Loopback CDP port (strictly bound to `127.0.0.1`) |
| `GEMINI_EDGE_PROFILE` | `%USERPROFILE%\.gemini\edge-gemini-profile` | Isolated Edge user-data directory |
| `GEMINI_DEFAULT_MODEL` | `neon` | Default model (`neon` / `auto` / `helium`) |
| `GEMINI_DEFAULT_THINKING` | `high` | Default Neon thinking level (`high` / `medium` / `low`) |
| `GEMINI_MAX_TABS` | `3` | Maximum concurrent Gemini tabs (1–4) |

---

## Security & Boundaries

- **Loopback Only & Edge Verified**: CDP binds strictly to `127.0.0.1` and verifies `/json/version` reports Microsoft Edge (`Edg/`) before attaching.
- **Zero Cookie Scraping**: Never reads or decrypts your daily browser profile.
- **Human-in-the-Loop Auth**: Immediately pauses with `LOGIN_REQUIRED` or `VERIFICATION_REQUIRED` when Google prompts for login or verification—never attempts to bypass checks.
- **Defense-in-Depth Redaction**: Resolves symlinks via `realpathSync`, blocks `.env`, `cookie.txt`, `oauth_creds.json`, `*.pem`, `*.key`, `.ssh`, `.aws`, `.kube`, `edge-gemini-profile`, skips binary files, and redacts API keys, JWTs, Bearer tokens, DB URIs, and private key blocks.

---

## License

Released under the [MIT License](./LICENSE).
