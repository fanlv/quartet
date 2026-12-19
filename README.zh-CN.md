# Sophia

<p align="center">
  <strong>本地优先的 AI 提供商工作台，覆盖对话、可视化工作流与定时自动化。</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> | 简体中文
</p>

Sophia 将电脑上已经安装的 AI 编程工具汇集到一个浏览器工作台中。它以
[Agent Client Protocol（ACP）](https://agentclientprotocol.com/)作为统一接入边界，
让你可以在同一套界面中进行交互式对话、编排可复用的多 AI 提供商工作流、观察实时执行过程，
并将任务历史保存在本地。

Sophia 面向在个人电脑或其他受控环境中运行的可信共享实例。多个登录账号共享同一套Agent和
业务数据，并通过角色限制可用能力。项目目前仍在快速开发中，在稳定版本发布前，API 和本地
数据格式可能会发生变化。

## 核心功能

- **统一接入多个 AI 提供商**：维护内置与自定义 ACP AI 提供商目录，探测可用模型和思考等级，并支持在
  对话中切换 AI 提供商、模型和思考等级。
- **AI 提供商生命周期管理**：检查可用性和版本，并可从 Web 或 iOS 执行目录中明确声明的安装、
  升级与卸载流程。
- **实时 AI 提供商对话**：实时展示回答、思考过程、工具调用、图片和完整错误信息；保存会话历史，
  支持停止、恢复、重命名、置顶和只读分享任务。任务运行期间发送的后续消息会进入 Web 与
  iOS 共享的服务端持久队列。
- **安静的完成通知**：Graph 结束和对话轮次可以共用 Shell Hook 通知外部系统；当 Web 或 iOS
  页面正在实时查看该 Job 时，对话通知默认跳过。
- **Agent 与项目目录**：以项目目录组织任务，记忆每个 Agent的默认配置，在对话中使用文件，
  并展示当前 Git 分支。
- **可视化 Graph 工作流**：通过画布连接 Prompt、Clarify、Shell、If/Else 和 Loop 节点，
  支持变量、并发控制、静态校验、Hook、实时进度以及可恢复的人工确认步骤。
- **定时自动化**：使用 Cron 表达式运行 Graph 工作流，支持启停、超时、并发上限、立即运行，
  并可跳转到最近一次任务。
- **本地持久化与统计**：将Agent、任务、会话、工作流、定时任务和用量统计保存为本地文件；
  可按 Agent、模型、工具和时间范围查看使用情况，并提供每日 Token 明细与模型提供方上报的
  缓存命中率。
- **即时通讯接入**：在设置中完成配置后，可通过飞书/Lark 和个人微信接收任务并回复结果。
- **原生 iOS 客户端**：`ios/` 下的 SwiftUI 应用 Sophia 在局域网内连接同一个后端，支持对话、
  附件、Graph 运行、定时任务和用量统计。
- **可由 AI 提供商操作的自动化**：内置 `sophia-cli` 以及工作流、定时任务和微信 Skill，让兼容
  的 AI 编程工具管理自动化，同时避免修改用户手工编排的工作流。

## 界面预览

### 首页与Agent

![Sophia 首页中的任务列表](./docs/images/home.png)

### AI 提供商对话

![Sophia AI 提供商对话与实时工具调用](./docs/images/chat.png)

### 可视化工作流

![Sophia 可视化 Graph 工作流编辑器](./docs/images/workflow.png)

### 用量统计

![Sophia 用量统计](./docs/images/usegae.png)

### 设置

![Sophia 设置](./docs/images/setttings.png)

### iOS 客户端（Sophia）

| 最近任务 | 新任务 |
|---|---|
| ![Sophia 最近任务列表](./docs/images/ios-recent-tasks.jpg) | ![Sophia 新任务面板](./docs/images/ios-new-task-composer.png) |

| AI 提供商对话 | 定时任务 |
|---|---|
| ![Sophia AI 提供商对话与实时工具调用](./docs/images/ios-ai-provider-conversation.png) | ![Sophia 定时任务列表](./docs/images/ios-scheduled-tasks.jpg) |

| 文件浏览 | 设置 |
|---|---|
| ![Sophia 项目文件浏览](./docs/images/ios-files.jpg) | ![Sophia 设置](./docs/images/ios-settings.png) |

| 用量统计 | 每日 Token 明细 |
|---|---|
| ![Sophia 用量统计](./docs/images/ios-usage-statistics.png) | ![Sophia 每日 Token 明细](./docs/images/ios-usage-daily-token.png) |

## Graph Workflow

Graph Workflow 将可重复的工作编排成可视化流程，统一保存在工作流库中。手动启动时，按连线顺序
取第一个新建会话的 Prompt 节点。该节点必须配置 Agent，任务归属和默认工作目录由这个 Agent 提供。
工作流可预设该 Agent 目录下的工作目录。定时任务可设置自己的运行环境。

### 编排多 AI 提供商流程

- **Prompt 节点**通过指定的 ACP AI 提供商、模型和思考等级执行任务。每个节点可以创建
  新会话，也可以继承上游 AI 提供商会话的上下文。
- **Clarify 节点**会主动暂停工作流，等待人工讨论。你可以在该节点的会话中继续沟通，得出
  结论后再恢复后续流程。
- **Shell 节点**在 AI 提供商任务之间运行项目命令，因此可以把分析与构建、测试、Lint、脚本
  或部署步骤串在一起。
- **If/Else 节点**根据变量条件选择分支；**Loop 节点**可以按固定次数执行嵌套子图，也可以
  一直运行到满足指定条件。
- 流程可以分叉并发执行，再在下游汇合。工作流级配置可限制并发数、节点与任务超时、循环次数
  和运行时生成的节点实例总量。

节点之间通过变量传递结构化结果。Prompt 和 Shell 节点可以输出命名变量，供后续 Prompt、
条件判断和脚本使用。保存或运行前，Sophia 会一次性校验拓扑、条件表达式、变量引用、并行
写入冲突以及并发复用同一会话等问题，并完整展示所有校验错误。

### 观察、控制与恢复运行

- 画布实时展示节点和连线状态；每个 AI 提供商节点的对话、思考、工具调用、命令输出、耗时和
  完整错误信息都可以在运行记录中查看。
- 可以立即停止整个流程，也可以请求在当前步骤边界停止；尚未生效的分步停止还可以取消。
- 失败、超时、中断和分步停止的流程都会保留可恢复状态。继续运行时会保留已经完成的工作，
  只重试未完成部分，包括嵌套循环中正在执行的轮次。
- 正在运行或可恢复的流程可以应用新版本。尚未开始的节点使用新配置，运行中和已完成的节点
  仍保留它们实际执行时的版本。
- 节点 Hook 和结束 Hook 可用于发送通知、记录外部状态或触发后续脚本，并且不会改变工作流
  本身的执行结果。

Graph Workflow 适合多 AI 提供商代码审查、规划/实现/验证流水线、带人工审批的调研任务、重复
批处理，以及其他比单轮对话更需要控制力和可观察性的任务。

### Code Review 示例

[`docs/demo/review-demo.json`](./docs/demo/review-demo.json) 提供了一个可复用的多 AI 提供商
代码审查工作流。流程会在两个主审 AI 提供商之间轮换，要求当前 AI 提供商逐项复核审查结果，可选
调用另一个 AI 提供商进行对抗验证，再复用原会话修复确认的问题。外层与内层循环会重复执行审查、
验证和修复，直到结果逐步收敛。

该示例是可移植的 Graph 配置。运行前为新建会话的节点配置 Agent，按需设置 `Code`、`Doc`、
`MultiWorker`、`AIProviderCheck` 和 `Notice` 变量。以下命令可校验配置并添加到 CLI 管理的工作流库。

```bash
sophia-cli workflow validate --config-file docs/demo/review-demo.json
sophia-cli workflow create --name "Code Review" \
  --description "多 AI 提供商迭代审查、验证与修复" \
  --config-file docs/demo/review-demo.json
```

## 定时任务

从 Web 的「定时任务管理」或 iOS 的「定时任务」入口安排一段 Prompt 或已保存的图工作流。
可指定日期和时间执行一次，也可按每小时、每天、每周或自定义五段 Cron 重复执行。重复计划
可在指定日期结束，也可限制累计受理次数。

后端按定时器的时区触发，并限制同一定时器的并发数。可停用计划，也可用「立即运行」消耗
一次执行机会。启用需要相应执行权限，工作流更新后需要在本机确认新版本。

执行记录包含状态、错过的触发和完整错误，也可打开关联的 Job。删除定时器后，仍可查阅既有执行记录。
也可通过 `sophia-cli schedule` 管理计划和查看历史。

自动触发需要后端运行。可以用 `make web-watch` 监控服务，并在端口不可用时自动拉起后端。

## 完成 Hook

可以在设置中配置一段全局默认 Shell Hook，用于任务完成通知或其他副作用。Graph 终点结点可选择
使用它；每个交互式对话轮次在完成、失败或停止后也会判断是否执行。默认情况下，如果有已登录的
Web 或 iOS 页面正在可见地查看该 Job，对话 Hook 会被跳过。隐藏的浏览器标签页、处于非活跃或
后台状态的 iOS App、公共分享读者和服务端内部订阅者都不算实时查看者。被跳过的通知不会延迟
补发；后续轮次在无人查看时结束，才会正常执行 Hook。

脚本可读取触发来源、Job/Session 标识、本轮结果、错误信息、最后一条助手消息和查看状态等
`SOPHIA_*` 上下文变量。脚本以 Job workdir 为执行目录，临时脚本文件写入
`$LOCAL_MEMORY/var/sophia/tmp/shell/`；无法解析 `LOCAL_MEMORY` 时才回退到系统临时目录。Hook
输出只用于诊断，Hook 失败不会改变任务结果。

## iOS 客户端

[`ios/`](./ios) 目录是原生 SwiftUI 客户端 **Sophia**，连接同一个 Sophia 后端，面向个人在
局域网内使用：手机上不运行任何 AI 提供商，也不直接访问后端机器的文件系统，所有能力都通过 Web 端
同样的登录态 HTTP 与 SSE 接口完成，因此两个客户端看到的是同一份Agent、任务和会话。

- **连接与登录**：配置一个 Sophia 服务地址，使用 Sophia 用户名和密码登录。进入主界面前
  会先做健康检查和会话校验；明文 `http://` 地址需要显式确认；密码不会保存在设备上；界面上
  出现哪些操作由角色权限决定。
- **最近任务**：分页任务列表，支持按 Agent筛选，以及置顶、重命名、删除和停止；可以切换隐藏
  或显示由定时任务生成的运行。Agent与任务摘要有本地缓存，后端不可达时仍能打开列表并标记
  数据已过期。
- **AI 提供商对话**：新建对话时选择 Agent、AI 提供商、模型和思考等级，也可以继续已有
  对话。回答、思考过程、工具调用、图片、Markdown、表格和可单独复制的代码块通过 SSE 实时
  展示，输入区同时显示 Token 累计、耗时、当前工作目录和 Git 分支。AI 提供商忙碌时发送的消息
  会保留在服务端队列中，App 重启后仍可恢复，并与 Web 端同步。
- **附件**：支持发送照片、相机拍摄和系统文件选择器中的图片，过大的图片会在上传前压缩。
- **预置消息与历史**：所有 Agent 共用设置中的「配置消息」列表，对话也可以复用最近发送过的内容。
- **Graph Workflow**：启动全局库中的工作流前，可以调整全局执行限制、初始变量，
  以及 Prompt、Shell、澄清和条件节点的逐节点配置。运行页展示进度、执行轨迹、节点会话和
  Shell 输出，并支持停止、步骤后停止、取消停止、恢复运行和结束澄清讨论。
- **定时任务**：管理 Prompt 和图工作流定时器，可立即运行、筛选执行记录并打开关联的 Job。
- **用量统计**：支持 7/30/90 天、全部和自定义范围，展示耗时、轮次、每日 Token 明细、模型
  提供方上报的缓存命中率，以及按 Agent、模型和工具的排行。
- **AI 提供商**设置可查看内置与自定义 AI 提供商，检查可用性和版本，执行受支持的安装、升级和卸载
  流程，并配置环境变量、默认参数、收藏模型与角色分工。
- **连接管理**：查看当前服务地址和最后成功同步时间，重启 Web 服务、重新配置连接，或退出并
  清除连接。
- **后台行为**：应用离开活跃前台状态后停止事件流，回到前台重新读取服务端快照，不会静默展示
  过期进度。

接口错误会保留请求方法、URL、HTTP 状态和完整响应正文，并支持在应用内复制。

构建需要 macOS、Xcode 26 或更新版本、iOS 26 或更新版本，以及 CocoaPods 1.15 或更新版本：

```bash
make pod-install   # 安装或同步 iOS CocoaPods 依赖与 workspace
make build-ios     # 构建真机 Debug 版本
make test-ios      # 无签名构建 iOS Simulator 版本
make e2e-ios       # 在模拟器运行原生 XCUITest 端到端测试
```

请打开 `ios/Sophia.xcworkspace`，不要直接打开 `ios/Sophia.xcodeproj`；选择签名团队后即可
运行。更详细的能力范围和验证边界见 [`ios/README.md`](./ios/README.md)。

## AI 提供商支持

Sophia 的内置目录目前支持以下 ACP CLI。「AI 提供商」页面可对目录中声明了对应能力的条目执行
安装、升级、卸载和可用性检查，也可以在同一目录中添加自定义 ACP 启动定义。

| AI 提供商 | 必需的 CLI | Sophia 使用的 ACP 命令 | ACP 接入方式 |
|---|---|---|---|
| TraeCLI | `traex` | `traex acp serve` | CLI 内置 |
| Grok | `grok` | `grok --no-auto-update agent stdio` | CLI 内置 |
| OpenClaw | `openclaw` | `openclaw acp` | CLI 内置 |
| Claude Code | `claude` | `claude-agent-acp` | **需要额外安装 `@agentclientprotocol/claude-agent-acp` 包** |
| Antigravity | `agy` | `antigravity-acp` | 自动安装所需的 `antigravity-acp` 包和 Bun |
| Cursor | `cursor-agent` | `cursor-agent acp` | CLI 内置 |
| GitHub Copilot | `copilot` | `copilot --acp --stdio` | CLI 内置 |
| Droid | `droid` | `droid exec --output-format acp` | CLI 内置 |
| Kimi | `kimi` | `kimi acp` | CLI 内置 |
| Codex | `codex` | `codex-acp` | **需要额外安装 `@agentclientprotocol/codex-acp` 包** |
| CodeBuddy | `codebuddy` | `codebuddy --acp` | CLI 内置 |
| Kiro | `kiro-cli` | `kiro-cli acp` | CLI 内置 |
| OpenCode | `opencode` | `opencode acp` | CLI 内置 |
| KiloCode | `kilocode` | `kilocode acp` | 可通过 AI 提供商目录使用 npm 安装 |
| QCode | `qoderclicn` | `qoderclicn --acp` | CLI 内置 |

外部工具的账号、订阅和认证仍由对应厂商的工具自行管理。

只要有一个可用 AI 提供商就能开始对话。某个 AI 提供商不可用或探测失败时，Sophia 会跳过它，
不会阻塞应用其余部分的加载。

## 快速开始

### 环境要求

- Go `1.25` 或更高版本
- Node.js `>=22.18.0 <23`
- npm `>=10.9.0 <11`
- Git、GNU Make、Bash，以及 `lsof` 等常用 Unix 工具
- 至少一个受支持 ACP AI 提供商的可用账号；对应 CLI 可在启动前安装，也可以稍后从
  **设置 > AI 提供商**安装

当前构建和服务脚本主要面向 Linux 与其他类 Unix 环境。

### 1. 克隆仓库并配置本地存储

```bash
git clone https://github.com/fanlv/sophia.git
cd sophia

export LOCAL_MEMORY="$HOME/.sophia-memory"
mkdir -p "$LOCAL_MEMORY"
```

`LOCAL_MEMORY` 必须是绝对路径。Sophia 会以它作为持久化配置、任务、会话、工作流、
定时任务、上传文件和用量统计的根目录。

### 2. 构建并启动 Sophia

```bash
make web
```

在普通源码检出中，Sophia 由一个后端进程同时提供构建后的前端页面和 API，默认地址为：

```text
http://127.0.0.1:8090
```

`make web` 会构建前端和后端，以脱离终端的方式启动后端，并将日志写入
`/tmp/quartet-backend.log`。

### 3. 打开页面

首次打开时先创建管理员账号，后续访问需要登录 Sophia。创建或选择 Agent，选择可用的 AI 提供商
和模型，然后发送消息。AI 提供商安装、环境变量、收藏模型、默认参数和角色分工统一在
**设置 > AI 提供商**中维护。

## 外部 ACP AI 提供商

最直接的方式是使用**设置 > AI 提供商 > 安装与升级**。执行前会展示目录中预置的完整命令，
执行后会保留完整结果。也可以使用外部 AI 提供商的官方工具手工安装和登录。此时需要确保 AI 提供商
CLI 及其 ACP 适配器都位于启动 Sophia 时使用的同一个 `PATH` 中，修改 `PATH` 后重启后端。

Claude Code 和 Codex 的主 CLI 包本身不提供 Sophia 使用的 ACP 命令。安装 `claude` 或
`codex` CLI 后，还需要分别安装对应的 ACP 适配器：

```bash
npm install -g @agentclientprotocol/claude-agent-acp
npm install -g @agentclientprotocol/codex-acp
```

Claude Code 要求后端的 `PATH` 中同时能找到 `claude` 和 `claude-agent-acp`；Codex 要求
同时能找到 `codex` 和 `codex-acp`。

## 服务命令

| 命令 | 说明 |
|---|---|
| `make build` | 构建 CLI、后端和前端产物 |
| `make web` | 构建前端和后端，并启动或重启脱离终端运行的 Web 服务 |
| `make web-status` | 查看后端与 watchdog 状态 |
| `make web-logs` | 持续查看 `/tmp/quartet-backend.log` |
| `make web-stop` | 停止 watchdog、后端并清理游离的 `sophia-web` 进程 |
| `make backend-stop` | 只停止后端，保留 watchdog |
| `make web-watch` | 启动独立 watchdog，在端口不可用时拉起后端 |
| `make web-watch-stop` | 只停止 watchdog，不停止后端 |
| `make web-watch-logs` | 持续查看 `/tmp/quartet-watchdog.log` |
| `make build-frontend` | 将 SPA 重新构建到 `static/`，不重启后端 |
| `make build-web` | 构建 `bin/sophia-web`，不重启服务 |
| `make build-cli` | 构建 `bin/sophia-cli` |
| `make install-project-tools` | 安装 `sophia-cli` 与全部项目 Skill |
| `make test-go` | 运行全部 Go 测试 |
| `make test-web` | 运行前端组件测试 |
| `make lint-web` | 运行前端 ESLint 检查 |
| `make e2e` | 运行前端 Playwright 测试 |
| `make build-ios` | 在 macOS/Xcode 上构建 iOS 应用 |
| `make test-ios` | 无签名构建 iOS Simulator 目标 |
| `make pod-install` | 安装或同步 iOS CocoaPods 依赖 |
| `make e2e-ios` | 在模拟器运行原生 iOS UI 测试 |

## 配置

| 环境变量 | 必需 | 说明 |
|---|---:|---|
| `LOCAL_MEMORY` | 是 | Sophia 持久化数据和运行状态使用的绝对路径 |
| `SOPHIA_LISTEN_ADDR` | 否 | 覆盖默认监听地址 |
| `SOPHIA_CORS_ORIGINS` | 否 | 以逗号分隔的跨域来源白名单；未设置时仅允许同源 |
| `SOPHIA_TRUSTED_PROXIES` | 否 | 可信反向代理的 IP/CIDR，用于识别客户端 IP 和 HTTPS。默认只信任回环地址，设为 `none` 可禁用 |
| `SOPHIA_LOG_LEVEL` | 否 | 初始日志级别：`debug`、`info`、`warn` 或 `error` |
| `SOPHIA_LOG_HTTP_BODY` | 否 | 记录 HTTP 请求和响应正文；默认关闭，可能暴露密钥 |
| `SOPHIA_STATIC_DIR` | 否 | 构建后的前端目录，默认为 `static` |
| `SOPHIA_CERTS_DIR` | 否 | 存放 `cert.pem` 和 `key.pem` 的目录，默认为 `$LOCAL_MEMORY/apps/fanlv.fun/` |
| `SOPHIA_ENABLE_HTTPS` | 否 | 设为 `1`、`true` 或 `yes`，且证书和私钥齐备时启用 HTTPS |
| `SOPHIA_MAX_ACP_AI_PROVIDERS` | 否 | ACP AI 提供商实例缓存上限 |
| `SOPHIA_ACP_PROBE_CONCURRENCY` | 否 | ACP 能力探测最大并发数 |
| `SOPHIA_MESSAGES_CACHE_BYTES` | 否 | 消息历史内存缓存预算；设为 `0` 可关闭 |
| `SOPHIA_BASE_URL` | 否 | `sophia-cli` 使用的后端地址，默认先探测本机 HTTPS 443，再尝试 HTTP 8090 |

登录结果、已认证会话的来源和写请求结果按 UTC 日期追加到 `$LOCAL_MEMORY/var/sophia/state/auth/audit/`。旧安装使用 `var/quartet` 下的对应目录。审计记录使用独立的会话编号。

已有安装继续使用 `$LOCAL_MEMORY/quartet/` 和 `$LOCAL_MEMORY/var/quartet/` 中的数据。新安装使用
`sophia/` 和 `var/sophia/`。同一设置优先使用 `SOPHIA_*`，也接受旧的 `QUARTET_*`。
安装项目工具时也会提供 `quartet-cli`，供现有脚本继续调用。

`make web` 默认通过 HTTP 监听 `0.0.0.0:8090`。证书目录中同时存在 `cert.pem` 和
`key.pem` 时，运行 `SOPHIA_ENABLE_HTTPS=1 make web` 可启动单个 HTTPS 监听，默认地址为
`0.0.0.0:443`。缺少任一文件时使用 HTTP。HTTPS 证书加载失败时，启动会报错退出。

`SOPHIA_LISTEN_ADDR` 可以覆盖任一协议的监听地址。运行 `make web-status`、`make web-stop`
和 `make web-watch` 时使用相同的 HTTPS 与证书设置。macOS 上的 `make autostart-install`
会保存这些设置，用于之后的自启。

CLI 默认探测 `https://127.0.0.1:443` 上的 Sophia 后端，不可用时尝试 `http://127.0.0.1:8090`。
自动探测到的本机 HTTPS 连接跳过证书校验，显式设置的 HTTPS 地址使用正常证书校验。CLI 按实际后端地址保存会话。

Sophia 始终使用用户登录会话保护私有 API。首次启动时，在 Web 初始化页创建首个管理员。后续由管理员在设置中创建用户和分配角色。Web、iOS 和 `sophia-cli` 均通过 Cookie 登录，不再使用共享 Token。完整边界请查看[权限与访问控制文档](docs/arch/permissions/README.md)。

## 数据与隐私

Sophia 自身状态使用本地文件保存：

```text
$LOCAL_MEMORY/
├── sophia/
│   ├── config/       # 认证、Agent、Prompt、工作流、定时任务和预置消息
│   ├── data/         # 设置、AI 提供商目录、任务、上传、IM 与分享数据
│   └── usage-stats/  # 按月分片的用量统计
└── var/sophia/
    ├── state/        # Agent 本机目录、会话状态与定时任务历史
    ├── cache/        # 可重建缓存
    └── tmp/          # 进程临时文件；Hook 脚本位于 tmp/shell/
```

重要记录采用原子写入。备份 `LOCAL_MEMORY` 即可备份整个 Sophia 实例的状态。登录账号共享 Agent
与业务数据，角色只控制功能能力，不提供数据隔离。

消息和文件仍会发送给你选择的 AI 提供商与模型提供方。请查看对应提供方的隐私政策，并了解其
本地 CLI 获得的权限。

## 架构

```mermaid
flowchart LR
    UI["React + Vite 前端"]
    IOS["SwiftUI iOS 客户端"]
    CLI["sophia-cli + 项目 Skill"]
    API["Go + Hertz 后端"]
    ACP["ACP AI 提供商子进程"]
    DATA["本地文件存储"]
    IM["飞书 / Lark 与微信"]

    UI <-->|HTTP + SSE| API
    IOS <-->|HTTP + SSE| API
    CLI <-->|认证 HTTP| API
    API <-->|ACP stdio| ACP
    API <-->|原子读写| DATA
    IM <-->|消息与媒体| API
```

HTTP handler 只负责参数校验、鉴权与服务编排，业务规则由 service 维护，repository 负责
持久化，`backend/types/path` 统一管理存储布局。所有 AI 提供商都通过同一套 ACP 会话与事件
链路接入。根目录的 `go.mod` 管理后端、CLI 和 iOS Go 契约测试。

| 路径 | 作用 |
|---|---|
| `backend/cmd/web` | Web 服务、API 路由、中间件和应用装配 |
| `backend/services` | 认证、AI 提供商、任务、Graph、调度、Agent、IM、Skill 与统计业务逻辑 |
| `backend/repository` | 本地数据持久化 |
| `backend/pkg` | ACP、即时通讯、文件存储、日志和通用基础设施 |
| `backend/types/model` | 共享请求、响应与领域模型 |
| `backend/types/path` | 配置、业务数据和运行状态的统一路径规则 |
| `cmd/sophia-cli` | 通过认证 API 管理工作流、定时任务、Agent、Job、AI 提供商与微信 |
| `web` | React 前端 |
| `ios` | 面向个人局域网使用的原生 SwiftUI 客户端（Sophia） |
| `skill` | 由 `sophia-cli` 驱动的工作流、定时任务与微信 Skill |

## CLI 与项目 Skill

为受支持的 AI 编程工具安装 `sophia-cli` 和项目自带的 Skill。

```bash
make install-project-tools
```

该命令会将 `sophia-cli` 默认安装到 `~/.local/bin`，并注册：

- `sophia-workflow` 支持创建、查看、校验、更新、删除和运行 CLI 管理的工作流。用户
  手工编排的工作流对 CLI 保持只读。
- `sophia-schedule`：管理 Prompt 和图工作流定时器，并查询执行历史。
- `sophia-notify` 用于推送通知和运行结果，默认发 APNs，用户指定微信时通过 iLink 发送。
- `sophia-job` 用于新建和继续对话、等待指定轮次、读取 Session 历史，以及管理 Job 和队列。

CLI 还可以列出 Agent 和已安装的 AI 提供商。只安装一套项目 Skill 时，显式指定其名称。

```bash
make install-skill SKILL_NAME=sophia-workflow
```

同一命令也接受 `sophia-schedule`、`sophia-notify` 和 `sophia-job`。

## 开发

```bash
make build           # 构建全部应用产物
make build-all       # 构建所有 Go 应用
make build-cli       # 构建 sophia-cli
make build-frontend  # 类型检查并构建 React 应用
make test-go          # 运行全部 Go 测试
make test-ios        # 在 macOS 上无签名构建 iOS Simulator 目标
make e2e-ios         # 在模拟器运行原生 iOS UI 测试
make test-web        # 运行前端组件测试
make lint-web        # 运行前端 ESLint 检查
make e2e             # 运行 Playwright 端到端测试
make test            # 运行 Go 测试、前端测试和端到端测试
go test ./...        # 运行 Go 测试
```

也可以在 `web/` 目录中使用前端命令：

```bash
npm run dev
npm run build
npm run lint
npm test
```

## 参与贡献

欢迎提交 Issue 和 Pull Request。提交修改前，请遵循现有的服务分层，并运行与所改代码相关的
检查。

## 开源协议

Sophia 使用 [Apache License 2.0](LICENSE) 开源。
