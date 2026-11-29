import SwiftUI
import UniformTypeIdentifiers
import UIKit

@MainActor
struct CodexAccountsSettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.locale) private var locale
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .subheadline) private var summaryIdentityWidth: CGFloat = 144
    @ScaledMetric(relativeTo: .footnote) private var detailFieldWidth: CGFloat = 122
    @State private var snapshot: CodexAccountsResponse?
    @State private var snapshotServer: String?
    @State private var scrollPosition = ScrollPosition()
    @State private var expandedAccounts: Set<String> = []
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
        let operationId = UUID().uuidString
    }

    private enum SheetPage: Identifiable {
        case form(String, CodexAccount?)
        case activate(CodexAccount, from: CodexAccountCurrent, appliesCurrentConfig: Bool)
        case reset(ResetIntent)
        case login
        case error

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
            expandedAccounts.removeAll()
            usageReads.removeAll()
            login = nil
            message = nil
            errorDetail = ""
            clearFiles()
            page = nil
            confirmsDelete = false
            deleteAccount = nil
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
        .alert("删除", isPresented: $confirmsDelete, presenting: deleteAccount) { account in
            Button("关闭", role: .cancel) {}
            Button("删除", role: .destructive) { Task { await mutate("delete", account: account) } }
        } message: { account in
            Text(LocalizedStringKey(snapshot?.current.managedId == account.id
                 ? "从管理中移除此账号？本机登录将保留，状态变为未纳管。"
                 : "删除此账号记录及保存的文件？本机当前登录不会改变。"))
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
                    accountList(snapshot)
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
            if snapshot?.current.managedId != nil {
                Button { openForm("capture") } label: { Label("保存本机当前账号", systemImage: "tray.and.arrow.down") }
                    .accessibilityIdentifier("codex-account-capture")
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

    private func accountList(_ snapshot: CodexAccountsResponse) -> some View {
        let activeID = snapshot.current.managedId
        let active = snapshot.accounts.first { $0.id == activeID }
        let inactive = snapshot.accounts.filter { $0.id != activeID }
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        return VStack(spacing: 6) {
            if usageRequest(for: .current) != nil || inactive.contains(where: { $0.authType == "chatgpt" }) {
                Text("剩余额度")
                    .font(.quartet(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .frame(maxWidth: .infinity, alignment: dynamicTypeSize.isAccessibilitySize ? .leading : .trailing)
                    .padding(.horizontal, 14)
            }
            VStack(alignment: .leading, spacing: 0) {
                accountRow(active ?? snapshot.current.account, target: .current, in: snapshot)
                ForEach(inactive) { account in
                    agentSettingsDivider().padding(.horizontal, 14)
                    accountRow(account, target: .saved(account.id), in: snapshot)
                }
            }
            .background(QuartetTheme.surface)
            .clipShape(shape)
            .overlay(shape.stroke(QuartetTheme.divider.opacity(0.8)))
        }
    }

    private func usageRead(for request: UsageRequest) -> UsageRead? {
        guard let read = usageReads[request.target], read.request.server == request.server,
              read.request.revision == request.revision else { return nil }
        return read
    }

    @ViewBuilder
    private func usageSummary(for request: UsageRequest, read: UsageRead?, rowID: String) -> some View {
        if let usage = read?.response?.usage {
            if usage.hasQuotaDetails {
                WrappingHStack(spacing: 10) {
                    if let window = usage.primaryWindow {
                        windowRing(window, identifier: "codex-account-quota-\(rowID)-primary")
                    }
                    if let window = usage.secondaryWindow {
                        windowRing(window, identifier: "codex-account-quota-\(rowID)-secondary")
                    }
                    if let spend = usage.spendLimit {
                        spendRing(spend, identifier: "codex-account-quota-\(rowID)-spend")
                    }
                }
            } else {
                Text("暂未提供用量")
                    .font(.quartet(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
        } else if read?.request == request, let error = read?.error {
            let identifier = switch request.target {
            case .current: "codex-account-usage-error"
            case .saved(let id): "codex-account-usage-error-\(id)"
            }
            errorButton(error, title: "用量加载失败".localizedForApp, identifier: identifier)
        } else {
            ProgressView()
                .controlSize(.small)
                .tint(QuartetTheme.accent)
                .accessibilityLabel("正在读取 Codex 用量…".localizedForApp)
        }
    }

    private func windowRing(_ window: AgentUsageWindow, identifier: String) -> some View {
        CodexQuotaRing(
            title: windowTitle(window.limitWindowSeconds),
            usedPercent: window.usedPercent,
            lines: window.resetAt > 0 ? [AppLanguage.localizedFormat("%@ 重置", usageDate(window.resetAt))] : [],
            identifier: identifier
        )
    }

    private func spendRing(_ spend: CodexAgentSpendLimit, identifier: String) -> some View {
        let display = CodexSpendDisplay(spend, locale: locale)
        return CodexQuotaRing(
            title: "个人支出".localizedForApp,
            detailTitle: display.title,
            usedPercent: spend.reached == true ? 100 : display.usedPercent,
            lines: display.lines,
            identifier: identifier
        )
    }

    @ViewBuilder
    private func usageDetails(_ response: CodexAccountUsageResponse, request: UsageRequest, current: CodexAccountCurrent?, isUpdating: Bool) -> some View {
        let usage = response.usage
        let windows = [usage.primaryWindow, usage.secondaryWindow].compactMap { $0 }.filter { $0.resetAt > 0 }
        let spend = usage.spendLimit
        let amounts = [("已用", spend?.used), ("上限", spend?.limit), ("剩余", spend?.remaining)].compactMap { label, value in
            value.map { (label, AgentUsageFormat.codexSpendAmount($0, unit: spend?.unit, locale: locale)) }
        }
        let spendReset = spend?.resetAt.flatMap { $0 > 0 ? usageDate($0) : nil }
        let hasSpendDetails = !amounts.isEmpty || spendReset != nil

        if !windows.isEmpty || hasSpendDetails || usage.resetCredits > 0 || response.resetCardsError != nil {
            detailPanel {
                if !windows.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        detailHeading("额度重置")
                        detailGrid {
                            ForEach(Array(windows.enumerated()), id: \.offset) { _, window in
                                detailField(windowTitle(window.limitWindowSeconds), value: usageDate(window.resetAt))
                            }
                        }
                    }
                }
                if hasSpendDetails {
                    VStack(alignment: .leading, spacing: 6) {
                        detailHeading("个人支出额度")
                        detailGrid {
                            ForEach(amounts, id: \.0) { label, amount in
                                detailField(label, value: amount)
                            }
                            if let spendReset { detailField("重置时间", value: spendReset) }
                        }
                    }
                }
                resetCards(response, request: request, current: current, isUpdating: isUpdating)
            }
        }
    }

    @ViewBuilder
    private func resetCards(_ response: CodexAccountUsageResponse, request: UsageRequest, current: CodexAccountCurrent?, isUpdating: Bool) -> some View {
        let cards = response.resetCards ?? (response.usage.resetCreditExpiries ?? []).map {
            CodexResetCard(id: "", expiresAt: $0, neverExpires: nil)
        }
        if response.usage.resetCredits > 0 {
            VStack(alignment: .leading, spacing: 6) {
                detailHeading("重置卡")
                if !cards.isEmpty {
                    detailGrid {
                        ForEach(Array(cards.enumerated()), id: \.offset) { _, card in
                            VStack(alignment: .leading, spacing: 2) {
                                detailField("到期时间", value: resetExpiry(card, includesLabel: false))
                                if let current, !card.id.isEmpty {
                                    rowAction("使用重置卡", id: "codex-account-use-reset-\(card.id)") {
                                        let title = current.account.map(accountTitle) ?? "当前 Codex 账号".localizedForApp
                                        page = .reset(ResetIntent(card: card, liveRevision: request.revision, accountName: title))
                                    }
                                    .disabled(isUpdating)
                                    .accessibilityValue(resetExpiry(card))
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(QuartetTheme.divider.opacity(0.6)))
                        }
                    }
                }
            }
        }
        if let error = response.resetCardsError {
            let identifier = switch request.target {
            case .current: "codex-account-reset-details-error"
            case .saved(let id): "codex-account-reset-details-error-\(id)"
            }
            errorButton(error, title: "重置卡详情暂不可用".localizedForApp, identifier: identifier)
        } else if cards.count < response.usage.resetCredits {
            agentSettingsHint("重置卡详情暂不可用")
        }
    }

    private func windowTitle(_ seconds: Int64) -> String {
        let units: [(size: Int64, unit: Duration.UnitsFormatStyle.Unit)] = [
            (86_400, .days), (3_600, .hours), (60, .minutes), (1, .seconds)
        ]
        guard seconds > 0, let unit = units.first(where: { seconds % $0.size == 0 }) else {
            return "额度窗口".localizedForApp
        }
        return Duration.seconds(seconds).formatted(.units(allowed: [unit.unit], width: .abbreviated).locale(locale))
    }

    private func usageDate(_ seconds: Int64) -> String {
        Date(timeIntervalSince1970: Double(seconds))
            .formatted(.dateTime.year().month(.twoDigits).day(.twoDigits).hour().minute(.twoDigits).locale(locale))
    }

    private func resetExpiry(_ card: CodexResetCard, includesLabel: Bool = true) -> String {
        guard let expiresAt = card.expiresAt, expiresAt > 0 else {
            return (card.neverExpires == true ? "长期有效" : "到期时间未提供").localizedForApp
        }
        let time = usageDate(expiresAt)
        return includesLabel ? AppLanguage.localizedFormat("%@ 到期", time) : time
    }

    private func accountRow(_ account: CodexAccount?, target: UsageTarget, in snapshot: CodexAccountsResponse) -> some View {
        let current = target == .current ? snapshot.current : nil
        let savedID = current == nil ? account?.id : current?.managedId
        let rowID = savedID ?? "current"
        let expanded = expandedAccounts.contains(rowID)
        let request = usageRequest(for: target)
        let read = request.flatMap(usageRead(for:))
        let showsCurrentBadge = account != nil && current != nil && current?.blockedReason == nil
        let showsEmail = account.map { account in
            let title = accountTitle(account)
            let peers = snapshot.accounts + [snapshot.current.account].compactMap { $0 }
            return peers.contains {
                $0.id != account.id && $0.email != account.email && accountTitle($0).caseInsensitiveCompare(title) == .orderedSame
            }
        } ?? false

        let identity = VStack(alignment: .leading, spacing: 0) {
            if let account {
                rowIdentity(
                    account, usage: read?.response?.usage, isUsageLoading: request != nil && read?.request != request,
                    activeID: showsCurrentBadge ? rowID : nil, showsEmail: showsEmail, expanded: expanded
                )
            } else if let current {
                identityTitle(statusTitle(current.status).localizedForApp)
            }
            if let account, current == nil {
                rowAction("切换", id: "codex-account-switch-\(account.id)") {
                    openActivation(account, from: snapshot.current)
                }
                .accessibilityLabel(AppLanguage.localizedFormat("切换到 %@", accountTitle(account)))
            } else if current?.account != nil, savedID == nil {
                rowAction("保存", id: "codex-account-capture-current") { openForm("capture") }
                    .accessibilityLabel("保存本机当前账号".localizedForApp)
            }
        }

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 4) {
                Group {
                    if let request {
                        accountSummary(identity: identity, usage: usageSummary(for: request, read: read, rowID: rowID))
                    } else {
                        identity
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                detailsButton(account: account, rowID: rowID, savedID: savedID, expanded: expanded)
            }
            if let current {
                let errors = [current.error, current.blockedReason, current.validationError].compactMap { $0 }
                if !errors.isEmpty {
                    errorButton(errors.joined(separator: "\n\n"), title: "查看错误详情".localizedForApp)
                }
            }
            if expanded {
                agentSettingsDivider()
                accountDetails(account, current: current, isSaved: savedID != nil, showsEmail: showsEmail, request: request, read: read)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(showsCurrentBadge ? QuartetTheme.accent.opacity(0.07) : Color.clear)
        .contentShape(Rectangle())
        .onTapGesture { toggleAccount(rowID) }
        .task(id: request) {
            if let request { await loadUsage(request) }
        }
    }

    @ViewBuilder
    private func accountSummary(identity: some View, usage: some View) -> some View {
        let stacked = VStack(alignment: .leading, spacing: 4) {
            identity
            usage
        }
        if dynamicTypeSize.isAccessibilitySize {
            stacked
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    identity.frame(idealWidth: summaryIdentityWidth, maxWidth: .infinity, alignment: .leading)
                    usage.fixedSize(horizontal: true, vertical: false)
                }
                stacked
            }
        }
    }

    private func rowIdentity(
        _ account: CodexAccount, usage: CodexAgentUsage?, isUsageLoading: Bool, activeID: String?, showsEmail: Bool, expanded: Bool
    ) -> some View {
        let title = accountTitle(account)
        let isAPIKey = account.authType == "api_key"
        let formattedPlan = AgentUsageFormat.codexPlan(usage?.planType, locale: locale) ?? (isAPIKey ? "API Key 登录".localizedForApp : nil)
        let plan = formattedPlan == title ? nil : formattedPlan
        let resetCount = isAPIKey ? 0 : usage?.resetCredits
        let resetSummary = resetCount.map { AppLanguage.localizedFormat("重置卡 %d 张", $0) }
            ?? (isUsageLoading ? "正在查询重置卡…" : "重置卡数量暂不可用").localizedForApp
        return VStack(alignment: .leading, spacing: 3) {
            identityTitle(title)
                .lineLimit(expanded || dynamicTypeSize.isAccessibilitySize ? nil : 1)
                .truncationMode(.middle)
                .minimumScaleFactor(0.95)
            if plan != nil || activeID != nil {
                WrappingHStack(spacing: 6, rowAlignment: .center) {
                    if let plan {
                        Text(plan)
                            .font(.quartet(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                    }
                    if let activeID {
                        Text("当前使用")
                            .font(.quartet(.compact, weight: .semibold))
                            .foregroundStyle(QuartetTheme.accentDeep)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(QuartetTheme.accent.opacity(0.12), in: Capsule())
                            .accessibilityIdentifier("codex-account-active-\(activeID)")
                    }
                }
            }
            if showsEmail, let email = accountEmail(account) { agentSettingsHint(email) }
            agentSettingsHint(resetSummary)
        }
    }

    private func toggleAccount(_ rowID: String) {
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
            if expandedAccounts.contains(rowID) { expandedAccounts.remove(rowID) }
            else { expandedAccounts.insert(rowID) }
        }
    }

    private func detailsButton(account: CodexAccount?, rowID: String, savedID: String?, expanded: Bool) -> some View {
        Button { toggleAccount(rowID) } label: {
            Image(systemName: expanded ? "chevron.up" : "chevron.down")
                .font(.quartet(.compact, weight: .semibold))
                .foregroundStyle(QuartetTheme.secondaryText)
                .frame(width: 28, height: 28)
                .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 8))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(account.map {
            AppLanguage.localizedFormat("%@ 的详情与操作", accountTitle($0))
        } ?? "状态详情".localizedForApp)
        .accessibilityValue((expanded ? "已展开" : "已收起").localizedForApp)
        .accessibilityIdentifier(savedID.map { "codex-account-actions-\($0)" } ?? "codex-account-current-details")
    }

    @ViewBuilder
    private func currentIdentity(_ current: CodexAccountCurrent, showsNote: Bool) -> some View {
        if let account = current.account {
            accountIdentity(account, showsNote: showsNote)
        } else {
            identityTitle(statusTitle(current.status).localizedForApp)
        }
    }

    private func accountIdentity(_ account: CodexAccount, showsNote: Bool = false) -> some View {
        let title = accountTitle(account)
        return VStack(alignment: .leading, spacing: 4) {
            identityTitle(title)
            if let email = accountEmail(account) {
                agentSettingsHint(email)
            }
            if showsNote, !account.note.isEmpty { agentSettingsHint(account.note) }
        }
    }

    private func accountTitle(_ account: CodexAccount) -> String {
        if !account.name.isEmpty { return account.name }
        if let email = account.email, !email.isEmpty { return email }
        return (account.authType == "api_key" ? "API Key 登录" : "ChatGPT 登录").localizedForApp
    }

    private func accountEmail(_ account: CodexAccount) -> String? {
        guard let email = AgentUsageFormat.trimmed(account.email),
              email.caseInsensitiveCompare(accountTitle(account)) != .orderedSame else { return nil }
        return email
    }

    private func identityTitle(_ title: String) -> some View {
        Text(title)
            .font(.quartet(.control, weight: .semibold))
            .foregroundStyle(QuartetTheme.primaryText)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func currentStatusDetails(_ current: CodexAccountCurrent) -> some View {
        detailPanel("本机状态") {
            detailGrid {
                if current.account != nil {
                    detailField("登录状态", value: statusTitle(current.status).localizedForApp)
                }
                detailField("Agent 可用性", value: availabilityTitle(current.availability).localizedForApp)
                detailField("auth.json", value: (current.hasAuth ? "已存在" : "缺失").localizedForApp)
                detailField("config.toml", value: (current.hasConfig ? "已存在" : "缺失").localizedForApp)
            }
            AgentSettingsMonoRow(label: "目录", value: current.home)
            agentSettingsHint("账号库由此 Quartet 后端共享。切换影响后续 Codex 执行；请先退出使用同一目录的外部 Codex CLI 或 IDE 会话。")
        }
    }

    @ViewBuilder
    private func accountDetails(
        _ account: CodexAccount?, current: CodexAccountCurrent?, isSaved: Bool, showsEmail: Bool, request: UsageRequest?, read: UsageRead?
    ) -> some View {
        let email = showsEmail ? nil : account.flatMap(accountEmail)
        let layout = horizontalSizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(HStackLayout(alignment: .top, spacing: 10))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
        layout {
            if let request, let response = read?.response {
                usageDetails(response, request: request, current: current, isUpdating: read?.request != request)
            }
            if isSaved || email != nil || current != nil {
                VStack(alignment: .leading, spacing: 8) {
                    if isSaved || email != nil {
                        detailPanel("账号信息") {
                            if let email { detailField("邮箱", value: email) }
                            if isSaved, let account {
                                detailGrid {
                                    detailField("配置", value: (account.hasConfig ? "附带 config.toml" : "仅登录态").localizedForApp)
                                    if let model = account.model, !model.isEmpty { detailField("模型", value: model) }
                                    if let provider = account.provider, !provider.isEmpty { detailField("服务商", value: provider) }
                                    detailField("账号更新", value: accountDate(account.updatedAt))
                                    detailField("上次启用", value: accountDate(account.lastUsedAt))
                                }
                                if !account.note.isEmpty { detailField("备注", value: account.note) }
                            }
                        }
                    }
                    if let current { currentStatusDetails(current) }
                }
            }
        }
        if isSaved, let account {
            WrappingHStack(spacing: 8) {
                if let current, account.hasConfig {
                    rowAction("应用账号配置", id: "codex-account-activate") {
                        openActivation(account, from: current, appliesCurrentConfig: true)
                    }
                }
                rowAction("编辑与更新文件", id: "codex-account-edit-\(account.id)") { openForm("update", account: account) }
                rowAction("删除", id: "codex-account-delete-\(account.id)", tint: QuartetTheme.failed) {
                    freezeIntent()
                    deleteAccount = account
                    confirmsDelete = true
                }
            }
        }
    }

    private func detailPanel<Content: View>(_ title: String? = nil, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if let title { detailHeading(title) }
            content()
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(QuartetTheme.canvas, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(QuartetTheme.divider.opacity(0.6)))
    }

    private func detailHeading(_ title: String) -> some View {
        Text(title.localizedForApp)
            .font(.quartet(.detail, weight: .semibold))
            .foregroundStyle(QuartetTheme.primaryText)
            .accessibilityAddTraits(.isHeader)
    }

    private func detailGrid<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        let column = dynamicTypeSize.isAccessibilitySize
            ? GridItem(.flexible(), alignment: .topLeading)
            : GridItem(.adaptive(minimum: detailFieldWidth), spacing: 8, alignment: .topLeading)
        return LazyVGrid(columns: [column], alignment: .leading, spacing: 8, content: content)
    }

    private func detailField(_ label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label.localizedForApp)
                .font(.quartet(.compact))
                .foregroundStyle(QuartetTheme.secondaryText)
            Text(value)
                .font(.quartet(.detail, weight: .medium))
                .foregroundStyle(QuartetTheme.primaryText)
                .textSelection(.enabled)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func activationContent(_ account: CodexAccount, from current: CodexAccountCurrent, appliesCurrentConfig: Bool) -> some View {
        let showsNote = current.account.map {
            accountTitle($0) == accountTitle(account) || ($0.email != nil && $0.email == account.email)
        } ?? false

        return AgentSettingsCard {
            if appliesCurrentConfig {
                accountIdentity(account)
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    agentSettingsFieldLabel("当前账号")
                    currentIdentity(current, showsNote: showsNote)
                }
                agentSettingsDivider()
                VStack(alignment: .leading, spacing: 4) {
                    agentSettingsFieldLabel("目标账号")
                    accountIdentity(account, showsNote: showsNote)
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

    private func rowAction(_ title: String, id: String, tint: Color = QuartetTheme.accentDeep, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Text(title.localizedForApp)
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(tint)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 6)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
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

    private func accountDate(_ value: Int64?) -> String {
        guard let value, value > 0 else { return "无记录".localizedForApp }
        return Date(timeIntervalSince1970: Double(value) / 1000)
            .formatted(.dateTime.month(.abbreviated).day().hour(.twoDigits(amPM: .omitted)).minute(.twoDigits).locale(locale))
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

private struct CodexQuotaRing: View {
    let title: String
    var detailTitle: String? = nil
    let usedPercent: Double?
    let lines: [String]
    let identifier: String

    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .caption2) private var diameter: CGFloat = 48
    @State private var showsTip = false

    var body: some View {
        let remaining = usedPercent.map { min(1, max(0, 1 - $0 / 100)) }
        let percent = remaining.map { $0.formatted(.percent.precision(.fractionLength(0...1)).locale(locale)) }
        let remainingLabel = percent.map { AppLanguage.localizedFormat("剩余 %@", $0) }
        let isLow = remaining.map { $0 <= 0.2 } ?? false
        let stroke = StrokeStyle(lineWidth: diameter / 16, lineCap: .round)

        Button { showsTip = true } label: {
            VStack(spacing: 3) {
                ZStack {
                    Circle().strokeBorder(QuartetTheme.divider, lineWidth: stroke.lineWidth)
                    if let remaining, remaining > 0 {
                        Circle()
                            .trim(from: 0, to: remaining)
                            .stroke(isLow ? QuartetTheme.warning : QuartetTheme.accent, style: stroke)
                            .rotationEffect(.degrees(-90))
                            .padding(stroke.lineWidth / 2)
                    }
                    if let percent {
                        Text(percent)
                            .font(.quartet(.compact, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(isLow ? QuartetTheme.warning : QuartetTheme.primaryText)
                            .lineLimit(1)
                            .minimumScaleFactor(0.8)
                            .padding(.horizontal, 5)
                    } else {
                        Image(systemName: "creditcard")
                            .font(.quartet(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                    }
                }
                .frame(width: diameter, height: diameter)
                Text(title)
                    .font(.quartet(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .multilineTextAlignment(.center)
            }
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(detailTitle ?? title)
        .accessibilityValue(remainingLabel ?? lines.first ?? "")
        .accessibilityHint("查看用量详情".localizedForApp)
        .accessibilityIdentifier(identifier)
        .popover(isPresented: $showsTip, attachmentAnchor: .rect(.bounds)) {
            quotaTip(remainingLabel: remainingLabel)
        }
    }

    private func quotaTip(remainingLabel: String?) -> some View {
        let detailLines = lines.isEmpty ? [remainingLabel].compactMap { $0 } : lines
        let content = VStack(alignment: .leading, spacing: 6) {
            Text(detailTitle ?? title)
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
            ForEach(Array(detailLines.enumerated()), id: \.offset) { _, line in
                Text(line)
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)

        return ViewThatFits(in: .vertical) {
            content
            ScrollView { content }
        }
        .frame(width: 220)
        .presentationCompactAdaptation(.popover)
        .presentationBackground(QuartetTheme.surface)
    }
}
