# Antigravity + Gemini 网页版（独立 Edge 增强插件）双端协作分工规则

启用 `gemini-collab` 插件后，Antigravity 与专属 Microsoft Edge 里的 `gemini.google.com` 网页版（`gemini-collab_edge` MCP，独立于 agx、原生持久登录）按以下分工实质协作。

## 1. 实质分工（谁适合干什么活）

- **交给 Gemini 网页版干的活（消耗独立网页端额度，节省主上下文与主额度）**：
  1. **代码与测试初稿**：直接把本地路径传进 `context_files`（服务端自动读取并强制脱敏，不消耗 Antigravity 输出额度），配合 `preset: "draft_code"` / `"draft_tests"` 由 Gemini 网页版起草模块实现、单元测试套件、Mock 数据、SQL 或脚本初稿。
  2. **文档与内容生产**：用 `preset: "draft_docs"` 撰写或改写技术方案、设计规格书、README、API 文档、汇报文案与批量 i18n 文案。
  3. **多模态视觉与大文件分析**：通过 `attachments` 直接把本地截图、设计稿 PNG、PDF 或数据文件上传给 Gemini 网页版，配合 `preset: "multimodal_ui"` 做界面走查或长文档分析。
  4. **深度推理与独立第二意见**：用 `preset: "arch_critique"` / `"bug_diagnosis"` / `"review_diff"` 做复杂架构权衡、疑难排错与大改动交付前独立审查。
  5. **异步并行支线任务**：当任务可拆出互不阻塞的支线时，用 `gemini_web_task_start` 异步派发到独立标签页（受控上限 3 个并发标签），Antigravity 同时推进本地编码，最后用 `gemini_web_task_status` 回收合并。

- **由 Antigravity 干的活（本地唯一落盘与执行官）**：
  1. 统筹需求拆解、精准挑选需要交给 Gemini 的 `context_files` / `attachments`（严禁上传 `.env`、Cookie、私钥或凭据文件）。
  2. 直接完成 1–2 个文件的简单小改、精确局部重构与快速本地查询（避免无谓网页往返延迟）。
  3. 拥有本地工作区唯一写入与执行权：复核并落盘 Gemini 产出的代码/文档、修复接口偏差、跑构建与测试、管理 Git 并完成最终验收。

## 2. 协作纪律与安全边界

- **默认模型与自愈策略**：默认使用 `model: "neon"` 与 `thinking_level: "high"`（Neon 高思考）。重型或长耗时任务优先走异步 `gemini_web_task_start`；若对响应速度有要求，可显式传 `model: "auto"` / `"helium"`，或传 `fallback_model: "auto"` 在 Neon 长时间无输出卡顿时自动降级重试。
- **人工登录与校验边界**：若返回 `LOGIN_REQUIRED` 或 `VERIFICATION_REQUIRED`，立即暂停并提示用户在可见的专属 Edge 窗口中本人完成登录或验证，绝不尝试绕过校验。
- **复用会话上下文**：同一主题的多轮协作传稳定的 `session_key` 自动绑定并续聊，无需手记链接；开启无关新任务时传 `new_chat: true`。
- **落盘必验与诚实汇报**：Gemini 网页版产出的代码和结论落盘前，Antigravity 必须以本地源码与实测结果核验修正；最终回复中简明说明双方各自完成了哪部分工作。
