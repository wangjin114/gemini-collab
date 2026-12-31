# Changelog

All notable changes to **Gemini Collab** are documented in this file.

## [4.3.1] - 2026-12-31

- Wait for cold-navigated `/app/<id>` conversation turns and generated images to hydrate (`waitForChatHydrated`) before extracting text in `gemini_web_read_chat` or saving images in `gemini_web_save_assets`. Detect missing-conversation banners (`CHAT_NOT_FOUND`), sign-in/verification redirects (`auth_gate`), mid-poll navigation reloads, and empty hydration timeouts (`CHAT_NOT_LOADED`) instead of returning `ok: true` with an empty reply.
- Launch dedicated Windows browsers via `server/windows-process.mjs` (`CreateProcessW` with `CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS` and explicit null stdio handles) so isolated Edge/Chrome instances outlive MCP server reloads whenever the host Job Object permits breakaway, without inheriting MCP stdio pipes or circumventing restrictive Job Objects.
- Persist bounded (up to 30 per account), privacy-safe terminal task and batch receipts in per-account `.history/` directories (`0o700` dir, atomic `0o600` files, symlink-guarded in `accountEnv` and blocked from file/asset exports, zero prompts or response bodies). Preserve cross-account `task_id` and `batch_id` lookup across MCP restarts (returning `response: null`, `response_cached: false`, `recovered_from_history: true`, and validated `conversation_url` / `session_key` pointers), resolve crash-window collisions in favor of terminal receipts, handle mixed completed/interrupted batches cleanly, and remove `.history` under `uninstall.ps1 -RemoveSessions`.

## [4.3.0] - 2026-12-31

- Run a single batch across profiles by specifying `account` on every task. Validate the batch before dispatch, allow dependencies within each profile, and merge ordered progress and cancellation without copying replies between accounts.
- Resolve task and batch IDs across account workers within the same server. Use `gemini_web_task_status` with `all_accounts: true` to locate recent tasks without exposing prompts or replies. Explicit account filters stay strict. Interrupted tasks are never automatically replayed.
- Fix cancellation validation for named accounts, guard against inherited browser paths of the wrong brand, recognize sign-in redirects without taking screenshots, and surface profile mismatches in quota reports.
- On Windows, verify that the loopback listener still has the same owner after checking its profile. Allow up to 25 seconds for cold startup and retry only transient ownership checks. Reject mismatched profiles immediately.

## [4.2.0] - 2026-12-29

- Add `gemini_web_quota` (18th annotated MCP tool) and `server/quota.mjs` to fetch official real-time Gemini Web usage limits (5-hour rolling block & weekly ceiling percentages, reset times, and plan tier) from `gemini.google.com/usage` across one or all running accounts concurrently without launching closed browsers. Includes a 60-second in-memory cache with `refresh: true`, headroom scoring & account recommendation, Unicode bar chart (`visual_summary`), and optional zero-dependency HTML dashboard export (`output_html`) with strict path/symlink/sensitive-directory guards (`validateSafeHtmlPath`) and atomic writes.
- Isolate `/usage` navigation via dedicated `geminiUsagePath` / `requireGeminiUsage` checks in `server/browser-safety.mjs` without widening chat `conversation_url` validation, and always close temporary quota tabs while respecting cross-process `TabLocks` slot limits.
- Upgrade Gemini Lumi UI compatibility and multi-account reliability: support `button[aria-label*="mode picker" i]:visible` with concatenated label normalization (`GeminiHelium`, `NeonHigh`), segmented `button.gem-segmented-button-action` (`aria-pressed`) Chat/Task mode switching, click-expandable `Thinking level` accordions (`Neon High` & `aria-checked` confirmation for `Low`), `waitForComposerControls` for delayed Lumi top-bar hydration, `gem-icon-button.send-button button` with enter-animation opacity/pointer-events send readiness, `--window-size=1280,900` default launches with `dismissDrawerBackdrop`, `CONSENT_REQUIRED` detection for one-time in-page Google Terms/Task dialogs without auto-accepting, and `readOnly: true` tab acquisition for read-only inspection (`gemini_web_read_chat` / `gemini_web_save_assets`).

## [4.1.0] - 2026-12-29

- Add `gemini_web_accounts` and an optional top-level `account` on the other 16 tools. Check readiness across profiles without launching browsers or submitting prompts.
- Run extra accounts in separate on-demand processes with dedicated browser profiles, loopback ports, queues, sessions, task recovery, research approvals and metrics. Keep the existing default account unchanged.
- Reject unknown aliases, duplicate ports, linked storage and mismatched browser profiles. Never replay requests after worker interruption.

## [4.0.0] - 2026-12-28

### Breakthrough Capabilities

- **CDP Real-Time Generation Stream Telemetry (`server/stream-telemetry.mjs`)**: Attach a zero-payload, read-only network observer to Gemini generation endpoints (`StreamGenerate`, `executeGraphqlStream`, `BardFrontendService`) during active turns. Distinguish HTTP 429 rate limits (`wait_reason: "rate_limited"`), HTTP 5xx / QUIC / TCP resets (`wait_reason: "stream_error"`), and completed empty streams (`wait_reason: "stream_closed_no_text"`) in real time without inspecting bodies or cookies, exposing `stream_diagnostics` on task status and `rate_limited_rate` / `stream_error_rate` in `gemini_web_metrics`.
- **Authenticated Generated-Image Asset Extraction (`gemini_web_save_assets` & `server/asset-extractor.mjs`)**: Add the 16th MCP tool to download full-resolution generated images (`>=128x128`) directly from the authenticated Gemini session to a validated local directory with ancestor symlink/junction guards, `.git`/sensitive-directory rejection, host allowlisting, binary magic-byte sniffing (PNG/JPEG/WebP/GIF), 20 MB cap, SHA-256 deduplication, and atomic writes.
- **Deterministically Verified Patch Synthesis (`preset: "patch_structured"` + `result_check: "verified_patch"`, `server/patch-verifier.mjs`)**: Verify every model-proposed edit hunk strictly in memory against the immutable pre-dispatch file snapshot across `gemini_web_task_start`, `gemini_web_ask`, `gemini_web_batch_start`, and `gemini_web_delegate` (including sequential `draft → critique → verified_patch revision`). Enforces unique anchor matching, non-overlapping spans, secret detection, exact 1-based line ranges, and unified diff previews without ever modifying local files.
- **MCP Protocol Modernization & Gemini Canvas Extraction**: Add standard MCP `annotations` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) to all 16 tools, stream live non-sensitive `notifications/progress` updates when clients supply `_meta.progressToken`, and add read-only `canvas_artifact: true` extraction to `gemini_web_read_chat` with last-turn title verification for Gemini Canvas code and document panels.

### Reliability, Deep Research & Security Hardening

- Fix Windows PID reuse collisions in `TaskRecovery` and `directory-lock` by recording opaque per-process owner tokens and startup timestamps, immediately recovering self-PID recycled predecessors and safely probing foreign Windows PIDs without reclaiming live or unknown owners.
- Upgrade Deep Research report extraction (`gemini_web_research` and `gemini_web_read_chat` with `research_report: true`) to preserve CommonMark headings, tables, fenced code blocks, lists, KaTeX math, clean bold/code boundaries, and credential-free HTTPS links, unify `data-testid` / `data-test-id` selectors, and deduplicate `sources`.
- Add safe `refresh: true` support on `gemini_web_research` (`action: "status"`) to recover from stale frontend streams after checking for unsaved drafts (`DRAFT_PRESENT`), report post-confirmation `researching` (`stage: "starting"`), recognize single-turn open Deep Research panels, report disabled confirmation buttons (`reason: "confirm_button_disabled"`), and surface `LOGIN_REQUIRED` cleanly after session expiry.
- Add anonymous Deep Research action, completion, and error counters to `gemini_web_metrics` (with cross-process merge persistence), add `input_menu_visible` and `prompt-input` to `gemini_web_doctor` DOM canary checks, and expose `no_text_change_ms` on running task status.
- Add opt-in `git_diff.paths` (1–50 repo-relative files or directories) for scoped tracked and untracked diff reviews across single tasks, batches, and delegation; reject unknown `git_diff.mode` values instead of falling back silently.
- Protect collapsed running and freshly confirmed Deep Research tabs from idle reclamation, guard Node `launchDedicatedEdge` profile directories against symlinks/junctions (`INVALID_PROFILE_DIR`) and PowerShell wildcard paths, reject invalid `gemini_web_launch` `browser` values (`INVALID_BROWSER`), block global `.git` paths in `validateSafeFilePath`, and expand secret redaction for npm, HuggingFace, PyPI, Stripe, and HTTP Basic Auth URL credentials.

## [3.11.0] - 2026-12-26

- Add `gemini_web_research` with explicit plan, status, confirm and report operations. Reuse the existing queue, draft checks and tab locks. Resume by URL without replaying prompts or confirmation clicks.
- Read a completed, already-open Deep Research panel with `gemini_web_read_chat` and `research_report: true`. Require a unique conversation tab and matching last-turn title. Return the report text and HTTPS sources separately, without starting a research job.
- Exclude Gemini disclaimer paragraphs following the response toolbar and prefer the prompt content over surrounding UI labels.
- Add opt-in `git_diff.include_untracked` (`unstaged` and `all` modes) to pack non-ignored untracked text files alongside tracked diffs with secret redaction, symlink/binary filtering, smart context ranking and verified line locations.
- Support `result_check` (`json_object` and `verified_review`) directly on `gemini_web_task_start` and `gemini_web_ask` (both `task` and `sync` modes), retaining the raw reply and parsed review diagnostics on `RESULT_CHECK_FAILED`.
- Align `gemini_web_status` with multi-tab readiness selection (skipping still-loading tabs without bypassing login or verification gates) and return structured diagnostics on unsupported or unverified CDP listeners.
- Harden `scripts/launch-gemini-browser.ps1` against reparse-point `-ProfileDir` paths and `/app/download` URLs.
- Walk all ancestor prefixes of `GEMINI_METRICS_FILE` against directory junctions before atomic metric writes, and report `result_check_failures` and `submission_unconfirmed_requests` rates in `gemini_web_metrics`.

## [3.10.0] - 2026-12-26

- Support `result_check: "verified_review"` and `context_mode: "smart"` in `gemini_web_delegate`. Verify final review findings against the immutable pre-dispatch snapshot while keeping upstream analyses unconstrained, and return single-stage outputs immediately when completed within `wait_seconds`.
- Scope `saved_session_keys` in `gemini_web_list_chats` with optional `project_root`. Hide opaque project hashes and cross-repository prompt previews from global listings while exposing clean logical aliases for the active checkout and branch.
- Validate `screenshot_path` in `gemini_web_status` before browser probes or writes, rejecting non-PNG extensions, directory targets, symlinks or junctions, and protected paths (`.git`, `.ssh`, `.aws`, browser profiles).
- Ignore Angular screen-reader labels and attachment preview chips inside `<user-query>` during turn identity extraction, preserve multi-account `/u/<n>/app/<id>` URLs, and exclude non-chat `/app/download` links in sidebar chat listings and `isChat` checks.
- Harden `uninstall.ps1` with manifest verification, reparse-point and working-directory guards, `install.lock` coordination, default `.upgrade` backup cleanup (`-KeepBackups` to retain), and `.tasks`/`.lock` removal under `-RemoveSessions`.

## [3.9.0] - 2026-12-26

- Wait for delayed send controls and refuse to bypass a disabled button. Report `SUBMISSION_UNCONFIRMED` when the original text remains in an idle composer with no new turn. Preserve the draft and never resubmit. Track page confirmation separately from first answer text.
- Add `gemini_web_delegate` for local planning, single answers, independent analysis and synthesis, or drafting with critique and revision. Preview the plan with `plan_only` and bound sends with `max_calls`.
- Share one explicit project snapshot across isolated Task chats. Treat previous replies as untrusted data and reject oversized handoffs. Reuse existing queue, cancellation, status and interruption handling. Ordinary batches still never copy replies.
- Add host guidance for collaboration policies, final verification and local execution boundaries.
- Route translations and implementation requests by their intended output. Require explicit review intent under `review-only`. Pass `expected_strategy` from a preview to block a changed strategy before reading files or sending.
- Preserve the previous Windows backup when a host locks the live installation. Detect an installer running inside the plugin, report blocked directory moves and recover an interrupted upgrade from the newest saved copy.

## [3.8.1] - 2026-12-25

- Honor sync priority and queue deadlines. Exclude queue failures from both startup groups without changing historical request totals.
- Retry a loading Gemini page during health checks with up to nine seconds of backoff. Do not retry login or verification prompts.
- Give accepted cancellations precedence over late replies and result checks. Restore interrupted batch membership by opaque ID and position, without replaying sends or persisting user labels.

## [3.8.0] - 2026-12-25

- Add `gemini_web_batch_start` for 2–10 tasks with ordered dependencies, shared queue limits and per-item priorities. Waiting for prerequisites uses no browser slot.
- Poll or cancel a whole batch using `batch_id`. Retrieve full replies by individual `task_id`. A failed prerequisite skips dependent work without resending or copying replies into other prompts.
- Add optional `json_object` and `verified_review` checks. Keep the original reply on validation failure. Recover interrupted items individually after restart.
- Align the minimum MCP SDK version with the locked 1.32.3 release for schema validation. The installed dependency tree is unchanged.

## [3.7.0] - 2026-12-24

- Cut warm input and submission latency by combining editor and send-button selectors, replacing fixed post-typing sleeps with an in-page draft and send-button readiness check, using single-insert bulk typing for 2+ line prompts, skipping redundant warm-tab probes and repeated Neon Low menu opens, and disabling occluded-window background throttling on dedicated Chrome and Edge launches.
- Add opt-in smart routing with `routing_mode: "auto"` (or `GEMINI_DEFAULT_ROUTING_MODE=auto`) to route simple Q&A and translation to Chat + Helium and coding, math proofs, architecture reviews, diff audits and image tasks to Task + Neon (or Neon Medium/High when `ui_mode: "chat"` is specified), while keeping Task + Neon as the default, respecting explicit overrides and locking `ui_mode` on existing bound sessions (`UI_MODE_LOCKED_BY_SESSION`).
- Expand `gemini_web_metrics` with cold-start vs warm-start summaries, breakdowns by model, thinking level, UI mode and task type, slow-response and first-text-timeout rates, allowlisted failure stage/cause/error distributions, and optional cross-process anonymous persistence via `GEMINI_METRICS_FILE`.

## [3.6.1] - 2026-12-23

- Coordinate session keys, conversation IDs, CDP targets and tab slots between local MCP processes on one browser port. Recover locks only after the owning process exits.
- Restrict automatic navigation and idle cleanup to untouched plugin-created tabs. Preserve foreground tabs, ongoing generations, drafts and recognized attachment previews.
- Verify every prompt after typing and just before sending. Limit line-by-line fallback to a verified loss of line breaks.
- Report page-based `wait_reason` values while waiting for text, including connection and extraction failures. Preserve soft deadlines and never automatically resend.

## [3.6.0] - 2026-12-23

- Observe response changes with bounded polling as a fallback. Confirm stable text after 800 ms when the current turn, generation and completion controls agree. Keep the 2400 ms check for uncertain signals, attachments and reconnects.
- Reject a newer turn in the same conversation. Let the doctor check another Gemini tab when the first is still loading.
- Add opt-in local thinking selection with `thinking_level: "auto"` for Neon Chat. Task UI remains the default and manages its own thinking.
- Add `gemini_web_metrics` with page-observed timing percentiles, outcomes, reconnect recovery, incremental file reuse and applied settings for the last 100 finished requests. Statistics live in memory only.

## [3.5.1] - 2026-12-22

- Report the failure stage, cause, elapsed time and submission state for individual requests.
- Recheck task mode after a cold-start selection timeout. Stop on cancellation or conversation changes. Never replay a send.
- Resolve Windows short paths when checking Git roots and ranking changed files.
- Skip invalid and empty line slices before creating incremental fingerprints.
- Check structured findings against submitted ranges and diff hunks. Keep unverified findings with a warning.
- Run bounded Git commands asynchronously, preserve project request order and report context_pack_ms separately.
- Stage and verify Windows upgrades with pinned dependencies, configuration preservation, an exclusive lock and recovery on restart.
- Add Windows CI for MCP regression tests, clean installation, upgrade failures and rollback.

## [3.5.0] - 2026-12-22

- Opt into `smart` ordering or `incremental` reuse of explicitly supplied context files. The file budget includes Markdown framing. Truncated files never establish a reusable baseline.
- Scope a session to a Git worktree, branch (or detached commit) and task name with `project_root`. A branch change while queued stops the request.
- Use `review_structured` for validated findings, or add redacted inline instructions with `custom_template`. Preserve raw replies when validation fails.
- Retry transient Windows lock cleanup without repeating a completed session write.

## [3.4.2] - 2026-12-22

- Resume reading a submitted turn after a browser control connection drops. Recovery keeps the original tab reserved and verifies the tab, chat, prompt and turn count. It never sends the prompt again.
- Serialize local session updates across MCP processes. Increment turn counts inside the lock and report stale session bindings without overwriting them.
- Share editor and conversation selectors across page readiness checks, input and readback. Recognize both test ID spellings, skip hidden editors and expose more details in `gemini_web_doctor`.

### Included from 3.4.1 (first released in 3.4.2)

- Added stage timings for synchronous requests and background tasks. First text is measured when a poll sees a new answer on the page.
- Preserved the applied web mode, thinking setting, context and attachment summaries, rejection details and warnings on individual task results. File details stay out of task lists and recovery markers.
- Prompts of four or more lines use one verified insert. If the draft differs, the plugin clears it and retries line by line before sending. A second mismatch stops submission.
- Preserved paragraph boundaries and blank lines when reading back multiline questions and checking the submitted turn.

## [3.4.0] - 2026-12-21

### Added
- A bounded queue shares the configured tab limit across synchronous and background operations in one server. Independent jobs support priorities, aging and optional wait deadlines. Work for the same session or known conversation stays in submission order.
- Task status exposes queue position, phase, wait duration, and separate queued and running counts. Queued tasks can be removed immediately. Status and doctor report slot usage.
- After a restart, status reports interrupted tasks from metadata-only markers. The server never replays a previous request. Completed responses remain in memory.
- Offline tests cover overload, worker failures, cancellation, ordering, client disconnect, restart and the existing 11-tool MCP interface.

### Changed
- **Default task mode when calling Gemini (Web UI "任务" tab + MCP async task mode)**: New conversations now automatically select Gemini Web's `"任务"` (Task) composer tab (`ui_mode: "task"` default, configurable via `GEMINI_DEFAULT_UI_MODE=task|chat` or `ui_mode`), adapting model selection to `"任务"` mode's native deep-thinking menu and stripping `spark-thinking-steps` headers cleanly. Collaboration rules, skill runbook, and `gemini_web_ask` (`mode: "task"` default, configurable via `GEMINI_DEFAULT_CALL_MODE=task|sync`) also default to non-blocking background task execution.
- Keep dedicated Chrome/Edge running when MCP disconnects by connecting Playwright over the HTTP CDP endpoint after verifying WebSocket and profile ownership.
- Wait 30 minutes by default or indefinitely with `timeout_seconds: 0`. Keep active turns running after the deadline and expose live progress. Only allow model fallback before submission.
- Verify model selection after menu updates and check turn identity when a newly created chat replaces a provisional URL.
- Cleanly extract KaTeX/LaTeX inline (`$...$`) and block (`$$...$$`) formulas without duplicate MathML/HTML spans, avoid scraping stray thought-card text before answer Markdown renders, fix `gemini_web_status` Gemini tab filtering, and preserve explicit CLI flag precedence + `npm` exit-code checks in `install.ps1`.
- Concurrent requests share browser startup. A disconnected client no longer starts queued work.
- Run the regression suite with `npm --prefix server test` after installing server dependencies.

## [3.3.1] - 2026-12-21

### Fixed
- Start unbound sessions in a fresh chat, serialize same-key requests within each server, and reject missing reads. Enforce the tab cap before reuse and require a new response turn.
- Check cancellation before file selection, typing, submission and retries. Only the worker holding the tab may stop generation. Preserve terminal task states.
- Filter Git paths including detected renames before generating patch and stat output. Redact quoted field names and new prompt previews.
- Check the dedicated browser profile and loopback endpoint before connecting. Validate Gemini origins and chat paths before sending. Report profile verification failures in doctor.

Run the offline regression suite with `npm --prefix server test` after installing server dependencies.

## [3.3.0] - 2026-12-21

### Added
- **User-customizable division of labor**: Users can now tailor how tasks split between Antigravity and Gemini Web via `install.ps1 -CollabMode keep|balanced|gemini-first|review-only`, by editing `<plugin>/rules/AGENTS.local.md` (with bilingual presets in `templates/AGENTS.local.example.md`, stored outside `rules/` so unused templates are never auto-loaded), or via global `~/.gemini/GEMINI.md` and project `AGENTS.md`. Upgrades default to `-CollabMode keep` and preserve `rules/AGENTS.local.md` (backing up to `.bak` on explicit preset switches).
- **Image generation & editing preset (`generate_image`)**: Added built-in `generate_image` collaboration preset (8 presets total) and updated default division-of-labor rules and bilingual READMEs to delegate image generation and editing (`attachments` for source/reference images) to Gemini Web.

## [3.2.0] - 2026-12-21

### Added
- **Google Chrome + Microsoft Edge dual-browser support**: Auto-detects both Chrome and Edge across Windows/macOS/Linux, isolates profiles cleanly per browser (`chrome-gemini-profile` vs `edge-gemini-profile`), adds `GEMINI_BROWSER` (`auto`/`edge`/`chrome`) and `gemini_web_launch(browser=...)`, updates CDP ownership validation for both Chrome & Edge, and ships unified `scripts/launch-gemini-browser.ps1` (keeping `launch-gemini-edge.ps1` as a backwards-compatible wrapper).
- **Generated image reply extraction**: `extractTurns` now detects image-only Gemini Web replies (`naturalWidth >= 128`) and emits Markdown image links instead of waiting indefinitely for text.
- **Redesigned Antigravity × Gemini visuals**: Updated `assets/hero.png` to feature the 3D crystalline Antigravity arched A monolith bridged directly to the Gemini 4-point star monolith, paired with the custom fused Antigravity × Gemini smoked-glass `assets/logo.png`.

## [3.1.0] - 2026-12-21

### Fixed (P0 Reliability & Security)
- **Race-free tab allocation & zero lock leaks**: Serialized `acquireGeminiTab` via an in-process mutex queue, wrapped `page.goto()` in `try/catch` to release locks on navigation errors, cached target IDs via `WeakMap`, and added automatic `close`/`crash` cleanup listeners.
- **Singleton CDP connection reuse**: Replaced per-call `connectOverCDP` churn with a shared auto-reconnecting browser instance (`disconnected` handler + clean `SIGINT`/`SIGTERM` shutdown).
- **Fixed `session_key` model inheritance**: Removed eager parameter defaults in `runGeminiRequest` so resuming a session bound to `auto` or `helium` preserves its model instead of silently reverting to `neon`.
- **Edge CDP ownership verification**: Verified `/json/version` belongs to `Edg/` before connecting, and added Windows profile-lock diagnostics when an existing Edge instance holds the profile without remote debugging enabled.
- **Hardened secret & file safety**: Resolved symlinks via `fs.realpathSync`, blocked sensitive directories (`.ssh`, `.aws`, `.kube`, `.gnupg`, `edge-gemini-profile`), skipped binary files in `context_files`, and expanded secret redaction to database connection URIs and GCP JSON `private_key` fields.

### Added
- **`gemini_web_doctor` tool (11th MCP tool)**: One-call diagnostics & live DOM selector canary checking Node >=20, Edge binary, CDP ownership, login state, and live editor/model-picker/file-upload selectors.
- **Native `git_diff` context packing**: Pass `git_diff: { cwd, mode: "unstaged" | "staged" | "all" | "commit_range", ref }` directly to `gemini_web_ask` or `gemini_web_task_start` with automatic secret redaction and budget capping.
- **Idle tab reclamation**: Automatically closes excess idle Gemini tabs after 10 minutes while keeping one warm tab resident.
- **Non-destructive upgrade & uninstaller**: `install.ps1` now enforces Node >=20, preserves custom user `env` settings in `mcp_config.json` during upgrades, and pairs with a new `uninstall.ps1` (preserving your Edge login profile by default).
- **Light & dark theme-aware release page**: Redesigned `assets/banner-dark.svg` and `assets/banner-light.svg` using single `<text><tspan>` typography (zero cross-OS overlap), added English `README.md` + Chinese `README.zh-CN.md`, vertical grouped Mermaid architecture diagram, value comparison table, and 30-second verification prompt.

## [3.0.0] - 2026-12-21

### Added
- Modular MCP server (`index.mjs`, `edge-browser.mjs`, `context-packer.mjs`, `session-store.mjs`) with 10 MCP tools.
- Dedicated isolated Microsoft Edge profile on loopback-only CDP (`127.0.0.1:9333`) for persistent native Windows login.
- Async background tasks (`gemini_web_task_start`, `gemini_web_task_status`, `gemini_web_task_cancel`) with 3-tab pool.
- `session_key` persistence, sidebar history search (`gemini_web_list_chats`), and multi-turn Markdown reader (`gemini_web_read_chat`).
- Native multimodal file/image uploads (`attachments`), local `context_files` line-range packing with automatic secret redaction, 7 built-in collaboration presets, and Neon high-thinking default with optional `fallback_model` stall recovery.
- UTF-8 without BOM fix in `install.ps1`.
