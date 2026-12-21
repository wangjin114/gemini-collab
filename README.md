<div align="center">

<br />

<img src="./assets/logo.png" alt="Gemini Collab" width="84" height="84" />

<h1>Gemini Collab</h1>

<p>
  <strong>Antigravity × Gemini Web, bridged through an isolated Google Chrome or Microsoft Edge profile.</strong><br />
  Sign in once. Run up to three async Gemini Web tabs in parallel while Antigravity codes locally.
</p>

<p>
  <a href="https://github.com/wangjin114/gemini-collab/releases"><img src="https://img.shields.io/badge/v3.3.0-111827?style=flat-square&labelColor=090D16" alt="v3.3.0" /></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/Chrome%20·%20Edge-111827?style=flat-square&labelColor=090D16" alt="Chrome and Edge" /></a>
  <a href="#reference"><img src="https://img.shields.io/badge/11%20MCP%20Tools-111827?style=flat-square&labelColor=090D16" alt="11 MCP Tools" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/MIT%20License-111827?style=flat-square&labelColor=090D16" alt="MIT" /></a>
</p>

<p>
  <strong>English</strong> &nbsp;·&nbsp; <a href="./README.zh-CN.md">简体中文</a> &nbsp;·&nbsp; <a href="https://github.com/wangjin114/gemini-collab/releases">Releases</a> &nbsp;·&nbsp; <a href="./CHANGELOG.md">Changelog</a>
</p>

<br />

<img src="./assets/hero.png" alt="Gemini Collab Edge Pro" width="100%" />

</div>

<br />

## Designed for Dual-Agent Flow

<table>
  <tr>
    <td width="50%" valign="top">
      <br />
      <strong>Persistent Chrome &amp; Edge Login</strong><br /><br />
      Runs inside a dedicated <code>--user-data-dir</code> per browser on loopback CDP (<code>127.0.0.1:9333</code>). Sign in once in a real Google Chrome or Microsoft Edge window—the browser maintains its own session without touching your daily profile or scraping cookies.
      <br /><br />
    </td>
    <td width="50%" valign="top">
      <br />
      <strong>Race-Free 3-Tab Async Pool</strong><br /><br />
      Dispatch long Neon high-thinking tasks via <code>gemini_web_task_start</code> across up to 3 isolated tabs while Antigravity edits and tests locally. Excess idle tabs automatically reclaim after 10 minutes.
      <br /><br />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <br />
      <strong>Auto <code>git_diff</code> &amp; Secret Redaction</strong><br /><br />
      Pass <code>git_diff</code> or <code>context_files</code> line slices directly. The local MCP reads files without burning Antigravity output tokens, blocks symlinks, sensitive directories, and binaries, and redacts API keys, JWTs, DB URIs, and PEM keys.
      <br /><br />
    </td>
    <td width="50%" valign="top">
      <br />
      <strong>Native Vision &amp; Self-Healing</strong><br /><br />
      Upload local screenshots, mockups, PDFs, or CSVs directly via <code>attachments</code>. Defaults to Neon high thinking with session model inheritance, optional stall <code>fallback_model</code>, and one-call <code>gemini_web_doctor</code> diagnostics.
      <br /><br />
    </td>
  </tr>
</table>

<br />

## Quick Start

Requires **Windows 10/11**, **Node.js 20+**, and **Google Chrome** or **Microsoft Edge**.

**1. Install or upgrade** *(preserves existing custom `mcp_config.json` & `rules/AGENTS.local.md`; pass `-Browser chrome|edge` or `-CollabMode gemini-first|review-only|balanced` to customize)*

```powershell
git clone https://github.com/wangjin114/gemini-collab.git
cd gemini-collab
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

**2. Sign in once in the isolated Chrome or Edge window**

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\gemini-collab\scripts\launch-gemini-browser.ps1"
```

**3. Verify in Antigravity** *(restart Antigravity or toggle the plugin once first)*

```text
Run gemini_web_doctor to verify my Gemini Collab Chrome/Edge connection, login state, and live DOM selectors.
```

<br />

## Division of Labor (Customizable)

Bundled default rules ([`rules/AGENTS.md`](./rules/AGENTS.md)) and runbook ([`skills/gemini-collab/SKILL.md`](./skills/gemini-collab/SKILL.md)) keep responsibilities clean out of the box—and you can tailor the split to match your own quota and workflow:

| Role | Default Responsibilities |
| :--- | :--- |
| **Antigravity** | Requirement breakdown, quick 1–2 file edits, local file writes, builds, tests, Git operations, and final verification |
| **Gemini Web** | Module & unit-test drafts (`context_files`), specs & docs, **image generation & editing (`generate_image`)**, visual UI audits (`attachments`), independent `git_diff` & architecture reviews, and parallel side-tasks |

**Customize your own division of labor (preserved on upgrades):**

- **Switch presets in one command** (`balanced` default · `gemini-first` to route every task & image generation to Gemini Web until quota runs out · `review-only` for audits & visuals only):

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -CollabMode gemini-first
  ```

- **Write custom rules manually**: Copy a preset or write your own split into `~/.gemini/config/plugins/gemini-collab/rules/AGENTS.local.md` (template in [`templates/AGENTS.local.example.md`](./templates/AGENTS.local.example.md)). Upgrades default to `-CollabMode keep` and never overwrite it.
- **Global or project-scoped overrides**: Add rules directly to `~/.gemini/GEMINI.md` (all projects) or a project's `AGENTS.md` / `.agents/rules/` (single repo).

<br />

## Reference

<details>
<summary><strong>Architecture Overview</strong></summary>

<br />

```mermaid
flowchart TB
    subgraph LOCAL["Local Control Plane"]
        direction LR
        AGY["Antigravity<br/>Local Writer · Shell · Tests · Git"]
        MCP["gemini-collab_edge MCP<br/>11 Tools · Singleton CDP"]
        PACK["context-packer.mjs<br/>git_diff · Line Slicing · Secret Redactor"]
        STORE["session-store.mjs<br/>session_key Map · Async Queue"]
        AGY <--> MCP
        MCP --> PACK
        MCP --> STORE
    end

    subgraph EDGE["Isolated Chrome / Edge Runtime (127.0.0.1:9333)"]
        direction LR
        POOL["Race-Free 3-Tab Pool<br/>Idle Tab Auto-GC"]
        WEB["gemini.google.com<br/>Neon High · Vision Upload · Markdown Extractor"]
        POOL <--> WEB
    end

    MCP <-->|Loopback CDP| POOL
```

</details>

<details>
<summary><strong>All 11 MCP Tools (<code>gemini-collab_edge</code>)</strong></summary>

<br />

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| `gemini_web_doctor` | Environment self-check & live DOM selector canary | — |
| `gemini_web_status` | Edge CDP status, login state, active model, tabs, tasks, optional PNG capture | `screenshot_path` |
| `gemini_web_launch` | Launch or reuse an isolated Chrome or Edge window | `url`, `browser` (`auto`/`edge`/`chrome`) |
| `gemini_web_ask` | Synchronous turn (Neon High default; inherits bound `session_key` model) | `prompt`, `preset`, `context_files`, `git_diff`, `attachments`, `session_key`, `model`, `thinking_level`, `fallback_model` |
| `gemini_web_task_start` | Async background task in the 3-tab pool | Same as above + `dedicated_tab`, `wait_seconds` |
| `gemini_web_task_status` | Poll `task_id` (up to 25s) or list recent tasks | `task_id`, `wait_seconds` |
| `gemini_web_task_cancel` | Cancel a running task and click Stop in Edge | `task_id` |
| `gemini_web_list_chats` | Search sidebar history + bound `session_key` entries | `keyword`, `limit` |
| `gemini_web_read_chat` | Read last N turns by URL or `session_key` as Markdown | `conversation_url`, `session_key`, `max_turns` |
| `gemini_web_read_last` | Read the latest reply on the active tab | — |
| `gemini_web_new_chat` | Open a clean new chat and optionally reset `session_key` | `session_key` |

Built-in `preset` templates: `draft_code`, `draft_tests`, `draft_docs`, `review_diff`, `arch_critique`, `bug_diagnosis`, `multimodal_ui`, `generate_image`.

</details>

<details>
<summary><strong>Comparison &amp; Environment Variables</strong></summary>

<br />

| Dimension | Manual Copy-Paste | Pay-As-You-Go API Key | Gemini Collab |
| :--- | :--- | :--- | :--- |
| **Quota Source** | Gemini Web subscription | Extra per-token billing | Separate Gemini Web quota |
| **Windows Persistence** | Manual tab switching | Static API key | Native isolated Chrome / Edge session |
| **Context &amp; Parallelism** | Blocks workflow | Manual prompt assembly | 3 async tabs + auto `git_diff` redaction |
| **Multimodal Uploads** | Manual drag-and-drop | Custom upload code | Direct local `attachments` |

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GEMINI_BROWSER` | `auto` | Preferred browser (`auto` / `edge` / `chrome`) |
| `GEMINI_EDGE_PORT` | `9333` | Loopback CDP port (`127.0.0.1` only; also `GEMINI_BROWSER_PORT`) |
| `GEMINI_EDGE_PROFILE` | `~/.gemini/<brand>-gemini-profile` | Optional explicit profile path (auto-isolated per browser brand) |
| `GEMINI_DEFAULT_MODEL` | `neon` | Default model (`neon` / `auto` / `helium`) |
| `GEMINI_DEFAULT_THINKING` | `high` | Default Neon thinking (`high` / `medium` / `low`) |
| `GEMINI_MAX_TABS` | `3` | Concurrent tab cap (1–4) |

</details>

<details>
<summary><strong>Security Boundaries &amp; Uninstall</strong></summary>

<br />

- **Loopback Only &amp; Browser Verified**: Binds strictly to `127.0.0.1` and verifies `/json/version` belongs to Google Chrome or Microsoft Edge before connecting.
- **Human-in-the-Loop Auth**: Pauses immediately with `LOGIN_REQUIRED` or `VERIFICATION_REQUIRED` when Google asks for login or verification—never attempts to bypass checks.
- **Defense-in-Depth Redaction**: Resolves symlinks via `realpathSync`, blocks `.env`, `cookie.txt`, `oauth_creds.json`, `*.pem`, `*.key`, `.ssh`, `.aws`, `.kube`, `edge-gemini-profile`, `chrome-gemini-profile`, skips binaries, and masks API keys, JWTs, Bearer tokens, DB URIs, and PEM private keys.

Uninstall cleanly (preserves your Chrome/Edge login profile by default; pass `-RemoveProfile` to delete it too):

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

</details>

<br />

<div align="center">
  <sub>Released under the <a href="./LICENSE">MIT License</a> · Built for <a href="https://antigravity.google">Antigravity</a></sub>
</div>
