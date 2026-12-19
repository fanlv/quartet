---
name: sophia-notify
description: "通过 Sophia 主动发送提醒、消息和运行结果，适用于即时推送，以及为定时任务和工作流配置通知。默认用 APNs 推送到当前账号已注册的 iOS 设备，用户指定微信时通过 iLink 发送。也用于查询已登录的微信账号。"
metadata:
  requires:
    bins: ["sophia-cli"]
  cliHelp: "sophia-cli --help"
---

# Sophia 通知

## 选渠道

| 用户要求 | CLI 命令 |
|---|---|
| 未指定渠道，或要求 iOS、iPhone、APNs 推送 | `sophia-cli apns send` |
| 指定微信或微信收件人 | `sophia-cli wechat send` |

用户明确要求发两个渠道时分别发送。原渠道失败或 APNs 无设备入队时，报告该渠道的实际结果，仅在用户指定时切换渠道。

两个渠道共用 `sophia-cli` 登录。首次使用 `sophia-cli auth login --username <用户名>`。`SOPHIA_BASE_URL` 可以指定后端，默认先探测本机 HTTPS 443，再尝试 HTTP 8090。发送需要 `im.send` 权限，APNs 还需要 `job.read`。

## APNs 通知（默认）

APNs 推送到当前 CLI 账号在该后端注册的 iOS 设备，后端归档完整正文。

```sh
sophia-cli apns send --title '运行结果' --file report.md
```

- 正文可用 `--content` 或 `--file`，也可从 stdin 读取。`--title` 省略时取正文开头。
- JSON 返回消息 `id` 和已入队设备数 `queuedDevices`。按入队状态报告。`queuedDevices=0` 时说明正文已归档、没有设备进入发送队列，可以检查后端 APNs 配置和该账号的设备注册。

## 微信通知

```sh
sophia-cli wechat accounts --json
sophia-cli wechat send --file report.md
sophia-cli wechat send --user '<ilinkUserId>' --file report.md
```

- 省略 `--user` 时发给后端配置的微信管理员白名单。指定收件人时使用 `accounts` 返回的 `ilink_user_id`，`--user` 可以重复。没有 iLink 登录账号时，在 Sophia Web 完成扫码登录。
- `--file` 省略或设为 `-` 时从 stdin 读正文。后端自动分片长消息。默认等待各分片标记为已发送，`--wait=false` 入队后返回任务 ID。

## 定时任务与工作流

未来发送的通知使用 sophia-schedule 设置时间，把所选渠道的命令写进定时 Prompt 或图工作流的 Shell 节点。两个发送命令都支持 `--idempotency-key`。重试同一次通知时复用原 key 和发送参数，每次独立通知使用新的 key。失败时保留 CLI 的完整错误。
