<div align="center">

<br />

<img src="./assets/logo.png" alt="Gemini Collab" width="84" height="84" />

<h1>Gemini Collab</h1>

<p>
  <strong>通过隔离 Google Chrome 或 Microsoft Edge，将 Antigravity 与 Gemini 网页版连成双端工程小队。</strong><br />
  一次登录长期保持。Antigravity 专注本地写码与测试，云端并行跑最多 3 个异步标签页。
</p>

<p>
  <a href="https://github.com/wangjin114/gemini-collab/releases"><img src="https://img.shields.io/badge/v3.3.0-111827?style=flat-square&labelColor=090D16" alt="v3.3.0" /></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/Chrome%20·%20Edge-111827?style=flat-square&labelColor=090D16" alt="Chrome 和 Edge" /></a>
  <a href="#技术参考"><img src="https://img.shields.io/badge/11%20MCP%20Tools-111827?style=flat-square&labelColor=090D16" alt="11 MCP Tools" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/MIT%20License-111827?style=flat-square&labelColor=090D16" alt="MIT" /></a>
</p>

<p>
  <a href="./README.md">English</a> &nbsp;·&nbsp; <strong>简体中文</strong> &nbsp;·&nbsp; <a href="https://github.com/wangjin114/gemini-collab/releases">Releases</a> &nbsp;·&nbsp; <a href="./CHANGELOG.md">更新日志</a>
</p>

<br />

<img src="./assets/hero.png" alt="Gemini Collab Edge Pro" width="100%" />

</div>

<br />

## 为双端协作而生

<table>
  <tr>
    <td width="50%" valign="top">
      <br />
      <strong>Chrome / Edge 双浏览器原生持久登录</strong><br /><br />
      为 Chrome 与 Edge 分别维护独立 <code>--user-data-dir</code> 配置目录，配合本机回环调试协议（<code>127.0.0.1:9333</code>）。在真实浏览器窗口登录一次即可长期保持，完全不碰日常配置档，零 Cookie 破解。
      <br /><br />
    </td>
    <td width="50%" valign="top">
      <br />
      <strong>无竞态三标签异步并发池</strong><br /><br />
      通过 <code>gemini_web_task_start</code> 将长耗时 Neon 高思考任务异步派发到最多 3 个独立标签页，Antigravity 本地继续写代码与跑测试，空闲多余标签 10 分钟自动回收。
      <br /><br />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <br />
      <strong>原生 <code>git_diff</code> 与纵深脱敏</strong><br /><br />
      直接传入 <code>git_diff</code> 或 <code>context_files</code> 行号切片，由本地 MCP 读取（不占 Antigravity 输出额度），自动拦截软链接、敏感目录与二进制文件，屏蔽密钥、JWT、数据库连接串与私钥块。
      <br /><br />
    </td>
    <td width="50%" valign="top">
      <br />
      <strong>多模态直传与一键自检</strong><br /><br />
      通过 <code>attachments</code> 直接上传本地截图、设计稿、PDF 与 CSV。默认 Neon 高思考并支持续聊模型继承、卡顿自动降级 <code>fallback_model</code> 以及 <code>gemini_web_doctor</code> 实时金丝雀自检。
      <br /><br />
    </td>
  </tr>
</table>

<br />

## 快速开始

环境要求：**Windows 10/11**、**Node.js 20+** 与 **Google Chrome** 或 **Microsoft Edge**。

**1. 一键安装或无损升级** *（自动保留已有自定义环境变量与本地分工规则；可传 `-Browser chrome|edge` 或 `-CollabMode gemini-first|review-only|balanced` 自由定制）*

```powershell
git clone https://github.com/wangjin114/gemini-collab.git
cd gemini-collab
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

**2. 在专属隔离 Chrome 或 Edge 窗口完成一次性登录**

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\gemini-collab\scripts\launch-gemini-browser.ps1"
```

**3. 在 Antigravity 中 30 秒验证** *（首次安装需先重启 Antigravity 或在插件页开关一次）*

```text
运行 gemini_web_doctor 检查我的 Gemini Collab Chrome/Edge 连接、登录状态和页面选择器是否全部正常。
```

<br />

## 双端实质分工（支持用户自定义）

插件自带默认规则 [`rules/AGENTS.md`](./rules/AGENTS.md) 与操作手册 [`skills/gemini-collab/SKILL.md`](./skills/gemini-collab/SKILL.md)，开箱即用，同时允许按你的额度与习惯自由调整分工：

| 角色 | 默认承担工作 |
| :--- | :--- |
| **Antigravity** | 需求拆解、1–2 文件快速修改、全部本地落盘写入、构建测试、Git 管理与最终验收 |
| **Gemini 网页版** | 基于 `context_files` 起草模块与单测、撰写方案与 README、**图像生成与图像编辑（`generate_image`）**、截图多模态 UI 走查（`attachments`）、`git_diff` 与架构独立评审、异步支线并行处理 |

**三种方式自由调整分工（插件升级不覆盖）：**

- **一行命令切换内置分工预设**（`balanced` 均衡默认 · `gemini-first` 每次任务与全部生图优先交给 Gemini 网页版直到额度用尽 · `review-only` 仅用于独立审查与视觉生图）：

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -CollabMode gemini-first
  ```

- **手动编写插件本地分工**：复制模板 [`templates/AGENTS.local.example.md`](./templates/AGENTS.local.example.md) 到 `~/.gemini/config/plugins/gemini-collab/rules/AGENTS.local.md` 并自由修改。后续升级默认 `-CollabMode keep`，不会覆盖你的本地规则。
- **全局或单项目规则覆盖**：也可直接写入 `~/.gemini/GEMINI.md`（对所有项目生效）或仓库内的 `AGENTS.md` / `.agents/rules/`（仅对当前项目生效）。

<br />

## 技术参考

<details>
<summary><strong>系统架构图</strong></summary>

<br />

```mermaid
flowchart TB
    subgraph LOCAL["本地主控层（Antigravity + MCP）"]
        direction LR
        AGY["Antigravity<br/>本地唯一写手 · 终端 · 测试 · Git"]
        MCP["gemini-collab_edge MCP<br/>11 个工具 · 单例 CDP 复用"]
        PACK["context-packer.mjs<br/>git_diff · 行切片 · 密钥脱敏"]
        STORE["session-store.mjs<br/>session_key 映射 · 异步队列"]
        AGY <--> MCP
        MCP --> PACK
        MCP --> STORE
    end

    subgraph EDGE["隔离 Chrome / Edge 运行层（127.0.0.1:9333）"]
        direction LR
        POOL["无竞态三标签并发池<br/>空闲标签自动回收"]
        WEB["gemini.google.com<br/>Neon 高思考 · 附件直传 · Markdown 提取"]
        POOL <--> WEB
    end

    MCP <-->|本机回环 CDP| POOL
```

</details>

<details>
<summary><strong>全部 11 个 MCP 工具（<code>gemini-collab_edge</code>）</strong></summary>

<br />

| 工具名 | 核心用途 | 关键参数 |
| :--- | :--- | :--- |
| `gemini_web_doctor` | 一键环境自检与实时 DOM 选择器金丝雀检测 | — |
| `gemini_web_status` | 检查 Edge 状态、登录态、当前模型、标签数、任务数与可选截图 | `screenshot_path` |
| `gemini_web_launch` | 拉起或复用专属隔离 Chrome 或 Edge 窗口 | `url`, `browser`（`auto`/`edge`/`chrome`） |
| `gemini_web_ask` | 同步对话（默认 Neon 高思考；续聊继承绑定模型） | `prompt`, `preset`, `context_files`, `git_diff`, `attachments`, `session_key`, `model`, `thinking_level`, `fallback_model` |
| `gemini_web_task_start` | 派发异步后台任务到三标签并发池 | 同上 + `dedicated_tab`, `wait_seconds` |
| `gemini_web_task_status` | 查询指定 `task_id` 进度与结果，或列出近期任务 | `task_id`, `wait_seconds` |
| `gemini_web_task_cancel` | 取消运行中的异步任务并点击页面停止按钮 | `task_id` |
| `gemini_web_list_chats` | 按关键词检索侧边栏历史对话与已绑定 `session_key` | `keyword`, `limit` |
| `gemini_web_read_chat` | 按链接或 `session_key` 回读最近多轮纯净 Markdown | `conversation_url`, `session_key`, `max_turns` |
| `gemini_web_read_last` | 读取当前标签页最新一条回复 | — |
| `gemini_web_new_chat` | 开启新对话并可选清空指定 `session_key` 绑定 | `session_key` |

内置 `preset` 模板：`draft_code`、`draft_tests`、`draft_docs`、`review_diff`、`arch_critique`、`bug_diagnosis`、`multimodal_ui`、`generate_image`。

</details>

<details>
<summary><strong>方案对比与环境变量</strong></summary>

<br />

| 对比维度 | 手动复制粘贴 | 按量付费 API Key | Gemini Collab |
| :--- | :--- | :--- | :--- |
| **额度来源** | 网页端订阅 | 额外按 Token 计费 | 复用独立 Gemini 网页端额度 |
| **Windows 持久登录** | 频繁切窗口 | 静态 Key | 隔离 Chrome / Edge 原生维持会话 |
| **并发与上下文** | 阻塞流程 | 需手工拼接 | 3 异步标签 + 原生 `git_diff` 脱敏 |
| **多模态附件** | 手动拖拽 | 需写上传代码 | 本地 `attachments` 一键直传 |

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GEMINI_BROWSER` | `auto` | 首选浏览器（`auto` / `edge` / `chrome`） |
| `GEMINI_EDGE_PORT` | `9333` | 本机回环调试端口（严格绑定 `127.0.0.1`，也支持 `GEMINI_BROWSER_PORT`） |
| `GEMINI_EDGE_PROFILE` | `~/.gemini/<brand>-gemini-profile` | 可选自定义配置目录（默认按 Chrome/Edge 自动隔离） |
| `GEMINI_DEFAULT_MODEL` | `neon` | 默认模型（`neon` / `auto` / `helium`） |
| `GEMINI_DEFAULT_THINKING` | `high` | Neon 默认思考等级（`high` / `medium` / `low`） |
| `GEMINI_MAX_TABS` | `3` | 最大并发标签上限（1–4） |

</details>

<details>
<summary><strong>安全边界与卸载</strong></summary>

<br />

- **回环隔离与浏览器归属校验**：仅绑定 `127.0.0.1`，连接前确认归属为 Google Chrome 或 Microsoft Edge。
- **人工处理校验**：遇登录页、二次验证或人机校验立即暂停提示用户在可见窗口本人操作，绝不绕过校验。
- **纵深防泄密**：通过 `realpathSync` 拦截敏感软链接，阻断 `.env`、`cookie.txt`、`*.pem`、`*.key`、`.ssh`、`.aws`、`.kube`、`edge-gemini-profile`、`chrome-gemini-profile` 与二进制文件，自动脱敏密钥、JWT、数据库连接串与私钥块。

干净卸载（默认保留你的 Chrome/Edge 登录目录，如需一并删除请加 `-RemoveProfile`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

</details>

<br />

<div align="center">
  <sub>基于 <a href="./LICENSE">MIT License</a> 开源 · 专为 <a href="https://antigravity.google">Antigravity</a> 打造</sub>
</div>
