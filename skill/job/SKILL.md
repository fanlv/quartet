---
name: sophia-job
description: "在 Sophia Agent 下创建对话、发送或追问消息、等待指定轮次、读取 Session 历史，以及查找、停止、继续队列或删除 Job。适用于通过 Sophia 启动一次对话任务，或处理已有 Job。"
metadata:
  requires:
    bins: ["sophia-cli"]
  cliHelp: "sophia-cli job --help"
---

# Sophia 对话 Job

用 `sophia-cli job` 操作已连接的 Sophia 后端。连接地址沿用 `SOPHIA_BASE_URL`，登录会话按地址保存。首次使用在终端运行 `sophia-cli auth login --username <用户名>`。命令失败时保留完整错误。

用 `sophia-cli agent list --json` 把 Agent 名称解析成 ID。新对话优先用用户指定的 AI 提供商和模型，其次用该 Agent 的默认配置。需要确认可用选项时查 `sophia-cli ai-provider list --json`。操作已有 Job 时用 ID 定位，或按 Agent 列表和标题找到用户所指的 Job。多个候选会改变操作目标时，先确认目标。

## 发消息和取结果

```sh
sophia-cli job start --agent '<agent-id>' --ai-provider codex --request-id '<uuid>' --text '说明订单导出的实现'
sophia-cli job send '<job-id>' --session '<session-id>' --request-id '<uuid>' --text '把涉及的入口列出来'
sophia-cli job wait '<job-id>' --message-id '<client-message-id>' --timeout 30m
sophia-cli job history '<job-id>' --session '<session-id>' --limit 80
```

- `start` 会建 Job 并发出首条消息。`send` 省略 `--session` 时优先使用该 Job 最近的普通 Session。给尚无 Session 的 Job 发首条消息时带上 `--ai-provider`。发送多行文本时可把正文传给 stdin 并用 `--text -`。
- 每次新提交用新的请求 ID。同一次提交的结果未知时，用相同参数和 `--request-id` 重试。受理后保留返回的 `jobId` 和 `clientMessageId`。
- 用户要求等回复时，用 `wait` 跟踪该 `clientMessageId`。完成后用回执的 `sessionId` 读取历史，定位对应 ID 的用户消息，再取本轮的助手回复。用 `--before` 传入 `page.beforeCursor` 可继续查较早的消息。老回执缺少 Session ID 时可从 `job get` 的会话 ID 查找。
- 等待超时后可以沿用相同的 Job ID 和消息 ID 继续等。若给当前正在执行的 Job 发消息，该消息会在当前轮结束后才有机会出队，此时返回排队状态。

## 查找和控制 Job

```sh
sophia-cli job list --agent '<agent-id>' --json
sophia-cli job get '<job-id>'
sophia-cli job stop '<job-id>'
sophia-cli job queue '<job-id>'
sophia-cli job queue continue '<job-id>'
sophia-cli job delete '<job-id>'
```

`stop` 中断当前回复并暂停待发队列。`queue continue` 恢复待发项，重发被中断的那条消息需要新的请求 ID。`delete` 清理 Job 和关联会话，在用户明确要求删除该 Job 时使用。

图工作流编排和启动使用 **sophia-workflow**。定时执行使用 **sophia-schedule**。向人发送 APNs 或微信通知使用 **sophia-notify**。
