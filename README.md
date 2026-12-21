<div align="center">

<img src="./assets/banner.svg" alt="Gemini Collab Edge Pro Banner" width="100%" />

<br />

[![Release](https://img.shields.io/badge/release-v3.0.0-38BDF8?style=flat-square)](https://github.com/wangjin114/gemini-collab/releases)
[![License](https://img.shields.io/badge/license-MIT-34D399?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20Edge-22D3EE?style=flat-square)](#快速安装)
[![Protocol](https://img.shields.io/badge/MCP-10%20Tools-0EA5E9?style=flat-square)](#mcp-工具一览)
[![Node](https://img.shields.io/badge/node-%3E%3D20-10B981?style=flat-square)](#快速安装)

<p>
  <strong>让 Antigravity 与 Gemini 网页版真正分工干活。</strong><br />
  基于隔离 Microsoft Edge 持久登录，原生支持异步三标签并发、图片与文件多模态直传、代码上下文自动脱敏打包与卡顿降级自愈。
</p>

<p>
  <a href="#核心特性">核心特性</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#快速安装">快速安装</a> ·
  <a href="#双端实质分工">双端分工</a> ·
  <a href="#mcp-工具一览">MCP 工具</a> ·
  <a href="#安全与边界">安全边界</a>
</p>

</div>

---

## 核心特性

| 能力模块 | 解决的痛点 | 实现效果 |
| :--- | :--- | :--- |
| **Windows 持久登录** | 网页 Cookie 定期轮换、手动复制 cURL 繁琐 | 使用独立 Edge 配置目录，浏览器自身维持和轮换会话，一次登录长期有效 |
| **异步三标签并发池** | 深度思考耗时长，同步等待阻塞本地开发 | `gemini_web_task_start` 后台派发，最多 3 个并行标签页，本地与云端并行推进 |
| **原生多模态文件直传** | 纯文本桥接无法直接分析截图、设计稿与 PDF | `attachments` 直接上传本机 PNG/JPG/PDF/CSV/源码，不弹系统文件框 |
| **本地上下文打包与脱敏** | 粘贴长代码既费主额度又容易误发密钥 | `context_files` 支持 `path:start-end` 切片读取，自动屏蔽 API Key、Token、JWT 与私钥 |
| **默认 Neon 高思考 + 自愈** | 深度模型偶发卡在思考态无输出 | 默认启用 `neon` + `high` 思考等级；配置 `fallback_model` 可在卡顿超限时自动降级重试 |
| **会话键自动续聊与历史检索** | 跨轮对话要手动记链接、难查历史 | `session_key` 持久化绑定远程会话，支持侧边栏关键词搜索与多轮 Markdown 回读 |
| **7 套协作角色模板** | 每次都要重复写冗长系统提示 | 内置 `draft_code`、`draft_tests`、`draft_docs`、`review_diff`、`arch_critique`、`bug_diagnosis`、`multimodal_ui` |

---

## 系统架构

```mermaid
flowchart LR
    U[用户需求] --> AGY[Antigravity<br/>本地主控与唯一写手]
    AGY -->|MCP Stdio| MCP[gemini-collab_edge<br/>10 MCP Tools]
    MCP --> PACK[context-packer.mjs<br/>切片打包 + 密钥脱敏 + 敏感文件拦截]
    MCP --> STORE[session-store.mjs<br/>session_key 持久映射 + 异步任务队列]
    MCP -->|127.0.0.1:9333 CDP| EDGE[隔离 Microsoft Edge<br/>最多 3 个并行标签页]
    EDGE --> WEB[gemini.google.com<br/>独立网页端额度 · Neon 高思考]
    WEB -->|纯净 Markdown| AGY
    AGY --> VERIFY[本地落盘 · 构建 · 测试 · Git]
```

---

## 快速安装

### 环境要求

- Windows 10 / 11
- Node.js 20 或以上版本
- 系统自带 Microsoft Edge

### 一键部署

```powershell
git clone https://github.com/wangjin114/gemini-collab.git
cd gemini-collab
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

安装脚本会自动完成以下动作：

1. 将插件部署到 `%USERPROFILE%\.gemini\config\plugins\gemini-collab`。
2. 自动生成无 BOM 的本机 `mcp_config.json`，适配当前机器的 `node.exe` 与配置目录路径。
3. 自动安装 `@modelcontextprotocol/sdk` 与 `playwright-core` 依赖（不下载额外浏览器内核）。

### 首次登录（仅需一次）

1. 重启 Antigravity 或刷新插件列表，确认 `Gemini Collab (Edge Pro)` 已启用。
2. 运行启动脚本拉起专属隔离 Edge 窗口，并在页面中正常登录一次 Google 账号：

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\gemini-collab\scripts\launch-gemini-edge.ps1"
```

登录后会话会持久保存在 `%USERPROFILE%\.gemini\edge-gemini-profile`，与你日常使用的 Edge 浏览器完全隔离。

---

## 双端实质分工

插件内置全局分工规则 [`rules/AGENTS.md`](./rules/AGENTS.md) 与操作手册 [`skills/gemini-collab/SKILL.md`](./skills/gemini-collab/SKILL.md)：

| 角色 | 承担工作 |
| :--- | :--- |
| **Gemini 网页版**（独立网页端额度） | 基于 `context_files` 起草新模块与单元测试初稿、撰写技术方案与 README、通过 `attachments` 做截图 UI 审查、异步并行处理文档与调研支线、交付前独立 Diff 与架构评审 |
| **Antigravity**（本地唯一执行官） | 拆解需求、直接处理 1–2 文件简单修改、挑选脱敏上下文、复核并落盘全部代码与文档、运行终端命令与测试构建、管理 Git 并完成最终验收 |

---

## MCP 工具一览

服务注册名：`gemini-collab_edge`

| 工具名 | 核心用途 | 关键参数 |
| :--- | :--- | :--- |
| `gemini_web_status` | 检查专属 Edge、登录态、当前模型、并发标签数与可选页面截图诊断 | `screenshot_path` |
| `gemini_web_launch` | 拉起或复用专属隔离 Edge 窗口 | `url` |
| `gemini_web_ask` | 同步对话，默认 Neon 高思考，返回纯净 Markdown | `prompt`, `preset`, `context_files`, `attachments`, `session_key`, `model`, `thinking_level`, `fallback_model` |
| `gemini_web_task_start` | 派发异步后台任务到独立标签页，支持并行干活 | 同上 + `dedicated_tab`, `wait_seconds` |
| `gemini_web_task_status` | 查询指定 `task_id` 进度与结果，或列出近期任务 | `task_id`, `wait_seconds` |
| `gemini_web_task_cancel` | 取消运行中的异步任务并点击页面停止按钮 | `task_id` |
| `gemini_web_list_chats` | 按关键词检索侧边栏历史对话与已绑定 `session_key` | `keyword`, `limit` |
| `gemini_web_read_chat` | 按链接或 `session_key` 回读最近多轮纯净 Markdown | `conversation_url`, `session_key`, `max_turns` |
| `gemini_web_read_last` | 读取当前标签页最新一条回复 | 无 |
| `gemini_web_new_chat` | 开启新对话并可选清空指定 `session_key` 绑定 | `session_key` |

### 环境变量配置

可在生成的 `mcp_config.json` 中调整默认行为：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GEMINI_EDGE_PORT` | `9333` | 本机回环调试端口（固定绑定 `127.0.0.1`） |
| `GEMINI_EDGE_PROFILE` | `%USERPROFILE%\.gemini\edge-gemini-profile` | 专属隔离 Edge 配置目录 |
| `GEMINI_DEFAULT_MODEL` | `neon` | 默认模型模式（`neon` / `auto` / `helium`） |
| `GEMINI_DEFAULT_THINKING` | `high` | Neon 默认思考等级（`high` / `medium` / `low`） |
| `GEMINI_MAX_TABS` | `3` | 允许的最大并行标签页上限（1–4） |

---

## 目录结构

```text
gemini-collab/
├── assets/
│   ├── banner.svg             # 仓库顶部横幅
│   └── logo.svg               # Antigravity 插件图标
├── plugin.json                # 插件清单
├── mcp_config.example.json    # MCP 配置参考模板
├── install.ps1                # Windows 一键部署脚本
├── rules/AGENTS.md            # 双端实质分工全局规则
├── skills/gemini-collab/      # Antigravity 协作技能手册
├── scripts/
│   └── launch-gemini-edge.ps1 # 专属 Edge 启动脚本
└── server/
    ├── package.json
    ├── index.mjs              # MCP 入口与 10 工具路由
    ├── edge-browser.mjs       # Edge CDP、三标签池、上传与 2026 DOM 提取
    ├── context-packer.mjs     # 行号切片打包、密钥脱敏与 7 套协作模板
    └── session-store.mjs      # session_key 持久化与异步任务队列
```

---

## 安全与边界

- **仅监听本机回环**：调试端口严格绑定 `127.0.0.1`，不对外网或局域网暴露。
- **不碰主浏览器**：完全使用独立 `--user-data-dir`，不读取、不解密日常浏览器 Cookie。
- **人工处理校验**：遇到登录页、二次验证或人机校验时立即暂停返回状态，交由用户在可见 Edge 窗口本人操作，绝不绕过校验。
- **双重防泄密**：自动拦截 `.env`、`cookie.txt`、`oauth_creds.json`、`*.pem`、`*.key`、`id_rsa` 等敏感文件，并对所有发送内容自动执行密钥与私钥块脱敏。

---

## License

基于 [MIT License](./LICENSE) 开源。
