---
name: gemini-collab
description: Orchestrate practical dual-agent work sharing between Antigravity (local workspace, edits, shell, tests, git) and the dedicated Google Chrome or Microsoft Edge Gemini Web MCP (`gemini-collab_edge`, persistent browser login). Supports customizable division of labor (`rules/AGENTS.local.md` / `-CollabMode`), image generation and editing (`generate_image`), race-free 3-tab async background tasks, `session_key` auto-binding with model inheritance, sidebar chat search/read, native multimodal file/image uploads (`attachments`), automatic local `context_files` and `git_diff` packing + symlink/binary-safe secret redaction, `gemini_web_doctor` diagnostics, collaboration presets, Neon high-thinking defaults, and stall auto-fallback.
---

# Antigravity + Gemini Web (Chrome & Edge v3.3) Runbook

Use this skill to divide real work cleanly between Antigravity and `gemini.google.com` running in its isolated Google Chrome or Microsoft Edge profile (`gemini-collab_edge` MCP). Always respect any user division-of-labor overrides in workspace rules, `~/.gemini/GEMINI.md`, or `<plugin>/rules/AGENTS.local.md`.

## Full Toolset (11 Tools on `gemini-collab_edge`)

1. `gemini_web_doctor`: One-call health check and live DOM selector canary (Node >=20, Chrome/Edge binary detection, CDP browser ownership, login state, editor/model-picker/file-input selectors).
2. `gemini_web_status`: Check Chrome/Edge CDP, login state, active model, open tab count, saved `session_key` count, running tasks; optional `screenshot_path` diagnostic capture.
3. `gemini_web_launch`: Launch (or reuse) the dedicated isolated Chrome or Edge window (`127.0.0.1:9333`, optional `browser: "auto" | "edge" | "chrome"`).
4. `gemini_web_ask`: Synchronous turn (defaults to `model: "neon"`, `thinking_level: "high"`, or inherits bound `session_key` model). Supports `preset`, `context_files`, `git_diff`, `attachments`, `session_key`, `conversation_url`, `new_chat`, `fallback_model`, `stall_seconds`.
5. `gemini_web_task_start`: Async background task using a race-free multi-tab pool (up to 3 concurrent tabs) so Antigravity keeps working locally in parallel.
6. `gemini_web_task_status`: Poll `task_id` (long-poll `wait_seconds` up to 25s) or omit `task_id` to list recent background tasks.
7. `gemini_web_task_cancel`: Cancel a running async task and click Stop in its Chrome/Edge tab.
8. `gemini_web_list_chats`: List/search recent Gemini Web conversations from the sidebar + locally bound `session_key` entries.
9. `gemini_web_read_chat`: Read the latest reply or last N turns of a `conversation_url` or `session_key` as clean Markdown (including generated image links).
10. `gemini_web_read_last`: Read the latest reply on the active tab.
11. `gemini_web_new_chat`: Open a fresh chat and optionally clear a bound `session_key`.

## High-Leverage Patterns

### Pattern 1: One-Call Independent Git Diff Review (`git_diff`)
Pass `git_diff: { cwd: "<repo>", mode: "unstaged" | "staged" | "all" | "commit_range", ref?: "HEAD~1..HEAD" }` with `preset: "review_diff"`. The MCP server runs `git diff` locally, redacts secrets/DB URIs/keys, and sends a clean stat + diff bundle straight to Gemini Web without consuming Antigravity output tokens.

### Pattern 2: Token-Saving Auto-Packed Code/Test/Doc Drafting
Pass `context_files: ["C:/path/to/a.ts:1-140", "C:/path/to/types.ts"]` plus `preset: "draft_code"` (or `"draft_tests"` / `"draft_docs"`). Symlinks to sensitive files, `.ssh`/`.aws`/`.kube`/`edge-gemini-profile`/`chrome-gemini-profile` directories, and binary files are blocked automatically.

### Pattern 3: Parallel Local Work + Async Background Gemini Tasks
1. Call `gemini_web_task_start(prompt=..., context_files=[...], preset=..., session_key=..., dedicated_tab=true, wait_seconds=5)`.
2. While `status === "running"`, continue editing files or running tests locally in Antigravity (up to 3 concurrent Gemini tabs; idle extra tabs auto-reclaim after 10 min).
3. Collect results via `gemini_web_task_status(task_id=..., wait_seconds=25)`, verify locally, and integrate.

### Pattern 4: Image Generation & Editing (`generate_image`)
Pass `preset: "generate_image"` with explicit composition, aspect ratio, and visual constraints; include `attachments: ["C:/path/to/source.png"]` when editing or iterating on an existing image. `extractTurns` detects generated images (`naturalWidth >= 128`) and returns Markdown image links cleanly. Fall back to local/built-in tools only if Gemini Web quota is insufficient or unavailable.

### Pattern 5: Native Multimodal Vision & Large-File Upload
Pass `attachments: ["C:/path/to/screenshot.png"]` with `preset: "multimodal_ui"` for layout, contrast, hierarchy, and CSS review.

### Pattern 6: Deep Thinking with Optional Stall Fallback
- Defaults to `model: "neon"` + `thinking_level: "high"` on new chats; resumes the bound model when continuing an existing `session_key`.
- Pass `fallback_model: "auto"` and `stall_seconds: 60` when you want automatic recovery if Neon stays in zero-output thinking.

## Customizing Division of Labor

Users can adjust work-sharing rules without losing changes across plugin updates:
- Run `install.ps1 -CollabMode gemini-first` (or `review-only` / `balanced` / `keep`).
- Edit `<plugin_dir>/rules/AGENTS.local.md` (template at `templates/AGENTS.local.example.md`).
- Or define global rules in `~/.gemini/GEMINI.md` / project rules in workspace `AGENTS.md`.

## Guardrails

- Stop immediately on `LOGIN_REQUIRED` or `VERIFICATION_REQUIRED` and ask the user to act in the visible Chrome or Edge window.
- Never bypass the sensitive-file/directory blocklist or send private credentials.
- Always verify Gemini Web's generated code, images, and findings against local files and tests before delivering.
