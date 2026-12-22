# Gemini Collab — Local Division of Labor Overrides / 本地分工覆盖模板

Copy the single preset block you want into `rules/AGENTS.local.md` inside the installed plugin directory (`~/.gemini/config/plugins/gemini-collab/rules/AGENTS.local.md`), or run:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -CollabMode gemini-first
```

Available `-CollabMode` values: `keep` (default on upgrade), `balanced`, `gemini-first`, `review-only`.
`install.ps1` defaults to `-CollabMode keep` and will never overwrite your existing `rules/AGENTS.local.md`.

只保留下方其中一个预设块并写入 `rules/AGENTS.local.md`（或通过 `install.ps1 -CollabMode <mode>` 一键切换）。升级插件时默认保留你的本地分工文件，不会被覆盖。

---

## Preset 1: `balanced`（均衡默认）

- Delegate module/unit-test drafts (`draft_code`, `draft_tests`), technical docs (`draft_docs`), image generation/editing (`generate_image`), multimodal/UI reviews (`multimodal_ui`), and diff/architecture critiques (`review_diff`, `arch_critique`, `bug_diagnosis`) to Gemini Web in async task mode by default (`gemini_web_task_start` + `gemini_web_task_status`).
- Handle 1–2 file small edits, quick local queries, builds, tests, Git operations, and final verification directly in Antigravity.
- 均衡模式：代码与测试初稿、文档、生图与改图、多模态走查和 Diff 审查默认以异步任务模式（`gemini_web_task_start` + `gemini_web_task_status`）交给 Gemini 网页版；1–2 个文件的小改、本地查询、构建测试与落盘由 Antigravity 直接完成。

---

## Preset 2: `gemini-first`（Gemini 优先 / 最大化省额度）

- Route every task—including small edits, refactoring plans, and all image generation/editing (`generate_image`, with `attachments` for edits)—to Gemini Web via `gemini-collab_edge` in task mode by default (`gemini_web_task_start` + `gemini_web_task_status`), overriding the default rule that skips Gemini Web for small changes.
- Only fall back to Antigravity local execution or built-in image tools if Gemini Web quota is insufficient or the service is unavailable (state the reason honestly).
- Never send `.env`, credentials, private keys, or cookies to Gemini Web.
- Gemini 优先模式：所有任务（含小改动与全部生图/改图）优先交给 Gemini 网页版协作处理；仅在 Gemini 网页版额度不足或服务不可用时诚实说明原因并切回本地完成。严禁上传凭据与私钥。

---

## Preset 3: `review-only`（仅审查与视觉生图）

- Antigravity writes and edits all code, tests, and documentation directly.
- Use Gemini Web in task mode by default (`gemini_web_task_start` + `gemini_web_task_status`) for independent diff/architecture/bug reviews (`review_diff`, `arch_critique`, `bug_diagnosis`), multimodal UI inspection (`multimodal_ui`), and image generation/editing (`generate_image`).
- 仅审查与视觉模式：代码、测试与文档均由 Antigravity 直接编写；仅将独立代码审查、架构诊断、UI 走查与生图/改图交给 Gemini 网页版。

---

## Custom / 自定义

<!-- Copy this section to rules/AGENTS.local.md and write your own routing rules -->
- Delegate to Gemini Web:
  - Image generation & editing (`preset: "generate_image"`)
  - ...
- Keep in Antigravity:
  - Local file writes, builds, tests, Git operations
  - ...
