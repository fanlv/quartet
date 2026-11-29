import SwiftUI
import UniformTypeIdentifiers
import UIKit

@MainActor
struct CodexAccountsSettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var snapshot: CodexAccountsResponse?
    @State private var snapshotServer: String?
    @State private var scrollPosition = ScrollPosition()
    @State private var isLoading = true
    @State private var isBusy = false
    @State private var generation = 0
    @State private var errorDetail = ""
    @State private var message: AgentSettingsMessage?
    @State private var page: SheetPage?
    @State private var name = ""
    @State private var note = ""
    @State private var authText: String?
    @State private var configText: String?
    @State private var authFileName = ""
    @State private var configFileName = ""
    @State private var removeConfig = false
    @State private var applyConfig = false
    @State private var intentRevision = ""
    @State private var intentLiveRevision = ""
    @State private var showsFileImporter = false
    @State private var importingConfig = false
    @State private var fileGeneration = 0
    @State private var deleteAccount: CodexAccount?
    @State private var confirmsDelete = false
    @State private var confirmsRestore = false
    @State private var login: CodexAccountLogin?
    @State private var loginRetry = 0
    @State private var usageRefresh = 0
    @State private var usageReads: [UsageTarget: UsageRead] = [:]

    private enum UsageTarget: Hashable {
        case current
        case saved(String)
    }

    private struct UsageRequest: Equatable {
        let server: String
        let target: UsageTarget
        let revision: String
        let refresh: Int
    }

    private struct UsageRead {
        let request: UsageRequest
        var response: CodexAccountUsageResponse?
        var error: String?
    }

    private struct ResetIntent {
        let card: CodexResetCard
        let liveRevision: String
        let accountName: String
        let workspaceId: String?
        let operationId = UUID().uuidString
    }

    private enum SheetPage: Identifiable {
        case currentDetails
        case actions(CodexAccount)
        case form(String, CodexAccount?)
        case activate(CodexAccount, from: CodexAccountCurrent, appliesCurrentConfig: Bool)
        case reset(ResetIntent)
        case login
        case error

        // Steps share one presentation, including transitions from actions to confirmation.
        var id: Int { 0 }
    }

    private func usageRequest(for target: UsageTarget) -> UsageRequest? {
        guard let snapshot, let snapshotServer, snapshotServer == model.serverAddress else { return nil }
        let revision: String
        switch target {
        case .current:
            guard snapshot.current.account?.authType == "chatgpt", snapshot.current.blockedReason == nil else { return nil }
            revision = snapshot.liveRevision
        case .saved(let accountID):
            guard snapshot.current.managedId != accountID,
                  snapshot.accounts.contains(where: { $0.id == accountID && $0.authType == "chatgpt" }) else { return nil }
            revision = snapshot.revision
        }
        return UsageRequest(server: snapshotServer, target: target, revision: revision, refresh: usageRefresh)
    }

    var body: some View {
        Group {
            if isLoading && snapshot == nil {
                AgentSettingsLoadingView(title: "正在加载 Codex 账号…")
            } else if snapshot == nil && !errorDetail.isEmpty {
                AgentSettingsLoadFailure(detail: errorDetail) { Task { await load() } }
            } else {
                content
            }
        }
        .background(QuartetTheme.canvas)
        .task(id: model.serverAddress) {
            generation += 1
            snapshot = nil
            snapshotServer = model.serverAddress
            usageReads.removeAll()
            login = nil
            message = nil
            errorDetail = ""
            clearFiles()
            page = nil
            isLoading = true
            isBusy = false
            await load()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await refreshAll() } }
        }
        .task(id: "\(login?.id ?? ""):\(scenePhase):\(loginRetry)") { await pollLogin() }
        .task(id: snapshot?.current.availability) {
            guard let availability = snapshot?.current.availability,
                  availability == "pending_validation" || availability == "validating" else { return }
            for _ in 0..<12 {
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
                if scenePhase == .active { await load() }
            }
        }
        .sheet(item: $page, onDismiss: { clearFiles() }) { presentedPage in
            sheet(for: page ?? presentedPage)
        }
        .alert("恢复登录态", isPresented: $confirmsRestore) {
            Button("关闭", role: .cancel) {}
            Button("恢复登录态", role: .destructive) { Task { await mutate("restore") } }
        } message: {
            Text("将恢复最近一次切换前的登录态和配置。正在运行的 Codex 任务会阻止恢复。继续恢复？")
        }
    }

    private var content: some View {
        ScrollView {
            VStack(spacing: 16) {
                if let message { AgentSettingsMessageView(message) }
                if let snapshot {
                    currentCard(snapshot)
                    savedAccounts(snapshot)
                }
            }
            .padding(18)
        }
        .scrollPosition($scrollPosition)
        .refreshable { await refreshAll() }
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { Task { await refreshAll() } } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.plain)
                    .font(.quartet(.control))
                    .frame(minHeight: 44)
                    .foregroundStyle(QuartetTheme.accent)
                    .disabled(isBusy)
                    .accessibilityLabel("刷新状态".localizedForApp)
                    .accessibilityIdentifier("codex-account-refresh")
                accountMenu
            }
            .sharedBackgroundVisibility(.hidden)
        }
    }

    private var accountMenu: some View {
        Menu {
            Button {
                if login?.status == "running" { page = .login; loginRetry += 1 }
                else { openForm("login") }
            } label: {
                Label(LocalizedStringKey(login?.status == "running" ? "查看登录进度" : "登录新账号"), systemImage: "person.badge.plus")
            }
            .accessibilityIdentifier("codex-account-login")
            Button { openForm("import") } label: { Label("导入账号", systemImage: "square.and.arrow.down") }
                .accessibilityIdentifier("codex-account-import")
            if let current = snapshot?.current, current.account != nil {
                Button { openForm("capture") } label: { Label("保存本机当前账号", systemImage: "tray.and.arrow.down") }
                    .accessibilityIdentifier(current.managedId == nil ? "codex-account-capture-current" : "codex-account-capture")
            }
            if snapshot?.hasBackup == true {
                Button { freezeIntent(); confirmsRestore = true } label: {
                    Label("恢复上次切换前状态", systemImage: "arrow.uturn.backward")
                }
                .accessibilityIdentifier("codex-account-restore")
            }
        } label: {
            Image(systemName: "ellipsis.circle")
                .font(.quartet(.control))
                .foregroundStyle(QuartetTheme.accent)
                .frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
        .accessibilityLabel("账号操作".localizedForApp)
        .accessibilityIdentifier("codex-account-menu")
    }

    private func currentCard(_ snapshot: CodexAccountsResponse) -> some View {
        let current = snapshot.current
        let savedAccount = snapshot.accounts.first { $0.id == current.managedId }
        let showsIdentityDetails = savedAccount.map { sharesTitle($0, in: snapshot.accounts) } ?? false
        let errors = [current.error, current.blockedReason, current.validationError].compactMap { $0 }
        return AgentSettingsCard {
            accountRow(
                current.account ?? savedAccount, target: .current, current: current, showsIdentityDetails: showsIdentityDetails
            ) {
                if let savedAccount {
                    accountActionsButton(savedAccount)
                } else {
                    iconButton("ellipsis", label: "状态详情".localizedForApp, id: "codex-account-current-details") {
                        page = .currentDetails
                    }
                }
            }
            if current.status == "external" { agentSettingsHint(statusTitle(current.status)) }
            if current.account != nil, !current.availability.isEmpty, current.availability != "available" {
                agentSettingsHint(availabilityTitle(current.availability))
            }
            if !errors.isEmpty {
                errorButton(errors.joined(separator: "\n\n"), title: "查看错误详情".localizedForApp)
            }
        }
    }

    private func usageRead(for request: UsageRequest) -> UsageRead? {
        guard let read = usageReads[request.target], read.request.server == request.server,
              read.request.revision == request.revision else { return nil }
        return read
    }

    @ViewBuilder
    private func usageSummary(for request: UsageRequest?, account: CodexAccount?) -> some View {
        if let request {
            let read = usageRead(for: request)
            if let response = read?.response {
                usageOverview(response.usage)
            } else if read?.request == request, let error = read?.error {
                usageError(error, request: request, title: "用量加载失败")
            } else {
                ProgressView()
                    .controlSize(.small)
                    .tint(QuartetTheme.accent)
                    .accessibilityLabel("正在读取 Codex 用量…".localizedForApp)
            }
        } else if let account, account.authType == "api_key", accountTitle(account) != "API Key 登录".localizedForApp {
            agentSettingsHint("API Key 登录")
        }
    }

    private func usageOverview(_ usage: CodexAgentUsage) -> some View {
        let windows = [usage.primaryWindow, usage.secondaryWindow].compactMap { $0 }
        var badges = windows.enumerated().map { index, window in
            QuartetUsageBadge(
                id: "window-\(index)", label: windowTitle(window.limitWindowSeconds, compact: true),
                text: remainingUsage(window.usedPercent).label, percent: window.usedPercent
            )
        }
        if badges.isEmpty, let limit = usage.spendLimit {
            let remaining = limit.remaining.map { AppLanguage.localizedFormat("剩余 %@", spendAmount($0, unit: limit.unit)) }
                ?? limit.usedPercent.map { remainingUsage($0).label }
            if limit.reached == true {
                badges.append(QuartetUsageBadge(id: "spend", text: "已达支出上限".localizedForApp, percent: 100))
            } else if let remaining {
                badges.append(QuartetUsageBadge(id: "spend", text: remaining, percent: limit.usedPercent))
            }
        }

        return WrappingHStack(spacing: 8, rowAlignment: .center) {
            if let plan = AgentUsageFormat.plan(usage.planType) {
                Text(plan)
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .accessibilityLabel(AppLanguage.localizedFormat("套餐 · %@", plan))
            }
            if !badges.isEmpty {
                QuartetUsageBadgeRow(badges: badges)
            } else if usage.spendLimit == nil {
                Text("暂未提供用量")
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
        }
    }

    private func usageError(_ error: String, request: UsageRequest, title: String) -> some View {
        let identifier = switch request.target {
        case .current: "codex-account-usage-error"
        case .saved(let id): "codex-account-usage-error-\(id)"
        }
        return errorButton(error, title: title.localizedForApp, identifier: identifier)
    }

    private func accountUsageDetails(_ target: UsageTarget, account: CodexAccount?, current: CodexAccountCurrent? = nil) -> some View {
        let request = usageRequest(for: target)
        return AgentSettingsCard("订阅用量") {
            if let request {
                let read = usageRead(for: request)
                let isUpdating = read?.request != request
                if isUpdating { agentSettingsHint("正在读取 Codex 用量…") }
                if let response = read?.response {
                    usageContent(response.usage)
                    if let current {
                        resetCards(response, current: current, liveRevision: request.revision, isUpdating: isUpdating)
                    }
                }
                if !isUpdating, let error = read?.error {
                    usageError(error, request: request, title: "用量加载失败，查看完整错误")
                }
            } else {
                agentSettingsHint(current?.blockedReason != nil ? "处理账号状态问题后，即可查询用量。"
                    : account?.authType == "api_key" ? "订阅用量适用于 ChatGPT 登录。"
                    : "登录 ChatGPT 账号后可查看用量。")
            }
        }
    }

    @ViewBuilder
    private func usageContent(_ usage: CodexAgentUsage) -> some View {
        if let plan = AgentUsageFormat.plan(usage.planType) {
            detail(AppLanguage.localizedFormat("套餐 · %@", plan))
        }
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 8))
        if usage.primaryWindow != nil || usage.secondaryWindow != nil {
            layout {
                if let window = usage.primaryWindow { usageWindow(window) }
                if let window = usage.secondaryWindow { usageWindow(window) }
            }
        } else if usage.spendLimit == nil {
            agentSettingsHint("暂未提供用量")
        }
        if let limit = usage.spendLimit { workspaceSpend(limit) }
    }

    @ViewBuilder
    private func resetCards(_ response: CodexAccountUsageResponse, current: CodexAccountCurrent, liveRevision: String, isUpdating: Bool) -> some View {
        let count = response.usage.resetCredits
        agentSettingsDivider()
        agentSettingsFieldLabel("重置卡")
        detail(AppLanguage.localizedFormat("%d 张可用", count))
        let cards = response.resetCards ?? []
        ForEach(cards) { card in
            Button {
                let title = current.account.map(accountTitle) ?? "当前 Codex 账号".localizedForApp
                page = .reset(ResetIntent(
                    card: card, liveRevision: liveRevision, accountName: title, workspaceId: current.account?.workspaceId
                ))
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Label("使用重置卡", systemImage: "arrow.counterclockwise")
                        .font(.quartet(.control, weight: .semibold))
                        .foregroundStyle(QuartetTheme.accent)
                    Text(resetExpiry(card))
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isBusy || isUpdating)
            .accessibilityIdentifier("codex-account-use-reset-\(card.id)")
        }
        if let error = response.resetCardsError {
            errorButton(error, title: "重置卡详情暂不可用".localizedForApp, identifier: "codex-account-reset-details-error")
        } else if cards.count < count {
            agentSettingsHint("重置卡详情暂不可用")
        }
    }

    private func usageWindow(_ window: AgentUsageWindow) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            let title = windowTitle(window.limitWindowSeconds)
            agentSettingsFieldLabel(title)
            usageProgress(window.usedPercent, title: title)
            if window.resetAt > 0 { detail(AppLanguage.localizedFormat("%@ 重置", usageDate(window.resetAt))) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12))
    }

    private func workspaceSpend(_ limit: CodexAgentSpendLimit) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            agentSettingsFieldLabel("个人支出额度")
            if let used = limit.used { detail(AppLanguage.localizedFormat("已用 %@", spendAmount(used, unit: limit.unit))) }
            if let cap = limit.limit { detail(AppLanguage.localizedFormat("上限 %@", spendAmount(cap, unit: limit.unit))) }
            if let remaining = limit.remaining { detail(AppLanguage.localizedFormat("剩余 %@", spendAmount(remaining, unit: limit.unit))) }
            if let percent = limit.usedPercent { usageProgress(percent, title: "个人支出额度".localizedForApp) }
            if limit.reached == true { detail("已达支出上限".localizedForApp) }
            if let resetAt = limit.resetAt, resetAt > 0 { detail(AppLanguage.localizedFormat("%@ 重置", usageDate(resetAt))) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12))
    }

    private func usageProgress(_ percent: Double, title: String) -> some View {
        let (remaining, remainingLabel) = remainingUsage(percent)
        return ProgressView(value: remaining, total: 100) {
            Text(remainingLabel)
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
        }
        .tint(remaining <= 20 ? QuartetTheme.warning : QuartetTheme.accent)
        .accessibilityLabel(title)
        .accessibilityValue(remainingLabel)
    }

    private func remainingUsage(_ usedPercent: Double) -> (percent: Double, label: String) {
        let remaining = min(100, max(0, 100 - usedPercent))
        let percentLabel = (remaining / 100).formatted(.percent.precision(.fractionLength(0...1)).locale(locale))
        return (remaining, AppLanguage.localizedFormat("剩余 %@", percentLabel))
    }

    private func windowTitle(_ seconds: Int64, compact: Bool = false) -> String {
        let units: [(size: Int64, unit: Duration.UnitsFormatStyle.Unit, format: String)] = [
            (86_400, .days, "%lld 天窗口"), (3_600, .hours, "%lld 小时窗口"),
            (60, .minutes, "%lld 分钟窗口"), (1, .seconds, "%lld 秒窗口")
        ]
        guard seconds > 0, let unit = units.first(where: { seconds % $0.size == 0 }) else {
            return (compact ? "额度" : "额度窗口").localizedForApp
        }
        if compact {
            return Duration.seconds(seconds).formatted(.units(allowed: [unit.unit], width: .abbreviated).locale(locale))
        }
        return AppLanguage.localizedFormat(unit.format, seconds / unit.size)
    }

    private func spendAmount(_ amount: Double, unit: String?) -> String {
        if unit?.lowercased() == "usd" {
            return amount.formatted(.currency(code: "USD").locale(locale))
        }
        let value = amount.formatted(.number.precision(.fractionLength(0...2)).locale(locale))
        guard let unit, !unit.isEmpty else { return value }
        let label = ["credit", "credits"].contains(unit.lowercased()) ? "积分".localizedForApp : unit
        return "\(value) \(label)"
    }

    private func usageDate(_ seconds: Int64) -> String {
        Date(timeIntervalSince1970: Double(seconds))
            .formatted(.dateTime.year().month(.twoDigits).day(.twoDigits).hour().minute().locale(locale))
    }

    private func resetExpiry(_ card: CodexResetCard) -> String {
        guard let expiresAt = card.expiresAt else { return "到期时间未提供".localizedForApp }
        return AppLanguage.localizedFormat("%@ 到期", usageDate(expiresAt))
    }

    @ViewBuilder
    private func savedAccounts(_ snapshot: CodexAccountsResponse) -> some View {
        let accounts = snapshot.accounts.filter { $0.id != snapshot.current.managedId }
        if !accounts.isEmpty {
            AgentSettingsCard("其他账号") {
                VStack(spacing: 10) {
                    ForEach(Array(accounts.enumerated()), id: \.element.id) { index, account in
                        if index > 0 { agentSettingsDivider() }
                        accountRow(account, target: .saved(account.id), showsIdentityDetails: sharesTitle(account, in: snapshot.accounts)) {
                            HStack(spacing: 4) {
                                switchButton(account, from: snapshot.current)
                                accountActionsButton(account)
                            }
                        }
                    }
                }
            }
        } else if snapshot.accounts.isEmpty {
            agentSettingsHint("登录、导入或保存当前账号后，可在这里切换。")
                .padding(.horizontal, 4)
        }
    }

    private func accountRow<Trailing: View>(
        _ account: CodexAccount?, target: UsageTarget, current: CodexAccountCurrent? = nil,
        showsIdentityDetails: Bool = false, @ViewBuilder actions: () -> Trailing
    ) -> some View {
        let request = usageRequest(for: target)
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
            : AnyLayout(HStackLayout(spacing: 8))

        return VStack(alignment: .leading, spacing: 4) {
            layout {
                VStack(alignment: .leading, spacing: 4) {
                    if let current {
                        if account != nil {
                            Label("当前使用", systemImage: "checkmark.circle.fill")
                                .font(.quartet(.detail, weight: .semibold))
                                .foregroundStyle(QuartetTheme.accentDeep)
                                .accessibilityIdentifier("codex-account-active-\(current.managedId ?? "current")")
                        } else {
                            agentSettingsFieldLabel("当前账号")
                        }
                    }
                    if let account {
                        accountIdentity(account, showsEmail: showsIdentityDetails, showsWorkspace: showsIdentityDetails)
                    } else if let current {
                        identityTitle(statusTitle(current.status).localizedForApp)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                actions().fixedSize(horizontal: true, vertical: false)
            }
            usageSummary(for: request, account: account)
        }
        .task(id: request) {
            if let request { await loadUsage(request) }
        }
    }

    private func sharesTitle(_ account: CodexAccount, in accounts: [CodexAccount]) -> Bool {
        let title = accountTitle(account)
        return accounts.contains { $0.id != account.id && title.caseInsensitiveCompare(accountTitle($0)) == .orderedSame }
    }

    private func switchButton(_ account: CodexAccount, from current: CodexAccountCurrent) -> some View {
        Button {
            openActivation(account, from: current)
        } label: {
            Text("切换")
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.accent)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(QuartetTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
        .accessibilityLabel(AppLanguage.localizedFormat("切换到 %@", accountTitle(account)))
        .accessibilityIdentifier("codex-account-switch-\(account.id)")
    }

    private func accountActionsButton(_ account: CodexAccount) -> some View {
        iconButton(
            "ellipsis",
            label: AppLanguage.localizedFormat("%@ 的账号操作", accountTitle(account)),
            id: "codex-account-actions-\(account.id)"
        ) {
            freezeIntent()
            page = .actions(account)
        }
    }

    @ViewBuilder
    private func currentIdentity(_ current: CodexAccountCurrent, showsWorkspace: Bool = false) -> some View {
        if let account = current.account {
            accountIdentity(account, showsWorkspace: showsWorkspace)
        } else {
            identityTitle(statusTitle(current.status).localizedForApp)
        }
    }

    private func accountIdentity(_ account: CodexAccount, showsEmail: Bool = true, showsWorkspace: Bool = false) -> some View {
        let title = accountTitle(account)
        return VStack(alignment: .leading, spacing: 4) {
            identityTitle(title)
            if showsEmail, let email = account.email, !email.isEmpty, email.caseInsensitiveCompare(title) != .orderedSame {
                agentSettingsHint(email)
            }
            if showsWorkspace {
                if !account.note.isEmpty { agentSettingsHint(account.note) }
                if let workspace = account.workspaceId { AgentSettingsMonoRow(label: "ChatGPT 工作空间", value: workspace) }
            }
        }
    }

    private func accountTitle(_ account: CodexAccount) -> String {
        if !account.name.isEmpty { return account.name }
        if let email = account.email, !email.isEmpty { return email }
        return (account.authType == "api_key" ? "API Key 登录" : "ChatGPT 登录").localizedForApp
    }

    private func identityTitle(_ title: String) -> some View {
        Text(title)
            .font(.quartet(.control, weight: .semibold))
            .foregroundStyle(QuartetTheme.primaryText)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func currentDetails(_ current: CodexAccountCurrent) -> some View {
        AgentSettingsCard {
            currentIdentity(current, showsWorkspace: true)
            currentStatusDetails(current)
        }
    }

    @ViewBuilder
    private func currentStatusDetails(_ current: CodexAccountCurrent) -> some View {
        if current.account != nil { agentSettingsHint(statusTitle(current.status)) }
        AgentSettingsMonoRow(label: "目录", value: current.home)
        detail("auth.json: \((current.hasAuth ? "已存在" : "缺失").localizedForApp) · config.toml: \((current.hasConfig ? "已存在" : "缺失").localizedForApp)")
        detail("\("Agent 可用性".localizedForApp): \(availabilityTitle(current.availability).localizedForApp)")
        agentSettingsHint("账号库由此 Quartet 后端共享。切换影响后续 Codex 执行；请先退出使用同一目录的外部 Codex CLI 或 IDE 会话。")
    }

    private func accountDetails(_ account: CodexAccount) -> some View {
        AgentSettingsCard("账号详情") {
            accountIdentity(account, showsWorkspace: true)
            agentSettingsHint(account.authType == "api_key" ? "API Key 登录" : "ChatGPT 登录")
            agentSettingsHint(account.hasConfig ? "附带 config.toml" : "仅登录态")
            if let selectedModel = account.model { detail(selectedModel) }
            if let provider = account.provider { detail(provider) }
            detail("\("更新时间".localizedForApp): \(formattedDate(account.updatedAt))")
            detail("\("最近使用".localizedForApp): \(account.lastUsedAt.map(formattedDate) ?? "尚未使用".localizedForApp)")
        }
    }

    private func activationContent(_ account: CodexAccount, from current: CodexAccountCurrent, appliesCurrentConfig: Bool) -> some View {
        let showsWorkspace = current.account.map {
            accountTitle($0) == accountTitle(account) || ($0.email != nil && $0.email == account.email)
        } ?? false

        return AgentSettingsCard {
            if appliesCurrentConfig {
                accountIdentity(account)
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    agentSettingsFieldLabel("当前账号")
                    currentIdentity(current, showsWorkspace: showsWorkspace)
                }
                agentSettingsDivider()
                VStack(alignment: .leading, spacing: 4) {
                    agentSettingsFieldLabel("目标账号")
                    accountIdentity(account, showsWorkspace: showsWorkspace)
                }
                agentSettingsHint("切换后，此服务器新启动的 Codex 任务会使用所选账号。")
            }
            if account.hasConfig && !appliesCurrentConfig {
                agentSettingsDivider()
                Toggle("同时应用此账号的配置", isOn: $applyConfig)
                    .toggleStyle(QuartetCheckmarkToggleStyle())
                    .font(.quartet(.control))
                    .frame(minHeight: 44)
                    .disabled(isBusy)
                    .accessibilityIdentifier("codex-account-apply-config")
            }
            agentSettingsHint(applyConfig ? "将整份替换用户级配置，包括模型、MCP 和权限设置。" : "仅应用此账号的登录状态。")
            primaryButton(
                appliesCurrentConfig ? "应用账号配置" : "确认切换",
                id: "codex-account-confirm-switch",
                busyTitle: appliesCurrentConfig ? "正在处理…" : "正在切换账号…"
            ) {
                Task { await mutate("activate", account: account, appliesCurrentConfig: appliesCurrentConfig) }
            }
        }
    }

    @ViewBuilder private func sheet(for page: SheetPage) -> some View {
        if case .error = page {
            AgentSettingsErrorSheet(error: PresentedError(title: "操作失败", detail: errorDetail))
                .quartetSheetStyle()
        } else {
            let title = sheetTitle(for: page)
            NavigationStack {
                ScrollView {
                    VStack(spacing: 16) {
                        switch page {
                        case .currentDetails:
                            if let current = snapshot?.current {
                                if let account = current.account {
                                    accountUsageDetails(.current, account: account, current: current)
                                }
                                currentDetails(current)
                            }
                        case .actions(let account):
                            let current = snapshot?.current.managedId == account.id ? snapshot?.current : nil
                            AgentSettingsCard {
                                if let current, account.hasConfig {
                                    action("应用账号配置", icon: "slider.horizontal.3", id: "codex-account-activate") {
                                        openActivation(account, from: current, appliesCurrentConfig: true)
                                    }
                                    agentSettingsDivider()
                                }
                                action("编辑与更新文件", icon: "square.and.pencil", id: "codex-account-edit") { openForm("update", account: account) }
                                agentSettingsDivider()
                                action("删除", icon: "trash", id: "codex-account-delete") { deleteAccount = account; confirmsDelete = true }
                            }
                            accountUsageDetails(current == nil ? .saved(account.id) : .current, account: current?.account ?? account, current: current)
                            accountDetails(account)
                            if let current {
                                AgentSettingsCard("状态详情") { currentStatusDetails(current) }
                            }
                        case .form(let mode, let account):
                            formContent(mode, account: account)
                        case .activate(let account, let current, let appliesCurrentConfig):
                            activationContent(account, from: current, appliesCurrentConfig: appliesCurrentConfig)
                        case .reset(let intent):
                            AgentSettingsCard {
                                agentSettingsHint(AppLanguage.localizedFormat(
                                    "将为「%@」使用这张重置卡，恢复符合条件的 Codex 额度。使用后无法撤销。",
                                    intent.accountName
                                ))
                                if let workspaceId = intent.workspaceId {
                                    AgentSettingsMonoRow(label: "ChatGPT 工作空间", value: workspaceId)
                                }
                                detail(resetExpiry(intent.card))
                                primaryButton("确认使用", id: "codex-account-confirm-reset") {
                                    Task { await redeemReset(intent) }
                                }
                            }
                        case .login: loginContent
                        case .error: EmptyView()
                        }
                    }
                    .padding(18)
                    .animation(reduceMotion ? nil : .snappy, value: title)
                }
                .background(QuartetTheme.canvas)
                .quartetNavigationTitle(title)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { self.page = nil } label: { Image(systemName: "xmark") }
                            .buttonStyle(.plain).font(.quartet(.control)).foregroundStyle(QuartetTheme.accent)
                            .frame(minHeight: 44).disabled(isBusy)
                            .accessibilityLabel("关闭".localizedForApp)
                            .accessibilityIdentifier("codex-account-close")
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
            }
            .quartetSheetStyle()
            .interactiveDismissDisabled(isBusy)
            .alert("删除", isPresented: $confirmsDelete) {
                Button("关闭", role: .cancel) {}
                Button("删除", role: .destructive) {
                    if let account = deleteAccount { Task { await mutate("delete", account: account) } }
                }
            } message: {
                Text(LocalizedStringKey(snapshot?.current.managedId == deleteAccount?.id
                     ? "从管理中移除此账号？本机登录将保留，状态变为未纳管。"
                     : "删除此账号记录及保存的文件？本机当前登录不会改变。"))
            }
            .fileImporter(isPresented: $showsFileImporter, allowedContentTypes: [.item], allowsMultipleSelection: false) { result in
                Task { await readFile(result) }
            }
        }
    }

    private func formContent(_ mode: String, account: CodexAccount?) -> some View {
        AgentSettingsCard {
            AgentSettingsTextField(title: "账号名称", text: $name, identifier: "codex-account-name")
            AgentSettingsTextField(title: "备注", text: $note, identifier: "codex-account-note")
            if mode == "import" || mode == "update" {
                action("选择 auth.json", icon: "doc", id: "codex-account-auth-file") { importingConfig = false; showsFileImporter = true }
                if !authFileName.isEmpty { detail(authFileName) }
                action("选择 config.toml", icon: "doc.text", id: "codex-account-config-file") { importingConfig = true; showsFileImporter = true }
                if !configFileName.isEmpty { detail(configFileName) }
                if mode == "update", account?.hasConfig == true {
                    Toggle("从此账号移除保存的 config.toml", isOn: $removeConfig)
                        .toggleStyle(QuartetCheckmarkToggleStyle())
                        .font(.quartet(.detail))
                        .disabled(configText != nil)
                        .accessibilityIdentifier("codex-account-remove-config")
                }
                agentSettingsHint(mode == "import" ? "文件仅保存在后端账号库，导入不会切换当前账号。" : "未选择的文件保持原样。当前账号的文件更新会先检查占用，并按当前生效方式应用。")
            } else if mode == "capture" {
                agentSettingsHint("读取当前连接的 Quartet 后端机器中的登录态与配置，不读取浏览器或手机的本地目录。")
            } else {
                agentSettingsHint("将在独立目录启动 Codex 官方设备码登录。完成后自动保存新账号，不影响当前登录。")
            }
            primaryButton(mode == "login" ? "开始设备码登录" : "保存账号", id: "codex-account-save") {
                Task { if mode == "login" { await startLogin() } else { await mutate(mode, account: account) } }
            }
            .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || mode == "import" && authText == nil)
        }
        .disabled(isBusy)
    }

    private var loginContent: some View {
        AgentSettingsCard("设备码登录", systemImage: "key") {
            if let login {
                agentSettingsHint(login.status == "running" ? "关闭后可稍后返回继续登录" : login.status == "saved" ? "登录完成，新账号已保存。" : login.status == "cancelled" ? "本次设备码登录已取消。" : "登录失败，完整错误如下。")
                Text(login.output).font(.quartet(.detail, design: .monospaced)).foregroundStyle(QuartetTheme.primaryText).textSelection(.enabled)
                ForEach(loginLinks(login.output), id: \.absoluteString) { url in
                    Link(destination: url) {
                        Text(url.absoluteString).font(.quartet(.detail)).foregroundStyle(QuartetTheme.accent)
                    }.frame(minHeight: 44).accessibilityIdentifier("codex-account-login-link")
                }
                if let error = login.error { errorButton(error) }
                action("复制登录输出", icon: "doc.on.doc", id: "codex-account-copy-login") { UIPasteboard.general.string = login.output }
                if login.status == "running" {
                    action("取消本次登录", icon: "stop.circle", id: "codex-account-cancel-login") { Task { await cancelLogin() } }
                    action("重试", icon: "arrow.clockwise", id: "codex-account-retry-login") { loginRetry += 1 }
                }
            }
        }
    }

    private func sheetTitle(for page: SheetPage) -> String {
        switch page {
        case .currentDetails: "状态详情"
        case .actions: "账号操作"
        case .activate(_, _, let appliesCurrentConfig): appliesCurrentConfig ? "应用账号配置" : "切换账号"
        case .reset: "使用重置卡"
        case .login: "设备码登录"
        case .error: "操作失败"
        case .form(let mode, _): mode == "login" ? "登录新账号" : mode == "capture" ? "保存本机当前账号" : mode == "update" ? "编辑账号" : "导入账号"
        }
    }

    private func detail(_ value: String) -> some View {
        Text(value).font(.quartet(.detail)).foregroundStyle(QuartetTheme.secondaryText).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
    }

    private func action(_ title: String, icon: String, id: String, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Label(title.localizedForApp, systemImage: icon)
                .font(.quartet(.control, weight: .medium)).foregroundStyle(QuartetTheme.accent)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
        }.buttonStyle(.plain).disabled(isBusy).accessibilityIdentifier(id)
    }

    private func iconButton(_ systemImage: String, label: String, id: String, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Image(systemName: systemImage)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.secondaryText)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    private func primaryButton(_ title: String, id: String, busyTitle: String = "正在处理…", perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            HStack {
                if isBusy { ProgressView().tint(QuartetTheme.onAccent) }
                Text(LocalizedStringKey(isBusy ? busyTitle : title))
            }
            .font(.quartet(.control, weight: .semibold))
            .foregroundStyle(QuartetTheme.onAccent)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(QuartetTheme.accent, in: RoundedRectangle(cornerRadius: 14))
        }.buttonStyle(.plain).disabled(isBusy).accessibilityIdentifier(id)
    }

    private func errorButton(_ detail: String, title: String? = nil, identifier: String = "codex-account-error") -> some View {
        Button { showError(detail) } label: {
            Label(title ?? detail, systemImage: "exclamationmark.triangle")
                .font(.quartet(.detail))
                .foregroundStyle(QuartetTheme.failed)
                .multilineTextAlignment(.leading)
                .frame(minWidth: 44, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
        }.buttonStyle(.plain).accessibilityIdentifier(identifier)
    }

    private func showError(_ detail: String) {
        if case .error? = page {
            if !errorDetail.contains(detail) { errorDetail += "\n\n" + detail }
        } else {
            errorDetail = detail
        }
        page = .error
    }

    private func freezeIntent() {
        intentRevision = snapshot?.revision ?? ""
        intentLiveRevision = snapshot?.liveRevision ?? ""
    }

    private func openForm(_ mode: String, account: CodexAccount? = nil) {
        clearFiles(); freezeIntent()
        name = account?.name ?? ""; note = account?.note ?? ""
        page = .form(mode, account)
    }

    private func openActivation(_ account: CodexAccount, from current: CodexAccountCurrent, appliesCurrentConfig: Bool = false) {
        clearFiles()
        freezeIntent()
        applyConfig = appliesCurrentConfig
        page = .activate(account, from: current, appliesCurrentConfig: appliesCurrentConfig)
    }

    private func clearFiles() {
        fileGeneration += 1
        authText = nil; configText = nil; authFileName = ""; configFileName = ""; removeConfig = false
    }

    private func refreshAll() async {
        await load(refreshUsage: true)
    }

    private func loadUsage(_ request: UsageRequest) async {
        guard !Task.isCancelled, request == usageRequest(for: request.target) else { return }
        var read = UsageRead(request: request)
        do {
            let client = try model.apiClient()
            switch request.target {
            case .current:
                read.response = try await client.codexAccountUsage(liveRevision: request.revision)
            case .saved(let accountID):
                read.response = try await client.savedCodexAccountUsage(accountID: accountID, revision: request.revision)
            }
        } catch {
            read.error = (error as? APIError)?.detail ?? String(describing: error)
        }
        guard !Task.isCancelled, request == usageRequest(for: request.target) else { return }
        usageReads[request.target] = read
    }

    private func redeemReset(_ intent: ResetIntent) async {
        guard !isBusy else { return }
        guard usageRequest(for: .current)?.revision == intent.liveRevision else {
            showError("当前登录已变化。请刷新后重试。".localizedForApp)
            return
        }
        let server = model.serverAddress
        isBusy = true
        generation += 1
        let operationGeneration = generation
        message = nil
        do {
            let result = try await model.apiClient().redeemCodexReset(CodexAccountResetRequest(
                liveRevision: intent.liveRevision,
                creditId: intent.card.id,
                operationId: intent.operationId
            ))
            guard server == model.serverAddress, operationGeneration == generation else { return }
            page = nil
            switch result.outcome {
            case "reset":
                model.codexAccountDidChange()
                message = .success(result.windowsReset > 0
                    ? AppLanguage.localizedFormat("重置卡已使用，已恢复 %d 个额度窗口。", result.windowsReset)
                    : "重置卡已使用。".localizedForApp)
            case "nothing_to_reset":
                message = AgentSettingsMessage(kind: .info, text: "当前用量暂不符合重置条件，这张卡仍然可用。".localizedForApp)
            case "no_credit":
                message = AgentSettingsMessage(kind: .info, text: "当前账号没有可用的重置卡。".localizedForApp)
            case "credit_unavailable":
                message = AgentSettingsMessage(kind: .info, text: "所选重置卡已不可用。".localizedForApp)
            case "already_redeemed":
                message = AgentSettingsMessage(kind: .info, text: "这张重置卡已使用。".localizedForApp)
            default:
                showError(AppLanguage.localizedFormat("ChatGPT 返回了未知的重置结果：%@", result.outcome))
            }
        } catch {
            guard server == model.serverAddress, operationGeneration == generation else { return }
            showError((error as? APIError)?.detail ?? String(describing: error))
        }
        usageReads.removeValue(forKey: .current)
        isBusy = false
        await refreshAll()
    }

    private func load(refreshUsage: Bool = false) async {
        guard !isBusy else { return }
        generation += 1
        let requestGeneration = generation
        let server = model.serverAddress
        do {
            let result = try await model.apiClient().codexAccounts()
            guard requestGeneration == generation, server == model.serverAddress, !Task.isCancelled else { return }
            if let activeLogin = result.activeLogin { login = activeLogin }
            snapshot = result; isLoading = false
        } catch {
            guard requestGeneration == generation, server == model.serverAddress, !Task.isCancelled else { return }
            isLoading = false
            let detail = (error as? APIError)?.detail ?? String(describing: error)
            if snapshot != nil { showError(detail) }
            else { errorDetail = detail }
        }
        if refreshUsage { usageRefresh += 1 }
    }

    private func mutate(_ action: String, account: CodexAccount? = nil, appliesCurrentConfig: Bool = false) async {
        guard !isBusy, let snapshot else { return }
        isBusy = true; generation += 1
        let server = model.serverAddress
        let operationGeneration = generation
        let body = CodexAccountMutation(
            revision: intentRevision.isEmpty ? snapshot.revision : intentRevision,
            liveRevision: intentLiveRevision.isEmpty ? snapshot.liveRevision : intentLiveRevision,
            name: name, note: note, authJson: authText, configToml: configText,
            removeConfig: removeConfig, applyConfig: action == "activate" && applyConfig
        )
        do {
            let result = try await model.apiClient().mutateCodexAccount(action: action, accountID: account?.id, body: body)
            guard server == model.serverAddress, operationGeneration == generation else { return }
            self.snapshot = result
            if action == "activate" || action == "restore" || action == "update" && snapshot.current.managedId == account?.id && (authText != nil || configText != nil || removeConfig) {
                model.codexAccountDidChange()
                Task { await model.refreshAgentCatalog() }
            }
            if action == "activate", let account, !appliesCurrentConfig {
                let confirmation = AppLanguage.localizedFormat("已切换到 %@。", accountTitle(account))
                message = .success([confirmation, result.warning].compactMap { $0 }.joined(separator: "\n"))
            } else {
                message = .success(result.warning ?? (action == "activate" || action == "restore" ? "文件已应用，Agent 可用性将重新检查。" : "账号记录已保存。").localizedForApp)
            }
            page = nil
            if action == "activate" || action == "restore" {
                scrollPosition.scrollTo(edge: .top)
            }
            clearFiles()
        } catch {
            guard server == model.serverAddress, operationGeneration == generation else { return }
            showError((error as? APIError)?.detail ?? String(describing: error))
        }
        guard server == model.serverAddress, operationGeneration == generation else { return }
        isBusy = false
        await load()
    }

    private func readFile(_ result: Result<[URL], Error>) async {
        let server = model.serverAddress
        let isConfig = importingConfig
        let requestFileGeneration = fileGeneration
        do {
            guard let url = try result.get().first else { return }
            let value = try await Task.detached(priority: .userInitiated) {
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                let data = try Data(contentsOf: url)
                guard let text = String(data: data, encoding: .utf8) else {
                    throw APIError(summary: "文件不是有效的 UTF-8 文本", detail: "\("文件不是有效的 UTF-8 文本".localizedForApp)\n\n\(url.path)")
                }
                return text
            }.value
            guard server == model.serverAddress, requestFileGeneration == fileGeneration, page != nil else { return }
            if isConfig { configText = value; configFileName = url.lastPathComponent; removeConfig = false }
            else { authText = value; authFileName = url.lastPathComponent }
        } catch {
            guard server == model.serverAddress, requestFileGeneration == fileGeneration, page != nil else { return }
            showError((error as? APIError)?.detail ?? String(describing: error))
        }
    }

    private func startLogin() async {
        guard !isBusy else { return }
        let server = model.serverAddress
        isBusy = true
        do {
            let result = try await model.apiClient().startCodexAccountLogin(CodexAccountMutation(name: name, note: note))
            guard server == model.serverAddress else { return }
            login = result.login
            if page != nil { page = .login }
            clearFiles()
        } catch {
            guard server == model.serverAddress else { return }
            showError((error as? APIError)?.detail ?? String(describing: error))
        }
        if server == model.serverAddress { isBusy = false }
    }

    private func pollLogin() async {
        guard let id = login?.id, scenePhase == .active else { return }
        let server = model.serverAddress
        while !Task.isCancelled, server == model.serverAddress, login?.status == "running" {
            do {
                try await Task.sleep(for: .seconds(1.2))
                guard scenePhase == .active else { continue }
                let result = try await model.apiClient().codexAccountLogin(id: id)
                guard server == model.serverAddress, !Task.isCancelled else { return }
                login = result.login
                if result.login.status == "saved" { message = .success("新账号已保存，可在列表中选择切换。".localizedForApp); await load() }
            } catch {
                guard server == model.serverAddress, !Task.isCancelled else { return }
                showError((error as? APIError)?.detail ?? String(describing: error))
                return
            }
        }
    }

    private func cancelLogin() async {
        guard let login, !isBusy else { return }
        let server = model.serverAddress
        do { try await model.apiClient().cancelCodexAccountLogin(id: login.id) }
        catch {
            guard server == model.serverAddress else { return }
            showError((error as? APIError)?.detail ?? String(describing: error))
        }
    }

    private func formattedDate(_ value: Int64) -> String {
        Date(timeIntervalSince1970: Double(value) / 1000).formatted(date: .abbreviated, time: .shortened)
    }

    private func loginLinks(_ output: String) -> [URL] {
        guard let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return [] }
        var seen = Set<String>()
        return detector.matches(in: output, range: NSRange(output.startIndex..., in: output)).compactMap { match in
            guard let url = match.url, ["http", "https"].contains(url.scheme?.lowercased() ?? ""), seen.insert(url.absoluteString).inserted else { return nil }
            return url
        }
    }

    private func statusTitle(_ status: String) -> String {
        switch status {
        case "managed": "已纳管"
        case "external": "本机登录已在外部变更"
        case "invalid": "本机文件无效"
        case "missing": "未登录或文件缺失"
        default: "未纳管"
        }
    }

    private func availabilityTitle(_ value: String) -> String {
        switch value {
        case "available": "可用"
        case "validating": "检查中"
        case "needs_authentication": "需要登录"
        case "unavailable": "不可用"
        default: "待检查"
        }
    }
}
