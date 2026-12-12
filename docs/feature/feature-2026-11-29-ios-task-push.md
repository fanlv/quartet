# iOS 任务推送方案

Sophia 目前在收到 Job 列表刷新时检查状态变化，并在后台生成本地提醒。首期由 Quartet 后端通过 Apple Push Notification service（APNs）发送任务结果，让用户在锁屏或 App 挂起时收到提醒，点开后查看对应任务。 [现有本地通知](../../ios/Quartet/App/AppModel.swift) · [Apple 通知说明](https://developer.apple.com/documentation/usernotifications)

## 自签构建与自托管部署

Quartet 通过加密的 HTTP/2 连接向 APNs 提交可见提醒，发送端使用出站 443 端口。用户点开提醒后，App 通过原有服务地址访问任务，可使用局域网或 VPN。 [APNs 发送请求](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)

部署者使用自己的 Apple Developer Team 和 Bundle ID 签名构建，在对应的 App ID 和 Xcode 工程中启用 Push Notifications。自建 Quartet 后端直连 APNs，使用对该 Bundle ID 有发送权限的 `.p8` 签名私钥、Key ID 和 Team ID 签发 JWT。 [Apple 设备注册](https://developer.apple.com/documentation/usernotifications/registering-your-app-with-apns) · [Apple 令牌认证](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)

开发签名使用 APNs 沙箱 `api.sandbox.push.apple.com`，TestFlight 构建使用生产环境 `api.push.apple.com`。按构建的签名环境选择端点和私钥，设备令牌、发送环境和 Bundle ID 必须匹配。 [Apple 签名环境](https://developer.apple.com/documentation/bundleresources/entitlements/aps-environment) · [APNs 发送请求](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)

## 凭据与本机状态

- APNs `.p8` 私钥默认放在 `$LOCAL_MEMORY/var/quartet/secrets/apns/`，由后端运行账号持有。macOS 和 Linux 上使用 `0700` 目录权限和 `0600` 文件权限。APNs 部署配置只记录 Team ID、Key ID、Bundle ID、环境和私钥路径，也可以指向 `LOCAL_MEMORY` 之外受保护的密钥文件。 [Apple 私钥管理](https://developer.apple.com/help/account/keys/create-a-private-key/)
- 设备令牌和待投递记录保存到 `$LOCAL_MEMORY/var/quartet/state/apns/`，归当前实例管理。Git、跨机器同步和普通配置导出均排除凭据目录与投递状态目录。备份私钥时使用独立的加密备份，解密凭据保存在另一处。
- 后端用 `.p8` 签发 APNs 认证令牌。Quartet 默认从 `$LOCAL_MEMORY/apps/fanlv.fun/` 读取用于 HTTPS 的 `cert.pem` 和 `key.pem`，可用 `QUARTET_CERTS_DIR` 覆盖。 [现有 HTTPS 配置](../../README.zh-CN.md#配置)

## 从登录到打开提醒

```mermaid
sequenceDiagram
    participant App as Sophia
    participant Server as Quartet 后端
    participant Apple as APNs
    App->>Server: 登录 Quartet 账号
    Server-->>App: 返回登录会话
    App->>Apple: 用户开启提醒后通过 iOS 注册
    Apple-->>App: 系统回调返回设备令牌
    App->>Server: 使用登录会话登记设备令牌
    Note over Server: 将设备绑定到会话所属账号
    Note over Server: 从 Web、iOS 或 CLI 受理执行时记录发起账号
    Server->>Server: 保存结果后查询该账号的有效设备
    Server->>Apple: 按设备令牌逐台提交提醒
    Apple-->>App: iOS 按系统设置展示提醒
    App->>Server: 用户点开后鉴权并读取任务
```

## 功能要求

### FR-1 开启提醒与登记设备

- iOS 设置提供单行「任务提醒」开关，首次开启时申请系统权限，已授权时直接向系统登记。需要处理通知权限或错误时，设置页显示对应的操作项。 [Apple 通知权限](https://developer.apple.com/documentation/usernotifications/asking-permission-to-use-notifications)
- App 提交本次安装的标识、设备令牌和 APNs 签名环境，使用现有 Cookie 会话和 CSRF 验证。后端用会话所属的 Quartet 用户 ID（`user.id`）建立绑定，一个账号可以登记多台设备。 [Quartet 登录会话](../../backend/cmd/web/handler/auth.go) · [Apple 设备注册](https://developer.apple.com/documentation/usernotifications/registering-your-app-with-apns)
- 已开启提醒时，App 启动会向系统获取当前令牌，回到前台时同步系统权限及登记状态。重复登记更新这次安装的绑定，令牌改变后使用新令牌。同一后端、Bundle ID 和 APNs 环境下，一枚令牌只对应一个有效绑定。
- 具备系统管理权限的账号可在 Web 和 iOS 设置中查看当前后端已登记的设备、所属账号、APNs 环境和最近登记时间。iOS 的「APNs 已登记设备」列表显示每台设备的登记 ID。
- 每台已保存服务器可独立开启提醒。同一 App 安装在同一后端只绑定一个账号。关闭提醒、退出账号、换账号或删除服务器记录时撤销相应绑定。离线时提示撤销待同步，等 App 重新联网后重试。30 天未续期的绑定自动停用。已由 APNs 受理的提醒仍可能在发送有效期内显示。

### FR-2 发送给发起执行的用户

- 首期覆盖登录用户发起的对话和图工作流，包括定时器的「立即运行」。后端在受理时从请求会话取得发起账号的 `user.id`，随本次执行保存。消息进入队列或后端重启时仍可查到发起账号。自动触发的定时器需要指定接收账号后才能接入推送。 [现有对话队列的发起账号](../../backend/cmd/web/handler/job_message.go) · [Graph 续跑](../../backend/services/graph/run_control.go)
- 对话按该轮实际结果提醒完成、失败或停止。Graph 执行整体完成、失败、停止或超时时提醒。结果持久保存后，后端按这次执行的发起账号查询当前实例中已开启提醒的设备，逐台投递。每次发送和重试前校验设备绑定、会话和当前 Job 查看权限。 [对话轮次结果](../../backend/services/job/executor_state.go) · [Graph 控制状态](../../backend/services/graph/control.go)
- 账号 A 在 iPhone 和 iPad 上开启提醒后，从 Web 发起一轮对话。该轮结束时，Quartet 向 A 的两台设备提交提醒。账号 B 在同一个 Job 发起下一轮时，下一轮结果发给 B 已登记的设备。

### FR-3 展示提醒与打开任务

- 锁屏通知以 Job 名称为标题，正文显示「任务已完成」或「任务执行失败」等执行结果。点按通知后，App 完成鉴权再读取对话和错误详情。 [Apple 通知格式](https://developer.apple.com/documentation/usernotifications/generating-a-remote-notification)
- 点击通知时，App 按已保存的绑定定位服务器和账号，并直接打开目标 Job 的页面。连接和鉴权完成后，页面加载最新对话或 Graph 运行，同时刷新任务列表。连接中断时可在页面重试，登录失效时返回登录页。权限不足或任务已删除时可查看完整错误。
- App 在前台时直接刷新任务界面，当前设备静默处理提醒。同一账号的其他后台设备仍可接收。远程登记成功后以 APNs 作为唯一完成提醒来源。旧版或未配置 APNs 的后端可继续为已授权用户提供本地提醒。用户关闭任务提醒时停用该设备上的两种提醒。 [Apple 前台通知和点击处理](https://developer.apple.com/documentation/usernotifications/handling-notifications-and-notification-related-actions)

### FR-4 重试与诊断

- 投递异步执行，任务按自身执行结果结束。后端从已保存的结果恢复重启前尚未投递的提醒。每个结果事件对每台设备只登记一次，续跑后产生的新结果可以再发提醒。提醒从任务结果保存起保留一小时，临时网络错误、限流和 APNs 服务错误在此期间按退避策略重试。
- APNs 返回 `410` 时作废对应登记，保留之后重新登记的令牌。密钥、环境或主题出错时结束该次投递并提供 APNs 状态和原因。投递诊断记录状态、错误原因和 `apns-id`，完整令牌保存在后端私有数据中。APNs 的 `200` 表示已受理，最终展示由 iOS 决定。 [APNs 响应处理](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns)

## 验收

- [ ] 使用部署者自己的签名在真机上通过 Apple 推送控制台验证设备令牌，再触发 Quartet 任务验证整条链路。有 TestFlight 构建时，用生产环境单独验证。 [Apple 推送控制台](https://developer.apple.com/documentation/usernotifications/testing-notifications-using-the-push-notification-console)
- [ ] 用后端运行账号加载私钥，核对私钥和推送状态目录的 Git 忽略规则，检查可同步的 APNs 配置只包含部署参数。
- [ ] 在 iPhone 锁屏、App 挂起和 App 进程已退出时验证提醒，点击后打开对应任务。浏览器打开同一 Job 可查到一致的已保存结果。
- [ ] 已有 Job 连续执行两轮对话时，每轮结果有自己的提醒。Graph 等待输入或暂停时在详情展示对应状态，续跑至结束后收到结果提醒。Graph 失败后重新执行成功时，两次结果各触发一条提醒。
- [ ] 让两个账号在同一 Job 各发一轮对话，其中一轮经过排队。每轮投递记录只关联该轮发起账号已开启提醒的设备。
- [ ] 同一账号的两台设备分别位于前台和后台时，仅后台设备展示提醒。切换服务器后点开原服务器的提醒，App 能定位正确来源。关闭、退出或取消 Job 查看权限后，后端停止向相关绑定提交新提醒。
- [ ] 后端在投递前重启后能恢复投递，重复处理同一结果时只有一条投递记录。模拟过期、限流及 APNs `410`，验证停止发送、恢复发送与令牌更新的对应行为。
