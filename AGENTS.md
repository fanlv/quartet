# AGENTS.md

## 开源与隐私

Quartet 是开源项目。不得提交任何用户的个人信息（如真实姓名、联系方式）或敏感信息（如密码、API 密钥、访问令牌、私人对话）。

提交前检查暂存内容和提交信息，尤其是配置、文档、测试数据、日志和截图。示例涉及此类信息时，使用虚构数据或占位符。

## 开发约定

- 在 `main` 分支开发，Git 提交信息使用英文。项目仍在开发，重构时可直接调整接口与数据结构。
- 向用户展示完整错误。仅在明确要求时新增单元测试。
- 同一功能在 Web 端和 iOS 端均已实现时，修改任一端的该功能，都必须同步修改另一端的对应功能。
- 重构与功能方案只描述功能行为。修改后端、编写文档、修改 iOS 或项目 Skill 时阅读对应目录的约定。 [后端](backend/AGENTS.md) · [文档](docs/AGENTS.md) · [iOS](ios/AGENTS.md) · [Skill](skill/AGENTS.md)

## 构建与验证

根目录的 `go.mod` 管理后端、CLI 和 iOS Go 契约测试，并声明最低 Go 版本。Web 开发使用 `web/.nvmrc` 指定的 Node 和 `web/package.json` 的 `packageManager`。完整 Make 目标以 `make help` 为准。

| 任务 | 命令 |
| --- | --- |
| 构建 | `make build` 构建 `quartet-cli`、`eino-cli`、后端和前端。单独构建用 `make build-web` 或 `make build-frontend` |
| 检查 | `make test-go`、`make test-web`、`make lint-web`、`make e2e`。`make test` 汇总 Go、Web 组件和 Playwright 测试 |
| iOS | `make build-ios` 构建应用，`make test-ios` 无签名构建模拟器目标，`make e2e-ios` 运行 UI 测试 |
| 开发服务 | `make run-backend`、`make run-frontend`。Vite 服务用于开发，正式后端同源提供 SPA 构建 |
| 安装项目工具 | `make install-project-tools` 安装 `quartet-cli` 和项目 Skills，`make install-eino-cli` 安装独立的 `eino-cli` |

当前后端由用户手动重启。 [后端运行](backend/AGENTS.md#后端运行)

## 目录与入口

- `backend/` 是 Go 后端，`web/` 是 React/Vite SPA，`ios/` 是 SwiftUI 客户端。
- `cmd/quartet-cli` 通过 HTTP API 驱动项目 Skills，按后端地址保存 Cookie 和 CSRF 会话。`skill/` 包含 `quartet-workflow`、`quartet-schedule`、`quartet-wechat`。
- `cmd/eino-cli` 是独立 CLI，配置和运行时实现位于 `cmd/eino-cli/internal/`。

## 客户端事件流

- **Graph 页面只维持一条 SSE。** `pending`、`running`、`stepStopping`、`sessionStopping` 订阅 `/api/v1/job/:jobId/graph-run/events`，其余状态使用 `/api/v1/job/:jobId/events`。子组件复用页面的事件流。
- Web 的普通与 Graph SSE 使用稳定的 `viewerId`，在可见性变化和重连时同步状态。
- iOS 对话页只在 scene 为 active 时保持 SSE。

## Web 前端与页面调试

- 组件在 `web/src/components/`，状态与数据逻辑在 `hooks/`、`contexts/` 和 `utils/`。`src/types/` 对应后端共享类型，Playwright 用例和 fixtures 在 `web/e2e/`。
- Web 单测就近放置。
- 纯前端改动可用 `make build-frontend` 更新 `static/` 后刷新页面。
- Agent 用量响应缺少 CLI 版本时，使用版本探测结果。
- `agent-browser` 的每条页面调试命令都复用当前 worktree 的 session，并带 `--restore --restore-save auto`。

  ```bash
  agent-browser --session "$(agent-browser session id --scope worktree --prefix quartet)" \
    --restore --restore-save auto open '<站点地址>'
  ```

- 登录态失效时在同一 session 使用 `auth login <profile>`。新 profile 由用户通过 `auth save` 的 `--password-stdin` 录入，也可直接通过浏览器登录。密码与会话凭据不得写入命令行、文档、代码或日志。本地自动化可复用 Playwright 的隔离后端与初始化流程。 [E2E 环境](web/e2e/fixtures/e2e-environment.ts)

## UI 设计规范

- Web 表单与弹窗、响应式布局、Agent 和模型选择、用量展示及界面文案。 [docs/web-ui-design.md](docs/web-ui-design.md)
- iOS 主题与排版、导航、弹窗、交互、无障碍和本地化。 [docs/ios-ui-design.md](docs/ios-ui-design.md)
