# 后端开发约定

代码路径均相对于仓库根目录。

## 开发约定

- 用 `backend/pkg/logger` 记录日志。
- 进程启停、重启和 PATH 查找的跨平台差异按平台文件封装（如 `_unix.go`、`_windows.go`）。外部 CLI 统一用 `backend/pkg/executil.LookPath` 查找，包含用户级安装目录的兜底。
- ACP 工具并发错误在原会话处理并发或租约问题，保留会话上下文。

## 代码入口与分层

- `backend/cmd/web` 是 Web 后端入口，负责装配服务、路由与中间件。`backend/cmd/web/handler` 仅做参数校验、鉴权、服务编排和响应。
- `backend/services/` 负责业务逻辑并优先封装为服务方法。`backend/repository/` 负责持久化、原子写入和并发控制。
- `backend/types/model` 放共享模型和 API 类型，`backend/types/path` 统一解析 Sophia 数据路径。
- `backend/pkg/` 放可复用的基础能力。多个服务共用的执行语义放到 `backend/pkg/`，依赖方向从服务指向基础包。

### 常用业务入口

- `backend/services/aiprovider/acp` 管理对话、AI 提供商会话和回放。标题与群聊回复等单次文本生成由 `backend/services/aiprovider/textgen` 调用 CLI。
- `backend/services/aiprovider/catalog` 管理稳定的 AI 提供商 ID 与历史运行定义。`probe`、`authentication`、`install`、`versioncheck` 和 `usage` 分别负责探测、登录、安装、版本检查及订阅配额。`codexaccounts` 管理 Codex 账号切换与凭据协调，对客户端仅返回元信息。
- 获取 AI 提供商用量时并行获取 CLI 版本，并将版本填入用量响应。
- `backend/services/job` 管理对话执行、队列与恢复，`backend/services/session` 管理会话。`backend/services/graph` 管理图工作流，`backend/services/schedule` 管理 Prompt 与工作流定时器、执行记录和对应会话。 [定时任务设计](../docs/feature/feature-2026-11-27-timer-management.md)
- `backend/services/usagestats` 归集 Token 和工具调用。IM 接入由 `backend/pkg/messaging` 和 `backend/services/im` 承担，主动微信消息的持久队列在 `backend/services/wechatoutbox`。

## 数据与配置

通过 `backend/types/path` 和仓储接口访问数据。以下是新安装中相对于 `$LOCAL_MEMORY` 的路径。已有安装继续解析原有的 `quartet/` 和 `var/quartet/`。

| 路径 | 内容 |
| --- | --- |
| `sophia/config/` | 认证、Agent 配置、Prompt、工作流、定时器和消息预设 |
| `sophia/data/` | 设置、AI 提供商目录、Job、Session、上传、IM 和分享数据 |
| `sophia/usage-stats/` | 按月分片的统计，仅支持当前 schema。同版本的内容迁移与写入、刷盘串行 |
| `var/sophia/state/` | Agent 本机目录、会话、定时器审批和执行记录等持久运行状态 |
| `var/sophia/cache/` | 可重建缓存 |
| `var/sophia/tmp/` | 进程临时文件 |

- 新增 Sophia 业务环境变量时，在 `backend/types/consts` 声明常量并写明含义。`SOPHIA_CORS_ORIGINS` 默认仅同源，跨域 Cookie 需要明确来源。`SOPHIA_TRUSTED_PROXIES` 默认只信任回环。`SOPHIA_LOG_HTTP_BODY` 默认关闭，开启可能记录密钥。 [配置表](../README.zh-CN.md#配置)
- Job 对话及 Graph 的 Prompt、终点结束 Hook 共用 `backend/pkg/shellhook`。Hook 使用 `SOPHIA_*` 上下文，并为旧脚本导出 `QUARTET_*` 别名。临时脚本写入 `$LOCAL_MEMORY/var/sophia/tmp/shell/`，无法解析该根目录时使用系统临时目录。Job 工作目录仅用于执行。Hook 输出用于展示与日志，失败只记录告警。

## HTTP API 与事件流

- Sophia 面向个人电脑或可信环境。账号共享 Agent和业务数据，RBAC 控制功能权限。
- 在 `backend/cmd/web/api.go` 的 `registerRoutes` 注册路由。`GET /api/v1/health`、`POST /api/v1/auth/init`、`POST /api/v1/auth/login` 无需会话。health 返回服务状态、构建时间、实例 ID 与认证状态。
- 私有 API 使用 `quartet_session` Cookie。除 `GET`、`HEAD`、`OPTIONS` 外还需登录响应中的 `X-CSRF-Token`。新增私有路由使用 `permit(...)`，优先复用已有权限。权限定义、中文说明和依赖在 `backend/services/auth`。
- 公共分享只开放 `GET` 读取及 SSE。Job 分享用 `shareTokenMiddleware` 校验 `shareToken`，`/api/v1/public/file-preview/*` 由 handler 校验独立的 `fileShareToken`。动作、版本及接受调用方 URL 的服务端代理走私有鉴权。
- 查询和流式接口通常用 `GET`，创建与动作通常用 `POST`，更新用 `PUT` 或 `PATCH`，删除用 `DELETE`。文件接口按需使用 JSON 或 multipart。
- gzip 只处理满足阈值的缓冲 JSON。SSE 和文件下载保持流式输出。静态回落在具体路由之后注册，非 API 路径可回落到 SPA，未知 `/api` 路径返回 JSON 404。
- 新增 SSE 用 handler 的 `newSSEWriter`，保留 flush 语义。出错时只结束当前流，保留 HTTP/2 共享连接。
- 对话结束 Hook 默认在没有可见实时查看者时运行。公共分享流不计入查看者。

## 后端运行

- **用 `make web` 重启当前后端，由用户手动执行。** 重启会中断正在运行的 ACP 会话。
- `stage-web` 和 `activate-web-stage` 仅供 `backend/services/runtime` 的设置页重启流程调用。候选版本通过启动自检后才会提升，失败时回滚。
- `make web-watch` 启动独立 watchdog，只在后端端口空闲时拉起服务。`make web-stop` 停止后端和 watchdog，`make backend-stop` 只停止后端，`make web-watch-stop` 只停止 watchdog。状态和日志命令见服务命令表。 [服务命令](../README.zh-CN.md#服务命令)
- `LOCAL_MEMORY` 必须是绝对路径。后端默认通过 HTTP 监听 `0.0.0.0:8090`。将 `SOPHIA_ENABLE_HTTPS` 设为 `1`、`true` 或 `yes`，且 `cert.pem`、`key.pem` 齐备时，只启动一个 HTTPS 监听，默认地址为 `0.0.0.0:443`，ALPN 优先 `h2` 并支持 HTTP/1.1。默认证书目录为 `$LOCAL_MEMORY/apps/fanlv.fun/`，可用 `SOPHIA_CERTS_DIR` 覆盖。缺少任一文件时使用 HTTP，证书加载失败时启动报错退出。
- `SOPHIA_LISTEN_ADDR` 只覆盖后端监听地址。Make 的启停、状态和 watchdog 命令根据 `SOPHIA_ENABLE_HTTPS` 与证书设置推导默认端口。
- macOS `make autostart-install` 通过 launchd 监督 watchdog。`AUTOSTART_SCOPE=agent` 在登录时启动，`daemon` 在开机时启动且装卸需 `sudo`，后端以安装用户身份运行。两种模式互斥。安装时记录 `LOCAL_MEMORY`、HTTPS 与证书设置和 `PATH`，变更后重装。watchdog 正常停止后，launchd 会在下次登录或开机时再启动它。卸载时使用与安装相同的 scope 执行 `make autostart-uninstall`。 [自启脚本](../scripts/autostart.sh)
- macOS 构建优先使用稳定签名，可用 `SOPHIA_SIGN_IDENTITY` 指定身份。缺少可用身份时构建会告警。首次部署或更换身份后，按需为 `bin/sophia-web` 重新授予目录访问权限。 [签名脚本](../scripts/codesign-darwin.sh)
