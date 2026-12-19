import SwiftUI
import UIKit

// MARK: - 状态载体

enum AIProviderCatalogAction: String, Sendable {
    case install
    case upgrade
    case uninstall

    var progressTitle: String {
        switch self {
        case .install: "正在安装 AI 提供商…"
        case .upgrade: "正在升级 AI 提供商…"
        case .uninstall: "正在卸载 AI 提供商…"
        }
    }

    var name: String {
        switch self {
        case .install: "安装".localizedForApp
        case .upgrade: "升级".localizedForApp
        case .uninstall: "卸载".localizedForApp
        }
    }
}

private struct AIProviderCatalogBusy: Equatable {
    let aiProviderId: String
    let action: AIProviderCatalogAction
}

private struct AIProviderCatalogBatchProgress: Equatable {
    let completed: Int
    let total: Int
    let currentName: String
}

private struct AIProviderCatalogActionFailure: Identifiable {
    let aiProviderId: String
    let displayName: String
    let detail: String

    var id: String { aiProviderId }
}

private let prioritizedCatalogAIProviderIds = ["claude", "codex", "codebuddy", "opencode", "qoderclicn"]

private func prioritizeCatalogItems(_ items: [AIProviderCatalogItem]) -> [AIProviderCatalogItem] {
    let priority = Dictionary(
        uniqueKeysWithValues: prioritizedCatalogAIProviderIds.enumerated().map { ($0.element, $0.offset) }
    )
    return items.enumerated().sorted { left, right in
        let leftPriority = priority[left.element.aiProviderId]
        let rightPriority = priority[right.element.aiProviderId]
        if leftPriority != nil || rightPriority != nil {
            return (leftPriority ?? prioritizedCatalogAIProviderIds.count)
                < (rightPriority ?? prioritizedCatalogAIProviderIds.count)
        }
        return left.offset < right.offset
    }.map { $0.element }
}

/// 一次安装 / 升级 / 卸载的完整结果。刷新目录后仍然保留，方便继续查看步骤输出。
private struct AIProviderCatalogActionResult: Identifiable {
    let id = UUID()
    let aiProviderId: String
    let displayName: String
    let action: AIProviderCatalogAction
    let result: AIProviderInstallResult

    private var commandsSucceeded: Bool { result.stepsSucceeded && (result.installError ?? "").isEmpty }

    var ok: Bool {
        switch action {
        case .uninstall:
            return !result.installed && commandsSucceeded
        case .install, .upgrade:
            return result.installed && commandsSucceeded && (result.validation?.ok ?? false)
        }
    }

    var summary: String {
        switch action {
        case .uninstall:
            return ok ? "卸载成功".localizedForApp : "卸载失败".localizedForApp
        case .install:
            if ok { return "安装成功".localizedForApp }
            if result.validation?.authenticationRequired == true { return "安装完成，需要登录".localizedForApp }
            return result.installed && commandsSucceeded ? "安装完成，但校验失败".localizedForApp : "安装失败".localizedForApp
        case .upgrade:
            if ok { return "升级成功".localizedForApp }
            if result.validation?.authenticationRequired == true { return "升级完成，需要登录".localizedForApp }
            if result.installed && commandsSucceeded { return "升级完成，但校验失败".localizedForApp }
            return "升级失败".localizedForApp
        }
    }
}

private struct AIProviderCatalogCheckFeedback {
    enum Status {
        case checking
        case success
        case warning
        case failure
    }

    let status: Status
    let message: String

    var title: String {
        switch status {
        case .checking: "正在检查"
        case .success: "检查通过"
        case .warning: "检查有告警"
        case .failure: "检查失败"
        }
    }
}

/// 需要二次确认的目录操作。确认弹窗只携带意图，真正的执行留在页面里。
private enum AIProviderCatalogIntent: Hashable {
    case upgrade(aiProviderId: String)
    case upgradeAll(aiProviderIds: [String])
    case uninstall(aiProviderId: String)
    case delete(aiProviderId: String, force: Bool)
}

private struct AIProviderCatalogConfirmation: Identifiable, Hashable {
    let intent: AIProviderCatalogIntent
    let title: String
    let message: String
    let confirmTitle: String
    let cancelTitle: String
    let destructive: Bool

    var id: AIProviderCatalogIntent { intent }
}

/// 自定义 AI 提供商表单。`aiProviderId` 为空表示新建；`restore` 表示恢复一条已删除记录。
struct CustomAIProviderFormState: Identifiable {
    let id = UUID()
    var aiProviderId: String?
    var restore: Bool = false
    var displayName: String = ""
    var iconURL: String = ""
    var bin: String = ""
    var acpProgram: String = ""
    var argsText: String = ""
    var supportsHeadlessPrint: Bool = false
    var environmentText: String = ""

    var canEditEnvironment: Bool { aiProviderId == nil || restore }

    var title: String {
        guard aiProviderId != nil else { return "新增自定义 AI 提供商" }
        return restore ? "恢复自定义 AI 提供商" : "编辑自定义 AI 提供商"
    }
}

private enum AIProviderCatalogPresentation: Identifiable {
    case actions(AIProviderCatalogItem)
    case editor(CustomAIProviderFormState)
    case confirmation(AIProviderCatalogConfirmation)
    case result(AIProviderCatalogActionResult)
    case deleteOutcome(AIProviderDeleteResult, String)
    case error(PresentedError)

    var id: String {
        switch self {
        case .actions(let item): "actions-\(item.aiProviderId)"
        case .editor(let form): "editor-\(form.id)"
        case .confirmation(let confirmation): "confirmation-\(confirmation.intent)"
        case .result(let result): "result-\(result.id)"
        case .deleteOutcome(_, let aiProviderId): "delete-outcome-\(aiProviderId)"
        case .error(let error): "error-\(error.id)"
        }
    }
}

private enum AIProviderCatalogFilter: String, CaseIterable {
    case all = "全部"
    case installed = "已安装"
    case updates = "可更新"
    case custom = "自定义"
}

// MARK: - AI 提供商目录

@MainActor
struct AIProviderCatalogSettingsView: View {
    @EnvironmentObject private var model: AppModel

    @State private var items: [AIProviderCatalogItem] = []
    @State private var filter: AIProviderCatalogFilter = .all
    @State private var search = ""
    @State private var showMoreProviders: Bool?
    @State private var catalogRequest = 0
    @State private var versionRequest = 0
    @State private var hasLoadedCatalog = false
    @State private var versions: [String: AIProviderVersionInfo] = [:]
    @State private var versionsCheckedAt: Int64?
    @State private var isLoading = true
    @State private var loadError = ""
    @State private var isCheckingVersions = false
    @State private var versionError = ""
    @State private var busy: AIProviderCatalogBusy?
    @State private var batchProgress: AIProviderCatalogBatchProgress?
    @State private var results: [String: AIProviderCatalogActionResult] = [:]
    @State private var actionFailures: [String: AIProviderCatalogActionFailure] = [:]
    @State private var checkFeedback: [String: AIProviderCatalogCheckFeedback] = [:]
    @State private var revisions: [String: [AIProviderRuntimeRevision]] = [:]
    @State private var expandedAIProviderId: String?
    @State private var expandedRevisions: Set<String> = []
    @State private var statusMessage: String?
    @State private var batchMessage: AIProviderSettingsMessage?
    @State private var pendingAIProviderId: String?
    @State private var presentation: AIProviderCatalogPresentation?
    @State private var presentationIsActive = false
    @State private var pendingPresentation: AIProviderCatalogPresentation?

    private var canManage: Bool { model.can("ai-provider.manage") }

    var body: some View {
        Group {
            if isLoading && !hasLoadedCatalog {
                AIProviderSettingsLoadingView(title: "正在加载 AI 提供商目录…")
            } else if !loadError.isEmpty && !hasLoadedCatalog {
                AIProviderSettingsLoadFailure(detail: loadError) { Task { await refreshDirectory(showLoading: true) } }
            } else {
                list
            }
        }
        .background(SophiaTheme.canvas)
        .task { await initialLoad() }
        .sheet(item: $presentation, onDismiss: { presentationDidDismiss() }) { presentation in
            presentationSheet(presentation)
        }
    }

    private func actionsSheet(_ item: AIProviderCatalogItem) -> some View {
        AIProviderCatalogActionsSheet(
            item: item,
            version: versions[item.aiProviderId],
            canManage: canManage,
            installLocked: busy != nil || batchProgress != nil,
            checkingVersions: isCheckingVersions,
            pending: pendingAIProviderId != nil,
            result: results[item.aiProviderId].map { AIProviderCatalogResultBadge(summary: $0.summary, ok: $0.ok) },
            onInstall: {
                presentation = nil
                install(item)
            },
            onUpgrade: { requestUpgrade(item) },
            onUninstall: { requestUninstall(item) },
            onRevalidate: {
                presentation = nil
                revalidate(item)
            },
            onEdit: { queue(.editor(editorForm(item))) },
            onDelete: { force in
                presentation = nil
                requestDelete(item, force: force)
            },
            onRestore: { queue(.editor(editorForm(item, restore: true))) },
            onInspectResult: {
                guard let result = results[item.aiProviderId] else { return }
                queue(.result(result))
            }
        )
        .presentationDetents([.medium, .large])
        .sophiaSheetStyle()
    }

    @ViewBuilder
    private func presentationSheet(_ presentation: AIProviderCatalogPresentation) -> some View {
        switch presentation {
        case .actions(let item):
            actionsSheet(item)
        case .editor(let form):
            CustomAIProviderEditorSheet(form: form) { submitted in
                try await submitCustomAIProvider(submitted)
            }
            .presentationDetents([.large])
            .sophiaSheetStyle()
        case .confirmation(let confirmation):
            AIProviderCatalogConfirmationSheet(confirmation: confirmation) { intent in
                perform(intent)
            }
            .presentationDetents([.medium, .large])
            .sophiaSheetStyle()
        case .result(let result):
            AIProviderInstallResultSheet(
                title: result.displayName,
                summary: result.summary,
                ok: result.ok,
                action: result.action,
                result: result.result
            )
            .presentationDetents([.large])
            .sophiaSheetStyle()
        case .deleteOutcome(let outcome, _):
            AIProviderDeleteOutcomeSheet(outcome: outcome)
                .presentationDetents([.medium, .large])
                .sophiaSheetStyle()
        case .error(let error):
            AIProviderSettingsErrorSheet(error: error)
                .presentationDetents([.medium, .large])
                .sophiaSheetStyle()
        }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                toolbar
                if !loadError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: loadError)
                }
                if !versionError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: versionError)
                }
                if let statusMessage {
                    AIProviderSettingsMessageView(kind: .success, text: statusMessage)
                }
                if let batchMessage {
                    AIProviderSettingsMessageView(batchMessage)
                }
                if let batchProgress {
                    AIProviderSettingsMessageView(
                        kind: .update,
                        text: AppLanguage.localizedFormat(
                            "正在更新 %@（%d/%d）",
                            batchProgress.currentName,
                            min(batchProgress.completed + 1, batchProgress.total),
                            batchProgress.total
                        )
                    )
                    .accessibilityIdentifier("ai-provider-catalog-upgrade-all-progress")
                }
                ForEach(actionFailures.keys.sorted(), id: \.self) { aiProviderId in
                    if let failure = actionFailures[aiProviderId] {
                        AIProviderSettingsMessageView(
                            kind: .failure,
                            text: "\(failure.displayName)\n\(failure.detail)"
                        )
                    }
                }
                ForEach(sortedResults) { result in
                    resultBanner(result)
                }
                if items.isEmpty {
                    AIProviderSettingsCard {
                        aiProviderSettingsHint("AI 提供商目录为空。安装内置 AI 提供商或新增一个自定义 AI 提供商后会出现在这里。")
                    }
                } else if isFiltering && visibleItems.isEmpty {
                    AIProviderSettingsCard {
                        aiProviderSettingsHint("没有匹配的 AI 提供商。")
                        Button("清除筛选") {
                            search = ""
                            filter = .all
                            sophiaDismissKeyboard()
                        }
                            .buttonStyle(.plain)
                            .font(.sophia(.control, weight: .semibold))
                            .foregroundStyle(SophiaTheme.accent)
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("ai-provider-catalog-clear-filters")
                    }
                }
                ForEach(visibleItems) { item in
                    card(item)
                }
                if !isFiltering && !otherItems.isEmpty {
                    moreProvidersButton
                    ForEach(otherItems.filter { moreProvidersExpanded || busy?.aiProviderId == $0.aiProviderId }) { item in
                        card(item)
                    }
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .refreshable {
            guard busy == nil, pendingAIProviderId == nil, batchProgress == nil, !isCheckingVersions else { return }
            await refreshDirectory(force: true)
        }
        .onChange(of: batchProgress) { _, progress in
            guard UIAccessibility.isVoiceOverRunning, let progress else { return }
            UIAccessibility.post(notification: .announcement, argument: batchProgressText(progress))
        }
        .onChange(of: batchMessage) { _, message in
            guard UIAccessibility.isVoiceOverRunning, let message else { return }
            UIAccessibility.post(notification: .announcement, argument: message.text)
        }
    }

    private var installedItems: [AIProviderCatalogItem] { items.filter(isInInstalledDirectory) }
    private var otherItems: [AIProviderCatalogItem] { items.filter { !isInInstalledDirectory($0) } }
    private var searchQuery: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var isFiltering: Bool { filter != .all || !searchQuery.isEmpty }
    private var moreProvidersExpanded: Bool { showMoreProviders ?? installedItems.isEmpty }

    private func isInInstalledDirectory(_ item: AIProviderCatalogItem) -> Bool {
        item.installed && item.lifecycle == "active" && !item.deprecated
    }

    private var visibleItems: [AIProviderCatalogItem] {
        guard isFiltering else { return installedItems }
        let query = searchQuery
        return (installedItems + otherItems).filter { item in
            if !query.isEmpty {
                let terms = [item.displayName, item.aiProviderId, item.definition.bin, item.definition.acpProgram]
                guard terms.contains(where: { $0.localizedCaseInsensitiveContains(query) }) else { return false }
            }
            switch filter {
            case .all: return true
            case .installed: return isInInstalledDirectory(item)
            case .updates: return versions[item.aiProviderId]?.updateAvailable == true
            case .custom: return item.isCustom
            }
        }
    }

    private var moreProvidersButton: some View {
        AIProviderSettingsCard {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    if moreProvidersExpanded && otherItems.contains(where: { $0.aiProviderId == expandedAIProviderId }) {
                        expandedAIProviderId = nil
                    }
                    showMoreProviders = !moreProvidersExpanded
                }
            } label: {
                HStack {
                    Text("更多提供商")
                    Spacer()
                    Image(systemName: moreProvidersExpanded ? "chevron.up" : "chevron.down")
                        .accessibilityHidden(true)
                }
                .font(.sophia(.control, weight: .semibold))
                .foregroundStyle(SophiaTheme.accent)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue((moreProvidersExpanded ? "已展开" : "已折叠").localizedForApp)
            .accessibilityIdentifier("ai-provider-catalog-more-providers")
        }
    }

    private var sortedResults: [AIProviderCatalogActionResult] {
        results.keys.sorted().compactMap { results[$0] }
    }

    private var updatableCount: Int {
        upgradeCandidates.count
    }

    private var upgradeCandidates: [AIProviderCatalogItem] {
        items.filter { item in
            guard item.isBuiltin, isInInstalledDirectory(item),
                  let version = versions[item.aiProviderId] else { return false }
            return version.updateAvailable && version.upgradeSupported
        }
    }

    private func batchProgressText(_ progress: AIProviderCatalogBatchProgress) -> String {
        AppLanguage.localizedFormat(
            "正在更新 %@（%d/%d）",
            progress.currentName,
            min(progress.completed + 1, progress.total),
            progress.total
        )
    }

    // MARK: 工具条

    private var toolbar: some View {
        AIProviderSettingsCard {
            HStack(spacing: 10) {
                Text(AppLanguage.localizedFormat("已安装 %d 个 AI 提供商", installedItems.count))
                    .font(.sophia(.detail, weight: .semibold))
                    .foregroundStyle(SophiaTheme.secondaryText)
                if updatableCount > 0 {
                    Text(AppLanguage.localizedFormat("%d 个可更新", updatableCount))
                        .font(.sophia(.detail, weight: .semibold))
                        .foregroundStyle(SophiaTheme.upgradeAction)
                }
                Spacer(minLength: 0)
            }
            if let versionsCheckedAt {
                aiProviderSettingsHint(AppLanguage.localizedFormat(
                    "版本检查时间：%@",
                    aiProviderSettingsTimestamp(versionsCheckedAt)
                ))
            }
            toolbarButtons
            aiProviderSettingsDivider()
            searchField
            Menu {
                Picker("筛选 AI 提供商", selection: $filter) {
                    ForEach(AIProviderCatalogFilter.allCases, id: \.self) { option in
                        Text(option.rawValue.localizedForApp).tag(option)
                    }
                }
            } label: {
                Label(filter.rawValue.localizedForApp, systemImage: "line.3.horizontal.decrease.circle")
                    .font(.sophia(.control, weight: .semibold))
                    .foregroundStyle(SophiaTheme.accent)
                    .frame(minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("筛选 AI 提供商".localizedForApp)
            .accessibilityValue(filter.rawValue.localizedForApp)
            .accessibilityIdentifier("ai-provider-catalog-filter")
        }
    }

    private var toolbarButtons: some View {
        let upgradeAllDisabled = upgradeCandidates.isEmpty || isCheckingVersions || busy != nil
            || pendingAIProviderId != nil || batchProgress != nil
        return VStack(spacing: 10) {
            HStack(spacing: 10) {
                Button {
                    Task { await refreshDirectory(force: true) }
                } label: {
                    HStack(spacing: 6) {
                        if isCheckingVersions {
                            ProgressView().controlSize(.small).tint(SophiaTheme.primaryText)
                        }
                        Text((isCheckingVersions ? "正在检查更新…" : "检查更新").localizedForApp)
                    }
                    .font(.sophia(.control, weight: .semibold))
                    .foregroundStyle(SophiaTheme.primaryText)
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                    .background(SophiaTheme.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(isCheckingVersions || busy != nil || batchProgress != nil || pendingAIProviderId != nil)
                .opacity(isCheckingVersions || busy != nil || batchProgress != nil || pendingAIProviderId != nil ? 0.5 : 1)
                .accessibilityIdentifier("ai-provider-catalog-check-versions")

                if canManage {
                    Button { requestUpgradeAll() } label: {
                        HStack(spacing: 6) {
                            if batchProgress != nil {
                                ProgressView().controlSize(.small).tint(
                                    upgradeAllDisabled
                                        ? SophiaTheme.onAIProviderActionDisabled
                                        : SophiaTheme.onUpgradeAction
                                )
                            }
                            Text((batchProgress == nil ? "更新全部" : "正在更新…").localizedForApp)
                        }
                        .font(.sophia(.control, weight: .semibold))
                        .foregroundStyle(
                            upgradeAllDisabled
                                ? SophiaTheme.onAIProviderActionDisabled
                                : SophiaTheme.onUpgradeAction
                        )
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(
                            upgradeAllDisabled
                                ? SophiaTheme.aiProviderActionDisabled
                                : SophiaTheme.upgradeAction,
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(upgradeAllDisabled)
                    .accessibilityIdentifier("ai-provider-catalog-upgrade-all")
                }
            }

            if canManage {
                Button {
                    present(.editor(CustomAIProviderFormState()))
                } label: {
                    Text("新增自定义 AI 提供商")
                        .font(.sophia(.control, weight: .semibold))
                        .foregroundStyle(SophiaTheme.accentDeep)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(SophiaTheme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(SophiaTheme.accent.opacity(0.34))
                        )
                }
                .buttonStyle(.plain)
                .disabled(busy != nil || pendingAIProviderId != nil || batchProgress != nil)
                .opacity(busy != nil || pendingAIProviderId != nil || batchProgress != nil ? 0.5 : 1)
                .accessibilityIdentifier("ai-provider-catalog-add-custom")
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(SophiaTheme.secondaryText)
                .accessibilityHidden(true)
            TextField("搜索 AI 提供商", text: $search)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .accessibilityIdentifier("ai-provider-catalog-search")
            if !search.isEmpty {
                Button {
                    search = ""
                    sophiaDismissKeyboard()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(SophiaTheme.secondaryText)
                        .frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("清除筛选")
                .accessibilityIdentifier("ai-provider-catalog-clear-search")
            }
        }
        .font(.sophia(.control))
        .padding(.leading, 14)
        .frame(height: 44)
        .background(SophiaTheme.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    // MARK: 卡片

    private func card(_ item: AIProviderCatalogItem) -> some View {
        let upgradeDisabled = isCheckingVersions || busy != nil || pendingAIProviderId != nil || batchProgress != nil
        let expanded = expandedAIProviderId == item.aiProviderId
        return AIProviderSettingsCard {
            cardHeader(item, expanded: expanded)
            cardPersistentDiagnostics(item)
            if expanded {
                aiProviderSettingsDivider()
                if item.aiProviderId == "codex", canManage {
                    NavigationLink {
                        AIProviderSettingsDestination(title: "Codex 账号") { CodexAccountsSettingsView() }
                    } label: {
                        Label("Codex 账号", systemImage: "person.crop.circle.badge.checkmark")
                            .font(.sophia(.control, weight: .semibold))
                            .foregroundStyle(SophiaTheme.accent)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(busy != nil || pendingAIProviderId != nil || batchProgress != nil)
                    .accessibilityIdentifier("ai-provider-catalog-codex-accounts")
                }
                cardIdentity(item)
                cardExpandedDiagnostics(item)
                if canUpgrade(item) {
                    Button { requestUpgrade(item) } label: {
                        Label("升级", systemImage: "arrow.up.circle.fill")
                            .font(.sophia(.control, weight: .semibold))
                            .foregroundStyle(
                                upgradeDisabled
                                    ? SophiaTheme.onAIProviderActionDisabled
                                    : SophiaTheme.onUpgradeAction
                            )
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(
                                upgradeDisabled
                                    ? SophiaTheme.aiProviderActionDisabled
                                    : SophiaTheme.upgradeAction,
                                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(upgradeDisabled)
                    .accessibilityIdentifier("ai-provider-catalog-upgrade-\(item.aiProviderId)")
                }
                revisionSection(item)
            }
        }
    }

    private func canUpgrade(_ item: AIProviderCatalogItem) -> Bool {
        guard canManage, item.isBuiltin, isInInstalledDirectory(item),
              let version = versions[item.aiProviderId] else { return false }
        return version.updateAvailable && version.upgradeSupported
    }

    @ViewBuilder
    private func cardHeader(_ item: AIProviderCatalogItem, expanded: Bool) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text(item.displayName.isEmpty ? item.aiProviderId : item.displayName)
                    .font(.sophia(.regular, weight: .semibold))
                    .foregroundStyle(SophiaTheme.primaryText)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(cardIdentitySummary(item))
                    .font(.sophia(.compact, design: .monospaced))
                    .foregroundStyle(SophiaTheme.secondaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            Button { present(.actions(item)) } label: {
                Image(systemName: "ellipsis.circle")
                    .font(.sophia(.large))
                    .foregroundStyle(SophiaTheme.secondaryText)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
            .disabled(busy != nil || pendingAIProviderId != nil || batchProgress != nil)
            .opacity(busy != nil || pendingAIProviderId != nil || batchProgress != nil ? 0.45 : 1)
            .accessibilityLabel(AppLanguage.localizedFormat("%@ 的 AI 提供商操作", item.displayName))
            .accessibilityIdentifier("ai-provider-catalog-more-\(item.aiProviderId)")

            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    expandedAIProviderId = expanded ? nil : item.aiProviderId
                }
            } label: {
                VStack(spacing: 2) {
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.sophia(.detail, weight: .bold))
                    Text((expanded ? "收起" : "展开").localizedForApp)
                        .font(.sophia(.compact, weight: .semibold))
                }
                .foregroundStyle(SophiaTheme.accent)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
            .accessibilityLabel(AppLanguage.localizedFormat(
                expanded ? "收起 %@ 详情" : "展开 %@ 详情",
                item.displayName.isEmpty ? item.aiProviderId : item.displayName
            ))
            .accessibilityValue((expanded ? "已展开" : "已折叠").localizedForApp)
            .accessibilityIdentifier("ai-provider-catalog-toggle-\(item.aiProviderId)")
        }
        cardStatusSummary(item)
        if item.refreshing {
            HStack(spacing: 6) {
                ProgressView().controlSize(.small).tint(SophiaTheme.secondaryText)
                Text("正在后台刷新校验结果")
                    .font(.sophia(.detail))
                    .foregroundStyle(SophiaTheme.secondaryText)
            }
        }
    }

    private func cardIdentitySummary(_ item: AIProviderCatalogItem) -> String {
        let components = versions[item.aiProviderId]?.components ?? []
        let version = components.first { $0.name == item.definition.bin && $0.currentVersion != nil }?.currentVersion
            ?? components.compactMap(\.currentVersion).first
        var parts = [version ?? item.aiProviderId]
        if item.isBuiltin, let method = item.installMethodLabel {
            parts.append(method)
        }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func cardStatusSummary(_ item: AIProviderCatalogItem) -> some View {
        WrappingHStack(spacing: 6) {
            badge(item.sourceLabel, tint: item.isCustom ? SophiaTheme.accentDeep : SophiaTheme.secondaryText)
            badge(
                item.installed ? "已安装" : "未安装",
                tint: item.installed ? SophiaTheme.success : SophiaTheme.secondaryText
            )
            if item.availability != "not_installed", !item.availabilityLabel.isEmpty {
                badge(item.availabilityLabel, tint: availabilityTint(item))
            }
            if item.installed, let version = versions[item.aiProviderId] {
                if version.updateAvailable {
                    badge(
                        version.upgradeSupported ? "可更新" : "手动更新",
                        tint: SophiaTheme.upgradeAction
                    )
                } else if version.allComponentsCompared {
                    badge("已是最新", tint: SophiaTheme.success)
                }
            } else if item.installed && isCheckingVersions {
                badge("正在检查版本", tint: SophiaTheme.secondaryText)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("ai-provider-catalog-summary-\(item.aiProviderId)")
    }

    @ViewBuilder
    private func cardIdentity(_ item: AIProviderCatalogItem) -> some View {
        AIProviderSettingsMonoRow(label: "AI Provider ID", value: item.aiProviderId)
        if !item.definition.commandLine.isEmpty {
            AIProviderSettingsMonoRow(label: "启动命令", value: item.definition.commandLine)
        }
        if !item.definition.bin.isEmpty {
            AIProviderSettingsMonoRow(label: "可执行文件", value: item.definition.bin)
        }
        if let revision = item.currentRevision, !revision.isEmpty {
            AIProviderSettingsMonoRow(label: "当前修订", value: revision)
        }
        if !item.installCommands.isEmpty {
            AIProviderSettingsMonoRow(label: "安装命令", value: item.installCommands.joined(separator: "\n"))
        }
        if !item.uninstallCommands.isEmpty {
            AIProviderSettingsMonoRow(label: "卸载命令", value: item.uninstallCommands.joined(separator: "\n"))
        }
        if item.supportsHeadlessPrint {
            aiProviderSettingsHint("支持单次文本生成，可用于标题生成和群聊回复。")
        }
    }

    @ViewBuilder
    private func cardPersistentDiagnostics(_ item: AIProviderCatalogItem) -> some View {
        let componentErrors = (versions[item.aiProviderId]?.components ?? []).compactMap { component -> String? in
            guard let error = component.error, !error.isEmpty else { return nil }
            return "\(component.name)\n\(error)"
        }
        let errors = [item.availabilityError, item.deleteError].compactMap { $0 }.filter { !$0.isEmpty } + componentErrors
        if !errors.isEmpty {
            Button {
                present(.error(PresentedError(title: item.displayName, detail: errors.joined(separator: "\n\n"))))
            } label: {
                Label("查看错误详情", systemImage: "exclamationmark.triangle")
                    .font(.sophia(.detail))
                    .foregroundStyle(SophiaTheme.failed)
                    .frame(minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("ai-provider-catalog-diagnostics-\(item.aiProviderId)")
        }
        if let feedback = checkFeedback[item.aiProviderId] {
            checkFeedbackView(feedback)
        }
        if let busy, busy.aiProviderId == item.aiProviderId {
            busyIndicator(busy)
        }
    }

    @ViewBuilder
    private func cardExpandedDiagnostics(_ item: AIProviderCatalogItem) -> some View {
        if item.isBuiltin, !item.deprecated, !item.installed, !item.autoInstallable {
            aiProviderSettingsHint(item.installInstructions
                ?? "请在 Sophia 服务端安装 CLI 和 ACP 适配器，再点击「检查更新」重新检测。")
        }
        if item.installed, let status = item.lastValidationStatus, let at = item.lastValidationAt, at > 0 {
            aiProviderSettingsHint(AppLanguage.localizedFormat(
                "最近校验：%@ · %@",
                validationStatusLabel(status),
                aiProviderSettingsTimestamp(at)
            ))
        }
        if item.installed, let version = versions[item.aiProviderId] {
            versionPanel(version, showsComponentErrors: false)
            if let path = version.executablePath {
                AIProviderSettingsMonoRow(label: "服务端可执行文件", value: path)
            }
            if let instructions = version.upgradeInstructions {
                aiProviderSettingsHint(instructions)
                    .textSelection(.enabled)
            }
            if !version.upgradeCommands.isEmpty {
                AIProviderSettingsMonoRow(label: "升级命令", value: version.upgradeCommands.joined(separator: "\n"))
            }
        } else if item.installed && isCheckingVersions {
            HStack(spacing: 6) {
                ProgressView().controlSize(.small).tint(SophiaTheme.secondaryText)
                Text("正在检查版本…")
                    .font(.sophia(.detail))
                    .foregroundStyle(SophiaTheme.secondaryText)
            }
        }
    }

    private func busyIndicator(_ busy: AIProviderCatalogBusy) -> some View {
        let tint: Color = switch busy.action {
        case .install: SophiaTheme.installAction
        case .upgrade: SophiaTheme.upgradeAction
        case .uninstall: SophiaTheme.uninstallAction
        }
        return HStack(spacing: 8) {
            ProgressView().controlSize(.small).tint(tint)
            VStack(alignment: .leading, spacing: 2) {
                Text(LocalizedStringKey(busy.action.progressTitle))
                    .font(.sophia(.detail, weight: .semibold))
                    .foregroundStyle(tint)
                Text("请求会一直等到命令跑完，请不要退出页面。")
                    .font(.sophia(.detail))
                    .foregroundStyle(SophiaTheme.secondaryText)
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func badge(_ text: String, tint: Color) -> some View {
        Text(text.localizedForApp)
            .font(.sophia(.compact, weight: .semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(tint.opacity(0.12), in: Capsule())
    }

    private func availabilityTint(_ item: AIProviderCatalogItem) -> Color {
        switch item.availability {
        case "available": SophiaTheme.success
        case "unavailable", "deleted": SophiaTheme.failed
        case "not_installed": SophiaTheme.secondaryText
        case "deprecated": SophiaTheme.secondaryText
        case "pending_validation", "validating", "deleting", "needs_authentication": SophiaTheme.warning
        default: SophiaTheme.secondaryText
        }
    }

    private func validationStatusLabel(_ status: String) -> String {
        switch status {
        case "available": "可用".localizedForApp
        case "unavailable": "不可用".localizedForApp
        case "needs_authentication": "需要登录".localizedForApp
        default: status
        }
    }

    private func checkFeedbackView(_ feedback: AIProviderCatalogCheckFeedback) -> some View {
        let tint: Color = switch feedback.status {
        case .checking: SophiaTheme.secondaryText
        case .success: SophiaTheme.success
        case .warning: SophiaTheme.warning
        case .failure: SophiaTheme.failed
        }
        return HStack(alignment: .top, spacing: 8) {
            if feedback.status == .checking {
                ProgressView().controlSize(.small).tint(tint)
            } else {
                Image(systemName: feedback.status == .success
                    ? "checkmark.circle.fill"
                    : feedback.status == .warning ? "exclamationmark.circle.fill" : "xmark.circle.fill")
                    .font(.sophia(.control, weight: .semibold))
                    .foregroundStyle(tint)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(LocalizedStringKey(feedback.title))
                    .font(.sophia(.detail, weight: .semibold))
                    .foregroundStyle(tint)
                Text(feedback.message)
                    .font(.sophia(.detail, design: .monospaced))
                    .foregroundStyle(SophiaTheme.primaryText)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func versionPanel(_ version: AIProviderVersionInfo, showsComponentErrors: Bool = true) -> some View {
        let tint: Color = version.updateAvailable
            ? SophiaTheme.upgradeAction
            : version.allComponentsCompared ? SophiaTheme.success : SophiaTheme.secondaryText
        let title = version.updateAvailable
            ? "有新版本可用"
            : version.allComponentsCompared ? "已是最新版本" : "版本未能完整比较"
        return VStack(alignment: .leading, spacing: 8) {
            Text(LocalizedStringKey(title))
                .font(.sophia(.detail, weight: .semibold))
                .foregroundStyle(tint)
            ForEach(version.components) { component in
                versionComponentRow(component, showsError: showsComponentErrors)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func versionComponentRow(_ component: AIProviderVersionComponent, showsError: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(component.name)
                    .font(.sophia(.detail, design: .monospaced))
                    .foregroundStyle(SophiaTheme.primaryText)
                Text(component.kind)
                    .font(.sophia(.compact, weight: .semibold))
                    .foregroundStyle(SophiaTheme.secondaryText)
                Spacer(minLength: 0)
                Text(componentVersionText(component))
                    .font(.sophia(.detail, design: .monospaced))
                    .foregroundStyle(component.updateAvailable ? SophiaTheme.upgradeAction : SophiaTheme.secondaryText)
            }
            if showsError, let detail = component.error, !detail.isEmpty {
                Text(detail)
                    .font(.sophia(.compact, design: .monospaced))
                    .foregroundStyle(SophiaTheme.failed)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func componentVersionText(_ component: AIProviderVersionComponent) -> String {
        let current = component.currentVersion.flatMap { $0.isEmpty ? nil : $0 } ?? "未知".localizedForApp
        guard component.updateAvailable, let latest = component.latestVersion, !latest.isEmpty else {
            return current
        }
        return "\(current) → \(latest)"
    }

    @ViewBuilder
    private func revisionSection(_ item: AIProviderCatalogItem) -> some View {
        let expanded = expandedRevisions.contains(item.aiProviderId)
        Button {
            if expanded {
                expandedRevisions.remove(item.aiProviderId)
            } else {
                expandedRevisions.insert(item.aiProviderId)
                Task { await loadRevisions(item.aiProviderId) }
            }
        } label: {
            HStack(spacing: 6) {
                Text("修订历史")
                    .font(.sophia(.detail, weight: .semibold))
                    .foregroundStyle(SophiaTheme.accent)
                Image(systemName: expanded ? "chevron.up" : "chevron.down")
                    .font(.sophia(.compact, weight: .bold))
                    .foregroundStyle(SophiaTheme.accent)
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("ai-provider-catalog-revisions-\(item.aiProviderId)")

        if expanded {
            let list = revisions[item.aiProviderId] ?? []
            if list.isEmpty {
                aiProviderSettingsHint("暂无修订记录。")
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(list) { revision in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(revision.revision)
                                .font(.sophia(.compact, design: .monospaced))
                                .foregroundStyle(SophiaTheme.secondaryText)
                            Text(revision.definition.commandLine)
                                .font(.sophia(.detail, design: .monospaced))
                                .foregroundStyle(SophiaTheme.primaryText)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(SophiaTheme.elevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
        }
    }

    private func resultBanner(_ result: AIProviderCatalogActionResult) -> some View {
        let tint: Color = if result.ok {
            switch result.action {
            case .install: SophiaTheme.installAction
            case .upgrade: SophiaTheme.upgradeAction
            case .uninstall: SophiaTheme.uninstallAction
            }
        } else {
            SophiaTheme.failed
        }
        return HStack(alignment: .top, spacing: 10) {
            Image(systemName: result.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                .font(.sophia(.control, weight: .semibold))
                .foregroundStyle(tint)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text("\(result.displayName) · \(result.summary)")
                    .font(.sophia(.detail, weight: .semibold))
                    .foregroundStyle(tint)
                    .fixedSize(horizontal: false, vertical: true)
                Button("查看命令输出") { present(.result(result)) }
                    .font(.sophia(.detail, weight: .semibold))
                    .foregroundStyle(tint)
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("ai-provider-catalog-result-detail-\(result.aiProviderId)")
            }
            Spacer(minLength: 0)
            Button {
                results.removeValue(forKey: result.aiProviderId)
            } label: {
                Image(systemName: "xmark")
                    .font(.sophia(.detail, weight: .bold))
                    .foregroundStyle(SophiaTheme.secondaryText)
                    .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭结果提示")
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityIdentifier("ai-provider-catalog-result-\(result.aiProviderId)")
    }

    // MARK: 弹窗调度

    /// 操作弹窗必须先关掉，下一个弹窗才能弹出来，否则 SwiftUI 会吞掉后一个。
    private func queue(_ next: AIProviderCatalogPresentation) {
        guard presentationIsActive else {
            present(next)
            return
        }
        if pendingPresentation == nil { pendingPresentation = next }
        presentation = nil
    }

    private func present(_ next: AIProviderCatalogPresentation) {
        guard !presentationIsActive else {
            if pendingPresentation == nil { pendingPresentation = next }
            presentation = nil
            return
        }
        presentationIsActive = true
        presentation = next
    }

    private func presentationDidDismiss() {
        presentationIsActive = false
        guard let pending = pendingPresentation else { return }
        pendingPresentation = nil
        present(pending)
    }

    private func editorForm(_ item: AIProviderCatalogItem, restore: Bool = false) -> CustomAIProviderFormState {
        CustomAIProviderFormState(
            aiProviderId: item.aiProviderId,
            restore: restore,
            displayName: item.displayName,
            iconURL: item.iconUrl,
            bin: item.definition.bin,
            acpProgram: item.definition.acpProgram,
            argsText: item.definition.acpArgs.joined(separator: "\n"),
            supportsHeadlessPrint: item.supportsHeadlessPrint,
            environmentText: ""
        )
    }

    // MARK: 数据

    private func initialLoad() async {
        guard !hasLoadedCatalog else { return }
        await refreshDirectory(showLoading: true)
    }

    private func refreshDirectory(force: Bool = false, showLoading: Bool = false) async {
        async let catalog: Void = load(showLoading: showLoading)
        async let versionCheck: Void = loadVersions(force: force)
        _ = await (catalog, versionCheck)
    }

    private func load(showLoading: Bool = true) async {
        catalogRequest += 1
        let request = catalogRequest
        let generation = model.currentConnectionGeneration
        isLoading = showLoading
        loadError = ""
        defer {
            if request == catalogRequest { isLoading = false }
        }
        do {
            let catalog = try await model.managedAIProviderCatalogItems()
            guard request == catalogRequest, generation == model.currentConnectionGeneration, !Task.isCancelled else { return }
            items = prioritizeCatalogItems(catalog)
            hasLoadedCatalog = true
        } catch {
            guard request == catalogRequest, generation == model.currentConnectionGeneration, !Task.isCancelled else { return }
            loadError = aiProviderSettingsErrorDetail(error)
        }
    }

    private func loadVersions(force: Bool) async {
        versionRequest += 1
        let request = versionRequest
        let generation = model.currentConnectionGeneration
        isCheckingVersions = true
        versionError = ""
        defer {
            if request == versionRequest { isCheckingVersions = false }
        }
        do {
            let response = try await model.managedAIProviderVersions(force: force)
            guard request == versionRequest, generation == model.currentConnectionGeneration, !Task.isCancelled else { return }
            versions = Dictionary(
                (response.aiProviders ?? []).map { ($0.aiProviderId, $0) },
                uniquingKeysWith: { _, latest in latest }
            )
            versionsCheckedAt = response.checkedAt
        } catch {
            guard request == versionRequest, generation == model.currentConnectionGeneration, !Task.isCancelled else { return }
            versions = [:]
            versionsCheckedAt = nil
            versionError = aiProviderSettingsErrorDetail(error)
        }
    }

    private func loadRevisions(_ aiProviderId: String) async {
        guard revisions[aiProviderId] == nil else { return }
        do {
            let response = try await model.apiClient().aiProviderCatalogDetail(aiProviderID: aiProviderId)
            revisions[aiProviderId] = response.revisions ?? []
        } catch {
            presentError(error, summary: "读取修订历史失败")
        }
    }

    // MARK: 安装 / 升级 / 卸载

    private func perform(_ intent: AIProviderCatalogIntent) {
        switch intent {
        case .upgrade(let aiProviderId):
            guard !isCheckingVersions,
                  let item = items.first(where: { $0.aiProviderId == aiProviderId }), canUpgrade(item) else { return }
            runInstallAction(item, action: .upgrade) { client in
                try await model.upgradeManagedAIProvider(aiProviderID: item.aiProviderId, client: client)
            }
        case .upgradeAll(let aiProviderIds):
            runUpgradeAll(aiProviderIds: aiProviderIds)
        case .uninstall(let aiProviderId):
            guard let item = items.first(where: { $0.aiProviderId == aiProviderId }) else { return }
            runInstallAction(item, action: .uninstall) { client in
                try await client.uninstallAIProvider(aiProviderID: item.aiProviderId)
            }
        case .delete(let aiProviderId, let force):
            guard let item = items.first(where: { $0.aiProviderId == aiProviderId }) else { return }
            performDelete(item, force: force)
        }
    }

    private func install(_ item: AIProviderCatalogItem) {
        runInstallAction(item, action: .install) { client in
            try await client.installAIProvider(aiProviderID: item.aiProviderId)
        }
    }

    private func requestUpgrade(_ item: AIProviderCatalogItem) {
        guard !isCheckingVersions, canUpgrade(item), let version = versions[item.aiProviderId] else { return }
        let components = version.components
            .filter(\.updateAvailable)
            .map { "\($0.name)：\(componentVersionText($0))" }
        let changes = (components + version.upgradeCommands).joined(separator: "\n")
        queue(.confirmation(AIProviderCatalogConfirmation(
            intent: .upgrade(aiProviderId: item.aiProviderId),
            title: "升级这个 AI 提供商？",
            message: changes.isEmpty
                ? AppLanguage.localizedFormat("将按目录预置流程升级“%@”。", item.displayName)
                : AppLanguage.localizedFormat("将在 Sophia 服务端升级“%@”。\n\n%@", item.displayName, changes),
            confirmTitle: "确认升级",
            cancelTitle: "关闭",
            destructive: false
        )))
    }

    private func requestUpgradeAll() {
        let candidates = upgradeCandidates
        guard !isCheckingVersions, !candidates.isEmpty else { return }
        let names = candidates
            .map { "• \($0.displayName.isEmpty ? $0.aiProviderId : $0.displayName)" }
            .joined(separator: "\n")
        queue(.confirmation(AIProviderCatalogConfirmation(
            intent: .upgradeAll(aiProviderIds: candidates.map(\.aiProviderId)),
            title: "更新全部 AI 提供商？",
            message: AppLanguage.localizedFormat(
                "将按顺序更新以下 %d 个 AI 提供商；单个 AI 提供商失败时会保留完整结果并继续更新其余项目：\n\n%@",
                candidates.count,
                names
            ),
            confirmTitle: "确认全部更新",
            cancelTitle: "关闭",
            destructive: false
        )))
    }

    private func requestUninstall(_ item: AIProviderCatalogItem) {
        queue(.confirmation(AIProviderCatalogConfirmation(
            intent: .uninstall(aiProviderId: item.aiProviderId),
            title: "卸载这个 AI 提供商？",
            message: AppLanguage.localizedFormat(
                "将按目录预置流程卸载“%@”：\n%@\n\n只移除程序文件；AI 提供商的凭据、配置、会话、Job 和工作流记录会保留，但在重新安装前无法再运行。",
                item.displayName,
                item.uninstallCommands.joined(separator: "\n")
            ),
            confirmTitle: "确认卸载",
            cancelTitle: "保留安装",
            destructive: true
        )))
    }

    private func runInstallAction(
        _ item: AIProviderCatalogItem,
        action: AIProviderCatalogAction,
        request: @escaping @Sendable (APIClient) async throws -> AIProviderInstallResponse
    ) {
        guard busy == nil, pendingAIProviderId == nil, batchProgress == nil else { return }
        busy = AIProviderCatalogBusy(aiProviderId: item.aiProviderId, action: action)
        statusMessage = nil
        batchMessage = nil
        actionFailures.removeValue(forKey: item.aiProviderId)
        results.removeValue(forKey: item.aiProviderId)
        let displayName = item.displayName.isEmpty ? item.aiProviderId : item.displayName
        let aiProviderId = item.aiProviderId
        let generation = model.currentConnectionGeneration
        Task { @MainActor in
            defer { busy = nil }
            do {
                let client = try model.apiClient()
                let response = try await request(client)
                guard generation == model.currentConnectionGeneration else { return }
                guard let result = response.result else {
                    throw APIError(
                        summary: AppLanguage.localizedFormat("%@ AI 提供商失败", action.name),
                        detail: AppLanguage.localizedFormat(
                            "服务端返回 code=%d，但没有带回执行结果。",
                            response.code
                        )
                    )
                }
                results[aiProviderId] = AIProviderCatalogActionResult(
                    aiProviderId: aiProviderId,
                    displayName: displayName,
                    action: action,
                    result: result
                )
            } catch {
                guard generation == model.currentConnectionGeneration else { return }
                presentError(error, summary: AppLanguage.localizedFormat("%@ AI 提供商失败", action.name))
            }
            await refreshDirectory(force: true)
            guard generation == model.currentConnectionGeneration else { return }
            await model.refreshAIProviderCatalog()
        }
    }

    private func runUpgradeAll(aiProviderIds: [String]) {
        guard !isCheckingVersions, busy == nil, pendingAIProviderId == nil, batchProgress == nil else { return }
        let candidates = aiProviderIds.compactMap { aiProviderId in
            upgradeCandidates.first { $0.aiProviderId == aiProviderId }
        }
        guard !candidates.isEmpty else { return }

        let firstName = candidates[0].displayName.isEmpty ? candidates[0].aiProviderId : candidates[0].displayName
        batchProgress = AIProviderCatalogBatchProgress(completed: 0, total: candidates.count, currentName: firstName)
        busy = AIProviderCatalogBusy(aiProviderId: candidates[0].aiProviderId, action: .upgrade)
        statusMessage = nil
        batchMessage = nil
        actionFailures.removeAll()
        let generation = model.currentConnectionGeneration
        Task { @MainActor in
            defer {
                busy = nil
                batchProgress = nil
            }
            var succeeded = 0
            var failed = 0
            var stoppedByConflict = false

            do {
                let client = try model.apiClient()
                for (index, item) in candidates.enumerated() {
                    guard generation == model.currentConnectionGeneration else { return }
                    let displayName = item.displayName.isEmpty ? item.aiProviderId : item.displayName
                    batchProgress = AIProviderCatalogBatchProgress(
                        completed: index,
                        total: candidates.count,
                        currentName: displayName
                    )
                    busy = AIProviderCatalogBusy(aiProviderId: item.aiProviderId, action: .upgrade)
                    actionFailures.removeValue(forKey: item.aiProviderId)
                    results.removeValue(forKey: item.aiProviderId)

                    do {
                        let response = try await model.upgradeManagedAIProvider(aiProviderID: item.aiProviderId, client: client)
                        guard generation == model.currentConnectionGeneration else { return }
                        guard let result = response.result else {
                            throw APIError(
                                summary: "升级 AI 提供商失败",
                                detail: AppLanguage.localizedFormat(
                                    "服务端返回 code=%d，但没有带回执行结果。",
                                    response.code
                                )
                            )
                        }
                        let actionResult = AIProviderCatalogActionResult(
                            aiProviderId: item.aiProviderId,
                            displayName: displayName,
                            action: .upgrade,
                            result: result
                        )
                        results[item.aiProviderId] = actionResult
                        if actionResult.ok { succeeded += 1 } else { failed += 1 }
                    } catch {
                        guard generation == model.currentConnectionGeneration else { return }
                        failed += 1
                        actionFailures[item.aiProviderId] = AIProviderCatalogActionFailure(
                            aiProviderId: item.aiProviderId,
                            displayName: displayName,
                            detail: aiProviderSettingsErrorDetail(error)
                        )
                        if let apiError = error as? APIError, apiError.httpStatusCode == 409 {
                            stoppedByConflict = true
                            break
                        }
                    }
                }
            } catch {
                failed = candidates.count
                actionFailures["batch"] = AIProviderCatalogActionFailure(
                    aiProviderId: "batch",
                    displayName: "批量更新".localizedForApp,
                    detail: aiProviderSettingsErrorDetail(error)
                )
            }

            let summary = stoppedByConflict
                ? "检测到另一个安装任务正在执行，已停止剩余更新。".localizedForApp
                : AppLanguage.localizedFormat("批量更新完成：%d 个成功，%d 个失败。", succeeded, failed)
            batchMessage = AIProviderSettingsMessage(
                kind: failed == 0 && !stoppedByConflict ? .update : .failure,
                text: summary
            )
            await refreshDirectory(force: true)
            guard generation == model.currentConnectionGeneration else { return }
            await model.refreshAIProviderCatalog()
        }
    }

    private func revalidate(_ item: AIProviderCatalogItem) {
        guard pendingAIProviderId == nil else { return }
        let aiProviderId = item.aiProviderId
        pendingAIProviderId = aiProviderId
        statusMessage = nil
        checkFeedback[aiProviderId] = AIProviderCatalogCheckFeedback(
            status: .checking,
            message: "正在重新拉起 ACP 会话验证可用性…".localizedForApp
        )
        let generation = model.currentConnectionGeneration
        Task { @MainActor in
            defer { pendingAIProviderId = nil }
            do {
                let response = try await model.apiClient().revalidateAIProvider(
                    aiProviderID: aiProviderId,
                    revision: item.currentRevision
                )
                guard generation == model.currentConnectionGeneration else { return }
                let warning = response.warning ?? ""
                if response.validation?.authenticationRequired == true {
                    checkFeedback[aiProviderId] = AIProviderCatalogCheckFeedback(
                        status: .warning,
                        message: [response.validation?.error ?? "需要登录".localizedForApp, warning]
                            .filter { !$0.isEmpty }.joined(separator: "\n")
                    )
                } else {
                    checkFeedback[aiProviderId] = AIProviderCatalogCheckFeedback(
                        status: warning.isEmpty ? .success : .warning,
                        message: warning.isEmpty
                            ? "AI 提供商可用，ACP 会话已成功建立。".localizedForApp
                            : warning
                    )
                }
                await model.refreshAIProviderCatalog()
            } catch {
                guard generation == model.currentConnectionGeneration else { return }
                checkFeedback[aiProviderId] = AIProviderCatalogCheckFeedback(
                    status: .failure,
                    message: aiProviderSettingsErrorDetail(error)
                )
            }
            await load(showLoading: false)
        }
    }

    // MARK: 自定义 AI 提供商

    private func submitCustomAIProvider(_ form: CustomAIProviderFormState) async throws {
        let environment = form.canEditEnvironment ? try parseEnvironment(form.environmentText) : nil
        let body = CustomAIProviderUpsertRequest(
            displayName: form.displayName.trimmingCharacters(in: .whitespacesAndNewlines),
            iconUrl: form.iconURL.trimmingCharacters(in: .whitespacesAndNewlines),
            supportsHeadlessPrint: form.supportsHeadlessPrint,
            definition: AIProviderRuntimeDefinition(
                bin: form.bin.trimmingCharacters(in: .whitespacesAndNewlines),
                acpProgram: form.acpProgram.trimmingCharacters(in: .whitespacesAndNewlines),
                acpArgs: form.argsText
                    .split(separator: "\n", omittingEmptySubsequences: false)
                    .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "\r")) }
                    .filter { !$0.isEmpty }
            ),
            environment: environment
        )
        let client = try model.apiClient()
        let response: CustomAIProviderResponse
        if let aiProviderId = form.aiProviderId {
            response = form.restore
                ? try await client.restoreCustomAIProvider(aiProviderID: aiProviderId, body: body)
                : try await client.updateCustomAIProvider(aiProviderID: aiProviderId, body: body)
        } else {
            response = try await client.createCustomAIProvider(body)
        }
        let warning = response.warning ?? ""
        statusMessage = warning.isEmpty
            ? "已保存".localizedForApp
            : "已保存".localizedForApp + "\n" + warning
        await refreshDirectory(force: true)
        await model.refreshAIProviderCatalog()
    }

    /// 每行一条 `KEY=value`。缺少等号或键为空时直接报错，不静默丢弃。
    private func parseEnvironment(_ text: String) throws -> [AIProviderEnvironmentItem] {
        var entries: [AIProviderEnvironmentItem] = []
        for rawLine in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            guard let separator = line.firstIndex(of: "="), separator != line.startIndex else {
                throw APIError(
                    summary: "环境变量格式错误",
                    detail: AppLanguage.localizedFormat(
                        "每行需要写成 KEY=value，下面这行无法解析：\n%@",
                        line
                    )
                )
            }
            entries.append(AIProviderEnvironmentItem(
                key: String(line[line.startIndex..<separator]).trimmingCharacters(in: .whitespaces),
                value: String(line[line.index(after: separator)...]),
                enabled: true
            ))
        }
        return entries
    }

    private func requestDelete(_ item: AIProviderCatalogItem, force: Bool) {
        guard pendingAIProviderId == nil else { return }
        let aiProviderId = item.aiProviderId
        pendingAIProviderId = aiProviderId
        statusMessage = nil
        Task { @MainActor in
            do {
                let response = try await model.apiClient().customAIProviderDeleteImpact(aiProviderID: aiProviderId)
                pendingAIProviderId = nil
                guard let impact = response.impact else {
                    throw APIError(
                        summary: "读取删除影响失败",
                        detail: AppLanguage.localizedFormat("服务端返回 code=%d，但没有带回影响范围。", response.code)
                    )
                }
                queue(.confirmation(AIProviderCatalogConfirmation(
                    intent: .delete(aiProviderId: aiProviderId, force: force),
                    title: force ? "强制删除这个 AI 提供商？" : "删除这个 AI 提供商？",
                    message: deleteMessage(item, impact: impact, force: force),
                    confirmTitle: force ? "确认强制删除" : "确认删除",
                    cancelTitle: "保留 AI 提供商",
                    destructive: true
                )))
            } catch {
                pendingAIProviderId = nil
                presentError(error, summary: "读取删除影响失败")
            }
        }
    }

    private func deleteMessage(_ item: AIProviderCatalogItem, impact: AIProviderDeleteImpact, force: Bool) -> String {
        var lines: [String] = []
        lines.append(force
            ? AppLanguage.localizedFormat("将强制删除“%@”，正在运行的 Job 会先被停止。", item.displayName)
            : AppLanguage.localizedFormat("将删除“%@”。", item.displayName))
        lines.append("")
        lines.append(AppLanguage.localizedFormat("会清空的设置：%@", aiProviderSettingsListValue(impact.clearedSettings)))
        lines.append(AppLanguage.localizedFormat("保留引用的工作流：%@", aiProviderSettingsListValue(impact.retainedWorkflows)))
        lines.append(AppLanguage.localizedFormat("保留引用的定时任务：%@", aiProviderSettingsListValue(impact.retainedSchedules)))
        lines.append(AppLanguage.localizedFormat("保留引用的 Job：%@", aiProviderSettingsListValue(impact.retainedJobs)))
        lines.append(AppLanguage.localizedFormat("保留引用的会话：%@", aiProviderSettingsListValue(impact.retainedSessions)))
        lines.append(AppLanguage.localizedFormat("阻塞删除的 Job：%@", aiProviderSettingsListValue(impact.blockingJobIds)))
        return lines.joined(separator: "\n")
    }

    private func performDelete(_ item: AIProviderCatalogItem, force: Bool) {
        let aiProviderId = item.aiProviderId
        pendingAIProviderId = aiProviderId
        statusMessage = "正在删除 AI 提供商…".localizedForApp
        Task { @MainActor in
            do {
                let response = try await model.apiClient().deleteCustomAIProvider(aiProviderID: aiProviderId, force: force)
                pendingAIProviderId = nil
                statusMessage = "已删除 AI 提供商".localizedForApp
                await load(showLoading: false)
                await loadVersions(force: true)
                await model.refreshAIProviderCatalog()
                if let outcome = response.result {
                    queue(.deleteOutcome(outcome, aiProviderId))
                }
            } catch {
                pendingAIProviderId = nil
                statusMessage = nil
                presentError(error, summary: "删除 AI 提供商失败")
                await load(showLoading: false)
            }
        }
    }

    private func presentError(_ caught: Error, summary: String) {
        queue(.error(aiProviderSettingsPresentedError(caught, summary: summary)))
    }
}

// MARK: - 操作弹窗

private struct AIProviderCatalogResultBadge {
    let summary: String
    let ok: Bool
}

private struct AIProviderCatalogActionsSheet: View {
    let item: AIProviderCatalogItem
    let version: AIProviderVersionInfo?
    let canManage: Bool
    let installLocked: Bool
    let checkingVersions: Bool
    let pending: Bool
    let result: AIProviderCatalogResultBadge?
    let onInstall: () -> Void
    let onUpgrade: () -> Void
    let onUninstall: () -> Void
    let onRevalidate: () -> Void
    let onEdit: () -> Void
    let onDelete: (Bool) -> Void
    let onRestore: () -> Void
    let onInspectResult: () -> Void

    private var canInstall: Bool {
        canManage && item.isBuiltin && !item.deprecated && !item.installed && item.autoInstallable
    }

    private var canUpgrade: Bool {
        canManage && item.isBuiltin && !item.deprecated && item.installed
            && (version?.updateAvailable ?? false) && (version?.upgradeSupported ?? false)
    }

    private var canUninstall: Bool {
        canManage && item.isBuiltin && !item.deprecated && item.installed && item.autoUninstallable
    }

    private var canRevalidate: Bool {
        canManage && item.lifecycle != "deleted" && !item.deprecated && item.installed
    }

    private var canEditCustom: Bool { canManage && item.isCustom && item.lifecycle == "active" }
    private var canRetryDelete: Bool { canManage && item.isCustom && item.lifecycle == "deleting" }
    private var canRestore: Bool { canManage && item.isCustom && item.lifecycle == "deleted" }
    private var hasPrimaryActions: Bool {
        canInstall || canUpgrade || canRevalidate || canEditCustom || canRestore || result != nil
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    if !canManage {
                        aiProviderSettingsHint("当前账号没有 ai-provider.manage 权限，只能查看 AI 提供商目录。")
                            .padding(.horizontal, 4)
                    }
                    if installLocked {
                        aiProviderSettingsHint("已有安装 / 升级 / 卸载在执行，后端会串行处理，请等它跑完。")
                            .padding(.horizontal, 4)
                    }
                    if hasPrimaryActions { primaryActions }
                    if canUninstall || canEditCustom || canRetryDelete { destructiveActions }
                    if !hasPrimaryActions && !canUninstall && !canEditCustom && !canRetryDelete {
                        aiProviderSettingsHint("这个 AI 提供商当前没有可执行的管理操作。")
                            .padding(.horizontal, 4)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            .background(SophiaTheme.canvas)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text(item.displayName.isEmpty ? item.aiProviderId : item.displayName)
                        .font(.sophia(.regular, weight: .semibold))
                        .foregroundStyle(SophiaTheme.primaryText)
                        .lineLimit(1)
                        .accessibilityAddTraits(.isHeader)
                }
            }
        }
    }

    private var primaryActions: some View {
        VStack(spacing: 0) {
            if canInstall {
                row(
                    title: "安装",
                    detail: "按目录预置的安装命令执行",
                    systemImage: "arrow.down.circle.fill",
                    tint: SophiaTheme.installAction,
                    titleColor: SophiaTheme.installAction,
                    identifier: "ai-provider-catalog-action-install",
                    disabled: installLocked,
                    action: onInstall
                )
            }
            if canUpgrade {
                if canInstall { divider }
                row(
                    title: "升级",
                    detail: upgradeDetail,
                    systemImage: "arrow.up.circle.fill",
                    tint: SophiaTheme.upgradeAction,
                    titleColor: SophiaTheme.upgradeAction,
                    identifier: "ai-provider-catalog-action-upgrade",
                    disabled: installLocked || checkingVersions,
                    action: onUpgrade
                )
            }
            if canRevalidate {
                if canInstall || canUpgrade { divider }
                row(
                    title: "检查可用性",
                    detail: "重新拉起 ACP 会话验证",
                    systemImage: "checkmark.seal.fill",
                    tint: SophiaTheme.accentDeep,
                    identifier: "ai-provider-catalog-action-revalidate",
                    disabled: installLocked || pending,
                    action: onRevalidate
                )
            }
            if canEditCustom {
                if canInstall || canUpgrade || canRevalidate { divider }
                row(
                    title: "编辑自定义 AI 提供商",
                    detail: "修改名称、启动命令与参数",
                    systemImage: "pencil",
                    tint: SophiaTheme.accentDeep,
                    identifier: "ai-provider-catalog-action-edit",
                    disabled: installLocked || pending,
                    action: onEdit
                )
            }
            if canRestore {
                if canRevalidate || canEditCustom { divider }
                row(
                    title: "恢复自定义 AI 提供商",
                    detail: "沿用原 AIProviderID 重新登记",
                    systemImage: "arrow.uturn.backward.circle.fill",
                    tint: SophiaTheme.accent,
                    identifier: "ai-provider-catalog-action-restore",
                    disabled: installLocked || pending,
                    action: onRestore
                )
            }
            if let result {
                if canInstall || canUpgrade || canRevalidate || canEditCustom || canRestore { divider }
                row(
                    title: "查看命令输出",
                    detail: result.summary,
                    systemImage: "text.alignleft",
                    tint: result.ok ? SophiaTheme.success : SophiaTheme.failed,
                    identifier: "ai-provider-catalog-action-result",
                    disabled: false,
                    action: onInspectResult
                )
            }
        }
        .background(SophiaTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(SophiaTheme.divider.opacity(0.8)))
    }

    private var destructiveActions: some View {
        VStack(spacing: 0) {
            if canUninstall {
                row(
                    title: "卸载",
                    detail: "按目录预置的卸载命令执行",
                    systemImage: "trash.fill",
                    tint: SophiaTheme.uninstallAction,
                    identifier: "ai-provider-catalog-action-uninstall",
                    disabled: installLocked,
                    isDestructive: true,
                    action: onUninstall
                )
            }
            if canEditCustom {
                if canUninstall { divider }
                row(
                    title: "删除 AI 提供商",
                    detail: "有运行中的 Job 时会被拒绝",
                    systemImage: "trash.fill",
                    tint: SophiaTheme.uninstallAction,
                    identifier: "ai-provider-catalog-action-delete",
                    disabled: installLocked || pending,
                    isDestructive: true,
                    action: { onDelete(false) }
                )
                divider
                row(
                    title: "强制删除 AI 提供商",
                    detail: "先停止运行中的 Job 再删除",
                    systemImage: "exclamationmark.triangle.fill",
                    tint: SophiaTheme.uninstallAction,
                    identifier: "ai-provider-catalog-action-force-delete",
                    disabled: installLocked || pending,
                    isDestructive: true,
                    action: { onDelete(true) }
                )
            }
            if canRetryDelete {
                if canUninstall || canEditCustom { divider }
                row(
                    title: "重试强制删除",
                    detail: "上次删除没有跑完，重新执行清理",
                    systemImage: "arrow.clockwise",
                    tint: SophiaTheme.uninstallAction,
                    identifier: "ai-provider-catalog-action-retry-delete",
                    disabled: installLocked || pending,
                    isDestructive: true,
                    action: { onDelete(true) }
                )
            }
        }
        .background(SophiaTheme.uninstallAction.opacity(0.07), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(SophiaTheme.uninstallAction.opacity(0.20)))
    }

    private var upgradeDetail: String {
        let changes = (version?.components ?? [])
            .filter(\.updateAvailable)
            .map(\.name)
            .joined(separator: "、")
        return changes.isEmpty ? "按目录预置的升级命令执行".localizedForApp : changes
    }

    private var divider: some View {
        Divider().overlay(SophiaTheme.divider).padding(.leading, 62)
    }

    private func row(
        title: String,
        detail: String,
        systemImage: String,
        tint: Color,
        titleColor: Color? = nil,
        identifier: String,
        disabled: Bool,
        isDestructive: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(role: isDestructive ? .destructive : nil, action: action) {
            HStack(spacing: 12) {
                Image(systemName: systemImage)
                    .font(.sophia(.control, weight: .semibold))
                    .foregroundStyle(tint)
                    .frame(width: 38, height: 38)
                    .background(tint.opacity(0.11), in: Circle())
                VStack(alignment: .leading, spacing: 3) {
                    Text(title.localizedForApp)
                        .font(.sophia(.control, weight: .semibold))
                        .foregroundStyle(isDestructive ? SophiaTheme.uninstallAction : (titleColor ?? SophiaTheme.primaryText))
                    Text(detail.localizedForApp)
                        .font(.sophia(.detail))
                        .foregroundStyle(SophiaTheme.secondaryText)
                        .lineLimit(2)
                }
                Spacer(minLength: 8)
            }
            .padding(.horizontal, 13)
            .frame(minHeight: 64)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
        .accessibilityIdentifier(identifier)
    }
}

// MARK: - 确认弹窗

private struct AIProviderCatalogConfirmationSheet: View {
    @Environment(\.dismiss) private var dismiss
    let confirmation: AIProviderCatalogConfirmation
    let onConfirm: (AIProviderCatalogIntent) -> Void

    private var tint: Color {
        switch confirmation.intent {
        case .upgrade, .upgradeAll: SophiaTheme.upgradeAction
        case .uninstall: SophiaTheme.uninstallAction
        case .delete: SophiaTheme.failed
        }
    }

    private var foreground: Color {
        switch confirmation.intent {
        case .upgrade, .upgradeAll: SophiaTheme.onUpgradeAction
        case .uninstall: SophiaTheme.onUninstallAction
        case .delete: SophiaTheme.onDanger
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 18) {
                HStack(alignment: .top, spacing: 14) {
                    Image(systemName: confirmation.destructive ? "exclamationmark.triangle.fill" : "questionmark.circle.fill")
                        .font(.sophia(.regular, weight: .semibold))
                        .foregroundStyle(tint)
                        .frame(width: 44, height: 44)
                        .background(tint.opacity(0.12), in: Circle())
                    ScrollView {
                        Text(confirmation.message)
                            .font(.sophia(.detail))
                            .foregroundStyle(SophiaTheme.primaryText)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(tint.opacity(0.07), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(tint.opacity(0.2)))

                HStack(spacing: 10) {
                    Button(LocalizedStringKey(confirmation.cancelTitle)) { dismiss() }
                        .foregroundStyle(SophiaTheme.primaryText)
                        .frame(maxWidth: .infinity).frame(height: 50)
                        .background(SophiaTheme.elevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    Button(LocalizedStringKey(confirmation.confirmTitle)) {
                        dismiss()
                        onConfirm(confirmation.intent)
                    }
                    .foregroundStyle(foreground)
                    .frame(maxWidth: .infinity).frame(height: 50)
                    .background(tint, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .accessibilityIdentifier("ai-provider-catalog-confirm")
                }
                .font(.sophia(.control, weight: .semibold))
                .buttonStyle(.plain)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .background(SophiaTheme.canvas)
            .sophiaNavigationTitle(confirmation.title.localizedForApp)
        }
    }
}

// MARK: - 命令输出弹窗

private struct AIProviderInstallResultSheet: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let summary: String
    let ok: Bool
    let action: AIProviderCatalogAction
    let result: AIProviderInstallResult

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    AIProviderSettingsMessageView(
                        kind: ok
                            ? (action == .upgrade ? .update : action == .uninstall ? .uninstall : .install)
                            : .failure,
                        text: summary
                    )
                    ForEach(Array(result.steps.enumerated()), id: \.offset) { index, step in
                        stepCard(step, index: index)
                    }
                    if let detail = result.installError, !detail.isEmpty {
                        AIProviderSettingsCard("安装后复检", systemImage: "arrow.triangle.2.circlepath") {
                            outputBlock(detail, failed: true)
                        }
                    }
                    if let validation = result.validation {
                        validationCard(validation)
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
            }
            .background(SophiaTheme.canvas)
            .sophiaNavigationTitle(title)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                HStack(spacing: 10) {
                    Button("复制全部输出") { UIPasteboard.general.string = fullOutput }
                        .foregroundStyle(SophiaTheme.primaryText)
                        .frame(maxWidth: .infinity).frame(height: 50)
                        .background(SophiaTheme.elevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    Button("关闭") { dismiss() }
                        .foregroundStyle(SophiaTheme.onAccent)
                        .frame(maxWidth: .infinity).frame(height: 50)
                        .background(SophiaTheme.accent, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .font(.sophia(.control, weight: .semibold))
                .buttonStyle(.plain)
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
                .background(.ultraThinMaterial)
            }
        }
    }

    private func stepCard(_ step: AIProviderInstallStepResult, index: Int) -> some View {
        AIProviderSettingsCard {
            Text(step.display)
                .font(.sophia(.detail, design: .monospaced))
                .foregroundStyle(SophiaTheme.primaryText)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Text(stepMeta(step, index: index))
                .font(.sophia(.compact))
                .foregroundStyle(step.succeeded ? SophiaTheme.secondaryText : SophiaTheme.failed)
            if let detail = step.error, !detail.isEmpty {
                outputBlock(detail, failed: true)
            }
            if !step.stdout.isEmpty { outputBlock(step.stdout, failed: false) }
            if !step.stderr.isEmpty { outputBlock(step.stderr, failed: true) }
        }
    }

    private func validationCard(_ validation: AIProviderValidationResult) -> some View {
        AIProviderSettingsCard("ACP 校验", systemImage: "checkmark.seal") {
            Text(validation.ok ? "通过" : "失败")
                .font(.sophia(.detail, weight: .semibold))
                .foregroundStyle(validation.ok ? SophiaTheme.success : SophiaTheme.failed)
            if let detail = validation.error, !detail.isEmpty {
                outputBlock(detail, failed: true)
            }
        }
    }

    private func stepMeta(_ step: AIProviderInstallStepResult, index: Int) -> String {
        var parts = [AppLanguage.localizedFormat("步骤 %d", index + 1)]
        parts.append(AppLanguage.localizedFormat("退出码 %d", step.exitCode))
        if step.timedOut { parts.append("已超时".localizedForApp) }
        parts.append(String(format: "%.1fs", Double(step.durationMs) / 1_000))
        return parts.joined(separator: " · ")
    }

    private func outputBlock(_ text: String, failed: Bool) -> some View {
        Text(text)
            .font(.sophia(.compact, design: .monospaced))
            .foregroundStyle(failed ? SophiaTheme.failed : SophiaTheme.primaryText)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(SophiaTheme.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var fullOutput: String {
        var parts = [summary]
        for (index, step) in result.steps.enumerated() {
            parts.append("[\(index + 1)] \(step.display)")
            parts.append(stepMeta(step, index: index))
            if let detail = step.error, !detail.isEmpty { parts.append("error:\n\(detail)") }
            if !step.stdout.isEmpty { parts.append("stdout:\n\(step.stdout)") }
            if !step.stderr.isEmpty { parts.append("stderr:\n\(step.stderr)") }
        }
        if let detail = result.installError, !detail.isEmpty { parts.append("install recheck:\n\(detail)") }
        if let validation = result.validation {
            parts.append("validation: \(validation.ok ? "ok" : "failed")")
            if let detail = validation.error, !detail.isEmpty { parts.append(detail) }
        }
        return parts.joined(separator: "\n\n")
    }
}

// MARK: - 删除结果弹窗

private struct AIProviderDeleteOutcomeSheet: View {
    @Environment(\.dismiss) private var dismiss
    let outcome: AIProviderDeleteResult

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let impact = outcome.impact {
                        impactCard(impact)
                    }
                    if let stopResults = outcome.stopResults, !stopResults.isEmpty {
                        stopResultsCard(stopResults)
                    }
                    if !outcome.status.isEmpty {
                        aiProviderSettingsHint(AppLanguage.localizedFormat("服务端状态：%@", outcome.status))
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
            }
            .background(SophiaTheme.canvas)
            .sophiaNavigationTitle("删除结果")
            .safeAreaInset(edge: .bottom, spacing: 0) {
                Button("关闭") { dismiss() }
                    .font(.sophia(.control, weight: .semibold))
                    .foregroundStyle(SophiaTheme.onAccent)
                    .frame(maxWidth: .infinity).frame(height: 50)
                    .background(SophiaTheme.accent, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .buttonStyle(.plain)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 10)
                    .background(.ultraThinMaterial)
            }
        }
    }

    private func impactCard(_ impact: AIProviderDeleteImpact) -> some View {
        AIProviderSettingsCard("影响范围", systemImage: "list.bullet.rectangle") {
            impactRow("已清空的设置", aiProviderSettingsListValue(impact.clearedSettings))
            impactRow("保留引用的工作流", aiProviderSettingsListValue(impact.retainedWorkflows))
            impactRow("保留引用的定时任务", aiProviderSettingsListValue(impact.retainedSchedules))
            impactRow("保留引用的 Job", aiProviderSettingsListValue(impact.retainedJobs))
            impactRow("保留引用的会话", aiProviderSettingsListValue(impact.retainedSessions))
        }
    }

    private func stopResultsCard(_ stopResults: [AIProviderDeleteStopResult]) -> some View {
        AIProviderSettingsCard("停止运行中的 Job", systemImage: "stop.circle") {
            ForEach(stopResults) { stopResult in
                VStack(alignment: .leading, spacing: 3) {
                    Text(stopResult.jobId)
                        .font(.sophia(.detail, design: .monospaced))
                        .foregroundStyle(SophiaTheme.primaryText)
                    Text(stopResult.stopped
                        ? "已停止".localizedForApp
                        : (stopResult.error ?? "停止失败".localizedForApp))
                        .font(.sophia(.detail))
                        .foregroundStyle(stopResult.stopped ? SophiaTheme.success : SophiaTheme.failed)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func impactRow(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            aiProviderSettingsFieldLabel(label)
            Text(value)
                .font(.sophia(.detail))
                .foregroundStyle(SophiaTheme.primaryText)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: - 自定义 AI 提供商编辑弹窗

private struct CustomAIProviderEditorSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var form: CustomAIProviderFormState
    @State private var isSaving = false
    @State private var error: PresentedError?
    private let onSave: @MainActor (CustomAIProviderFormState) async throws -> Void

    init(
        form: CustomAIProviderFormState,
        onSave: @escaping @MainActor (CustomAIProviderFormState) async throws -> Void
    ) {
        _form = State(initialValue: form)
        self.onSave = onSave
    }

    private var isValid: Bool {
        !form.displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !form.bin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !form.acpProgram.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    basicsCard
                    definitionCard
                    environmentCard
                }
                .padding(.horizontal, 18)
                .padding(.top, 10)
                .padding(.bottom, 18)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(SophiaTheme.canvas)
            .sophiaNavigationTitle(form.title.localizedForApp)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                AIProviderSettingsSaveBar(
                    title: "保存 AI 提供商",
                    savingTitle: "正在保存…",
                    isSaving: isSaving,
                    isEnabled: isValid,
                    identifier: "ai-provider-custom-save",
                    action: { save() }
                )
            }
            .interactiveDismissDisabled(isSaving)
        }
        .sheet(item: $error) {
            AIProviderSettingsErrorSheet(error: $0)
                .presentationDetents([.medium, .large])
                .sophiaSheetStyle()
        }
    }

    private var basicsCard: some View {
        AIProviderSettingsCard("基本信息", systemImage: "square.grid.2x2") {
            AIProviderSettingsTextField(
                title: "显示名称",
                text: $form.displayName,
                identifier: "ai-provider-custom-display-name"
            )
            aiProviderSettingsDivider()
            AIProviderSettingsTextField(
                title: "图标",
                text: $form.iconURL,
                identifier: "ai-provider-custom-icon",
                placeholder: "emoji 或图片地址"
            )
            aiProviderSettingsHint("可以填一个 emoji，也可以填图片地址；留空时列表只显示名称。")
        }
    }

    private var definitionCard: some View {
        AIProviderSettingsCard("启动定义", systemImage: "terminal") {
            AIProviderSettingsTextField(
                title: "可执行文件",
                text: $form.bin,
                identifier: "ai-provider-custom-bin",
                monospaced: true
            )
            aiProviderSettingsHint("后端用它判断这个 AI 提供商是否已安装。")
            aiProviderSettingsDivider()
            AIProviderSettingsTextField(
                title: "ACP 启动程序",
                text: $form.acpProgram,
                identifier: "ai-provider-custom-acp-program",
                monospaced: true
            )
            aiProviderSettingsDivider()
            AIProviderSettingsTextEditor(
                title: "启动参数",
                text: $form.argsText,
                identifier: "ai-provider-custom-args",
                hint: "每行一个参数，按顺序原样传给进程，不经过 shell。"
            )
            aiProviderSettingsDivider()
            Toggle("支持 bin -p 单次执行", isOn: $form.supportsHeadlessPrint)
                .font(.sophia(.control, weight: .medium))
                .foregroundStyle(SophiaTheme.primaryText)
                .toggleStyle(SophiaCheckmarkToggleStyle())
                .accessibilityIdentifier("ai-provider-custom-headless")
            aiProviderSettingsHint("打开后这个 AI 提供商才能被标题生成和群回复这类无会话角色选用。")
        }
    }

    private var environmentCard: some View {
        AIProviderSettingsCard("环境变量", systemImage: "key") {
            if form.canEditEnvironment {
                AIProviderSettingsTextEditor(
                    title: "环境变量",
                    text: $form.environmentText,
                    identifier: "ai-provider-custom-environment",
                    hint: "每行一条 KEY=value，保存后可在“环境变量”标签里继续调整。"
                )
            } else {
                aiProviderSettingsHint("编辑已有 AI 提供商时不改动环境变量，请到“环境变量”标签里维护。")
            }
        }
    }

    private func save() {
        isSaving = true
        Task { @MainActor in
            do {
                try await onSave(form)
                dismiss()
            } catch {
                self.error = aiProviderSettingsPresentedError(error, summary: "保存自定义 AI 提供商失败")
                isSaving = false
            }
        }
    }
}
