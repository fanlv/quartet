# Sophia

Sophia 是 Sophia 的原生 SwiftUI 客户端，面向个人内部分发和局域网使用。客户端只连接用户自己运行的 Sophia 后端，不在 iPhone 或 iPad 本地运行 AI 提供商，也不直接访问后端机器文件系统。

## 当前代码状态

当前仓库中的 iOS 工程已实现首个纵切代码，能力范围包括：

- 单个可配置后端，默认 `https://devbox.fanlv.fun/`
- 设置页与连接页可在已保存的多台服务器之间快速切换，支持新增、备注名和删除；切换不会退出其他服务器的登录态，登录仍有效时免密直连
- 健康检查与 Cookie 登录会话验证
- 用户名和密码登录；密码不持久化，服务地址保存在 `UserDefaults`
- Agent列表、筛选和完整设置管理，包括新建/编辑、服务端目录选择、默认 AI 提供商/模型、收藏排序、颜色重生成和删除
- Job 分页列表、详情、停止、置顶、重命名和删除；详情页支持生成并复制只读分享链接
- 新建 AI 提供商对话，支持选择 Agent、AI 提供商、模型和思考等级
- 新建和继续对话均支持照片库、相机和系统文件。在其他应用的「用其他应用打开」菜单或「文件」App 的「打开方式」中选择「Sophia」，会直接进入对话，文件随即出现在输入框的附件区。仅提供分享的应用可使用分享菜单里的「添加到 Sophia」，再切回 Sophia 查看附件。切换对话时，导入的附件随输入框保留，点击发送后才上传。图片可从附件缩略图进入标记，支持画笔、贴纸、文字、裁剪和马赛克
- 会话历史、普通 Job SSE、Markdown、安全链接、可单独复制的代码块、思考内容、工具调用、历史图片和完整错误展示
- 普通 Job 运行中的页面内存队列、取消待发送、发送失败恢复草稿或重试
- 从全局工作流库选择模板并启动。第一个新建会话的 Prompt 提供任务所属的 Agent 和默认工作目录
- Graph run 状态监控、运行概览、节点详情、节点会话/Shell 输出，以及停止、步骤后停止、当前会话后停止、取消停止、恢复和讨论完成动作；活跃节点会话支持流式消息、思考和工具调用
- Agent和 Job 摘要缓存、过期/待同步提示；进入后台停止 SSE，回到前台后重新读取快照并恢复事件流
- 自托管 APNs 任务提醒，点按通知可打开对应的对话或图工作流
- 连接后直接进入对话，首页导航栏居中显示标题，左上角打开连接状态，右上角新建对话。导航栏下方直接显示任务列表、创建 Graph Workflow 任务、定时任务、使用统计和设置。新建对话时可按权限打开当前 Agent的目录和终端，已有对话可打开当前任务的目录、终端和详情。统计页支持 7/30/90 天、全部和自定义范围，展示总览、趋势以及Agent/模型/工具排行
- 任务对话和 Graph 页面可通过工具栏的文件夹按钮浏览目录，点击「..」查看上一级目录，点击文件在应用内的 Web 文件预览页查看内容。同一浮层内可切换到文本编辑器修改并保存文件，保存前会确认文件未被外部改动，二进制文件和超过 1MB 的文件只读
- 「AI 提供商」中的 Codex 账号入口支持导入登录态和可选配置、保存后端当前账号、独立设备码登录、切换、更新、删除和恢复。账号库与 Web 共用，切换受执行占用保护
- 原生 XCUITest 覆盖首次连接校验、运行台筛选与搜索、对话、Graph 和设置主路径

## 尚未实现或未完成

- 对话发送队列只保存在当前页面内存中，离开页面或进程终止后不保证保留。
- Graph 运行总览仍使用状态轮询；进入活跃节点会话后使用 Graph 实时事件流，并在运行转入等待或结束时切换为普通 Job 事件流。
- 长对话历史当前一次加载，尚未实现增量历史分页和列表虚拟化。
- Job 停止分享、配额、Slash 命令和 Skill 补全尚未实现。
- 未声明已完成真机验证、弱网验证、锁屏/后台长时间挂起验证或 Web/iOS 并发一致性验收。

## 环境

- macOS
- Xcode 26 或更新版本
- iOS 26.0 或更新版本
- CocoaPods 1.15 或更新版本
- 可访问 Sophia 后端的局域网

项目使用 CocoaPods 管理 iOS 依赖。当前应用仍只使用 Apple 系统框架，CocoaPods 用于统一维护 workspace 和后续依赖接入。

## 运行

1. 在仓库根目录运行 `make pod-install`。
2. 在 macOS 上打开 `Sophia.xcworkspace`，不要直接打开 `Sophia.xcodeproj`。
3. 在 Sophia 和 SophiaShare target 的 Signing & Capabilities 中选择同一个开发团队，并为两者启用同一个 App Group。使用自有 Bundle ID 时，让 SophiaShare 的 Bundle ID 以主应用的 Bundle ID 为前缀，并将工程的 `QUARTET_SHARE_APP_GROUP` 设为团队注册的共享组。
4. 连接 iPhone，选择设备并运行。
5. 首次启动时确认服务地址并填写 Sophia 用户名和密码；实例尚未初始化时，先在 Web 页面创建管理员。

## 配置任务推送

已有安装使用原有的 `quartet/` 和 `var/quartet/` 路径。已有 Apple Developer 的 `.p8` 后，具备系统管理权限的账号可在 Sophia Web 的「设置 → 通知与集成 → APNs 推送」上传并启用密钥。页面会显示原有手工配置，支持即时切换、停用、删除本地密钥或向自己已登记的匹配设备发送测试。

具备系统管理权限的账号可在 Web 的「设置 → 通知与集成 → APNs 推送」和 iOS 的「设置 → 通知与集成 → APNs 已登记设备」查看设备、登记 ID 及所属账号。

1. 在自己的 Apple Developer Team 下注册 App ID，开启 Push Notifications 并创建授权该 Bundle ID 的 APNs 密钥。开发签名使用沙箱，TestFlight 构建使用生产环境。 [Apple 令牌认证](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns) · [签名环境](https://developer.apple.com/documentation/bundleresources/entitlements/aps-environment)
2. 以 Sophia 后端运行账号创建 `$LOCAL_MEMORY/var/sophia/secrets/apns/`，将下载的 `.p8` 放入其中。在 macOS 和 Linux 上设置目录权限 `0700`、私钥权限 `0600`。默认文件名为 `AuthKey_<Key ID>.p8`。将私钥目录和 `$LOCAL_MEMORY/var/sophia/state/apns/` 排除在 Git 和跨机器同步之外。
3. 在 `$LOCAL_MEMORY/sophia/config/apns.json` 写入部署参数。以下值是占位符，每个后端配置一套 Bundle ID 和环境。可选的 `keyFile` 使用私钥目录中的文件名或绝对路径。

   ```json
   {
     "teamId": "YOURTEAMID",
     "keyId": "YOURKEYID0",
     "bundleId": "com.example.sophia",
     "environment": "development"
   }
   ```

4. 在 Xcode 中为 Sophia target 选择自己的签名团队和 Bundle ID，并打开 Automatically manage signing，让 Xcode 刷新包含推送权限的描述文件。真机 Debug 默认使用 `development`，Release 默认为 TestFlight 等分发场景使用 `production`。如果使用开发签名运行 Release，请将 `QUARTET_APNS_ENVIRONMENT` 覆盖为 `development`。只需本地提醒的真机构建可以将 `QUARTET_APNS_ENTITLEMENTS` 和 `QUARTET_APNS_ENVIRONMENT` 设为空，并在签名设置中关闭 Push Notifications 能力。
5. 重启 Sophia 后端，在真机登录 Sophia，在「设置 → 通知与集成」开启「任务提醒」并允许系统通知。用同一账号在 Web 发起任务并锁屏验证。点击通知时，手机需能通过已保存的服务地址访问后端。

后端未配置 APNs 时，已开启任务提醒且拥有系统权限的设备可以使用本地提醒。远程任务提醒发给本次执行的发起账号，标题显示 Job 名称。每台设备独立开启任务提醒。 [任务推送方案](../docs/feature/feature-2026-11-29-ios-task-push.md)

## 测试

- `make pod-install`：安装或同步 CocoaPods 依赖并更新 workspace。
- `make build-ios`：同步 CocoaPods 依赖后构建真机 Debug 版本。
- `make test-ios`：同步 CocoaPods 依赖后，无签名构建 iOS Simulator 版本。
- `make e2e-ios`：同步 CocoaPods 依赖后，在 iPhone 17 Pro 模拟器运行原生 UI 端到端测试。
- 可通过 `IOS_TEST_DESTINATION` 指定其他模拟器，例如 iPad。

## 验证边界

模拟器 E2E 使用 Debug 专用固定数据，不会读写真实 Job。真机 Keychain、相机/照片权限、弱网、锁屏/后台长时间挂起和 Web/iOS 并发一致性仍需在真实环境单独验收。

Codex 账号管理本次在 Linux 完成源码与工程登记检查及已有 Go 契约检查；新增页面的 Xcode 构建、原生文件选择、真实设备码登录和真实账号续聊仍需在 macOS 与可信后端验证。
