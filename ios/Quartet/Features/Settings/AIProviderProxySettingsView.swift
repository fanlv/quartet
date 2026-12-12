import SwiftUI

private extension AIProviderProxyState {
    var label: String {
        switch self {
        case .uninstalled: "内核未安装"
        case .disabled: "代理已停用"
        case .starting: "正在启动代理…"
        case .ready: "代理已就绪"
        case .maintenance: "代理维护中"
        case .error: "代理不可用"
        }
    }

    var color: Color {
        switch self {
        case .ready: QuartetTheme.accentDeep
        case .starting, .maintenance: QuartetTheme.warning
        case .error: QuartetTheme.failed
        case .uninstalled, .disabled: QuartetTheme.secondaryText
        }
    }
}

private extension AIProviderProxyNode {
    var delayOrder: Int {
        guard let test else { return .max - 1 }
        return test.error == nil ? test.delayMs : .max
    }

    var testLabel: String {
        guard let test else { return "未测速".localizedForApp }
        return test.error == nil ? AppLanguage.localizedFormat("%d ms", test.delayMs) : "连接失败".localizedForApp
    }

    var testColor: Color {
        guard let test else { return QuartetTheme.secondaryText }
        if test.error != nil { return QuartetTheme.failed }
        if test.delayMs < 200 { return QuartetTheme.accentDeep }
        return test.delayMs < 500 ? QuartetTheme.warning : QuartetTheme.chartOrange
    }
}

@MainActor
struct AIProviderProxySettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.locale) private var locale
    @State private var status: AIProviderProxyStatus?
    @State private var etag: String?
    @State private var requestVersion = 0
    @State private var submitting: String?
    @State private var loadError: String?
    @State private var showsImport = false
    @State private var subscriptionName = ""
    @State private var subscriptionURL = ""
    @State private var importOperation: String?
    @FocusState private var focusesSubscriptionName: Bool
    @State private var sortByDelay = true
    @State private var collapsedSubscriptions: Set<String> = []
    @State private var confirmsUninstall = false
    @State private var deletion: AIProviderProxySubscription?

    private struct PollingContext: Equatable {
        let phase: ScenePhase
        let connection: UInt64
        let active: Bool
    }

    private var operation: AIProviderProxyOperation? { status?.operation }
    private var warpOperationError: String? {
        guard status?.warp != nil, operation?.kind.hasPrefix("warp-") == true else { return nil }
        return operation?.error
    }
    private var active: Bool { operation?.active == true }
    private var busy: Bool { submitting != nil || active }
    private var adding: Bool { submitting == "add" || (active && operation?.kind == "add") }
    private var canDelete: Bool {
        submitting == nil && (!active || operation?.kind == "test" || operation?.kind == "refresh")
    }
    private var pollingContext: PollingContext {
        PollingContext(phase: scenePhase, connection: model.currentConnectionGeneration, active: active)
    }

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                if let status {
                    coreCard(status)
                    if let warp = status.warp {
                        WarpProxyCard(warp: warp, active: status.source == "warp" && status.enabled, busy: busy,
                                      operationError: warpOperationError) {
                            perform($0)
                        }
                    }
                    if !busy, let operation { operationProgress(operation) }
                    subscriptionsCard(status)
                    ForEach(status.subscriptions) { subscription in
                        subscriptionCard(subscription, status: status)
                    }
                } else if let loadError {
                    AIProviderSettingsLoadFailure(detail: loadError) { Task { await reload() } }
                } else {
                    AIProviderSettingsLoadingView(title: "正在加载代理设置…")
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if busy {
                operationProgress(submitting == nil || submitting == "warp-cancel-download" ||
                    (submitting == "delete" && active) ? operation : nil)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 6)
                    .background(QuartetTheme.canvas)
            }
        }
        .background(QuartetTheme.canvas)
        .scrollDismissesKeyboard(.interactively)
        .task(id: pollingContext) { [context = pollingContext] in
            guard context.phase == .active else { return }
            while !Task.isCancelled && context.connection == model.currentConnectionGeneration {
                await reload()
                do {
                    try await Task.sleep(for: .milliseconds(context.active ? 700 : 3500))
                } catch {
                    return
                }
            }
        }
        .refreshable { await reload() }
        .alert("卸载 Mihomo？", isPresented: $confirmsUninstall) {
            Button("关闭", role: .cancel) {}
            Button("卸载 Mihomo", role: .destructive) { perform(.init(kind: "uninstall")) }
        } message: {
            Text("订阅和 AI 提供商绑定会保留。")
        }
        .alert("删除订阅？", isPresented: Binding(
            get: { deletion != nil },
            set: { if !$0 { deletion = nil } }
        ), presenting: deletion) { subscription in
            Button("关闭", role: .cancel) {}
            Button("删除订阅", role: .destructive) {
                guard canDelete else { return }
                submit("delete") { try await $0.deleteAIProviderProxySubscription(id: subscription.id) }
            }
        } message: { subscription in
            Text(AppLanguage.localizedFormat("删除「%@」及其全部节点和测速结果？", subscription.name))
        }
    }

    private func coreCard(_ status: AIProviderProxyStatus) -> some View {
        let usesWarp = status.source == "warp"
        let canStart = !usesWarp && status.status != .ready && status.version != nil &&
            status.nodeName != nil && !status.selectionOutdated
        let heading = proxyHeading(usesWarp ? "Quartet 代理" : "Mihomo", systemImage: "network",
                                   status: status.status.label, color: status.status.color,
                                   version: status.version.map { usesWarp ? "Mihomo \($0)" : $0 })
        return AIProviderSettingsCard {
            proxyHeader(heading, action: corePrimaryAction(status, canStart: canStart)) {
                if status.version != nil || status.enabled {
                    coreMenu(status, canStart: canStart)
                }
            }
            if status.nodeName != nil || status.address != nil {
                VStack(alignment: .leading, spacing: 5) {
                    aiProviderSettingsDivider()
                    if let name = status.nodeName { proxyFact("当前节点", value: name) }
                    if let address = status.address { proxyFact("代理地址", value: address, monospaced: true) }
                }
            }
            if status.version != nil, let version = status.availableVersion {
                Text(AppLanguage.localizedFormat("可更新到 %@", version))
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.upgradeAction)
            }
            if status.selectionOutdated {
                Text("已选节点的订阅配置已变更。请重新选择节点。")
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.warning)
            }
            let operationError = showsImport && operation?.kind == "add" ? nil : operation?.error
            let errors = Set([loadError, status.error, operationError].compactMap { $0 })
                .subtracting([status.warp?.error, warpOperationError].compactMap { $0 })
            ForEach(errors.sorted(), id: \.self) {
                proxyError($0, model: model, title: "操作失败")
            }
        }
    }

    @ViewBuilder
    private func corePrimaryAction(_ status: AIProviderProxyStatus, canStart: Bool) -> some View {
        if status.enabled {
            proxyButton("停用代理", id: "proxy-stop", disabled: busy) { perform(.init(kind: "stop")) }
        } else if status.version == nil {
            proxyButton("安装 Mihomo", id: "proxy-install", disabled: busy, prominent: true) { perform(.init(kind: "install")) }
        } else if canStart {
            proxyButton("启用代理", id: "proxy-start", disabled: busy, prominent: true) { perform(.init(kind: "start")) }
        }
    }

    private func coreMenu(_ status: AIProviderProxyStatus, canStart: Bool) -> some View {
        ProxyActionsMenu("Mihomo", id: "proxy-core-menu", disabled: busy) {
            if status.enabled && canStart {
                proxyMenuButton("启用代理", systemImage: "power", id: "proxy-start") { perform(.init(kind: "start")) }
            }
            if status.version != nil {
                if let version = status.availableVersion {
                    proxyMenuButton(AppLanguage.localizedFormat("更新到 %@", version), systemImage: "arrow.up.circle",
                                    id: "proxy-update") { perform(.init(kind: "update")) }
                }
                proxyMenuButton("检查更新", systemImage: "arrow.clockwise", id: "proxy-check-update") {
                    perform(.init(kind: "check-update"))
                }
                proxyMenuButton("卸载 Mihomo", systemImage: "trash", id: "proxy-uninstall", role: .destructive) {
                    confirmsUninstall = true
                }
            } else {
                proxyMenuButton("安装 Mihomo", systemImage: "arrow.down.circle", id: "proxy-install") { perform(.init(kind: "install")) }
            }
        }
    }

    private func subscriptionsCard(_ status: AIProviderProxyStatus) -> some View {
        let hasNodes = status.subscriptions.contains { !$0.nodes.isEmpty }
        let title = Text("订阅与节点")
            .font(.quartet(.control, weight: .semibold))
            .foregroundStyle(QuartetTheme.primaryText)
            .accessibilityAddTraits(.isHeader)
        let add = proxyButton("添加订阅", id: "proxy-add-subscription", disabled: busy, prominent: true, systemImage: "plus") {
            if showsImport { closeImport() } else { showsImport = true }
        }
        return VStack(alignment: .leading, spacing: 4) {
            proxyHeader(title, action: add) {
                if !status.subscriptions.isEmpty {
                    ProxyActionsMenu("订阅与节点", id: "proxy-subscriptions-menu", disabled: busy && !hasNodes) {
                        proxyMenuButton("全部测速", systemImage: "speedometer", id: "proxy-test-all",
                                        disabled: busy || status.version == nil || !hasNodes) {
                            perform(.init(kind: "test"))
                        }
                        proxyMenuButton("更新全部", systemImage: "arrow.clockwise", id: "proxy-refresh-all", disabled: busy) {
                            perform(.init(kind: "refresh"))
                        }
                        Toggle("按延迟排序", isOn: $sortByDelay)
                            .disabled(!hasNodes)
                            .accessibilityIdentifier("proxy-sort-by-delay")
                    }
                }
            }
            .padding(.leading, 2)
            if showsImport { AIProviderSettingsCard { importForm } }
            if status.subscriptions.isEmpty { AIProviderSettingsCard { aiProviderSettingsHint("暂无订阅") } }
        }
    }

    private var importForm: some View {
        let name = subscriptionName.trimmingCharacters(in: .whitespacesAndNewlines)
        let url = subscriptionURL.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: 8) {
            proxyField("订阅名称") {
                TextField("订阅名称", text: $subscriptionName, prompt: Text(verbatim: ""))
                    .focused($focusesSubscriptionName)
                    .disabled(busy)
                    .accessibilityIdentifier("proxy-subscription-name")
                    .onAppear { focusesSubscriptionName = true }
            }
            proxyField("HTTPS 订阅地址") {
                SecureField("HTTPS 订阅地址", text: $subscriptionURL, prompt: Text(verbatim: "https://"))
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .disabled(busy)
                    .accessibilityIdentifier("proxy-subscription-url")
            }
            ViewThatFits(in: .horizontal) {
                HStack { importActions(name: name, url: url) }
                VStack(alignment: .leading, spacing: 4) { importActions(name: name, url: url) }
            }
            if operation?.kind == "add", let error = operation?.error {
                proxyError(error, model: model, title: "操作失败", id: "proxy-import-error")
            }
        }
    }

    @ViewBuilder
    private func importActions(name: String, url: String) -> some View {
        proxyButton("取消", id: "proxy-cancel-import", disabled: adding) { closeImport() }
        proxyButton(adding ? "正在导入订阅…" : "导入订阅", id: "proxy-import",
                    disabled: busy || name.isEmpty || url.isEmpty, prominent: true) {
            quartetDismissKeyboard()
            perform(.init(kind: "add", name: name, url: url))
        }
    }

    private func subscriptionCard(_ subscription: AIProviderProxySubscription, status: AIProviderProxyStatus) -> some View {
        let expanded = !collapsedSubscriptions.contains(subscription.id)
        let changes = subscription.changes
        return AIProviderSettingsCard {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 4) {
                    subscriptionHeader(subscription, expanded: expanded)
                    groupMenu(subscription, installed: status.version != nil)
                }
                aiProviderSettingsHint(subscriptionQuotaText(subscription))
            }
            if let error = subscription.error {
                proxyError(error, model: model, title: "操作失败", id: "proxy-subscription-error-\(subscription.id)")
            }
            if expanded {
                if changes.added > 0 || changes.updated > 0 || changes.removed > 0 {
                    aiProviderSettingsHint(AppLanguage.localizedFormat(
                        "新增 %d · 变更 %d · 移除 %d", changes.added, changes.updated, changes.removed
                    ))
                }
                if let issues = subscription.issues, !issues.isEmpty {
                    proxyError(issues.joined(separator: "\n"), model: model,
                               title: AppLanguage.localizedFormat("跳过 %d 条", issues.count),
                               id: "proxy-subscription-issues-\(subscription.id)")
                }
                if subscription.nodes.isEmpty {
                    aiProviderSettingsHint("暂无节点")
                } else {
                    let nodes = sortByDelay ? subscription.nodes.sorted { $0.delayOrder < $1.delayOrder } : subscription.nodes
                    LazyVStack(spacing: 0) {
                        ForEach(nodes) { node in
                            aiProviderSettingsDivider()
                            nodeRow(node, status: status)
                        }
                    }
                }
            }
        }
    }

    private func subscriptionHeader(_ subscription: AIProviderProxySubscription, expanded: Bool) -> some View {
        let count = AppLanguage.localizedFormat("%d 个节点", subscription.nodes.count)
        let metadata = subscriptionUpdateTime(subscription.updatedAt).map { count + " · " + $0 } ?? count
        return Button {
            if expanded {
                collapsedSubscriptions.insert(subscription.id)
            } else {
                collapsedSubscriptions.remove(subscription.id)
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: expanded ? "chevron.down" : "chevron.right")
                    .font(.quartet(.compact, weight: .semibold))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: subscription.name).font(.quartet(.control, weight: .semibold))
                    Text(metadata).font(.quartet(.detail)).foregroundStyle(QuartetTheme.secondaryText)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue((expanded ? "已展开" : "已收起").localizedForApp)
        .accessibilityIdentifier("proxy-subscription-\(subscription.id)")
    }

    private func subscriptionUpdateTime(_ timestamp: String) -> String? {
        let date = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(timestamp))
            ?? (try? Date.ISO8601FormatStyle().parse(timestamp))
        return date?.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(locale))
    }

    private func subscriptionQuotaText(_ subscription: AIProviderProxySubscription) -> String {
        guard let quota = subscription.quota else { return "暂无套餐信息".localizedForApp }
        let size = ByteCountFormatStyle(style: .binary, spellsOutZero: false).locale(locale)
        let remaining = AppLanguage.localizedFormat("套餐余量 %@ / %@", size.format(quota.remainingBytes), size.format(quota.totalBytes))
        let expiry: String
        switch quota.expiresAt {
        case nil:
            expiry = "到期时间未提供".localizedForApp
        case 0:
            expiry = "长期有效".localizedForApp
        case let seconds?:
            let date = Date(timeIntervalSince1970: Double(seconds))
            expiry = AppLanguage.localizedFormat("%@ 到期", date.formatted(.dateTime.year().month().day().locale(locale)))
        }
        var parts = [remaining, expiry]
        if quota.updatedAt != subscription.updatedAt, let updated = subscriptionUpdateTime(quota.updatedAt) {
            parts.append(AppLanguage.localizedFormat("套餐更新于 %@", updated))
        }
        return parts.joined(separator: " · ")
    }

    private func groupMenu(_ subscription: AIProviderProxySubscription, installed: Bool) -> some View {
        ProxyActionsMenu(subscription.name, id: "proxy-subscription-menu-\(subscription.id)", disabled: busy && !canDelete) {
            proxyMenuButton("订阅测速", systemImage: "speedometer", id: "proxy-test-\(subscription.id)",
                            disabled: busy || !installed || subscription.nodes.isEmpty) {
                perform(.init(kind: "test", subscriptionID: subscription.id))
            }
            proxyMenuButton("更新订阅", systemImage: "arrow.clockwise", id: "proxy-refresh-\(subscription.id)", disabled: busy) {
                perform(.init(kind: "refresh", subscriptionID: subscription.id))
            }
            proxyMenuButton("删除订阅", systemImage: "trash", id: "proxy-delete-\(subscription.id)",
                            disabled: !canDelete, role: .destructive) { deletion = subscription }
        }
    }

    private func nodeRow(_ node: AIProviderProxyNode, status: AIProviderProxyStatus) -> some View {
        let current = node.selected && status.status == .ready && status.source != "warp"
        let identity = VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: node.name).font(.quartet(.control, weight: .semibold))
                .fixedSize(horizontal: false, vertical: true)
            let state = (current ? "使用中" : "已选中").localizedForApp
            Text(verbatim: node.protocol + (node.selected ? " · " + state : ""))
                .font(.quartet(.detail))
                .foregroundStyle(node.selected ? QuartetTheme.accentDeep : QuartetTheme.secondaryText)
        }
        return HStack(spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    identity
                    Spacer(minLength: 2)
                    nodeLatency(node)
                }
                VStack(alignment: .leading, spacing: 2) {
                    identity
                    nodeLatency(node)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if status.version != nil {
                nodeMenu(node, current: current)
            }
        }
        .frame(minHeight: 44)
        .padding(.leading, 6)
        .padding(.vertical, 2)
        .background(node.selected ? QuartetTheme.accentSoft.opacity(0.10) : .clear, in: RoundedRectangle(cornerRadius: 8))
    }

    private func nodeMenu(_ node: AIProviderProxyNode, current: Bool) -> some View {
        ProxyActionsMenu(node.name, id: "proxy-node-menu-\(node.id)", disabled: busy) {
            if !current {
                proxyMenuButton("使用节点", systemImage: "checkmark", id: "proxy-select-\(node.id)") {
                    perform(.init(kind: "select", nodeID: node.id))
                }
            }
            proxyMenuButton("测速", systemImage: "speedometer", id: "proxy-test-\(node.id)") {
                perform(.init(kind: "test", nodeID: node.id))
            }
        }
    }

    @ViewBuilder
    private func nodeLatency(_ node: AIProviderProxyNode) -> some View {
        if let error = node.test?.error {
            Button {
                model.present(APIError(summary: "失败详情", detail: error))
            } label: {
                Label(node.testLabel, systemImage: "info.circle")
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(node.testColor)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("失败详情")
            .accessibilityIdentifier("proxy-test-error-\(node.id)")
        } else {
            Text(node.testLabel)
                .font(.quartet(.detail, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(node.testColor)
        }
    }

    private func operationProgress(_ operation: AIProviderProxyOperation?) -> some View {
        let phase = operation?.cancelled == true ? "cancelled" : (operation?.phase ?? "working")
        let kind = operation?.kind ?? submitting
        let label = phaseLabel(phase, kind: kind).localizedForApp
        let total = operation?.total ?? 0
        let completed = operation?.completed ?? 0
        let warp = kind?.hasPrefix("warp-") == true
        let sizeFormat = ByteCountFormatStyle(style: .binary).locale(locale)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                if busy && total == 0 {
                    ProgressView().accessibilityHidden(true)
                } else if phase == "done" {
                    Image(systemName: "checkmark")
                        .foregroundStyle(QuartetTheme.accentDeep)
                        .accessibilityHidden(true)
                }
                Text(label).frame(maxWidth: .infinity, alignment: .leading)
                if total > 0 {
                    if warp {
                        Text(verbatim: "\(sizeFormat.format(Int64(completed))) / \(sizeFormat.format(Int64(total)))").monospacedDigit()
                    } else {
                        Text("\(completed) / \(total)").monospacedDigit()
                    }
                } else if warp && completed > 0 {
                    Text(verbatim: sizeFormat.format(Int64(completed))).monospacedDigit()
                }
            }
            .accessibilityElement(children: .combine)
            if busy && total > 0 {
                ProgressView(value: Double(completed), total: Double(total))
                    .tint(QuartetTheme.accentDeep)
                    .accessibilityLabel(label)
            }
            if let operation, operation.canCancel == true {
                proxyButton("取消下载", id: "warp-cancel-download", disabled: submitting != nil) {
                    submit("warp-cancel-download") { try await $0.cancelAIProviderProxyDownload(id: operation.id) }
                }
            }
        }
        .font(.quartet(.detail))
        .foregroundStyle(phase == "failed" ? QuartetTheme.failed : busy ? QuartetTheme.primaryText : QuartetTheme.secondaryText)
        .padding(.horizontal, busy ? 12 : 2)
        .padding(.vertical, busy ? 8 : 0)
        .background(busy ? QuartetTheme.surface : .clear, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(busy ? QuartetTheme.divider : .clear))
        .accessibilityIdentifier("proxy-operation-progress")
    }

    private func phaseLabel(_ phase: String, kind: String?) -> String {
        let warp = kind?.hasPrefix("warp-") == true
        return switch phase {
        case "authorizing": "请在运行 Quartet 的 Mac 上确认系统授权…"
        case "downloading": warp ? "正在下载 WARP 安装包…" : "正在下载内核…"
        case "verifying": warp ? "正在验证 WARP 安装包…" : "正在验证内核…"
        case "installing": "正在安装 WARP…"
        case "cancelling": "正在取消 WARP 下载…"
        case "cancelled": "WARP 下载已取消"
        case "draining": "等待已有连接结束…"
        case "refreshing": "正在更新订阅…"
        case "testing": "正在测速…"
        case "working" where kind == "test": "正在测速…"
        case "working" where kind == "refresh": "正在更新订阅…"
        case "working" where kind == "add": "正在导入订阅…"
        case "done" where kind == "test": "测速完成"
        case "done": "操作完成"
        case "failed": "操作失败"
        default: "正在处理…"
        }
    }

    private func reload() async {
        guard submitting == nil else { return }
        let connection = model.currentConnectionGeneration
        requestVersion += 1
        let request = requestVersion
        do {
            let (next, nextETag) = try await model.apiClient().pollAIProviderProxy(etag: etag)
            guard !Task.isCancelled, connection == model.currentConnectionGeneration, request == requestVersion else { return }
            if let next { apply(next) }
            etag = nextETag
            loadError = nil
        } catch {
            guard !Task.isCancelled, connection == model.currentConnectionGeneration, request == requestVersion else { return }
            loadError = (error as? APIError)?.detail ?? String(describing: error)
        }
    }

    private func closeImport() {
        showsImport = false
        subscriptionName = ""
        subscriptionURL = ""
        importOperation = nil
    }

    private func apply(_ next: AIProviderProxyStatus) {
        if next != status { status = next }
        if let importOperation, next.operation?.id != importOperation || next.operation?.active != true {
            if next.operation?.id == importOperation, next.operation?.phase == "done" { closeImport() }
            self.importOperation = nil
        }
    }

    private func perform(_ action: AIProviderProxyAction) {
        guard !busy else { return }
        submit(action.kind) { try await $0.startAIProviderProxyOperation(action) }
    }

    private func submit(_ kind: String, _ action: @escaping (APIClient) async throws -> AIProviderProxyStatus) {
        guard submitting == nil else { return }
        submitting = kind
        requestVersion += 1
        let connection = model.currentConnectionGeneration
        Task {
            defer { submitting = nil }
            do {
                let next = try await action(model.apiClient())
                guard !Task.isCancelled, connection == model.currentConnectionGeneration else { return }
                if kind == "add" { importOperation = next.operation?.id }
                apply(next)
                etag = nil
                loadError = nil
            } catch {
                if !Task.isCancelled, connection == model.currentConnectionGeneration { model.present(error) }
            }
        }
    }
}

@MainActor
private struct WarpProxyCard: View {
    @EnvironmentObject private var model: AppModel
    @State private var port = ""
    @State private var accepted = false
    @State private var team = ""
    @State private var authorization = ""
    @State private var confirmsUninstall = false
    @State private var confirmsLogout = false

    let warp: AIProviderProxyWarpStatus
    let active: Bool
    let busy: Bool
    let operationError: String?
    let perform: (AIProviderProxyAction) -> Void

    private var canAuthorize: Bool { warp.canAuthorize == true }
    private var personal: Bool { warp.account == "free" || warp.account == "unlimited" }
    private var managed: Bool { warp.account == "organization" }
    private var proxyConnected: Bool { warp.connected && warp.localProxy }
    private var canConnect: Bool { warp.localProxy || (personal && !warp.connected) }
    private var fixedPort: Int? { warp.connected || !personal ? warp.localProxyPort : nil }
    private var portValue: String {
        if let fixedPort { return String(fixedPort) }
        return port.isEmpty ? String(warp.localProxyPort ?? warp.port) : port
    }

    private var selectedPort: Int? {
        guard let value = Int(portValue), (1...65535).contains(value) else { return nil }
        return value
    }

    private var connection: String {
        if warp.version == nil { return "未安装" }
        if proxyConnected { return "本地代理已连接" }
        if warp.connected { return "已连接 · 本地代理不可用" }
        return warp.registered ? "已断开" : "设备未注册"
    }

    var body: some View {
        let color = proxyConnected ? QuartetTheme.accentDeep : warp.connected ? QuartetTheme.warning : QuartetTheme.secondaryText
        let heading = proxyHeading("Cloudflare WARP", systemImage: "cloud", status: connection, color: color, version: warp.version)
        AIProviderSettingsCard {
            proxyHeader(heading, action: installAction) {
                if warp.version != nil || warp.registered { warpMenu }
            }
            if (!warp.manager || warp.managerNeedsUpdate == true) && !canAuthorize {
                let hint = warp.managerNeedsUpdate == true
                    ? "在后端仓库目录用运行 Quartet 的系统账号更新 WARP 管理器，以显示下载进度。"
                    : "在后端仓库目录授权 WARP 管理，使用运行 Quartet 的系统账号。"
                proxyDisclosure("WARP 管理器设置", id: "warp-manager-help") {
                    aiProviderSettingsHint(hint)
                    Text(verbatim: "sudo /bin/sh scripts/warp-manager.sh setup \"$(id -un)\"")
                        .font(.system(.footnote, design: .monospaced))
                        .textSelection(.enabled)
                }
            }
            if let error = warp.error { proxyError(error, model: model, id: "warp-status-error") }
            if let operationError, operationError != warp.error {
                proxyError(operationError, model: model, title: "操作失败", id: "warp-operation-error")
            }
            if warp.registered {
                connectionForm
            } else if warp.version != nil {
                registrationForm
            }
        }
        .alert("卸载 WARP？", isPresented: $confirmsUninstall) {
            Button("关闭", role: .cancel) {}
            Button("卸载 WARP", role: .destructive) { perform(.init(kind: "warp-uninstall")) }
        } message: {
            Text("这会卸载后端主机上的 WARP，并影响使用它的其他应用。")
        }
        .alert("注销设备？", isPresented: $confirmsLogout) {
            Button("关闭", role: .cancel) {}
            Button("注销设备", role: .destructive) { perform(.init(kind: "warp-logout")) }
        } message: {
            Text("这会解除后端主机的 WARP 注册。重新连接前需要再次注册。")
        }
    }

    @ViewBuilder
    private var installAction: some View {
        if warp.version == nil {
            proxyButton(canAuthorize ? "授权并安装 WARP" : "安装 WARP",
                        id: canAuthorize ? "warp-authorize" : "warp-install",
                        disabled: busy || (!canAuthorize && !warp.manager), prominent: true) {
                perform(.init(kind: canAuthorize ? "warp-authorize-install" : "warp-install"))
            }
        }
    }

    private var warpMenu: some View {
        ProxyActionsMenu("Cloudflare WARP", id: "warp-menu", disabled: busy) {
            if warp.registered && proxyConnected {
                proxyMenuButton("测试连接", systemImage: "speedometer", id: "warp-test", disabled: selectedPort == nil) {
                    perform(.init(kind: "warp-test", warpPort: selectedPort))
                }
                if active {
                    proxyMenuButton("设为 AI 提供商代理出口", systemImage: "checkmark", id: "warp-use", disabled: selectedPort == nil) {
                        perform(.init(kind: "warp-use", warpPort: selectedPort))
                    }
                }
                proxyMenuButton("断开 WARP", systemImage: "bolt.slash", id: "warp-disconnect") {
                    perform(.init(kind: "warp-disconnect"))
                }
            }
            if warp.version != nil {
                if canAuthorize {
                    let title = warp.managerNeedsUpdate == true ? "更新 WARP 管理器" : "授权管理 WARP"
                    proxyMenuButton(title, systemImage: "lock.shield", id: "warp-authorize") {
                        perform(.init(kind: "warp-authorize"))
                    }
                } else {
                    proxyMenuButton("更新 WARP", systemImage: "arrow.clockwise", id: "warp-update", disabled: !warp.manager) {
                        perform(.init(kind: "warp-update"))
                    }
                    proxyMenuButton("卸载 WARP", systemImage: "trash", id: "warp-uninstall", disabled: !warp.manager, role: .destructive) {
                        confirmsUninstall = true
                    }
                }
            }
            if warp.registered {
                proxyMenuButton("注销设备", systemImage: "rectangle.portrait.and.arrow.right", id: "warp-logout", role: .destructive) {
                    confirmsLogout = true
                }
            }
        }
    }

    private var registrationForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            aiProviderSettingsDivider()
            Toggle("我接受 Cloudflare 的条款及隐私政策", isOn: $accepted)
                .toggleStyle(QuartetCheckmarkToggleStyle())
                .disabled(busy)
                .accessibilityIdentifier("warp-accept-terms")
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { policyLinks }
                VStack(alignment: .leading) { policyLinks }
            }
            proxyButton("注册个人设备", id: "warp-register", disabled: busy || !accepted, prominent: true) {
                perform(.init(kind: "warp-register", accepted: accepted))
            }
            let teamName = team.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let teamField = proxyField("Zero Trust 团队名") {
                TextField("Zero Trust 团队名", text: $team, prompt: Text(verbatim: ""))
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .disabled(busy)
                    .accessibilityIdentifier("warp-team")
            }
            let login = proxyButton("登录组织", id: "warp-login", disabled: busy || !accepted || teamName.isEmpty) {
                perform(.init(kind: "warp-login", team: teamName, accepted: accepted))
            }
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .bottom, spacing: 8) {
                    teamField
                    login
                }
                VStack(alignment: .leading, spacing: 4) {
                    teamField
                    login
                }
            }
            if let link = warp.loginURL {
                Link("打开 Cloudflare 登录页", destination: link)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("warp-open-login")
            }
            if warp.loginPending == true {
                aiProviderSettingsHint("登录成功后，若设备仍未注册，请粘贴 Cloudflare 成功页中的授权链接，再点「完成注册」。".localizedForApp)
                proxyField("Cloudflare 授权链接") {
                    SecureField("Cloudflare 授权链接", text: $authorization, prompt: Text(verbatim: ""))
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .disabled(busy)
                        .accessibilityIdentifier("warp-authorization")
                }
                proxyButton("完成注册", id: "warp-login-complete", disabled: busy || authorization.isEmpty) {
                    perform(.init(kind: "warp-login-complete", url: authorization))
                    authorization = ""
                }
            }
        }
    }

    @ViewBuilder
    private var policyLinks: some View {
        Link("使用条款", destination: URL(string: "https://www.cloudflare.com/application/terms/")!)
            .frame(minHeight: 44)
            .accessibilityIdentifier("warp-terms")
        Link("隐私政策", destination: URL(string: "https://www.cloudflare.com/application/privacypolicy/")!)
            .frame(minHeight: 44)
            .accessibilityIdentifier("warp-privacy")
    }

    private var connectionForm: some View {
        VStack(alignment: .leading, spacing: 5) {
            aiProviderSettingsDivider()
            ViewThatFits(in: .horizontal) {
                HStack(alignment: fixedPort == nil && canConnect ? .bottom : .center, spacing: 8) {
                    connectionPort
                    Spacer(minLength: 0)
                    connectionAction
                }
                VStack(alignment: .leading, spacing: 4) {
                    connectionPort
                    connectionAction
                }
            }
            if active || warp.latencyMS != nil {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { connectionMeta }
                    VStack(alignment: .leading, spacing: 3) { connectionMeta }
                }
            }
            proxyDisclosure(canConnect ? "连接说明" : "需要配置本地代理", id: "warp-connection-help", warning: !canConnect) {
                if !canConnect {
                    aiProviderSettingsHint(managed
                        ? "在 Cloudflare Zero Trust 中，为这台后端主机的设备配置选择 Local proxy 和 MASQUE，然后回到这里连接。"
                        : "请在后端主机的 Cloudflare WARP 客户端配置本地代理（MASQUE），然后回到这里连接。")
                    if managed {
                        Link("Cloudflare 配置指南", destination: URL(string: "https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/modes/#set-up-local-proxy-mode")!)
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("warp-setup-guide")
                    }
                }
                aiProviderSettingsHint("本地代理只转发显式使用它的请求。")
                if canConnect && !proxyConnected {
                    aiProviderSettingsHint("先连接本地代理，再测试连接或设为 AI 提供商代理出口。")
                }
                if active || proxyConnected {
                    aiProviderSettingsHint("设为出口后，在所需 AI 提供商的环境变量设置中开启「使用 Quartet 代理」。")
                }
            }
        }
    }

    @ViewBuilder
    private var connectionPort: some View {
        if canConnect && fixedPort == nil {
            proxyField("WARP 本地端口") {
                TextField("WARP 本地端口", text: Binding(get: { portValue }, set: { port = $0 }))
                    .keyboardType(.numberPad)
                    .monospacedDigit()
                    .disabled(busy)
                    .accessibilityIdentifier("warp-port")
            }
            .frame(idealWidth: 124, maxWidth: 148, alignment: .leading)
        } else {
            proxyFact("WARP 本地端口", value: portValue, monospaced: true)
                .accessibilityIdentifier("warp-port")
        }
    }

    @ViewBuilder
    private var connectionAction: some View {
        if canConnect && (!proxyConnected || !active) {
            proxyButton(proxyConnected ? "设为 AI 提供商代理出口" : "连接本地代理",
                        id: proxyConnected ? "warp-use" : "warp-connect", disabled: busy || selectedPort == nil, prominent: true) {
                perform(.init(kind: proxyConnected ? "warp-use" : "warp-connect", warpPort: selectedPort))
            }
        }
    }

    @ViewBuilder
    private var connectionMeta: some View {
        if active {
            Text("当前 Quartet 出口")
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.accentDeep)
        }
        if let latency = warp.latencyMS {
            Text(AppLanguage.localizedFormat("%d ms", latency))
                .font(.quartet(.detail))
                .monospacedDigit()
                .foregroundStyle(QuartetTheme.secondaryText)
        }
    }
}

@MainActor
struct AIProviderProxyBindingView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    let aiProviderID: String
    let canWrite: Bool
    @State private var binding: AIProviderProxyBindingStatus?
    @State private var saving = false
    @State private var failure: String?
    @State private var warning: String?

    var body: some View {
        AIProviderSettingsCard("Quartet 代理", systemImage: "network") {
            if let binding {
                aiProviderSettingsHint(binding.status.label)
                if let name = binding.nodeName { aiProviderSettingsHint(name) }
                if binding.bound, let address = binding.address {
                    Text(verbatim: "http_proxy=\(address)\nhttps_proxy=\(address)")
                        .font(.system(.footnote, design: .monospaced))
                        .textSelection(.enabled)
                    aiProviderSettingsHint("取消使用后恢复下方的手工代理设置。")
                }
                if binding.bypassAll { aiProviderSettingsHint("当前 NO_PROXY 包含 *，支持该规则的请求会直连。") }
                if let error = binding.error { proxyError(error, model: model) }
                if canWrite {
                    proxyButton(binding.bound ? "取消使用代理" : "使用 Quartet 代理",
                                id: "ai-provider-env-quartet-proxy", disabled: saving || (!binding.bound && binding.status != .ready)) {
                        save(!binding.bound)
                    }
                }
            }
            if let warning { proxyError(warning, model: model) }
            if let failure { proxyError(failure, model: model) }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            let connection = model.currentConnectionGeneration
            while !Task.isCancelled && connection == model.currentConnectionGeneration {
                if !saving {
                    do {
                        let next = try await model.aiProviderProxyBinding(aiProviderID: aiProviderID)
                        if !Task.isCancelled, !saving, connection == model.currentConnectionGeneration {
                            if next != binding { binding = next }
                            failure = nil
                        }
                    } catch {
                        if !Task.isCancelled, !saving, connection == model.currentConnectionGeneration {
                            failure = (error as? APIError)?.detail ?? String(describing: error)
                        }
                    }
                }
                do { try await Task.sleep(for: .seconds(4)) } catch { return }
            }
        }
    }

    private func save(_ enabled: Bool) {
        saving = true
        let connection = model.currentConnectionGeneration
        Task {
            defer { saving = false }
            do {
                let client = try model.apiClient()
                let result = try await client.saveAIProviderProxyBinding(aiProviderID: aiProviderID, bound: enabled)
                let next = try await client.aiProviderProxyBinding(aiProviderID: aiProviderID)
                guard !Task.isCancelled, connection == model.currentConnectionGeneration else { return }
                binding = next
                warning = result.warning
                failure = nil
            } catch {
                if !Task.isCancelled, connection == model.currentConnectionGeneration { model.present(error) }
            }
        }
    }
}

private struct ProxyActionsMenu<Actions: View>: View {
    let name: String
    let id: String
    let disabled: Bool
    @ViewBuilder let actions: () -> Actions

    init(_ name: String, id: String, disabled: Bool, @ViewBuilder actions: @escaping () -> Actions) {
        self.name = name
        self.id = id
        self.disabled = disabled
        self.actions = actions
    }

    var body: some View {
        Menu {
            actions()
        } label: {
            Image(systemName: "ellipsis")
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.secondaryText)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
        .accessibilityLabel(AppLanguage.localizedFormat("%@ 的更多操作", name.localizedForApp))
        .accessibilityIdentifier(id)
    }
}

private func proxyMenuButton(_ title: String, systemImage: String, id: String, disabled: Bool = false,
                             role: ButtonRole? = nil, action: @escaping () -> Void) -> some View {
    Button(role: role, action: action) {
        Label(title.localizedForApp, systemImage: systemImage)
    }
    .disabled(disabled)
    .accessibilityIdentifier(id)
}

private func proxyHeader<Title: View, Action: View, Overflow: View>(_ title: Title, action: Action,
                                                                 @ViewBuilder overflow: () -> Overflow) -> some View {
    HStack(alignment: .top, spacing: 4) {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                title
                Spacer(minLength: 0)
                action
            }
            VStack(alignment: .leading, spacing: 2) {
                title
                action
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        overflow()
    }
}

private func proxyHeading(_ title: String, systemImage: String, status: String, color: Color, version: String?) -> some View {
    let state = HStack(spacing: 5) {
        Circle()
            .fill(color)
            .frame(width: 6, height: 6)
            .accessibilityHidden(true)
        Text(status.localizedForApp)
            .font(.quartet(.detail, weight: .semibold))
            .foregroundStyle(color)
    }
    let versionText = version.map { version in
        Text(verbatim: version)
            .font(.quartet(.detail))
            .foregroundStyle(QuartetTheme.secondaryText)
            .monospacedDigit()
    }
    return HStack(alignment: .top, spacing: 9) {
        Image(systemName: systemImage)
            .font(.quartet(.control, weight: .semibold))
            .foregroundStyle(QuartetTheme.secondaryText)
            .frame(width: 32, height: 32)
            .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 8))
            .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 3) {
            Text(title.localizedForApp)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
                .accessibilityAddTraits(.isHeader)
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    state
                    versionText
                }
                VStack(alignment: .leading, spacing: 2) {
                    state
                    versionText
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

private func proxyFact(_ title: String, value: String, monospaced: Bool = false) -> some View {
    let label = Text(title.localizedForApp)
        .font(.quartet(.detail))
        .foregroundStyle(QuartetTheme.secondaryText)
    let valueText = Group {
        if monospaced {
            Text(verbatim: value)
                .font(.system(.footnote, design: .monospaced))
                .textSelection(.enabled)
        } else {
            Text(verbatim: value).font(.quartet(.detail, weight: .medium))
        }
    }
    .foregroundStyle(QuartetTheme.primaryText)
    return ViewThatFits(in: .horizontal) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            label
            Spacer(minLength: 0)
            valueText
        }
        VStack(alignment: .leading, spacing: 2) {
            label
            valueText
        }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .combine)
}

private func proxyField<Field: View>(_ title: String, @ViewBuilder field: () -> Field) -> some View {
    VStack(alignment: .leading, spacing: 3) {
        aiProviderSettingsFieldLabel(title)
            .accessibilityHidden(true)
        field()
            .textFieldStyle(.plain)
            .font(.quartet(.control))
            .padding(.horizontal, 10)
            .frame(minHeight: 44)
            .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 8))
    }
}

private func proxyDisclosure<Content: View>(_ title: String, id: String, warning: Bool = false,
                                           @ViewBuilder content: @escaping () -> Content) -> some View {
    DisclosureGroup {
        VStack(alignment: .leading, spacing: 4, content: content)
    } label: {
        Text(title.localizedForApp)
            .font(.quartet(.detail, weight: .semibold))
            .foregroundStyle(warning ? QuartetTheme.warning : QuartetTheme.accentDeep)
            .frame(minHeight: 44)
    }
    .tint(warning ? QuartetTheme.warning : QuartetTheme.accentDeep)
    .accessibilityIdentifier(id)
}

@MainActor
private func proxyButton(_ title: String, id: String, disabled: Bool, prominent: Bool = false, systemImage: String? = nil,
                         action: @escaping () -> Void) -> some View {
    Button(action: action) {
        HStack(spacing: 5) {
            if let systemImage { Image(systemName: systemImage).accessibilityHidden(true) }
            Text(title.localizedForApp)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.quartet(.control, weight: .semibold))
        .foregroundStyle(prominent ? QuartetTheme.onAccent : QuartetTheme.primaryText)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .frame(minHeight: 32)
        .background(prominent ? QuartetTheme.accentDeep : QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 8))
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(disabled)
    .opacity(disabled ? 0.5 : 1)
    .accessibilityIdentifier(id)
}

@MainActor
private func proxyError(_ detail: String, model: AppModel, title: String = "查看代理详情", id: String = "proxy-error-detail") -> some View {
    Button {
        model.present(APIError(summary: "代理操作详情", detail: detail))
    } label: {
        Label(title.localizedForApp, systemImage: "info.circle")
            .font(.quartet(.detail))
            .frame(minHeight: 44)
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier(id)
}
