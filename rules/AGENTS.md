# Antigravity + Gemini 网页版（Chrome / Edge 独立增强插件）双端协作分工规则

启用 `gemini-collab` 插件后，Antigravity 与专属隔离 Google Chrome 或 Microsoft Edge 里的 `gemini.google.com` 网页版（`gemini-collab_edge` MCP，原生持久登录）按以下默认分工实质协作。用户可随时按第 2 节自定义调整分工。

## 1. 默认实质分工（谁适合干什么活）

- **交给 Gemini 网页版干的活（消耗独立网页端额度，节省主上下文与主额度）**：
  1. **代码与测试初稿**：直接把本地路径传进 `context_files`（服务端自动读取、过滤二进制并强制脱敏，不消耗 Antigravity 输出额度），配合 `preset: "draft_code"` / `"draft_tests"` 由 Gemini 网页版起草模块实现、单元测试套件、Mock 数据、SQL 或脚本初稿。
  2. **文档与内容生产**：用 `preset: "draft_docs"` 撰写或改写技术方案、设计规格书、README、API 文档、汇报文案与批量 i18n 文案。
  3. **图像生成与图像编辑**：需要生图或改图时，优先通过 `gemini-collab_edge` 配合 `preset: "generate_image"`（改图时通过 `attachments` 传入原图或参考图）交由 Gemini 网页版完成；仅在 Gemini 网页版额度不足或服务不可用时如实说明原因并改用备用方案。
  4. **多模态视觉与大文件分析**：通过 `attachments` 直接把本地截图、设计稿 PNG、PDF 或数据文件上传给 Gemini 网页版，配合 `preset: "multimodal_ui"` 做界面走查或长文档分析。
  5. **一键 Diff 审查与深度推理**：用 `git_diff` 参数直接把本地仓未暂存/已暂存/提交区间的脱敏 Diff 喂给 Gemini，配合 `preset: "review_diff"` / `"arch_critique"` / `"bug_diagnosis"` 做独立审查、架构挑刺与疑难排错。
  6. **异步并行支线任务**：当任务可拆出互不阻塞的支线时，用 `gemini_web_task_start` 异步派发到独立标签页（受控上限 3 个并发标签），Antigravity 同时推进本地编码，最后用 `gemini_web_task_status` 回收合并。

- **由 Antigravity 干的活（本地唯一落盘与执行官）**：
  1. 统筹需求拆解、精准挑选需要交给 Gemini 的 `context_files` / `git_diff` / `attachments`（严禁上传 `.env`、Cookie、私钥、`.ssh`/`.aws` 或凭据文件）。
  2. 直接完成 1–2 个文件的简单小改、精确局部重构与快速本地查询（若用户自定义了 `gemini-first` 或全局规则要求每次任务都协作，则以用户自定义分工为准）。
  3. 拥有本地工作区唯一写入与执行权：复核并落盘 Gemini 产出的代码、文档与图片，修复接口偏差、跑构建与测试、管理 Git 并完成最终验收。

## 2. 自定义分工（用户可自由调整，升级不覆盖）

用户可随时按需调整 Antigravity 与 Gemini 网页版的分工边界，以下覆盖方式均生效（若规则冲突，范围更具体或用户明确指定的规则优先）：

1. **项目级覆盖**：在当前项目根目录的 `AGENTS.md` 或 `.agents/rules/` 中写明本项目分工。
2. **全局个人规则**：在 `~/.gemini/GEMINI.md` 中写明跨项目生效的全局分工（例如强制每次任务与全部生图都优先走 Gemini 网页版）。
3. **插件本地覆盖**：编辑已安装插件目录下的 `rules/AGENTS.local.md`（参考 `templates/AGENTS.local.example.md`），升级插件时 `install.ps1` 默认 `-CollabMode keep` 不会覆盖该文件。

也可在安装或升级时通过参数一键切换内置分工模式：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -CollabMode gemini-first
# 可选值：keep（默认保留现有自定义）| balanced（均衡默认）| gemini-first（Gemini 优先/省额度）| review-only（仅审查与视觉生图）
```

## 3. 协作纪律与安全边界

- **默认模型与自愈策略**：新会话默认使用 `model: "neon"` 与 `thinking_level: "high"`（Neon 高思考）；续聊已绑定 `session_key` 时自动继承原会话模型。重型或长耗时任务优先走异步 `gemini_web_task_start`；若对速度敏感，可显式传 `model: "auto"` / `"helium"`，或传 `fallback_model: "auto"` 在 Neon 零输出思考卡顿时自动降级重试。
- **异常先跑自检**：如遇端口冲突、选择器失效或状态异常，优先调用 `gemini_web_doctor` 获取结构化诊断报告。
- **人工登录与校验边界**：若返回 `LOGIN_REQUIRED` 或 `VERIFICATION_REQUIRED`，立即暂停并提示用户在可见的专属 Chrome 或 Edge 窗口中本人完成登录或验证，绝不尝试绕过校验。
- **落盘必验与诚实汇报**：Gemini 网页版产出的代码、文档、图片和结论落盘前，Antigravity 必须以本地源码与实测结果核验修正；最终回复中简明说明双方各自完成了哪部分工作。
