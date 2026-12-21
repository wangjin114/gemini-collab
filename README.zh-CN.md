<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
  <img alt="Gemini Collab Edge Pro 横幅" src="./assets/banner-dark.svg" width="100%" />
</picture>

<br />

[![Release](https://img.shields.io/badge/release-v3.1.0-0284C7?style=flat-square)](https://github.com/wangjin114/gemini-collab/releases)
[![License](https://img.shields.io/badge/license-MIT-059669?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20Edge-0891B2?style=flat-square)](#快速安装)
[![MCP](https://img.shields.io/badge/MCP-11%20Tools-0EA5E9?style=flat-square)](#mcp-工具一览)
[![Node](https://img.shields.io/badge/node-%3E%3D20-10B981?style=flat-square)](#快速安装)

<p>
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

<p>
  <strong>让 Antigravity 与 Gemini 网页版真正组成双端工程小队。</strong><br />
  在隔离的 Microsoft Edge 配置档里一次登录长期保持，将代码与单测起草、多模态截图走查、Git Diff 独立审查异步分流到独立的网页端额度，本地开发零阻塞。
</p>

<p>
  <a href="#为什么选择-gemini-collab">方案对比</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#快速安装">快速安装</a> ·
  <a href="#mcp-工具一览">MCP 工具</a> ·
  <a href="#安全与边界">安全边界</a> ·
  <a href="./CHANGELOG.md">更新日志</a>
</p>

</div>

---

## 为什么选择 Gemini Collab？

| 对比维度 | 手动复制粘贴 | 按量付费 API Key | Gemini Collab (Edge Pro) |
| :--- | :--- | :--- | :--- |
| **额度来源** | 网页端订阅 | 额外按 Token 计费 | 复用已有 Gemini 网页端独立额度，不消耗 Antigravity 主额度 |
| **Windows 持久登录** | 频繁切窗口 | 静态 Key | 隔离 Edge 配置目录原生维持会话，零 Cookie 破解 |
| **并行与上下文打包** | 人工复制、阻塞流程 | 需自行拼装上下文 | 最多 3 个异步并发标签 + 原生 `git_diff` / `context_files` 自动脱敏打包 |
| **多模态文件分析** | 手动拖拽 | 需写上传/转码逻辑 | `attachments` 一键直传本地 PNG/PDF/CSV/源码 |

---

## 核心能力

- **Windows 原生持久登录**：独立 `--user-data-dir` 配置目录配合本机回环调试协议（`127.0.0.1:9333`），在可见 Edge 窗口正常登录一次即由浏览器自身持续维护会话，完全不碰日常 Edge。
- **无竞态三标签异步池**：`gemini_web_task_start` 后台派发任务，内置互斥分配队列与异常锁释放，支持最多 3 个并行标签页，多余空闲标签超过 10 分钟自动回收释放内存。
- **原生 `git_diff` 与 `context_files` 脱敏打包**：直接传入本地仓库 `git_diff` 或 `path:start-end` 切片，由 MCP 服务端本地读取（不消耗 Antigravity 输出额度），自动解析软链接、拦截敏感目录（`.ssh`/`.aws`/`.kube`/`edge-gemini-profile`）与二进制文件，并屏蔽 API Key、JWT、数据库连接串和私钥块。
- **多模态图片与文件直传**：通过 `attachments` 直接上传本地界面截图、设计稿、PDF 或数据文件，配合 `multimodal_ui` 模板直接做视觉走查。
- **默认 Neon 高思考 + 续聊模型继承 + 卡顿自愈**：新会话默认 `neon` + `high` 思考等级；续聊 `session_key` 自动继承原模型；可选 `fallback_model` 在零输出思考卡顿时自动降级重试。
- **一键自检与 DOM 金丝雀（`gemini_web_doctor`）**：一次调用检查 Node >= 20、Edge 路径、CDP 端口归属（`Edg/`）、登录态以及输入框/模型菜单/文件上传选择器是否全部命中。
- **7 套协作角色模板**：内置 `draft_code`、`draft_tests`、`draft_docs`、`review_diff`、`arch_critique`、`bug_diagnosis`、`multimodal_ui`。

---

## 系统架构

```mermaid
flowchart TB
    subgraph LOCAL["本地主控层（Antigravity + MCP）"]
        direction LR
        AGY["Antigravity<br/>本地唯一写手 · 终端 · 测试 · Git"]
        MCP["gemini-collab_edge MCP<br/>11 个工具 · 单例 CDP 复用"]
        PACK["context-packer.mjs<br/>git_diff · 行切片 · 密钥脱敏"]
        STORE["session-store.mjs<br/>session_key 映射 · 异步任务队列"]
        AGY <--> MCP
        MCP --> PACK
        MCP --> STORE
    end

    subgraph EDGE["隔离 Edge 运行层（127.0.0.1:9333）"]
        direction LR
        POOL["无竞态三标签并发池<br/>空闲标签自动回收"]
        WEB["gemini.google.com<br/>Neon 高思考 · 附件直传 · Markdown 提取"]
        POOL <--> WEB
    end

    MCP <-->|本机回环 CDP| POOL
```

---

## 快速安装

### 环境要求

- Windows 10 / 11
- Node.js 20 或以上版本
- 系统自带 Microsoft Edge

### 1. 一键安装或无损升级

```powershell
git clone https://github.com/wangjin114/gemini-collab.git
cd gemini-collab
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

`install.ps1` 会校验 Node >= 20、部署插件到 `%USERPROFILE%\.gemini\config\plugins\gemini-collab`、写入无 BOM 的 `mcp_config.json`，并在重复运行升级时自动保留你自定义的端口、模型与并发环境变量。

### 2. 首次登录（仅需一次）

1. 重启 Antigravity 或在插件页开关一次 **Gemini Collab (Edge Pro)** 以加载服务。
2. 运行启动脚本拉起专属隔离 Edge 窗口，正常登录一次 `https://gemini.google.com/app`：

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\gemini-collab\scripts\launch-gemini-edge.ps1"
```

### 3. 30 秒首条验收指令

在 Antigravity 新对话里直接发送下面这句即可完成全链路自检：

```text
运行 gemini_web_doctor 检查我的 Gemini Collab Edge 连接、登录状态和页面选择器是否全部正常。
```

如需卸载（默认保留你的 Edge 登录目录，可加 `-RemoveProfile` 一并清理）：

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

---

## 双端实质分工

插件内置全局规则 [`rules/AGENTS.md`](./rules/AGENTS.md) 与操作手册 [`skills/gemini-collab/SKILL.md`](./skills/gemini-collab/SKILL.md)：

| 角色 | 承担工作 |
| :--- | :--- |
| **Gemini 网页版**（独立网页端额度） | 基于 `context_files` 起草新模块与单测、撰写方案与 README、通过 `attachments` 审查页面截图、通过 `git_diff` 做交付前独立 Diff 审查、并行承担文档与调研支线 |
| **Antigravity**（本地唯一执行官） | 拆解需求、直接完成 1–2 文件常规小改、挑选脱敏上下文、复核并落盘全部代码与文档、跑构建与测试、管理 Git 并完成最终验收 |

---

## MCP 工具一览

服务注册名：`gemini-collab_edge`

| 工具名 | 核心用途 | 关键参数 |
| :--- | :--- | :--- |
| `gemini_web_doctor` | 一键环境自检与实时 DOM 选择器金丝雀检测 | 无 |
| `gemini_web_status` | 检查专属 Edge、登录态、当前模型、并发标签数与可选页面截图诊断 | `screenshot_path` |
| `gemini_web_launch` | 拉起或复用专属隔离 Edge 窗口 | `url` |
| `gemini_web_ask` | 同步对话（默认 Neon 高思考；续聊继承绑定模型） | `prompt`, `preset`, `context_files`, `git_diff`, `attachments`, `session_key`, `model`, `thinking_level`, `fallback_model` |
| `gemini_web_task_start` | 派发异步后台任务到三标签并发池 | 同上 + `dedicated_tab`, `wait_seconds` |
| `gemini_web_task_status` | 查询指定 `task_id` 进度与结果，或列出近期任务 | `task_id`, `wait_seconds` |
| `gemini_web_task_cancel` | 取消运行中的异步任务并点击页面停止按钮 | `task_id` |
| `gemini_web_list_chats` | 按关键词检索侧边栏历史对话与已绑定 `session_key` | `keyword`, `limit` |
| `gemini_web_read_chat` | 按链接或 `session_key` 回读最近多轮纯净 Markdown | `conversation_url`, `session_key`, `max_turns` |
| `gemini_web_read_last` | 读取当前标签页最新一条回复 | 无 |
| `gemini_web_new_chat` | 开启新对话并可选清空指定 `session_key` 绑定 | `session_key` |

### 环境变量配置

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GEMINI_EDGE_PORT` | `9333` | 本机回环调试端口（严格绑定 `127.0.0.1`） |
| `GEMINI_EDGE_PROFILE` | `%USERPROFILE%\.gemini\edge-gemini-profile` | 专属隔离 Edge 配置目录 |
| `GEMINI_DEFAULT_MODEL` | `neon` | 默认模型模式（`neon` / `auto` / `helium`） |
| `GEMINI_DEFAULT_THINKING` | `high` | Neon 默认思考等级（`high` / `medium` / `low`） |
| `GEMINI_MAX_TABS` | `3` | 最大并行标签页上限（1–4） |

---

## 安全与边界

- **回环隔离与浏览器归属校验**：调试端口仅绑定 `127.0.0.1`，连接前验证归属为 Microsoft Edge（`Edg/`），避免连错其他调试进程。
- **零 Cookie 破解**：不触碰、不解密日常浏览器配置目录。
- **人工处理校验**：遇到登录页、二次验证或人机校验时立即暂停提示用户在可见 Edge 窗口本人完成，绝不绕过校验。
- **纵深防泄密**：通过 `realpathSync` 拦截指向敏感文件的软链接，阻断 `.env`、`cookie.txt`、`*.pem`、`*.key`、`.ssh`、`.aws`、`.kube`、`edge-gemini-profile` 与二进制文件，并自动脱敏 API Key、JWT、Bearer Token、数据库连接串与私钥块。

---

## License

基于 [MIT License](./LICENSE) 开源。
