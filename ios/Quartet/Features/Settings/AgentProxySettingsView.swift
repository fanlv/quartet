import SwiftUI

private extension AgentProxyState {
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
}

@MainActor
struct AgentProxySettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var status: AgentProxyStatus?
    @State private var etag: String?
    @State private var requestVersion = 0
    @State private var submitting = false
    @State private var loadError: String?
    @State private var showsImport = false
    @State private var subscriptionName = ""
    @State private var subscriptionURL = ""
    @State private var sortByDelay = false
    @State private var confirmsUninstall = false
    @State private var deletion: AgentProxySubscription?

    private var busy: Bool { submitting || status?.operation?.active == true }

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                if let status {
                    coreCard(status)
                    subscriptionsCard(status)
                    ForEach(status.subscriptions) { subscription in
                        subscriptionCard(subscription, status: status)
                    }
                } else if let loadError {
                    AgentSettingsLoadFailure(detail: loadError) { Task { await reload() } }
                } else {
                    AgentSettingsLoadingView(title: "正在加载代理设置…")
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .background(QuartetTheme.canvas)
        .scrollDismissesKeyboard(.interactively)
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            let connection = model.currentConnectionGeneration
            while !Task.isCancelled && connection == model.currentConnectionGeneration {
                await reload()
                do {
                    try await Task.sleep(for: .milliseconds(status?.operation?.active == true ? 700 : 3500))
                } catch {
                    return
                }
            }
        }
        .refreshable { await reload() }
        .alert("卸载 Mihomo？", isPresented: $confirmsUninstall) {
            Button("取消", role: .cancel) {}
            Button("卸载 Mihomo", role: .destructive) { perform(.init(kind: "uninstall")) }
        } message: {
            Text("订阅和 Agent 绑定会保留。")
        }
        .alert("删除订阅？", isPresented: Binding(
            get: { deletion != nil },
            set: { if !$0 { deletion = nil } }
        ), presenting: deletion) { subscription in
            Button("取消", role: .cancel) {}
            Button("删除订阅", role: .destructive) {
                submit { try await $0.deleteAgentProxySubscription(id: subscription.id) }
            }
        } message: { subscription in
            Text(AppLanguage.localizedFormat("删除「%@」及其全部节点和测速结果？", subscription.name))
        }
    }

    private func coreCard(_ status: AgentProxyStatus) -> some View {
        AgentSettingsCard("Mihomo", systemImage: "network") {
            agentSettingsHint(status.status.label)
            if let version = status.version { Text(verbatim: version).font(.quartet(.detail)) }
            if let nodeName = status.nodeName { Text(verbatim: nodeName).font(.quartet(.control)) }
            if let address = status.address { Text(verbatim: address).font(.system(.footnote, design: .monospaced)) }
            ViewThatFits(in: .horizontal) {
                HStack { coreActions(status) }
                VStack(alignment: .leading) { coreActions(status) }
            }
            if let operation = status.operation {
                if operation.active && operation.total > 0 {
                    ProgressView(value: Double(operation.completed), total: Double(operation.total))
                    Text("\(operation.completed)/\(operation.total)").font(.quartet(.detail))
                }
                agentSettingsHint(phaseLabel(operation.phase))
            }
            if status.selectionOutdated {
                agentSettingsHint("已选节点的订阅配置已变更。请重新选择节点。")
            }
            ForEach(Array(Set([loadError, status.error, status.operation?.error].compactMap { $0 })).sorted(), id: \.self) {
                proxyError($0, model: model)
            }
        }
    }

    @ViewBuilder
    private func coreActions(_ status: AgentProxyStatus) -> some View {
        if status.version == nil {
            proxyButton("安装 Mihomo", id: "proxy-install", disabled: busy) { perform(.init(kind: "install")) }
        } else {
            proxyButton("检查更新", id: "proxy-check-update", disabled: busy) { perform(.init(kind: "check-update")) }
            if let version = status.availableVersion {
                proxyButton(AppLanguage.localizedFormat("更新到 %@", version), id: "proxy-update", disabled: busy) {
                    perform(.init(kind: "update"))
                }
            }
            proxyButton("卸载 Mihomo", id: "proxy-uninstall", disabled: busy) { confirmsUninstall = true }
        }
        if status.enabled {
            proxyButton("停用代理", id: "proxy-stop", disabled: busy) { perform(.init(kind: "stop")) }
        }
        if status.status != .ready, status.version != nil, status.nodeName != nil, !status.selectionOutdated {
            proxyButton("启用代理", id: "proxy-start", disabled: busy) { perform(.init(kind: "start")) }
        }
    }

    private func subscriptionsCard(_ status: AgentProxyStatus) -> some View {
        AgentSettingsCard("订阅与节点", systemImage: "list.bullet") {
            ViewThatFits(in: .horizontal) {
                HStack { subscriptionActions(status) }
                VStack(alignment: .leading) { subscriptionActions(status) }
            }
            if showsImport {
                TextField("订阅名称", text: $subscriptionName)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("proxy-subscription-name")
                SecureField("HTTPS 订阅地址", text: $subscriptionURL)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("proxy-subscription-url")
                proxyButton("导入订阅", id: "proxy-import", disabled: busy || subscriptionName.isEmpty || subscriptionURL.isEmpty) {
                    perform(.init(kind: "add", name: subscriptionName, url: subscriptionURL)) {
                        showsImport = false
                        subscriptionName = ""
                        subscriptionURL = ""
                    }
                }
            }
            if status.subscriptions.isEmpty { agentSettingsHint("暂无订阅") }
        }
    }

    @ViewBuilder
    private func subscriptionActions(_ status: AgentProxyStatus) -> some View {
        proxyButton("添加订阅", id: "proxy-add-subscription", disabled: busy) { showsImport.toggle() }
        proxyButton("更新全部订阅", id: "proxy-refresh-all", disabled: busy || status.subscriptions.isEmpty) {
            perform(.init(kind: "refresh"))
        }
        proxyButton("全部测速", id: "proxy-test-all", disabled: busy || status.version == nil || status.subscriptions.isEmpty) {
            perform(.init(kind: "test"))
        }
        Toggle("按延迟排序", isOn: $sortByDelay)
            .toggleStyle(.button)
            .accessibilityIdentifier("proxy-sort-by-delay")
            .disabled(status.subscriptions.isEmpty)
    }

    private func subscriptionCard(_ subscription: AgentProxySubscription, status: AgentProxyStatus) -> some View {
        AgentSettingsCard {
            Text(verbatim: subscription.name).font(.quartet(.control, weight: .semibold))
            if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(subscription.updatedAt) {
                agentSettingsHint(date.formatted(date: .abbreviated, time: .shortened))
            }
            agentSettingsHint(AppLanguage.localizedFormat(
                "新增 %d · 变更 %d · 移除 %d",
                subscription.changes.added, subscription.changes.updated, subscription.changes.removed
            ))
            if let error = subscription.error { proxyError(error, model: model) }
            if let issues = subscription.issues, !issues.isEmpty { proxyError(issues.joined(separator: "\n"), model: model) }
            ViewThatFits(in: .horizontal) {
                HStack { groupActions(subscription, status: status) }
                VStack(alignment: .leading) { groupActions(subscription, status: status) }
            }
            let nodes = sortByDelay ? subscription.nodes.sorted { delay($0) < delay($1) } : subscription.nodes
            LazyVStack(spacing: 8) {
                ForEach(nodes) { node in
                    agentSettingsDivider()
                    nodeRow(node, status: status)
                }
            }
        }
    }

    @ViewBuilder
    private func groupActions(_ subscription: AgentProxySubscription, status: AgentProxyStatus) -> some View {
        proxyButton("更新订阅", id: "proxy-refresh-\(subscription.id)", disabled: busy) {
            perform(.init(kind: "refresh", subscriptionID: subscription.id))
        }
        proxyButton("订阅测速", id: "proxy-test-\(subscription.id)", disabled: busy || status.version == nil) {
            perform(.init(kind: "test", subscriptionID: subscription.id))
        }
        let canDelete = !submitting && (!busy || ["test", "refresh"].contains(status.operation?.kind ?? ""))
        proxyButton("删除订阅", id: "proxy-delete-\(subscription.id)", disabled: !canDelete) { deletion = subscription }
    }

    private func nodeRow(_ node: AgentProxyNode, status: AgentProxyStatus) -> some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: node.name).font(.quartet(.control, weight: .semibold))
                agentSettingsHint(node.protocol + " · " + testLabel(node))
                if node.selected { agentSettingsHint("已选中") }
                if let error = node.test?.error { proxyError(error, model: model) }
            }
            Spacer(minLength: 4)
            proxyButton("测速", id: "proxy-test-\(node.id)", disabled: busy || status.version == nil) {
                perform(.init(kind: "test", nodeID: node.id))
            }
            proxyButton("使用节点", id: "proxy-select-\(node.id)",
                        disabled: busy || status.version == nil || (node.selected && status.status == .ready)) {
                perform(.init(kind: "select", nodeID: node.id))
            }
        }
    }

    private func delay(_ node: AgentProxyNode) -> Int {
        guard let test = node.test, test.error == nil else { return .max }
        return test.delayMs
    }

    private func testLabel(_ node: AgentProxyNode) -> String {
        guard let test = node.test else { return "未测速".localizedForApp }
        return test.error == nil ? AppLanguage.localizedFormat("%d 毫秒", test.delayMs) : "连接失败".localizedForApp
    }

    private func phaseLabel(_ phase: String) -> String {
        switch phase {
        case "downloading": "正在下载内核…"
        case "verifying": "正在验证内核…"
        case "draining": "等待已有连接结束…"
        case "refreshing": "正在更新订阅…"
        case "testing": "正在测速…"
        case "done": "操作完成"
        case "failed": "操作失败"
        default: "正在处理…"
        }
    }

    private func reload() async {
        guard !submitting else { return }
        let connection = model.currentConnectionGeneration
        requestVersion += 1
        let request = requestVersion
        do {
            let (next, nextETag) = try await model.apiClient().pollAgentProxy(etag: etag)
            guard !Task.isCancelled, connection == model.currentConnectionGeneration, request == requestVersion else { return }
            if let next, next != status { status = next }
            etag = nextETag
            loadError = nil
        } catch {
            guard !Task.isCancelled, connection == model.currentConnectionGeneration, request == requestVersion else { return }
            loadError = (error as? APIError)?.detail ?? String(describing: error)
        }
    }

    private func perform(_ action: AgentProxyAction, completed: (() -> Void)? = nil) {
        submit({ try await $0.startAgentProxyOperation(action) }, completed: completed)
    }

    private func submit(_ action: @escaping (APIClient) async throws -> AgentProxyStatus, completed: (() -> Void)? = nil) {
        guard !submitting else { return }
        submitting = true
        requestVersion += 1
        let connection = model.currentConnectionGeneration
        Task {
            defer { submitting = false }
            do {
                let next = try await action(model.apiClient())
                guard !Task.isCancelled, connection == model.currentConnectionGeneration else { return }
                status = next
                etag = nil
                loadError = nil
                completed?()
            } catch {
                if !Task.isCancelled, connection == model.currentConnectionGeneration { model.present(error) }
            }
        }
    }
}

@MainActor
struct AgentProxyBindingView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    let agentID: String
    let canWrite: Bool
    @State private var binding: AgentProxyBindingStatus?
    @State private var saving = false
    @State private var failure: String?
    @State private var warning: String?

    var body: some View {
        AgentSettingsCard("Quartet 代理", systemImage: "network") {
            if let binding {
                agentSettingsHint(binding.status.label)
                if let name = binding.nodeName { agentSettingsHint(name) }
                if binding.bound, let address = binding.address {
                    Text(verbatim: "http_proxy=\(address)\nhttps_proxy=\(address)")
                        .font(.system(.footnote, design: .monospaced))
                        .textSelection(.enabled)
                    agentSettingsHint("取消使用后恢复下方的手工代理设置。")
                }
                if binding.bypassAll { agentSettingsHint("当前 NO_PROXY 包含 *，支持该规则的请求会直连。") }
                if let error = binding.error { proxyError(error, model: model) }
                if canWrite {
                    proxyButton(binding.bound ? "取消使用代理" : "使用 Quartet 代理",
                                id: "agent-env-quartet-proxy", disabled: saving || (!binding.bound && binding.status != .ready)) {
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
                        let next = try await model.agentProxyBinding(agentID: agentID)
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
                let result = try await client.saveAgentProxyBinding(agentID: agentID, bound: enabled)
                let next = try await client.agentProxyBinding(agentID: agentID)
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

private func proxyButton(_ title: String, id: String, disabled: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
        Text(title.localizedForApp)
            .font(.quartet(.control))
            .frame(minHeight: 36)
    }
    .buttonStyle(.bordered)
    .disabled(disabled)
    .accessibilityIdentifier(id)
}

@MainActor
private func proxyError(_ detail: String, model: AppModel) -> some View {
    Button {
        model.present(APIError(summary: "代理操作详情", detail: detail))
    } label: {
        Label("查看代理详情", systemImage: "info.circle")
            .font(.quartet(.detail))
            .frame(minHeight: 44)
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("proxy-error-detail")
}
