# Gemini Collab (Edge Pro) — Antigravity Plugin

独立于 `agx` 的 Antigravity + Gemini 网页版双端协作插件（v3.0）：在 Windows 上通过隔离的 Microsoft Edge 用户配置目录与本机回环调试协议（`127.0.0.1`）实现一次登录、长期保持网页登录态，同时提供异步多标签并行任务、多模态文件直传、代码上下文自动打包脱敏和协作分工规则。

## 核心能力

- **Windows 原生持久登录**：使用隔离 Edge 配置目录（`%USERPROFILE%\.gemini\edge-gemini-profile`），不碰日常浏览器，不导出或破解 Cookie，由 Edge 自身按正常网页机制持续维护登录态；遇登录或校验页立即暂停并交由人工在可见窗口处理。
- **异步后台任务与受控并发**：支持 `gemini_web_task_start` / `gemini_web_task_status` / `gemini_web_task_cancel` 与最多 3 个并行标签页的标签池，长任务后台跑，Antigravity 本地继续干活。
- **会话键自动续聊与历史检索**：支持 `session_key` 本地持久化自动绑定远程会话，支持 `gemini_web_list_chats` 按关键词检索侧边栏历史对话与 `gemini_web_read_chat` 多轮回读。
- **原生本地文件与图片多模态直传**：通过 `attachments` 直接上传本地 PNG/JPG 截图、PDF、CSV 或代码文件到 Gemini 网页版。
- **本地上下文自动打包与强制脱敏**：通过 `context_files` 传入文件路径或 `path:start-end` 行号切片，由本地 MCP 服务端直接读取并自动屏蔽 API Key、Token、密码、JWT 与私钥块，同时拦截 `.env`、`cookie.txt`、私钥等敏感文件。
- **默认 Neon 高思考与可选卡顿降级**：默认切换为 `neon` + `high` 思考等级，并支持传 `fallback_model: "auto"` 在思考超时无输出时自动切换重试。
- **7 套协作角色模板**：内置 `draft_code`、`draft_tests`、`draft_docs`、`review_diff`、`arch_critique`、`bug_diagnosis`、`multimodal_ui`。

## 快速安装（Windows）

需要 Node.js 20+ 与系统自带 Microsoft Edge：

```powershell
git clone https://github.com/wangjin114/gemini-collab.git
cd gemini-collab
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

安装脚本会自动把插件部署到 `%USERPROFILE%\.gemini\config\plugins\gemini-collab`，安装 MCP 依赖并生成适配当前机器路径的 `mcp_config.json`。

## 首次使用

1. 重启 Antigravity 或刷新插件列表，确认 `gemini-collab` 已启用。
2. 运行一次启动脚本，在弹出的专属 Edge 窗口中正常登录一次 `https://gemini.google.com/app`：

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\gemini-collab\scripts\launch-gemini-edge.ps1"
```

## MCP 工具清单（`gemini-collab_edge`）

| 工具名 | 作用 |
| :--- | :--- |
| `gemini_web_status` | 检查专属 Edge 状态、登录态、当前模型、并发标签数与可选页面截图诊断 |
| `gemini_web_launch` | 拉起或复用专属 Edge 窗口 |
| `gemini_web_ask` | 同步对话（支持 `preset`、`context_files`、`attachments`、`session_key`、`model`、`thinking_level`、`fallback_model`） |
| `gemini_web_task_start` | 派发异步后台任务到独立标签页 |
| `gemini_web_task_status` | 查询异步任务状态或列出近期任务 |
| `gemini_web_task_cancel` | 取消运行中的异步任务并点击页面停止按钮 |
| `gemini_web_list_chats` | 按关键词列出侧边栏历史对话与已绑定 `session_key` |
| `gemini_web_read_chat` | 读取指定会话链接或 `session_key` 的最近多轮纯净 Markdown |
| `gemini_web_read_last` | 读取当前标签页最新一条回复 |
| `gemini_web_new_chat` | 开启新对话并可选重置 `session_key` |

## 架构目录

```text
gemini-collab/
├── plugin.json                # Antigravity 插件清单
├── mcp_config.example.json    # MCP 配置模板（install.ps1 自动生成本机配置）
├── install.ps1                # Windows 一键安装脚本
├── rules/AGENTS.md            # 双端实质分工全局规则
├── skills/gemini-collab/      # Antigravity 协作操作手册
├── scripts/                   # 专属 Edge 启动脚本
└── server/
    ├── package.json
    ├── index.mjs              # MCP 工具路由与协议入口
    ├── edge-browser.mjs       # Edge CDP、多标签池、上传与 2026 DOM 提取
    ├── context-packer.mjs     # 本地上下文打包、密钥脱敏与角色模板
    └── session-store.mjs      # session_key 持久化与异步任务队列
```

## 安全与边界说明

- 调试端口仅绑定本机回环地址 `127.0.0.1`，不对外网或局域网暴露。
- 不解密主浏览器 Cookie，不绕过 Google 登录、二次验证或人机校验。
- 自动拦截 `.env`、`cookie.txt`、`oauth_creds.json`、`*.pem`、`*.key` 等敏感文件，并对发送内容执行密钥正则脱敏。

## License

MIT
