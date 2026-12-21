---
name: gemini-collab
description: Orchestrate practical dual-agent work sharing between Antigravity (local workspace, edits, shell, tests, git) and the upgraded dedicated Microsoft Edge Gemini Web MCP (`gemini-collab_edge`, independent of agx, persistent Edge login). Supports async background tasks with a controlled 3-tab pool, `session_key` auto-binding, sidebar chat history search/read, native multimodal file/image uploads (`attachments`), automatic local `context_files` packing + secret redaction, collaboration presets, Neon high-thinking defaults, and thinking-stall auto-fallback.
---

# Antigravity + Gemini Web (Edge Pro) Runbook

Use this skill to divide real work cleanly between Antigravity and `gemini.google.com` running in its isolated Microsoft Edge profile (`gemini-collab_edge` MCP).

## Full Toolset (`gemini-collab_edge`)

1. `gemini_web_status`: Check Edge CDP, login state, active model, open tab count, saved `session_key` count, running tasks; optional `screenshot_path` for visual diagnostics.
2. `gemini_web_launch`: Launch (or reuse) the dedicated isolated Edge window (`127.0.0.1:9333`).
3. `gemini_web_ask`: Synchronous turn (defaults to `model: "neon"`, `thinking_level: "high"`). Supports `preset`, `context_files`, `attachments`, `session_key`, `conversation_url`, `new_chat`, `fallback_model`, `stall_seconds`.
4. `gemini_web_task_start`: Async background task using a controlled multi-tab pool (up to 3 concurrent tabs) so Antigravity keeps working locally in parallel. Returns `task_id` after `wait_seconds` (default 5s).
5. `gemini_web_task_status`: Poll `task_id` (optional `wait_seconds` up to 25s) or omit `task_id` to list all recent background tasks.
6. `gemini_web_task_cancel`: Cancel a running async task and click Stop in its Edge tab.
7. `gemini_web_list_chats`: List/search recent Gemini Web conversations from the Edge sidebar + locally bound `session_key` entries.
8. `gemini_web_read_chat`: Read the latest reply or last N turns of a `conversation_url` or `session_key` as clean Markdown.
9. `gemini_web_read_last`: Read the latest reply on the active tab.
10. `gemini_web_new_chat`: Open a fresh chat and optionally clear a bound `session_key`.

## High-Leverage Patterns

### Pattern 1: Token-Saving Auto-Packed Code/Test/Doc Drafting
Instead of pasting large files into `prompt`, pass `context_files: ["C:/path/to/a.ts:1-140", "C:/path/to/types.ts"]` plus `preset: "draft_code"` (or `"draft_tests"` / `"draft_docs"`). The MCP server reads files locally, automatically redacts API keys/tokens/passwords, blocks sensitive filenames, and injects clean fenced Markdown into Gemini Web.

### Pattern 2: Parallel Local Work + Async Background Gemini Tasks
1. Call `gemini_web_task_start(prompt=..., context_files=[...], preset=..., session_key=..., dedicated_tab=true, wait_seconds=5)`.
2. While `status === "running"`, continue editing files or running tests locally in Antigravity (or dispatch a second parallel Gemini task on another tab, max 3 tabs total).
3. Collect results via `gemini_web_task_status(task_id=..., wait_seconds=25)`, verify against local code/tests, and integrate.

### Pattern 3: Native Multimodal Vision & Large-File Upload
Pass `attachments: ["C:/path/to/screenshot.png"]` (or PDF/CSV/code files) with `preset: "multimodal_ui"` to have Gemini Web inspect visual UI bugs, layout mockups, diagrams, or huge attachments directly.

### Pattern 4: Deep Thinking with Optional Stall Fallback
- Default is `model: "neon"` + `thinking_level: "high"`.
- For time-sensitive workflows where Neon web streams might hang on "正在思考…", pass `fallback_model: "auto"` and `stall_seconds: 60` so the server automatically stops a stalled zero-output thinking turn and retries cleanly on `auto`.
- For quick drafts, pass `model: "auto"` or `"helium"` directly (typically completes in 5–10s).

## Guardrails

- Stop immediately on `LOGIN_REQUIRED` or `VERIFICATION_REQUIRED` and ask the user to act in the visible Edge window.
- Never bypass the sensitive-file blocklist or send private credentials.
- Always verify Gemini Web's generated code and findings against local files and tests before delivering.
