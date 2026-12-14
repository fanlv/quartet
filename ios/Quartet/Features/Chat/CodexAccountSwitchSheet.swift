import SwiftUI

struct CodexAccountSwitchSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale
    @State private var loaded: (connection: Connection, response: CodexAccountsResponse)?
    @State private var usageReads: [UsageRequest: UsageRead] = [:]
    @State private var failure: PresentedError?
    @State private var loadAttempt = 0
    @State private var switching = false

    private struct Connection: Equatable {
        let serverAddress: String
        let revision: UInt64
    }

    private struct UsageRequest: Hashable {
        let accountID: String?
        let revision: String
        let attempt: Int
    }

    private struct UsageRead {
        var usage: CodexAIProviderUsage?
        var error: String?
    }

    private var connection: Connection {
        Connection(serverAddress: model.serverAddress, revision: model.connectionRevision)
    }

    private var snapshot: CodexAccountsResponse? {
        guard let loaded, loaded.connection == connection else { return nil }
        return loaded.response
    }

    private var alternatives: [CodexAccount] {
        guard let snapshot else { return [] }
        return snapshot.accounts.filter { $0.id != snapshot.current.managedId }
    }

    private var statusMessage: String? {
        if switching { return "正在切换账号…" }
        if failure != nil { return nil }
        guard let snapshot else { return "正在加载 Codex 账号…" }
        guard alternatives.isEmpty else { return nil }
        return snapshot.current.account == nil ? "还没有保存的账号" : "没有其他已保存的账号"
    }

    private var choices: [QuartetChoice] {
        var rows: [QuartetChoice] = []
        if let snapshot {
            rows = alternatives.map { choice(for: $0, current: false, in: snapshot) }
            if let current = snapshot.current.account {
                rows.insert(choice(for: current, current: true, in: snapshot), at: 0)
            }
        }
        if let failure {
            rows.insert(QuartetChoice(
                id: "error",
                title: failure.title,
                footnoteDetail: failure.detail,
                footnoteRetry: snapshot == nil ? { retry() } : nil,
                disabled: true
            ), at: 0)
        }
        return rows
    }

    var body: some View {
        QuartetChoiceSheet(
            title: "切换 Codex 账号",
            choices: choices,
            selection: Binding(get: { "current" }, set: { id in Task { await activate(id) } }),
            accessibilityPrefix: "codex-account-switch-option",
            statusMessage: statusMessage,
            dismissOnSelection: false
        )
        .interactiveDismissDisabled(switching)
        .task(id: loadAttempt) { await load() }
        .onChange(of: connection) { _, _ in dismiss() }
    }

    private func choice(for account: CodexAccount, current: Bool, in snapshot: CodexAccountsResponse) -> QuartetChoice {
        let email = AIProviderUsageFormat.trimmed(account.email)
        let title = AIProviderUsageFormat.trimmed(account.name) ?? email
            ?? (account.authType == "api_key" ? "API Key 登录" : "ChatGPT 登录").localizedForApp
        let rowID = current ? "current" : account.id
        let hasSubscription = account.authType == "chatgpt"
        let blockedReason = current ? snapshot.current.blockedReason : nil
        let request = hasSubscription && blockedReason == nil ? UsageRequest(
            accountID: current ? nil : account.id,
            revision: current ? snapshot.liveRevision : snapshot.revision,
            attempt: loadAttempt
        ) : nil
        let read = request.flatMap { usageReads[$0] }
        let usageError = blockedReason ?? read?.error

        return QuartetChoice(
            id: rowID,
            title: title,
            detail: email,
            footnote: current ? "当前使用".localizedForApp : nil,
            footnoteDetail: usageError,
            footnoteRetry: usageError != nil && !switching ? { retry() } : nil,
            disabled: switching || current,
            supplementaryContent: AnyView(
                usageSummary(read?.usage, rowID: rowID, hasSubscription: hasSubscription, failed: usageError != nil)
                    .task(id: request) {
                        if let request { await loadUsage(request) }
                    }
            )
        )
    }

    private func usageSummary(_ usage: CodexAIProviderUsage?, rowID: String, hasSubscription: Bool, failed: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            if let usage {
                let plan = AIProviderUsageFormat.codexPlan(usage.planType, locale: locale)
                if plan != nil || usage.showsResetCredits {
                    WrappingHStack(spacing: 8, rowAlignment: .center) {
                        if let plan {
                            Text(plan)
                                .font(.quartet(.detail, weight: .semibold))
                                .foregroundStyle(QuartetTheme.primaryText)
                        }
                        if usage.showsResetCredits {
                            Text(AppLanguage.localizedFormat("重置卡 %d 张", usage.resetCredits))
                        }
                    }
                }
                if usage.hasQuotaDetails {
                    CodexUsageIndicators(usage: usage, identifierPrefix: "codex-switch-quota-\(rowID)", style: .bar)
                } else {
                    Text("暂未提供用量")
                }
            } else if failed {
                Text("用量加载失败")
                    .foregroundStyle(QuartetTheme.failed)
            } else {
                Text(hasSubscription ? "正在读取 Codex 用量…".localized(in: locale) : "订阅用量适用于 ChatGPT 登录。".localized(in: locale))
            }
        }
        .font(.quartet(.compact))
        .foregroundStyle(QuartetTheme.secondaryText)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func retry() {
        guard !switching else { return }
        loaded = nil
        usageReads.removeAll()
        failure = nil
        loadAttempt += 1
    }

    private func load() async {
        let origin = connection
        let attempt = loadAttempt
        do {
            let response = try await model.apiClient().codexAccounts()
            guard !Task.isCancelled, origin == connection, attempt == loadAttempt else { return }
            loaded = (origin, response)
            if attempt > 0 { model.codexAccountDidChange() }
        } catch {
            guard !Task.isCancelled, origin == connection, attempt == loadAttempt else { return }
            present(error, title: "Codex 账号加载失败")
        }
    }

    private func isCurrentUsageRequest(_ request: UsageRequest) -> Bool {
        guard let snapshot, request.attempt == loadAttempt else { return false }
        let revision = request.accountID == nil ? snapshot.liveRevision : snapshot.revision
        return revision == request.revision
    }

    private func loadUsage(_ request: UsageRequest) async {
        guard !Task.isCancelled, isCurrentUsageRequest(request), usageReads[request] == nil else { return }
        let origin = connection
        let read: UsageRead
        do {
            let client = try model.apiClient()
            let response = if let accountID = request.accountID {
                try await client.savedCodexAccountUsage(accountID: accountID, revision: request.revision)
            } else {
                try await client.codexAccountUsage(liveRevision: request.revision)
            }
            read = UsageRead(usage: response.usage)
        } catch {
            read = UsageRead(error: (error as? APIError)?.detail ?? String(describing: error))
        }
        guard !Task.isCancelled, origin == connection, isCurrentUsageRequest(request) else { return }
        usageReads[request] = read
    }

    private func activate(_ id: String) async {
        guard !switching, let snapshot else { return }
        let origin = connection
        switching = true
        failure = nil
        defer { switching = false }

        do {
            let response = try await model.apiClient().mutateCodexAccount(
                action: "activate",
                accountID: id,
                body: CodexAccountMutation(revision: snapshot.revision, liveRevision: snapshot.liveRevision)
            )
            guard origin == connection else { return }
            usageReads.removeAll()
            loaded = (origin, response)
            model.codexAccountDidChange()
            Task { await model.refreshAIProviderCatalog() }
            if let warning = response.warning, !warning.isEmpty {
                failure = PresentedError(title: "文件已应用，AI 提供商可用性将重新检查。", detail: warning)
            } else {
                dismiss()
            }
        } catch {
            guard origin == connection else { return }
            // The server may have committed a request whose response was lost.
            loaded = nil
            present(error, title: "Codex 账号切换失败")
        }
    }

    private func present(_ error: Error, title: String) {
        failure = PresentedError(title: title, detail: (error as? APIError)?.detail ?? String(describing: error))
    }
}
