<div align="center">

<br />

<img src="./assets/logo.png" alt="Gemini Collab" width="84" height="84" />

<h1>Gemini Collab</h1>

<p>
  <strong>Antigravity × Gemini Web, bridged through an isolated Google Chrome or Microsoft Edge profile.</strong><br />
  Sign in once. Dispatch work in Gemini's fast <strong>Task Mode</strong> across three async tabs while Antigravity codes locally.
</p>

<p>
  <a href="https://github.com/wangjin114/gemini-collab/releases/tag/v4.3.1"><img src="https://img.shields.io/badge/v4.3.1-111827?style=flat-square&labelColor=090D16" alt="v4.3.1" /></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/Chrome%20·%20Edge-111827?style=flat-square&labelColor=090D16" alt="Chrome and Edge" /></a>
  <a href="#reference"><img src="https://img.shields.io/badge/18%20MCP%20Tools-111827?style=flat-square&labelColor=090D16" alt="18 MCP Tools" /></a>
  <a href="./server/test"><img src="https://img.shields.io/badge/Regression%20Tests-111827?style=flat-square&labelColor=090D16" alt="Regression Tests" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/MIT%20License-111827?style=flat-square&labelColor=090D16" alt="MIT" /></a>
</p>

<p>
  <strong>English</strong> &nbsp;·&nbsp; <a href="./README.zh-CN.md">简体中文</a> &nbsp;·&nbsp; <a href="https://github.com/wangjin114/gemini-collab/releases">Releases</a> &nbsp;·&nbsp; <a href="./CHANGELOG.md">Changelog</a>
</p>

<br />

<img src="./assets/hero.png" alt="Gemini Collab Edge Pro" width="100%" />

</div>

<br />

> [!TIP]
> **v4.3.1** keeps Windows browsers alive across MCP reloads when permitted, waits for cold-start chat hydration before reading, and retains completed task/batch IDs across restarts. [Run two accounts together](#run-two-accounts-together).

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
      <strong>Default Task Mode &amp; Priority Queue</strong><br /><br />
      Automatically selects Gemini Web's fast <strong>Task (<code>任务</code>)</strong> UI tab and executes non-blockingly across 3 parallel slots. Extra jobs queue with priorities, 30s aging, instant queued cancellation, and restart interruption reporting.
      <br /><br />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <br />
      <strong>Auto <code>git_diff</code> &amp; Secret Redaction</strong><br /><br />
      Pass <code>git_diff</code> or <code>context_files</code> line slices directly. The local MCP reads files without burning Antigravity output tokens, blocks symlinks, renamed sensitive paths, and binaries, and redacts API keys, JWTs, DB URIs, and PEM keys.
      <br /><br />
    </td>
    <td width="50%" valign="top">
      <br />
      <strong>Native Vision, Clean LaTeX &amp; Canary</strong><br /><br />
      Upload local screenshots, mockups, PDFs, or CSVs directly via <code>attachments</code>. Extracts clean Markdown, generated images, and deduplicated <code>$...$</code> / <code>$$...$$</code> LaTeX formulas, backed by one-call <code>gemini_web_doctor</code> diagnostics.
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

From v3.5.1, finish active tasks before upgrading. The installer stages locked dependencies and checks MCP before switching directories. It carries over MCP settings and local rules, and stops on invalid configuration. Other local files remain in the sibling `.gemini-collab.upgrade/previous` directory. Rerun the same command after an interrupted switch. Older installations remain under `backup-*`. Keep these backups private.

For `INSTALL_TARGET_BUSY_OR_DENIED` or `INSTALL_BACKUP_BUSY_OR_DENIED`, run the installer from outside the plugin, close hosts and terminals holding the affected directory, check write access and retry. Recovery checks `pending` before `previous`. If both the live directory and `pending` exist, `INSTALL_RECOVERY_CONFLICT` stops the upgrade. Inspect both copies before proceeding.

**2. Sign in once in the isolated Chrome or Edge window**

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\gemini-collab\scripts\launch-gemini-browser.ps1"
```

**3. Verify in Antigravity** *(restart Antigravity or toggle the plugin once first; run `npm --prefix server test` anytime to execute the offline regression suite)*

```text
Run gemini_web_doctor to verify my Gemini Collab Chrome/Edge connection, login state, and live DOM selectors.
```

<br />

## Run two accounts together

Version 4.3.0 adds per-item accounts in a single batch and ID lookup across profiles within the same MCP server, and v4.3.1 adds cold-start hydration waits, Windows Job breakaway launches, and post-restart completed task/batch metadata lookup. On v4.1 and v4.2, make separate task calls and pass the original account when polling.

1. Call `gemini_web_accounts` with `{}`. The standard ports are 9333 for `default` and 9334–9336 for `account2`, `account3` and `account4`. An omitted `account` keeps the original profile and session file.
2. Call `gemini_web_launch` with `{"account":"account2"}`. Sign in to the second Google account in that window. Keep one identity per profile. The alias identifies the browser profile, so check the signed-in identity yourself. The PowerShell launcher in Quick Start opens the default profile.
3. Use `gemini_web_accounts` with `{"probe":true}` to check readiness without launching browsers. Once both accounts are ready, call `gemini_web_batch_start` once to run both tasks concurrently.

```json
{
  "tasks": [
    {"id":"cost","account":"default","session_key":"review","prompt":"Check the reasoning behind this estimate."},
    {"id":"check","account":"account2","session_key":"review","prompt":"List assumptions to test in a cost estimate."}
  ],
  "wait_seconds": 0
}
```

The two `review` sessions are independent. Each account has its own queue and `GEMINI_MAX_TABS` limit. For a multi-account batch specify an account on every item and omit the top-level account. Dependencies must refer to earlier items on the same account. Single-account batches and delegations still accept a top-level account. Separate `gemini_web_task_start` calls also work.

- Poll `gemini_web_task_status` with the batch ID for progress, then each task ID for its full reply. The same MCP server resolves ownership by ID. To find a lost ID, pass `{"all_accounts":true}` for recent IDs and progress without prompts or replies.
- Use `gemini_web_task_cancel` with either ID. An explicit `account` limits polling or cancellation to that profile. Keep using the original account when continuing a session, reading an artifact or confirming research.
- When `partial: true`, check individual tasks before retrying. Other accounts may already have submitted their prompts. Completed replies live in the original MCP process. After a restart use `gemini_web_read_chat` with the original account and its `session_key` or `conversation_url` to read the latest reply in that chat.

Optional **GEMINI_ACCOUNTS** replaces the extra slots. Set it in the MCP server environment, for example `work:9444:edge,study:9445:chrome`, then reload the server. Use up to seven unique lowercase aliases (letter first, then letters, digits, underscores or hyphens, 32 characters maximum) and distinct ports 1024–65535. Omit the last field to inherit the resolved browser. Without a custom list, extra ports follow the configured default port when available.

Each extra account uses `~/.gemini/collab-accounts/<alias>/<browser>/` for its profile, session bindings, task markers and optional metrics. Reuse the same alias and browser to reconnect. The uninstaller retains these directories even with the default-profile cleanup flags. Protect them like your browser data.

Call `gemini_web_quota` with `{}` (or `{"output_html":"C:/path/to/quota.html"}`) to inspect official 5-hour rolling and weekly usage percentages, reset times, plan tier, headroom scores and the recommended account across all running browsers without launching closed windows.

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
        MCP["gemini-collab_edge MCP<br/>18 Tools · CDP per account"]
        PACK["context-packer.mjs<br/>git_diff · Line Slicing · Secret Redactor"]
        STORE["session-store.mjs · task-queue.mjs<br/>Session bindings · Scheduling"]
        AGY <--> MCP
        MCP --> PACK
        MCP --> STORE
    end

    subgraph EDGE["Isolated Chrome / Edge Runtime per account (loopback)"]
        direction LR
        POOL["Shared tab pool<br/>Idle tab cleanup"]
        WEB["gemini.google.com<br/>Neon High · Vision Upload · Markdown Extractor"]
        POOL <--> WEB
    end

    MCP <-->|Loopback CDP| POOL
```

</details>

<details>
<summary><strong>All 18 MCP Tools (<code>gemini-collab_edge</code>)</strong></summary>

<br />

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| `gemini_web_accounts` | List accounts and optionally probe readiness in parallel | `probe` |
| `gemini_web_quota` | Fetch official 5h & weekly usage limits from `gemini.google.com/usage` across one or all running accounts, score headroom, recommend an account, and optionally export a self-contained HTML dashboard | `account`, `all_accounts`, `refresh`, `output_html` |
| `gemini_web_doctor` | Environment self-check & live DOM selector canary | — |
| `gemini_web_metrics` | Anonymous P50/P95 timings, cold vs warm startup, model/task-type breakdowns, slow/timeout rates, failure stages and optional persistence for the last 100 requests | — |
| `gemini_web_status` | Edge CDP status, login state, active model, tabs, tasks, optional PNG capture | `screenshot_path` |
| `gemini_web_launch` | Launch or reuse an isolated Chrome or Edge window | `url`, `browser` (`auto`/`edge`/`chrome`) |
| `gemini_web_task_start` | **Default entry point**: queue a background task and return `task_id` (or `response` immediately if completed within `wait_seconds`) | `prompt`, `preset`, `custom_template`, `project_root`, `context_files`, `context_mode`, `context_budget_chars`, `git_diff`, `attachments`, `result_check`, `session_key`, `routing_mode`, `ui_mode`, `model`, `thinking_level`, `fallback_model`, `timeout_seconds`, `dedicated_tab`, `wait_seconds`, `priority`, `queue_timeout_seconds` |
| `gemini_web_delegate` | Plan or run a goal with automatic delegation | `prompt`, `plan_only`, `policy`, `strategy`, `expected_strategy`, `max_calls`, `project_root`, `context_mode`, `context_files`, `git_diff`, `result_check` |
| `gemini_web_batch_start` | Queue 2–10 tasks with optional dependencies and result checks | `tasks`, `wait_seconds` |
| `gemini_web_task_status` | Poll a task or a batch for up to 25 seconds, or list recent tasks | `task_id` or `batch_id`, `wait_seconds`, `all_accounts` |
| `gemini_web_task_cancel` | Cancel an item or a whole batch | `task_id` or `batch_id` |
| `gemini_web_ask` | Prompt helper (defaults to `mode: "task"` background task mode; pass `mode: "sync"` only for single-call blocking) | Same as above + `mode` (`task` default / `sync`) |
| `gemini_web_list_chats` | Search sidebar history + scoped `session_key` entries | `project_root`, `keyword`, `limit` |
| `gemini_web_read_chat` | Read last N turns as Markdown. With `research_report: true`, read an already-open last-turn Deep Research panel as Markdown + deduplicated HTTPS `sources`. With `canvas_artifact: true`, extract an already-open last-turn Gemini Canvas code or document panel. Strictly read-only. | `conversation_url`, `session_key`, `project_root`, `max_turns`, `research_report`, `canvas_artifact` |
| `gemini_web_save_assets` | Download authenticated full-resolution generated images (`>=128x128`) from the latest Gemini turn to a validated local directory with magic-byte sniffing, SHA-256 dedup, and atomic writes | `output_dir`, `conversation_url`, `session_key`, `project_root`, `max_images`, `prefix` |
| `gemini_web_read_last` | Read the latest reply on the active tab | — |
| `gemini_web_research` | Request a Deep Research plan, check progress (with optional safe `refresh`), confirm a plan or retrieve its Markdown report | `action`, `topic`, `conversation_url`, `plan_id`, `approved`, `refresh` |
| `gemini_web_new_chat` | Open a clean new chat and optionally reset `session_key` | `session_key`, `project_root` |

Built-in presets include `draft_code`, `draft_tests`, `draft_docs`, `review_diff`, `review_structured`, `patch_structured`, `arch_critique`, `bug_diagnosis`, `multimodal_ui` and `generate_image`. All 18 tools declare MCP safety `annotations` (`readOnlyHint`, `openWorldHint`, etc.), and task/batch/delegation waits stream live `notifications/progress` when `_meta.progressToken` is provided.

#### Deep Research

1. Use `{"action":"plan","topic":"Compare MCP task recovery across protocol revisions"}` only for authorized research. It sends up to 4,000 characters to Gemini in a new chat and may use quota. The site can advance independently. Keep the returned `conversation_url`.
2. Call `status` with that URL. While `planning` or `researching`, check again later. The optional `stage` reflects the page (`starting`, `searching`, `writing` or `in_progress`). Pass `refresh: true` on `status` if the tab looks stuck on a stale stream; it reloads only when no draft is present and never sends or confirms. The source count reflects deduplicated visible links and may stay at zero. Each check releases its queue slot.
3. Only for `awaiting_confirmation`, inspect the plan. With authorization, call `confirm` with the URL, current `plan_id` and `approved: true`. The ID is single-use, bound to the tab, and expires after ten minutes. `confirmation_sent` records a click. Check status for the outcome.
4. For `report_card` or `completed`, call `report` with the URL to open the last research card if needed and read `response` and `sources`. For a strictly read-only check of an open panel use `gemini_web_read_chat`.

After a restart use `status` with the original URL. It can reopen a closed chat. Never automatically retry a send or confirmation after a disconnect. If the URL is missing, check Gemini history first. The plugin does not store research contents on disk.

#### Automatic delegation and multi-stage collaboration

The host calls `gemini_web_delegate` to choose a strategy locally. Existing task calls keep their original send count. Preview a plan below, then set `plan_only` to `false` to run it.

```json
{
  "prompt": "Use inclusion-exclusion to count the integers from 1 to 200 divisible by 4 or 6. Verify independently.",
  "policy": "balanced",
  "strategy": "auto",
  "plan_only": true,
  "max_calls": 3
}
```

| Plan | Sends | Typical use |
| --- | ---: | --- |
| `local` | 0 | Return detected local actions, sensitive requests or policy constraints to the host |
| `single` | 1 | Direct questions and translations |
| `parallel` | 3 | Two independent analyses followed by synthesis for reviews, math and algorithms |
| `sequential` | 3 | Draft, critique and revise code or documents |

- Use the default `strategy: "auto"` or select one of the three web strategies. Preview reads no project files and opens no tabs. Plans over `max_calls` are rejected before dispatch. The host supplies the active `policy` (`balanced`, `review-only` or `gemini-first`). Classification is heuristic. Check sharing permissions first.
- To check the strategy on execution, copy the preview's `plan.strategy` into `expected_strategy` (here `"parallel"`). A change returns `STRATEGY_MISMATCH` before reading context or sending. This checks only the strategy. Recheck the prompt, policy and sharing scope separately.
- Under `review-only`, begin with a review request such as “Review this patch”. A diff alone or a mixed request such as “Write a function and check it” stays local. This also applies to explicit strategies.
- For approved `context_files` or `git_diff`, supply the Git worktree root as `project_root` (optional `context_mode: "smart"` ranks referenced and diff-changed files and deduplicates identical slices). Each fresh Task chat receives one shared snapshot. Skipped or truncated context and detected secrets block dispatch. Attachments, existing sessions and custom stage graphs are unsupported here. Prior replies are untrusted JSON data. Contributions longer than 12,000 characters stop the handoff. Optional `result_check` (`"json_object"` or `"verified_review"` on single/parallel reviews with supplied context) applies only to the final reply and checks locations against the pre-dispatch snapshot.
- If `dispatched` is false, inspect the plan or error and do not poll. Otherwise poll or cancel by `batch_id` or the single `task_id`. Fetch the result via `gemini_web_task_status` with `task_id` set to `final_task_id`. All stages share queue limits and dependency waits count against queue deadlines. Failures skip dependents. Restarts never replay sends. The host verifies suggestions, writes files, runs tests and publishes.

#### Batch tasks in v3.8.1

Call `gemini_web_batch_start` with 2–10 tasks. This example checks a draft in the same conversation and runs an independent calculation alongside it.

```json
{
  "tasks": [
    { "id": "draft", "session_key": "counting", "prompt": "Count the integers from 1 to 100 divisible by 3 or 5. Explain the formula." },
    { "id": "verify", "session_key": "counting", "depends_on": ["draft"], "prompt": "Check your answer by direct enumeration. Return a JSON object with a count field, without Markdown.", "result_check": "json_object" },
    { "id": "independent", "prompt": "How many integers from 1 to 100 are divisible by both 3 and 5?" }
  ]
}
```

- Each `id` starts with a letter and uses at most 40 ASCII letters, digits, underscores or hyphens. Dependencies must reference earlier items. The server validates the batch structure, request options and available queue capacity before dispatch. File reads, Git changes and browser checks happen when each worker runs.
- Items share the existing queue, priorities and tab limit. `waiting_dependencies` consumes no tab and counts toward `queue_timeout_seconds`. Dependencies control order only. Reuse a session key for a follow-up. Use different keys for independent conversations, including when using `project_root`.
- `json_object` accepts a single JSON object without code fences. `verified_review` requires `preset: "review_structured"` and all reported locations to be verified. Both checks concern format or source locations. Check factual accuracy separately.
- Poll `gemini_web_task_status` with `batch_id` for ordered summaries or with one `task_id` for the full reply, including after `RESULT_CHECK_FAILED`. A failed, cancelled or skipped prerequisite or a session write warning skips its dependents. Independent tasks continue.
- Pass either ID to `gemini_web_task_cancel`. The server removes waiting work and requests cancellation of active workers. After restart, poll the original `batch_id` for interrupted items by `task_id` and one-based `batch_index`. When `partial` is true, fewer than `batch_size` items remain. Completed tasks and replies are not restored. Check the original chats before retrying. No sends are replayed automatically.

#### Smart routing, response timing and metrics in v3.7.0

Task UI + Neon remains the default (`routing_mode: "manual"`). Pass `routing_mode: "auto"` to let the plugin route fresh requests locally across Helium/Neon and Chat/Task by task envelope (`simple_qa` -> Chat + Helium; `coding`, `math_or_algo`, `review_or_arch` and `image` -> Task + Neon, or Chat + Neon Medium/High when `ui_mode: "chat"` is explicitly passed), or pass `thinking_level: "auto"` in Neon Chat:

```json
{ "prompt": "Use inclusion-exclusion to solve this math problem. How many integers from 1 to 100 are divisible by 3 or 5?", "routing_mode": "auto" }
```

- Explicit `ui_mode`, `model` and fixed `thinking_level` arguments always override `routing_mode: "auto"`. Bound sessions lock their existing `ui_mode` (passing a conflicting `ui_mode` without `new_chat: true` returns `UI_MODE_LOCKED_BY_SESSION`) and never persist one-off auto-routed models onto future manual turns.
- `completion_method` is `verified_actions` after observed generation, a matching prompt and at least 800 ms of stable text and completion controls. Missing signals, attachments and reconnects use `stable_text` with at least 2400 ms of stability. Page changes trigger a fresh check and never resend a prompt.
- Call `gemini_web_metrics` without arguments. Each finished worker counts once regardless of polling. Beyond overall P50/P95 stage timings and `overhead_ms`, metrics report `rates` (`slow_response_rate`, `first_text_timeout_rate`, `result_check_failure_rate`, `submission_unconfirmed_rate`), `startup` (`cold` vs `warm`), `breakdowns` (`by_model`, `by_thinking`, `by_ui_mode`, `by_task_type`) and `failures` (`by_stage`, `by_cause`, `by_error`).
- Queue failures count toward total failures and are excluded from cold and warm startup groups. Statistics stay in memory by default. Set `GEMINI_METRICS_FILE` to persist the bounded 100-record anonymous ring buffer across restarts and concurrent MCP processes (only numbers and fixed allowlisted enum codes are ever written).

#### Project reviews in v3.5.0

Pass these arguments to `gemini_web_task_start` or `gemini_web_ask`. Replace the example root with your Git worktree. Relative file paths resolve under that root.

```json
{
  "project_root": "C:/work/example",
  "session_key": "queue-review",
  "preset": "review_structured",
  "context_mode": "incremental",
  "context_budget_chars": 16000,
  "context_files": ["server/task-queue.mjs", "server/index.mjs:110-180"],
  "custom_template": "Explain the impact of each race and suggest one test per fix.",
  "prompt": "Can cancellation in task-queue.mjs release a slot twice?"
}
```

- `full` (default) keeps input order. `smart` deduplicates supplied file ranges and prioritizes files named in the prompt or in an explicit `git_diff`. It never scans for additional files. The 1,000–48,000 character file budget includes Markdown framing. Prompt, attachments and Git diff are separate.
- `incremental` adds references for unchanged, complete files after verifying the previous chat URL, turn count, prompt and answer. List the files needed on every turn. The first request, a restart, a mismatch or a truncated block causes repacking within budget. Fingerprints stay in memory for up to 64 sessions. Choose `full` for a forced refresh.
- `project_root` isolates sessions by checkout, branch (commit for detached HEAD) and `session_key` (default `default`). Use the same arguments for reading or resetting the chat. Omit `conversation_url`. Keep files and attachments inside the worktree and point `git_diff.cwd` at its root. A branch switch while queued returns `PROJECT_CHANGED`.
- Check `included_files`, `reused_files`, `skipped_files` and `context_chars` under `context_packing` on the individual task. A valid review includes `review.summary` and `review.findings` with `severity`, `file`, `line`, `issue` and `fix`. If validation fails, read the original response and `review_warning: "INVALID_REVIEW_FORMAT"`. A format error does not imply a clean review.
- Ranges are 1-based and inclusive. Reversed, out-of-bounds and empty slices appear in `skipped_files`.
- `review.findings[].location_verified` checks the supplied complete or reused ranges and new-side hunks of complete diffs (including non-ignored untracked text files when `git_diff.include_untracked: true` is passed in `unstaged` or `all` mode). A null line checks the file only. Unmatched locations return `UNVERIFIED_REVIEW_LOCATION` (or `RESULT_CHECK_FAILED` when `result_check: "verified_review"` is enabled) and keep the original reply. Verify each proposed fix separately.
- `custom_template` accepts up to 4,000 characters of inline instructions with the same redaction as the prompt. Only supply content approved for sharing with Gemini.

#### Queue and restart behavior

Use `wait_seconds: 0` to get a task ID immediately. Poll `gemini_web_task_status` while the task is `queued` or `running`. Omit the ID to see queue totals and slot usage.

**Connection recovery and concurrent writes in v3.4.2**

- If the browser connection drops after submission and the chat URL is known, the task enters `reconnecting` for up to three attempts. Reading resumes only when the original tab, chat, prompt and turn count match. `reconnect_count` reports reconnections. Cancelling during recovery stops local polling only.
- Check Gemini history after `RECONNECT_FAILED`, `CONVERSATION_MISMATCH` or an `interrupted` task following a server restart. The plugin never resends the prompt or recreates a closed tab during recovery.
- Updated processes on one machine coordinate session writes through a sibling `.lock` directory. A busy lock times out after about three seconds with `SESSION_BUSY`. A binding changed or cleared by another writer results in `SESSION_CHANGED`. Completed answers keep their text and URL with a `session_warning`. Tab scheduling remains process-local.
- After a UI change, check `checks.dom_canary` in `gemini_web_doctor` for the editor, send button, prompt and response counts, and fallback extraction. Gemini may hide the send button when the editor is empty.

**Task diagnostics**

- Individual results report the applied `ui_mode` and `thinking_level` along with `context_packing`, `attachments_summary` and `rejected_attachments` when relevant. Task lists omit these file details.
- After submission, `timing` covers queueing, preparation, browser readiness, mode selection, upload, input, submission and response stages. Synchronous results use the same fields. `first_text_ms` runs from submission to the first poll that sees new answer text. It stays `null` until then. Polling limits its precision and cannot measure server-side token latency.
- Starting in v3.5.1, individual failed requests report `failure.stage`, `cause`, `stage_ms` and `elapsed_ms`. For example, `ui_mode` with `timeout` indicates a mode selection timeout. These diagnostics contain fixed labels and milliseconds only.
- Inspect `failure.submission`. For `not_attempted`, run `gemini_web_doctor` first. For `uncertain` or `action_completed`, read the original chat before retrying. Completing the click does not prove the page accepted the message.
- `timing.context_pack_ms` measures the final project check and prompt assembly separately from model selection. Git diff extraction remains in `prepare_ms`.
- `generation_ms` spans the first visible text through the start of the final stable answer. `finalize_ms` measures stability confirmation. `total_ms` covers all stages from queue entry to the latest page sample.
- v3.7.0 verifies every prompt after typing and again before submission using an in-page draft and send-button readiness check. Existing text or a recognized attachment preview returns `DRAFT_PRESENT` and leaves the draft intact. Single-line prompts use `line`. Two or more lines use `bulk` with one `line_fallback` attempt only if line breaks were lost and the draft is still unchanged. Other mismatches stop with `PROMPT_INPUT_MISMATCH`.
- v3.6.1 processes under the same user and browser port share locks for session keys, chat IDs, tabs and concurrency slots. Use the same `GEMINI_MAX_TABS` in each client and restart older MCP processes after upgrading. Cross-process conflicts return `SESSION_BUSY`, `CONVERSATION_BUSY` or `TAB_BUSY`. Locks are released on completion or reclaimed on next use after process exit. Unknown CDP targets fail with `TAB_ID_UNAVAILABLE`.
- Only untouched background tabs created by this process are eligible for navigation or cleanup. Active generations and drafts are protected. Headless browsers are detected separately. Cleanup keeps the most recent tab and requires at least ten idle minutes for the others. If the managed pool is full and no tab is safe to reuse, inspect the dedicated browser after `NO_SAFE_TAB`.
- Task status includes a page-based `wait_reason`. Before text appears it distinguishes `awaiting_response`, `thinking`, `generating`, `page_stalled` and `empty_response` (completion controls without readable text). Other signals include `connection_lost` and `extraction_failed`. The field clears when text appears. These observations cannot identify the server-side cause. Poll the same task and check the original conversation after a read failure.
- `SEND_NOT_READY` means a send control remained unavailable before submission. The plugin leaves the draft intact. After a send action, `timing.turn_seen_ms` measures the time to observe a new turn matching the prompt in a conversation. It stays `null` without that evidence.
- For text-only requests, `draft_retained` means the original text is still in the editor with Send available. Checks start after 2 seconds. After another 6 seconds of consistent observations without new messages, navigation or generation, the task stops with `SUBMISSION_UNCONFIRMED`, even with `timeout_seconds: 0`. The server may have received the message. Check the draft and Gemini history before retrying. There is no automatic resend.

**Queueing and timeouts**

- Each server shares `GEMINI_MAX_TABS` slots across tab operations and allows 100 waiting requests. Further requests fail with `QUEUE_FULL`. A session or known chat runs in submission order. Independent sync and background requests support `low`, `normal` (default) and `high`. Every 30 seconds of waiting adds one priority level. `queue_position` is the current position in arrival order.
- `queue_timeout_seconds` limits waiting to 1–3600 seconds. The default 0 disables expiry. `QUEUE_TIMEOUT` means execution never began. The response timeout is separate. Local files and Git changes are read when work starts.
- Calling Gemini defaults to **async task mode** (`gemini_web_task_start`, and `gemini_web_ask` also defaults to `mode: "task"`) so long Neon high-thinking turns never hit MCP client timeouts. `timeout_seconds` starts at submission and defaults to 1800 seconds (0 for unlimited waiting). Active generations retain their tabs beyond the deadline; poll `gemini_web_task_status` for `waiting_ms`, `is_generating`, `response_chars` and `timeout_reached` until terminal. Pass `mode: "sync"` to `gemini_web_ask` only when single-call blocking is explicitly required.
- `stall_seconds` only controls the slow-response indicator. Fallback is off by default. A configured `fallback_model` is tried only if the requested model is unavailable before submission. Inactive turns without a confirmed answer return `TIMEOUT` after the deadline and a short grace period. Read the confirmed chat URL before considering a retry.
- The server records only generated IDs, batch position and size, process ownership, timestamps and phase in a `.tasks` directory beside the session file. After restart, up to 30 abandoned tasks appear as `interrupted`. Check Gemini history before resubmitting. Requests are never replayed automatically. Responses only live in memory.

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
| `GEMINI_ACCOUNTS` | optional | Additional accounts, e.g. `work:9444,study:9445` |
| `GEMINI_EDGE_PORT` | `9333` | Loopback CDP port (`127.0.0.1` only; also `GEMINI_BROWSER_PORT`) |
| `GEMINI_EDGE_PROFILE` | `~/.gemini/<brand>-gemini-profile` | Optional explicit profile path (auto-isolated per browser brand) |
| `GEMINI_DEFAULT_UI_MODE` | `task` | Default Gemini Web composer tab on new chats (`task` selects the "任务" tab / `chat` selects "对话") |
| `GEMINI_DEFAULT_ROUTING_MODE` | `manual` | Default routing policy (`manual` keeps Task + Neon / `auto` enables local task-type smart routing) |
| `GEMINI_DEFAULT_MODEL` | `neon` | Default model (`neon` / `auto` / `helium`) |
| `GEMINI_DEFAULT_THINKING` | `high` | Default Neon thinking (`high` / `medium` / `low` / `auto`) |
| `GEMINI_DEFAULT_CALL_MODE` | `task` | Default mode for `gemini_web_ask` (`task` non-blocking background task / `sync` single-call wait) |
| `GEMINI_MAX_TABS` | `3` | Concurrent tab cap (1–4) |
| `GEMINI_METRICS_FILE` | *(unset)* | Optional path to persist up to 100 strictly anonymous request metric records across restarts |

</details>

<details>
<summary><strong>Security Boundaries &amp; Uninstall</strong></summary>

<br />

- **Dedicated browser** — The server checks the loopback listener and profile before attaching. On Windows this requires Get-NetTCPConnection and Get-CimInstance. If verification fails, check the profile and port with `gemini_web_doctor`. A custom launcher profile must match `GEMINI_BROWSER_PROFILE`.
- **Sessions and cancellation** — Use separate keys for independent tasks. Within one MCP process, same-key operations run in order. Unknown keys start fresh on send and return `SESSION_NOT_FOUND` on read. A pending cancellation cannot recall a submitted prompt or upload. Poll for the terminal state.
- **Data sent** — Git filtering covers sensitive paths and both sides of detected renames. Redaction is best effort. Attachments are uploaded unchanged. Review their contents before sending.
- **Human-in-the-Loop Auth**: Pauses immediately with `LOGIN_REQUIRED` or `VERIFICATION_REQUIRED` when Google asks for login or verification—never attempts to bypass checks.
- **Defense-in-Depth Redaction**: Resolves symlinks via `realpathSync`, blocks `.env`, `cookie.txt`, `oauth_creds.json`, `*.pem`, `*.key`, `.ssh`, `.aws`, `.kube`, `edge-gemini-profile`, `chrome-gemini-profile`, skips binaries, and masks API keys, JWTs, Bearer tokens, DB URIs, and PEM private keys.

Uninstall cleanly (verifies manifest & reparse points, coordinates with `install.lock`, removes sibling `.upgrade` backups unless `-KeepBackups` is passed, and preserves your Chrome/Edge login profile unless `-RemoveProfile` is passed):

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

</details>

<br />

## Disclaimer

**Gemini Collab** is an independent, third-party community open-source project and is **not affiliated with, endorsed by, sponsored by, or officially connected to Google, Antigravity, or Gemini** (or Microsoft). All product names, logos, and brands—including Google, Antigravity, Gemini, Google Chrome, and Microsoft Edge—are property of their respective owners. Use this project responsibly and in compliance with applicable terms of service.

<br />

<div align="center">
  <sub>Released under the <a href="./LICENSE">MIT License</a> · Independent community project (not affiliated with Antigravity or Gemini)</sub>
</div>
