<div align="center">

<br />

<img src="./assets/logo.png" alt="Gemini Collab" width="84" height="84" />

<h1>Gemini Collab</h1>

<p>
  <strong>通过隔离 Google Chrome 或 Microsoft Edge，将 Antigravity 与 Gemini 网页版连成双端工程小队。</strong><br />
  一次登录长期保持。默认切入 Gemini 网页<strong>「任务」模式</strong>并支持最多 3 标签异步排队，本地写码零阻塞。
</p>

<p>
  <a href="https://github.com/wangjin114/gemini-collab/releases/tag/v4.3.1"><img src="https://img.shields.io/badge/v4.3.1-111827?style=flat-square&labelColor=090D16" alt="v4.3.1" /></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/Chrome%20·%20Edge-111827?style=flat-square&labelColor=090D16" alt="Chrome 和 Edge" /></a>
  <a href="#技术参考"><img src="https://img.shields.io/badge/18%20MCP%20Tools-111827?style=flat-square&labelColor=090D16" alt="18 MCP Tools" /></a>
  <a href="./server/test"><img src="https://img.shields.io/badge/Regression%20Tests-111827?style=flat-square&labelColor=090D16" alt="Regression Tests" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/MIT%20License-111827?style=flat-square&labelColor=090D16" alt="MIT" /></a>
</p>

<p>
  <a href="./README.md">English</a> &nbsp;·&nbsp; <strong>简体中文</strong> &nbsp;·&nbsp; <a href="https://github.com/wangjin114/gemini-collab/releases">Releases</a> &nbsp;·&nbsp; <a href="./CHANGELOG.md">更新日志</a>
</p>

<br />

<img src="./assets/hero.png" alt="Gemini Collab Edge Pro" width="100%" />

</div>

<br />

> [!TIP]
> **v4.3.1** 修复了冷启动读会话提前返回空正文的问题，支持 Windows 宿主允许脱离作业时让专用浏览器在 MCP 重载后继续存活，并支持重启后跨账号反查已完成任务与批次 ID。[查看双账号示例](#同时使用两个账号)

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
      <strong>默认网页「任务」模式与优先级异步队列</strong><br /><br />
      新建会话自动切入 Gemini 网页<strong>「任务」模式</strong>并配合 MCP 非阻塞后台调用。默认并行 3 个独立任务，超出自动排队，支持优先级、等待防饥饿提权、排队即撤与服务重启中断识别。
      <br /><br />
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <br />
      <strong>原生 <code>git_diff</code> 与重命名纵深脱敏</strong><br /><br />
      直接传入 <code>git_diff</code> 或 <code>context_files</code> 行号切片，由本地 MCP 读取（不占 Antigravity 输出额度），自动拦截软链接、重命名前后敏感路径与二进制文件，屏蔽密钥、JWT、数据库连接串与私钥块。
      <br /><br />
    </td>
    <td width="50%" valign="top">
      <br />
      <strong>多模态直传、纯净公式提取与一键自检</strong><br /><br />
      通过 <code>attachments</code> 直接上传本地截图、设计稿、PDF 与 CSV；纯净提取 Markdown、生成图片与去重后的 <code>$...$</code> / <code>$$...$$</code> LaTeX 公式，配合 <code>gemini_web_doctor</code> 实时金丝雀自检。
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

v3.5.1 会在同卷临时目录中按锁文件安装依赖并验证 MCP。升级前请结束运行中的任务。脚本保留 MCP 配置和本地规则，配置损坏时停止。上次安装保存在同级的 `.gemini-collab.upgrade/previous`，其他自定义文件可从中找回。若目录切换中断，请用相同参数重跑。更早的备份会保留在该目录的 `backup-*` 下。备份含私人配置，请妥善保管。

遇到 `INSTALL_TARGET_BUSY_OR_DENIED` 或 `INSTALL_BACKUP_BUSY_OR_DENIED` 时，请切换到插件目录之外，关闭占用相应目录的宿主和终端，检查写入权限后重试。恢复时优先检查 `pending`，再检查 `previous`。若安装目录与 `pending` 同时存在，安装器会返回 `INSTALL_RECOVERY_CONFLICT` 并停止，请先核对两份内容。

**2. 在专属隔离 Chrome 或 Edge 窗口完成一次性登录**

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\.gemini\config\plugins\gemini-collab\scripts\launch-gemini-browser.ps1"
```

**3. 在 Antigravity 中 30 秒验证** *（首次安装需先重启 Antigravity 或在插件页开关一次；开发者也可随时运行 `npm --prefix server test` 执行离线回归测试）*

```text
运行 gemini_web_doctor 检查我的 Gemini Collab Chrome/Edge 连接、登录状态和页面选择器是否全部正常。
```

<br />

## 同时使用两个账号

从 v4.3.0 起支持在同一批次内指定多个账号并按 ID 跨账号查找任务，v4.3.1 进一步补齐冷启动会话加载等待、Windows 作业脱离启动以及重启后的已完成任务与批次历史反查。v4.1 和 v4.2 需要分别启动任务并在查询时传入原账号。

1. 调用 `gemini_web_accounts`，参数为 `{}`。默认提供 `default`、`account2`、`account3`、`account4`，依次使用 9333–9336 端口。省略 `account` 会沿用原来的浏览器配置和会话文件。
2. 调用 `gemini_web_launch`，传入 `{"account":"account2"}`，在新窗口登录第二个 Google 账号。每个配置只登录一个账号。别名对应浏览器配置，登录身份需在窗口内核对。快速开始中的 PowerShell 脚本用于默认账号。
3. 调用 `gemini_web_accounts`，传入 `{"probe":true}` 检查就绪状态。检查不会启动浏览器。两个账号都就绪后，调用一次 `gemini_web_batch_start` 即可并行提交。

```json
{
  "tasks": [
    {"id":"cost","account":"default","session_key":"review","prompt":"列出成本估算中容易遗漏的项目。"},
    {"id":"check","account":"account2","session_key":"review","prompt":"列出验证成本估算假设的方法。"}
  ],
  "wait_seconds": 0
}
```

两个 `review` 会话相互独立。每个账号使用自己的队列和 `GEMINI_MAX_TABS` 上限。跨账号批次必须在每一项写明账号，省略顶层 `account`。依赖只能指向同账号中靠前的任务。单账号批次和委派仍可在顶层指定账号，也可以分别调用 `gemini_web_task_start`。

- 用 `gemini_web_task_status` 传 `batch_id` 查看进度，再分别传各项的 `task_id` 读取完整回复。同一个 MCP 服务会按 ID 查找所属账号。忘了 ID 可以传 `{"all_accounts":true}` 查看各账号近期任务编号和进度，列表不含提示词和回复。
- `gemini_web_task_cancel` 支持按任务或批次 ID 取消。显式传入 `account` 会将查询或取消限定到该账号。续聊、读取文件和确认研究仍需指定原账号。
- 如果返回 `partial: true`，其他账号可能已经提交成功。请先核对各任务，避免整批重发。已完成的回复只保存在原 MCP 进程内。重启后可用原账号和 `session_key` 或 `conversation_url` 调用 `gemini_web_read_chat` 读取原对话的最新回复。

需要自定义名称时，在 MCP 服务环境变量中设置 **GEMINI_ACCOUNTS**，例如 `work:9444:edge,study:9445:chrome`，再重载服务。此设置会替换额外的预设账号，保留 `default`。最多配置 7 个额外账号，名称以小写字母开头，可含小写字母、数字、下划线和连字符，长度不超过 32。端口取 1024–65535 且不能重复。省略最后一段时沿用默认账号选定的浏览器。未自定义时，额外端口从默认端口依次递增，超出范围的会跳过。

额外账号的浏览器配置、会话绑定、任务标记和可选指标保存在 `~/.gemini/collab-accounts/<别名>/<浏览器>/`。恢复时请使用原别名和浏览器。卸载脚本的默认账号清理参数会保留这些目录，请妥善保管其中的登录数据。

调用 `gemini_web_quota`（传 `{}` 或 `{"output_html":"C:/path/to/quota.html"}`）即可并发汇总全部运行中账号的官方 5 小时滚动与每周限额、重置时间、套餐等级、余量评分与推荐账号，且不会自动拉起已关闭的浏览器窗口。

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
        MCP["gemini-collab_edge MCP<br/>18 个工具 · 各账号独立连接"]
        PACK["context-packer.mjs<br/>git_diff · 行切片 · 密钥脱敏"]
        STORE["session-store.mjs · task-queue.mjs<br/>会话绑定 · 任务调度"]
        AGY <--> MCP
        MCP --> PACK
        MCP --> STORE
    end

    subgraph EDGE["隔离 Chrome / Edge 运行层（每个账号独立回环端口）"]
        direction LR
        POOL["共享标签池<br/>空闲标签自动回收"]
        WEB["gemini.google.com<br/>Neon 高思考 · 附件直传 · Markdown 提取"]
        POOL <--> WEB
    end

    MCP <-->|本机回环 CDP| POOL
```

</details>

<details>
<summary><strong>全部 18 个 MCP 工具（<code>gemini-collab_edge</code>）</strong></summary>

<br />

| 工具名 | 核心用途 | 关键参数 |
| :--- | :--- | :--- |
| `gemini_web_accounts` | 列出可用账号及端口，可同时检查各自状态 | `probe` |
| `gemini_web_quota` | 直读 `gemini.google.com/usage` 获取单账号或全部运行中账号的 5 小时滚动与每周官方额度、重置时间、套餐等级与余量推荐，支持文本条形图和独立 HTML 看板导出 | `account`, `all_accounts`, `refresh`, `output_html` |
| `gemini_web_doctor` | 一键环境自检与实时 DOM 选择器金丝雀检测 | — |
| `gemini_web_metrics` | 最近 100 次请求的匿名耗时分位数、冷热启动对比、模型与任务类型分布、慢响应/首字超时率、失败阶段分布与可选持久化状态 | — |
| `gemini_web_status` | 检查 Edge 状态、登录态、当前模型、标签数、任务数与可选截图 | `screenshot_path` |
| `gemini_web_launch` | 拉起或复用专属隔离 Chrome 或 Edge 窗口 | `url`, `browser`（`auto`/`edge`/`chrome`） |
| `gemini_web_task_start` | **默认首选**：提交后台任务并立即返回 `task_id`（若在 `wait_seconds` 内完成则直接附带 `response`） | `prompt`, `preset`, `custom_template`, `project_root`, `context_files`, `context_mode`, `context_budget_chars`, `git_diff`, `attachments`, `result_check`, `session_key`, `routing_mode`, `ui_mode`, `model`, `thinking_level`, `fallback_model`, `timeout_seconds`, `dedicated_tab`, `wait_seconds`, `priority`, `queue_timeout_seconds` |
| `gemini_web_delegate` | 根据目标制定分工计划，预览或执行协作任务 | `prompt`, `plan_only`, `policy`, `strategy`, `expected_strategy`, `max_calls`, `project_root`, `context_mode`, `context_files`, `git_diff`, `result_check` |
| `gemini_web_batch_start` | 一次提交 2–10 项任务，可指定依赖和结果校验 | `tasks`, `wait_seconds` |
| `gemini_web_task_status` | 轮询单项或整批进度，最长等待 25 秒，也可以列出近期任务 | `task_id` 或 `batch_id`, `wait_seconds`, `all_accounts` |
| `gemini_web_task_cancel` | 取消单项或整个批次 | `task_id` 或 `batch_id` |
| `gemini_web_ask` | 提问入口（默认 `mode: "task"` 走非阻塞后台任务模式；仅显式传 `mode: "sync"` 时单次阻塞等待） | 同上 + `mode`（`task` 默认 / `sync`） |
| `gemini_web_list_chats` | 按关键词检索侧边栏历史对话与当前作用域 `session_key` | `project_root`, `keyword`, `limit` |
| `gemini_web_read_chat` | 回读最近多轮 Markdown。传 `research_report: true` 读取已展开的末轮 Deep Research 成稿（Markdown + 去重 HTTPS 来源）；传 `canvas_artifact: true` 提取已展开的末轮 Gemini Canvas 代码或文档面板。严格只读。 | `conversation_url`, `session_key`, `project_root`, `max_turns`, `research_report`, `canvas_artifact` |
| `gemini_web_save_assets` | 通过已登录浏览器上下文直出下载末轮全分辨率生成图片（`>=128x128`）到受校验本地目录，强制魔数检测、SHA-256 去重与原子写入 | `output_dir`, `conversation_url`, `session_key`, `project_root`, `max_images`, `prefix` |
| `gemini_web_read_last` | 读取当前标签页最新一条回复 | — |
| `gemini_web_research` | 生成 Deep Research 计划、查询进度（可选安全 `refresh`）、确认执行或提取 Markdown 报告 | `action`, `topic`, `conversation_url`, `plan_id`, `approved`, `refresh` |
| `gemini_web_new_chat` | 开启新对话并可选清空指定 `session_key` 绑定 | `session_key`, `project_root` |

内置 `preset` 模板包括 `draft_code`、`draft_tests`、`draft_docs`、`review_diff`、`review_structured`、`patch_structured`、`arch_critique`、`bug_diagnosis`、`multimodal_ui` 和 `generate_image`。全部 18 个工具均声明标准 MCP 安全注解，并在客户端传入 `_meta.progressToken` 时推送实时进度通知。

#### Deep Research 深度研究

1. 获得调研授权后，传入 `{"action":"plan","topic":"比较不同版本 MCP 协议的任务恢复机制"}`。插件会在新会话向 Gemini 发送最多 4,000 个字符，可能消耗额度。网页可能自行进入研究阶段。保留返回的 `conversation_url`。
2. 用 `status` 和原会话链接查询。`planning` 和 `researching` 分别表示拟定计划和研究中。插件根据页面提示返回 `stage`，区分启动过渡（`starting`）、检索（`searching`）、撰写（`writing`）和阶段未明（`in_progress`）。若前端流疑似停滞，可在 `status` 显式传入 `refresh: true`，仅在输入框无草稿时安全重载当前标签且不重发。来源数统计去重后的面板可见链接，可能暂时为零。每次查询结束即释放队列名额。
3. 仅在 `awaiting_confirmation` 时核对计划。获得执行授权后，向 `confirm` 传入原链接、当前 `plan_id` 和 `approved: true`。确认码绑定当前标签页，十分钟内单次有效。`confirmation_sent` 表示已点击，需再查状态核实结果。
4. 遇到 `report_card` 或 `completed` 时，调用 `report`，按需展开末轮研究卡片并读取 `response` 正文与 `sources` 来源。仅读取已打开的面板可使用 `gemini_web_read_chat`。

重启后用原链接调用 `status`，已关闭的会话可以重新打开。断线后不要自动重发选题或重复确认。如果没有拿到会话链接，先核对 Gemini 历史。插件不把研究正文写入本地状态文件。

#### 自动委派与多阶段协作

主 Agent 调用 `gemini_web_delegate` 后，插件在本地选择工作方式。现有的单任务调用不会自行增加网页请求。先预览下面的计划，执行时将 `plan_only` 改为 `false`。

```json
{
  "prompt": "用容斥原理求解 1 到 200 中能被 4 或 6 整除的整数个数，并独立验算。",
  "policy": "balanced",
  "strategy": "auto",
  "plan_only": true,
  "max_calls": 3
}
```

| 计划 | 网页发送次数 | 适用任务 |
| --- | ---: | --- |
| `local` | 0 | 识别出的本地操作、敏感内容或策略限制，交回主 Agent |
| `single` | 1 | 简短问答、翻译 |
| `parallel` | 3 | 两个独立对话分别分析和复核，再开新对话汇总，适合审查、数学和算法 |
| `sequential` | 3 | 起草、审查、修订各一个对话，适合代码和文档初稿 |

- 默认 `strategy: "auto"`，也可指定三种网页策略。预览只返回计划，不读取项目或打开浏览器。超出 `max_calls` 时拒绝整次调用。主 Agent 按现有分工传入 `policy`，可选 `balanced`、`review-only` 或 `gemini-first`。规则匹配可能误判，主 Agent 须先确认分享范围。
- 执行时可把预览的 `plan.strategy` 传入 `expected_strategy`，上例为 `"parallel"`。若策略变化，在读取上下文和发送前返回 `STRATEGY_MISMATCH`。此参数只核对策略，仍需单独确认问题、分工规则和分享范围。
- 使用 `review-only` 时请用明确的审查请求开头，例如“审查这段代码”。仅附上 diff，或要求“实现函数并检查边界”，都会留在本地。显式指定网页策略也遵守这条限制。
- 只传获准分享的内容。指定 `context_files` 或 `git_diff` 时须提供 Git 工作树根目录 `project_root`（可选 `context_mode: "smart"` 对传入切片去重并优先排列被提及或变更的文件）。每个阶段共享同一份快照，遇到跳过、截断或检测到密钥时停止。此入口不接受附件、已有会话或用户定义的阶段。前序回复作为不可信 JSON 数据提供给后续阶段，每份最多 12,000 字符，超限停止传递。可用 `result_check`（`"json_object"`，或在附带代码/差异上下文的单阶段与并行审查中传 `"verified_review"`）对最终答复做格式与快照行号核验。
- `dispatched: false` 时检查计划或错误，不要轮询。已排队时用 `batch_id` 或单项 `task_id` 查询和取消。将 `final_task_id` 作为 `gemini_web_task_status` 的 `task_id` 读取最终结果。各阶段均受队列并发限制，等待前序任务也计入排队时限。失败时跳过下游，重启不重发。主 Agent 负责验证、写入、测试和发布。

#### v3.8.1 批量任务

调用 `gemini_web_batch_start` 可一次提交 2–10 项任务。下面的例子让第二项在原对话里验算第一项的结果，同时独立计算第三题。

```json
{
  "tasks": [
    { "id": "draft", "session_key": "counting", "prompt": "1 到 100 中有多少个整数能被 3 或 5 整除？写出公式。" },
    { "id": "verify", "session_key": "counting", "depends_on": ["draft"], "prompt": "用枚举法验算上题。返回含 count 字段的 JSON 对象，不要使用 Markdown。", "result_check": "json_object" },
    { "id": "independent", "prompt": "1 到 100 中有多少个整数能同时被 3 和 5 整除？" }
  ]
}
```

- 每项 `id` 必须唯一，以英文字母开头，最多 40 位，可包含英文字母、数字、下划线和连字符。`depends_on` 只能引用排在前面的任务。整个批次通过参数、依赖和队列容量检查后才开始执行。各项在运行时读取文件、计算 Git 差异并检查浏览器。
- 批量任务沿用现有队列、优先级和并发上限。`waiting_dependencies` 不占浏览器名额，等待时间计入 `queue_timeout_seconds`。依赖只控制执行顺序。需要追问时复用同一个 `session_key`，独立对话则使用不同的键，指定 `project_root` 时尤其需要注意。
- `json_object` 要求回复是单个 JSON 对象，不能带代码围栏。`verified_review` 需搭配 `preset: "review_structured"`，要求能解析审查结果，且所有报告的位置都通过核验。两项检查只验证格式或位置，结论仍需独立核实。
- 调用 `gemini_web_task_status`，传 `batch_id` 按提交顺序查看摘要，传单个 `task_id` 获取完整回复。即使返回 `RESULT_CHECK_FAILED`，也可以查看原文。上游失败、被取消、被跳过或出现会话写入警告时，下游会跳过，独立任务继续执行。
- 调用 `gemini_web_task_cancel` 时任选一种 ID。排队项会被移除，运行中的任务会收到取消请求。重启后可用原 `batch_id` 查询中断项，按 `task_id` 和从 1 开始的 `batch_index` 识别。`partial: true` 表示找回的记录少于原 `batch_size`。已结束的任务和回复不会恢复。请核对原对话，插件不会自动重发。

#### v3.7.0 智能路由、响应时间与增强性能统计

默认保持网页「任务」模式配合 Neon 模型（`routing_mode: "manual"`）。传入 `routing_mode: "auto"` 可按需启用本机智能路由（翻译与简短问答选 Chat + Helium；代码起草、数学证明、架构审查、Git 差异审计与生图默认选稳定快速的 Task + Neon，若显式指定 `ui_mode: "chat"` 则自动选 Neon Medium 或 High），也可在 Neon 对话模式下单独使用 `thinking_level: "auto"`：

```json
{ "prompt": "用容斥原理求解这道数学题，从 1 到 100 有多少个整数能被 3 或 5 整除？", "routing_mode": "auto" }
```

- 显式传入的 `ui_mode`、`model` 与固定 `thinking_level` 始终优先于 `routing_mode: "auto"`。已绑定会话保持原有 `ui_mode` 不变（未加 `new_chat: true` 却传入冲突 `ui_mode` 时返回 `UI_MODE_LOCKED_BY_SESSION`），且单次自动路由选中的模型不会污染后续手动轮次的默认偏好。
- `completion_method` 为 `verified_actions` 时，插件已观察到本轮生成，核对了提问和完成按钮，并等待正文和按钮稳定至少 800 毫秒。信号不足、含附件或重连后使用 `stable_text`，至少等待 2400 毫秒。网页变化只触发复查，不会重发。
- 无参数调用 `gemini_web_metrics`。每个结束的请求只计一次，轮询不重复计数。除总体阶段 P50/P95 与 `overhead_ms` 外，指标还提供 `rates`（慢响应率 `slow_response_rate`、首字超时率 `first_text_timeout_rate`、结果校验失败率 `result_check_failure_rate`、提交未确认率 `submission_unconfirmed_rate`）、`startup`（冷启动 `cold` 与热启动 `warm` 分组）、`breakdowns`（按模型、思考等级、界面模式、任务类型聚合）以及 `failures`（失败阶段、原因与错误码分布）。
- 排队失败计入失败总数，冷热启动分组均排除这些请求。统计数据默认仅保存在内存中。配置 `GEMINI_METRICS_FILE` 后，可通过跨进程锁将最近 100 条纯数值与白名单枚举记录匿名持久化到磁盘，绝不写入提示词、路径、链接或回复内容。

#### v3.5.0 项目审查

在 `gemini_web_task_start` 或 `gemini_web_ask` 中传入以下参数。把示例根目录换成自己的 Git 工作树，文件路径相对于该根目录解析。

```json
{
  "project_root": "C:/work/example",
  "session_key": "queue-review",
  "preset": "review_structured",
  "context_mode": "incremental",
  "context_budget_chars": 16000,
  "context_files": ["server/task-queue.mjs", "server/index.mjs:110-180"],
  "custom_template": "请用中文说明问题和修复建议，保留 JSON 字段名。",
  "prompt": "检查 task-queue.mjs 的取消逻辑是否可能重复释放名额。"
}
```

- `full`（默认）按传入顺序打包。`smart` 对指定文件去重，优先放入问题点名的文件和显式 `git_diff` 涉及的文件，不自动扫描目录。文件预算为 1,000–48,000 字符，包含 Markdown 标记。提示词、附件和 Git diff 另计。
- `incremental` 在智能排序基础上，核对同一会话上一轮的地址、轮次、提问和回答，只为不变的完整片段发送引用。首次请求、服务重启、核对失败或上次片段被截断时，按预算重新打包。每次仍需列出所需文件。内存中最多保留 64 个会话的指纹。用 `full` 强制重发。
- `project_root` 按工作树、分支和 `session_key`（默认 `default`）隔离会话。分离 HEAD 时按提交区分。回读与重置也要传相同参数。不能同时指定 `conversation_url`。附件和文件必须在项目内，`git_diff.cwd` 必须指向该根目录。排队期间切换分支会触发 `PROJECT_CHANGED`。
- 在单个任务的 `context_packing` 中核对 `included_files`、`reused_files`、`skipped_files` 和 `context_chars`。审查结果包含 `review.summary` 和 `review.findings`，每条问题有 `severity`、`file`、`line`、`issue` 和 `fix`。格式不合规时保留原文并返回 `review_warning: "INVALID_REVIEW_FORMAT"`，不能据此判定没有问题。
- 行号从 1 开始，包含首尾。倒序、越界和空片段记入 `skipped_files`。
- `review.findings[].location_verified` 核对本轮完整发送或复用的文件片段，以及未截断 Git 差异中新文件一侧的行号（在 `unstaged` 或 `all` 模式下开启 `git_diff.include_untracked: true` 时同样覆盖未忽略的新建文件）。行号为 `null` 时只核对文件。无法核对时保留原文并返回 `UNVERIFIED_REVIEW_LOCATION`（启用 `result_check: "verified_review"` 时标记为 `RESULT_CHECK_FAILED`）。位置匹配不能证明问题成立。
- `custom_template` 接收最多 4,000 个字符的纯文本指令，使用与提示词相同的脱敏规则。仅提供允许发往 Gemini 的内容。

#### 排队与重启

用 `wait_seconds: 0` 立即取得任务编号。任务处于 `queued` 或 `running` 时，通过 `gemini_web_task_status` 查询进度。不传编号可查看排队总数和名额占用。

**v3.4.2 断连与并发写入**

- 消息提交后，若已确认对话地址且浏览器控制连接断开，任务进入 `reconnecting`，最多尝试 3 次。插件只在原标签页、对话地址、题目和轮次都匹配时恢复读取。`reconnect_count` 记录重连次数。恢复期间取消只停止本地等待。
- 遇到 `RECONNECT_FAILED`、`CONVERSATION_MISMATCH` 或服务重启后的 `interrupted`，先核对 Gemini 历史。插件不会自动重发，也不会重建已关闭的标签页。
- 同一台机器上的新版服务进程通过会话文件旁的 `.lock` 目录协调写入。等待约 3 秒仍未获得锁时返回 `SESSION_BUSY`。会话已被重新绑定或清除时返回 `SESSION_CHANGED`。若已有回答，这些提示出现在 `session_warning` 中，回答和对话地址仍可读取。标签调度仍限单进程。
- 网页布局变化时，查看 `gemini_web_doctor` 的 `checks.dom_canary`。它会报告输入框、发送按钮、提问和回答计数，以及是否启用了备用回答选择器。输入框为空时，发送按钮可能隐藏。

**任务诊断**

- 单个任务返回实际网页模式 `ui_mode` 和 `thinking_level`。按需返回 `context_packing`、`attachments_summary`、`rejected_attachments` 等明细。任务列表不展示这些文件明细。
- 提交后，`timing` 记录排队、请求准备、浏览器就绪、模式选择、上传、输入、提交和等待回复的耗时。同步结果也有相同字段。`first_text_ms` 从提交完成算到首次轮询发现新正文，尚无正文时为 `null`。该值受轮询间隔影响，无法直接测量服务端首个 token 的生成时间。
- v3.5.1 的单任务失败结果包含 `failure.stage`、`cause`、`stage_ms` 和 `elapsed_ms`。例如 `ui_mode` 配合 `timeout` 表示切换模式时超时。诊断信息仅使用固定标签和毫秒数，不保存异常原文。
- 查看 `failure.submission`。值为 `not_attempted` 时尚未尝试发送，可先运行 `gemini_web_doctor`。值为 `uncertain` 或 `action_completed` 时请先回读原会话。点击完成也不能证明网页已接收。
- `timing.context_pack_ms` 单独记录发送前的项目复核和上下文组装耗时。提取 Git 差异的耗时计入 `prepare_ms`。
- `generation_ms` 从首次观察到正文算到最终文本开始稳定，`finalize_ms` 是确认稳定的时间。`total_ms` 从进入队列算到本次网页采样，包含上述阶段。
- v3.7.0 通过页面内草稿与发送按钮就绪联动检查，在输入后和实际发送前两次核对所有提示词。已有文字或可识别的附件时返回 `DRAFT_PRESENT`，保留草稿。单行提示词使用 `line`，两行及以上优先单次批量输入（`bulk`）；只有确认换行丢失且内容未再变化时才逐行重试一次（`line_fallback`）。其他不一致返回 `PROMPT_INPUT_MISMATCH`，不会发送。
- 同一用户、同一浏览器端口的 v3.6.1 进程共享会话、对话、标签和并发名额锁。请为各客户端设置相同的 `GEMINI_MAX_TABS`，升级后重启旧 MCP 进程。跨进程冲突会返回 `SESSION_BUSY`、`CONVERSATION_BUSY` 或 `TAB_BUSY`。锁在任务结束时释放，进程异常退出后下次使用时回收。无法确认标签身份时返回 `TAB_ID_UNAVAILABLE`。
- 只有本进程创建、无人操作、无草稿且未在生成的后台页才可被改用或自动关闭。无头浏览器单独识别。自动回收保留最近使用的标签，其他标签至少空闲 10 分钟。达到管理上限且无法安全复用时返回 `NO_SAFE_TAB`，请先查看专属浏览器。
- 任务状态的 `wait_reason` 根据页面信号区分等待回复（`awaiting_response`）、思考（`thinking`）、生成中（`generating`）、长时间无活动（`page_stalled`）和已显示完成控件但未读到正文（`empty_response`）。断开连接时为 `connection_lost`，读取出错时为 `extraction_failed`。收到正文后清空。这些信号不能确定服务端原因。继续轮询原任务，读取失败后先核对原对话。
- `SEND_NOT_READY` 表示发送前按钮仍不可用，插件保留草稿。提交后，`timing.turn_seen_ms` 记录从发送动作结束到首次观察到与本次提示匹配的新对话轮次的时间，未观察到时为 `null`。
- 纯文本请求提交 2 秒后开始检查。若发送按钮可用且输入框仍保留完整原文，`wait_reason` 显示 `draft_retained`。连续观察至少 6 秒仍符合条件，且没有新消息、页面跳转或生成活动，任务以 `SUBMISSION_UNCONFIRMED` 结束。即使 `timeout_seconds: 0` 也会执行此检查。服务端仍有可能收到请求，请先核对草稿和 Gemini 历史记录。插件不会自动重发。

**排队和超时**

- 每个服务进程内，标签操作共享 `GEMINI_MAX_TABS` 个名额，最多另有 100 个请求等待，超出返回 `QUEUE_FULL`。相同会话或已知对话按提交顺序执行。同步调用和后台任务均支持 `queue_timeout_seconds`。独立请求的优先级可以设为 `low`、`normal`（默认）或 `high`，每等待 30 秒提升一级。`queue_position` 按当前队列的到达顺序计数。
- `queue_timeout_seconds` 可设为 1–3600 秒，默认 0 表示不限等待时间。`QUEUE_TIMEOUT` 表示尚未开始执行就已超时。回复超时单独计算。文件和 Git 改动在任务开始执行时读取。
- 调用 Gemini 默认采用**异步任务模式**（`gemini_web_task_start`，`gemini_web_ask` 也默认 `mode: "task"`），避免 Neon 高思考长推理触发 MCP 客户端调用超时。`timeout_seconds` 从消息提交后计时，默认 1800 秒，设为 0 可无限等待。超过时限后，正在生成的任务保留标签页并继续运行；通过 `gemini_web_task_status` 轮询 `waiting_ms`、`is_generating`、`response_chars` 和 `timeout_reached` 直到完成。仅显式传入 `mode: "sync"` 时才在同一调用中阻塞等待。
- `stall_seconds` 只控制慢回复提示。备用模型默认关闭，仅当发送前确认所选模型不可用时才尝试指定的 `fallback_model`。若网页已停止生成且没有可确认的答案，超过时限并经过短暂宽限后返回 `TIMEOUT`。可用已确认的对话链接回读，请勿直接重发。
- 会话文件旁的 `.tasks` 目录只记录系统生成的任务及批次编号、批内序号与总数、进程号、时间和阶段。重启后最多列出 30 个 `interrupted` 任务。服务不会自动重发，重新提交前请核对 Gemini 历史。回复内容只保留在内存中。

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
| `GEMINI_ACCOUNTS` | 可选 | 配置额外账号，例如 `work:9444,study:9445` |
| `GEMINI_EDGE_PORT` | `9333` | 本机回环调试端口（严格绑定 `127.0.0.1`，也支持 `GEMINI_BROWSER_PORT`） |
| `GEMINI_EDGE_PROFILE` | `~/.gemini/<brand>-gemini-profile` | 可选自定义配置目录（默认按 Chrome/Edge 自动隔离） |
| `GEMINI_DEFAULT_UI_MODE` | `task` | Gemini 网页新建会话默认标签模式（`task` 自动选中网页「任务」模式 / `chat`「对话」模式） |
| `GEMINI_DEFAULT_ROUTING_MODE` | `manual` | 默认路由策略（`manual` 固定使用 Task + Neon / `auto` 按任务类型启用本机智能路由） |
| `GEMINI_DEFAULT_MODEL` | `neon` | 默认模型（`neon` / `auto` / `helium`） |
| `GEMINI_DEFAULT_THINKING` | `high` | Neon 默认思考等级（`high` / `medium` / `low` / `auto`） |
| `GEMINI_DEFAULT_CALL_MODE` | `task` | `gemini_web_ask` 默认执行模式（`task` 非阻塞后台任务 / `sync` 单次同步等待） |
| `GEMINI_MAX_TABS` | `3` | 最大并发标签上限（1–4） |
| `GEMINI_METRICS_FILE` | *（未设置）* | 可选匿名性能统计持久化文件路径（跨重启保留最近 100 条纯数值与枚举记录） |

</details>

<details>
<summary><strong>安全边界与卸载</strong></summary>

<br />

- **专属浏览器**　连接前核对回环端口和浏览器配置目录。Windows 需要能运行 Get-NetTCPConnection 和 Get-CimInstance。验证失败时用 `gemini_web_doctor` 检查。自定义启动目录应与 `GEMINI_BROWSER_PROFILE` 一致。
- **会话与取消**　独立任务使用不同的 `session_key`。同一 MCP 进程内，相同键的操作按顺序执行。未绑定的键发送时新建对话，读取时返回 `SESSION_NOT_FOUND`。取消无法撤回已提交的消息或上传，请查询任务状态确认是否结束。
- **发送范围**　Git 打包会过滤敏感路径，包含 Git 识别出的重命名前后路径。自动脱敏可能遗漏敏感内容。附件按原文件上传，发送前请检查内容。
- **人工处理校验**：遇登录页、二次验证或人机校验立即暂停提示用户在可见窗口本人操作，绝不绕过校验。
- **纵深防泄密**：通过 `realpathSync` 拦截敏感软链接，阻断 `.env`、`cookie.txt`、`*.pem`、`*.key`、`.ssh`、`.aws`、`.kube`、`edge-gemini-profile`、`chrome-gemini-profile` 与二进制文件，自动脱敏密钥、JWT、数据库连接串与私钥块。

干净卸载（校验插件清单与重解析点、遵守 `install.lock` 锁并默认清理同级 `.upgrade` 备份目录，传 `-KeepBackups` 可保留备份；默认保留 Chrome/Edge 登录目录，如需一并删除请加 `-RemoveProfile`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

</details>

<br />

## 免责声明

**Gemini Collab** 是由社区独立开发的第三方开源项目，**与 Google、Antigravity 或 Gemini 官方没有任何关联，亦未获得官方背书、赞助或授权**。文中提及的 Google、Antigravity、Gemini、Google Chrome 与 Microsoft Edge 等产品名称及商标均归其各自权利人所有。请在遵守相关服务条款的前提下合规使用本项目。

<br />

<div align="center">
  <sub>基于 <a href="./LICENSE">MIT License</a> 开源 · 独立第三方社区项目（与 Antigravity 及 Gemini 官方无关）</sub>
</div>
