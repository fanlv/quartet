import SwiftUI

/// 可编辑的偏好草稿。`AIProviderPreferences` 用于收发，草稿负责界面上的增删改。
private struct AIProviderPrefsDraft: Equatable {
    var favoriteModelIDs: [String] = []
    var defaultModelID: String = ""
    var defaultMode: String = ""
    var defaultThoughtLevel: String = ""

    init() {}

    init(_ preferences: AIProviderPreferences?) {
        favoriteModelIDs = preferences?.favoriteModelIDs ?? []
        defaultModelID = preferences?.defaultModelID ?? ""
        defaultMode = preferences?.defaultMode ?? ""
        defaultThoughtLevel = preferences?.defaultThoughtLevel ?? ""
    }

    /// 空值一律不落库，交给运行时按 AI 提供商的实时列表回退。
    var payload: AIProviderPreferences {
        AIProviderPreferences(
            favoriteModelIDs: favoriteModelIDs,
            defaultModelID: defaultModelID.isEmpty ? nil : defaultModelID,
            defaultMode: defaultMode.isEmpty ? nil : defaultMode,
            defaultThoughtLevel: defaultThoughtLevel.isEmpty ? nil : defaultThoughtLevel
        )
    }
}

private enum AIProviderDefaultsPicker: String, Identifiable {
    case model
    case mode
    case thoughtLevel

    var id: String { rawValue }

    var title: String {
        switch self {
        case .model: "选择默认模型"
        case .mode: "选择默认模式"
        case .thoughtLevel: "选择默认思考等级"
        }
    }
}

@MainActor
struct AIProviderDefaultsSettingsView: View {
    @EnvironmentObject private var model: AppModel
    @StateObject private var thoughtLevels = AIProviderThoughtLevelStore()

    /// “选择 AI 提供商”弹窗副标题要显示的版本号与用量。全局单例，跨弹窗复用缓存与节流。
    @ObservedObject private var aiProviderUsageSummaries = AIProviderUsageSummaryStore.shared

    @State private var aiProviders: [AIProviderSummary] = []
    @State private var drafts: [String: AIProviderPrefsDraft] = [:]
    @State private var dirtyAIProviderIDs: Set<String> = []
    @State private var activeAIProviderID = ""
    @State private var isLoading = true
    @State private var loadError = ""
    @State private var isSaving = false
    @State private var message: AIProviderSettingsMessage?
    @State private var showsAIProviderPicker = false
    @State private var showsFavoritePicker = false
    @State private var picker: AIProviderDefaultsPicker?

    private var canWrite: Bool { model.can("config.write") }
    private var activeAIProvider: AIProviderSummary? { aiProviders.first { $0.aiProviderId == activeAIProviderID } }
    private var draft: AIProviderPrefsDraft { drafts[activeAIProviderID] ?? AIProviderPrefsDraft() }
    private var availableModels: [AIProviderModel] { activeAIProvider?.models?.availableModels ?? [] }
    private var availableModes: [AIProviderOption] { activeAIProvider?.modes?.availableModes ?? [] }

    /// 思考等级挂在具体的“AI 提供商 + 模型”上，所以先把当前实际生效的模型定下来：
    /// 用户选过就用它，否则用 AI 提供商当前模型，最后退到第一个可用模型。
    private var effectiveModelID: String {
        let aiProviderModelID = activeAIProvider?.models?.currentModelId ?? ""
        if availableModels.contains(where: { $0.modelId == draft.defaultModelID }) {
            return draft.defaultModelID
        }
        if availableModels.contains(where: { $0.modelId == aiProviderModelID }) {
            return aiProviderModelID
        }
        return availableModels.first?.modelId ?? ""
    }

    private var availableThoughtLevels: [AIProviderOption] {
        guard let aiProvider = activeAIProvider else { return [] }
        return thoughtLevels
            .state(aiProviderType: aiProvider.type, modelID: effectiveModelID)?
            .availableThoughtLevels ?? []
    }

    var body: some View {
        Group {
            if isLoading && aiProviders.isEmpty {
                AIProviderSettingsLoadingView(title: "正在加载 AI 提供商默认参数…")
            } else if !loadError.isEmpty {
                AIProviderSettingsLoadFailure(detail: loadError) { Task { await load() } }
            } else if aiProviders.isEmpty {
                emptyState
            } else {
                editor
            }
        }
        .background(QuartetTheme.canvas)
        .task { await initialLoad() }
        .onChange(of: activeAIProviderID) { _, _ in
            message = nil
            refreshThoughtLevels()
        }
        .onChange(of: effectiveModelID) { _, _ in refreshThoughtLevels() }
        .onChange(of: availableThoughtLevels) { _, levels in dropUnavailableThoughtLevel(levels) }
        .sheet(isPresented: $showsAIProviderPicker) {
            QuartetChoiceSheet(
                title: "选择 AI 提供商",
                choices: aiProviders.map { aiProvider in
                    .aiProvider(
                        id: aiProvider.aiProviderId,
                        title: aiProvider.displayName.isEmpty ? aiProvider.aiProviderId : aiProvider.displayName,
                        command: aiProvider.aiProviderId,
                        usage: aiProviderUsageSummaries.summary(aiProvider: aiProvider),
                        retry: { Task { await loadAIProviderUsageSummaries() } }
                    )
                },
                selection: $activeAIProviderID,
                accessibilityPrefix: "ai-provider-defaults-ai-provider"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
            .task { await loadAIProviderUsageSummaries() }
        }
        .sheet(isPresented: $showsFavoritePicker) {
            AIProviderFavoriteModelsSheet(
                models: availableModels,
                selection: Binding(
                    get: { draft.favoriteModelIDs },
                    set: { newValue in applyDraft { $0.favoriteModelIDs = newValue } }
                )
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
        .sheet(item: $picker) { target in
            pickerSheet(target)
        }
    }

    private var emptyState: some View {
        ScrollView {
            AIProviderSettingsCard("AI 提供商默认参数", systemImage: "slider.horizontal.3") {
                aiProviderSettingsHint("当前没有可用的 AI 提供商。请在「设置 → AI 提供商 → 安装与升级」中完成安装和可用性检查。")
            }
            .padding(18)
        }
    }

    @ViewBuilder
    private func pickerSheet(_ target: AIProviderDefaultsPicker) -> some View {
        switch target {
        case .model:
            QuartetChoiceSheet(
                title: target.title,
                choices: [QuartetChoice(id: "", title: "未设置")]
                    + availableModels.map { QuartetChoice(id: $0.modelId, title: $0.name, detail: $0.description) },
                selection: Binding(
                    get: { draft.defaultModelID },
                    set: { newValue in
                        applyDraft { current in
                            current.defaultModelID = newValue
                            current.defaultThoughtLevel = ""
                        }
                    }
                ),
                accessibilityPrefix: "ai-provider-defaults-model",
                favoriteIDs: Set(draft.favoriteModelIDs)
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        case .mode:
            QuartetChoiceSheet(
                title: target.title,
                choices: [QuartetChoice(id: "", title: "未设置")]
                    + availableModes.map { QuartetChoice(id: $0.id, title: $0.name, detail: $0.description) },
                selection: Binding(
                    get: { draft.defaultMode },
                    set: { newValue in applyDraft { $0.defaultMode = newValue } }
                ),
                accessibilityPrefix: "ai-provider-defaults-mode"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        case .thoughtLevel:
            QuartetChoiceSheet(
                title: target.title,
                choices: [QuartetChoice(id: "", title: "未设置")]
                    + availableThoughtLevels.map { QuartetChoice(id: $0.id, title: $0.name, detail: $0.description) },
                selection: Binding(
                    get: { draft.defaultThoughtLevel },
                    set: { newValue in applyDraft { $0.defaultThoughtLevel = newValue } }
                ),
                accessibilityPrefix: "ai-provider-defaults-thought-level"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
    }

    private var editor: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                aiProviderCard
                favoritesCard
                defaultsCard
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if canWrite {
                AIProviderSettingsSaveBar(
                    title: "保存默认参数",
                    savingTitle: "正在保存…",
                    isSaving: isSaving,
                    isEnabled: !dirtyAIProviderIDs.isEmpty,
                    message: message,
                    identifier: "ai-provider-defaults-save",
                    action: { save() }
                )
            }
        }
    }

    private var aiProviderCard: some View {
        AIProviderSettingsCard("AI 提供商默认参数", systemImage: "slider.horizontal.3") {
            aiProviderSettingsHint("新建对话选中这个 AI 提供商时会套用这里的默认值；保存的值如果已经不在实时列表里，运行时会自动回退。")
            AIProviderSettingsSelectionRow(
                title: "提供商",
                value: activeAIProvider.map { $0.displayName.isEmpty ? $0.aiProviderId : $0.displayName } ?? "请选择",
                placeholder: activeAIProvider == nil,
                identifier: "ai-provider-defaults-ai-provider-picker"
            ) { showsAIProviderPicker = true }
            if !dirtyAIProviderIDs.isEmpty {
                aiProviderSettingsHint(AppLanguage.localizedFormat("有 %d 个 AI 提供商的改动尚未保存。", dirtyAIProviderIDs.count))
            }
            if !canWrite {
                aiProviderSettingsHint("当前账号没有 config.write 权限，只能查看默认参数。")
            }
        }
    }

    private var favoritesCard: some View {
        AIProviderSettingsCard("收藏模型", systemImage: "star") {
            aiProviderSettingsHint("收藏的模型会排在模型选择器最前面。")
            if availableModels.isEmpty {
                aiProviderSettingsHint("这个 AI 提供商没有上报可用模型。")
            } else {
                if draft.favoriteModelIDs.isEmpty {
                    aiProviderSettingsHint("还没有收藏任何模型。")
                } else {
                    favoriteList
                }
                if canWrite {
                    Button {
                        showsFavoritePicker = true
                    } label: {
                        Label("管理收藏模型", systemImage: "star.fill")
                            .font(.quartet(.control, weight: .semibold))
                            .foregroundStyle(QuartetTheme.accent)
                            .frame(maxWidth: .infinity)
                            .frame(height: 46)
                            .background(QuartetTheme.accent.opacity(0.1), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("ai-provider-defaults-manage-favorites")
                }
            }
        }
    }

    private var favoriteList: some View {
        VStack(spacing: 0) {
            ForEach(Array(draft.favoriteModelIDs.enumerated()), id: \.element) { index, modelID in
                if index > 0 {
                    Divider().overlay(QuartetTheme.divider)
                }
                HStack(spacing: 10) {
                    Image(systemName: "star.fill")
                        .font(.quartet(.detail, weight: .semibold))
                        .foregroundStyle(QuartetTheme.accent)
                        .accessibilityHidden(true)
                    Text(modelName(modelID))
                        .font(.quartet(.control, weight: .medium))
                        .foregroundStyle(QuartetTheme.primaryText)
                    Spacer(minLength: 8)
                    if canWrite {
                        Button {
                            applyDraft { $0.favoriteModelIDs.removeAll { $0 == modelID } }
                        } label: {
                            Image(systemName: "minus.circle")
                                .font(.quartet(.control, weight: .semibold))
                                .foregroundStyle(QuartetTheme.failed)
                                .frame(width: 40, height: 40)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(AppLanguage.localizedFormat("取消收藏 %@", modelName(modelID)))
                    }
                }
                .frame(minHeight: 48)
            }
        }
        .padding(.horizontal, 12)
        .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var defaultsCard: some View {
        AIProviderSettingsCard("默认选择", systemImage: "checklist") {
            if availableModels.isEmpty && availableModes.count <= 1 && availableThoughtLevels.count <= 1 {
                aiProviderSettingsHint("这个 AI 提供商没有可设置的默认项。")
            }
            if !availableModels.isEmpty {
                AIProviderSettingsSelectionRow(
                    title: "默认模型",
                    value: draft.defaultModelID.isEmpty ? "未设置" : modelName(draft.defaultModelID),
                    placeholder: draft.defaultModelID.isEmpty,
                    identifier: "ai-provider-defaults-model-picker"
                ) { picker = .model }
            }
            if availableModes.count > 1 {
                AIProviderSettingsSelectionRow(
                    title: "默认模式",
                    value: draft.defaultMode.isEmpty ? "未设置" : optionName(draft.defaultMode, in: availableModes),
                    placeholder: draft.defaultMode.isEmpty,
                    identifier: "ai-provider-defaults-mode-picker"
                ) { picker = .mode }
            }
            if availableThoughtLevels.count > 1 {
                AIProviderSettingsSelectionRow(
                    title: "默认思考等级",
                    value: draft.defaultThoughtLevel.isEmpty
                        ? "未设置"
                        : optionName(draft.defaultThoughtLevel, in: availableThoughtLevels),
                    placeholder: draft.defaultThoughtLevel.isEmpty,
                    identifier: "ai-provider-defaults-thought-level-picker"
                ) { picker = .thoughtLevel }
            }
            thoughtLevelStatus
        }
    }

    @ViewBuilder
    private var thoughtLevelStatus: some View {
        if let aiProvider = activeAIProvider, !effectiveModelID.isEmpty {
            if thoughtLevels.isLoading(aiProviderType: aiProvider.type, modelID: effectiveModelID) {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small).tint(QuartetTheme.secondaryText)
                    Text("正在读取该模型的思考等级…")
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
            }
            if let detail = thoughtLevels.error(aiProviderType: aiProvider.type, modelID: effectiveModelID) {
                AIProviderSettingsMessageView(kind: .failure, text: detail)
            }
        }
    }

    // MARK: 草稿

    /// 只有真正改了值才标记为待保存，避免打开选择器就把所有 AI 提供商都标脏。
    private func applyDraft(_ transform: (inout AIProviderPrefsDraft) -> Void) {
        guard !activeAIProviderID.isEmpty else { return }
        var current = drafts[activeAIProviderID] ?? AIProviderPrefsDraft()
        let before = current
        transform(&current)
        guard current != before else { return }
        drafts[activeAIProviderID] = current
        dirtyAIProviderIDs.insert(activeAIProviderID)
        message = nil
    }

    private func modelName(_ modelID: String) -> String {
        availableModels.first { $0.modelId == modelID }?.name ?? modelID
    }

    private func optionName(_ optionID: String, in options: [AIProviderOption]) -> String {
        options.first { $0.id == optionID }?.name ?? optionID
    }

    private func refreshThoughtLevels() {
        guard let aiProvider = activeAIProvider, !effectiveModelID.isEmpty else { return }
        thoughtLevels.load(
            aiProviderType: aiProvider.type,
            modelID: effectiveModelID,
            fallback: effectiveModelID == aiProvider.models?.currentModelId ? aiProvider.thoughtLevels : nil,
            using: model
        )
    }

    /// 换模型后原来的思考等级可能已经不存在，直接清掉并标脏，与 Web 端一致。
    private func dropUnavailableThoughtLevel(_ levels: [AIProviderOption]) {
        guard !draft.defaultThoughtLevel.isEmpty, !levels.isEmpty else { return }
        guard !levels.contains(where: { $0.id == draft.defaultThoughtLevel }) else { return }
        applyDraft { $0.defaultThoughtLevel = "" }
    }

    // MARK: 数据

    private func initialLoad() async {
        guard aiProviders.isEmpty else { return }
        await load()
    }

    /// 打开“选择 AI 提供商”弹窗时读取每个 AI 提供商的版本号与用量：先出缓存，再后台刷新。
    /// 失败不占用节流窗口，所以行内“重试”按钮直接再调一次。
    private func loadAIProviderUsageSummaries() async {
        await aiProviderUsageSummaries.load(aiProviders: aiProviders, model: model)
    }

    private func load() async {
        isLoading = true
        loadError = ""
        message = nil
        do {
            async let aiProviderRequest = model.aiProviderCatalog()
            async let settingsRequest = model.aiProviderPreferences()
            let (aiProviderList, saved) = try await (aiProviderRequest, settingsRequest)
            let usable = aiProviderList.filter(\.available)
            aiProviders = usable
            drafts = Dictionary(
                usable.map { ($0.aiProviderId, AIProviderPrefsDraft(saved[$0.aiProviderId] ?? saved[$0.type])) },
                uniquingKeysWith: { first, _ in first }
            )
            dirtyAIProviderIDs = []
            if activeAIProviderID.isEmpty || !usable.contains(where: { $0.aiProviderId == activeAIProviderID }) {
                activeAIProviderID = usable.first?.aiProviderId ?? ""
            }
            refreshThoughtLevels()
        } catch {
            aiProviders = []
            drafts = [:]
            dirtyAIProviderIDs = []
            activeAIProviderID = ""
            loadError = aiProviderSettingsErrorDetail(error)
        }
        isLoading = false
    }

    private func save() {
        guard !dirtyAIProviderIDs.isEmpty else { return }
        isSaving = true
        message = nil
        let pending = aiProviders
            .filter { dirtyAIProviderIDs.contains($0.aiProviderId) }
            .map { ($0.aiProviderId, $0.displayName.isEmpty ? $0.aiProviderId : $0.displayName, (drafts[$0.aiProviderId] ?? AIProviderPrefsDraft()).payload) }
        Task { @MainActor in
            var failures: [String] = []
            var saved: Set<String> = []
            for (aiProviderID, displayName, payload) in pending {
                do {
                    let client = try model.apiClient()
                    _ = try await client.saveAIProviderPrefs(aiProviderID: aiProviderID, prefs: payload)
                    saved.insert(aiProviderID)
                } catch {
                    failures.append("\(displayName)：\(aiProviderSettingsErrorDetail(error))")
                }
            }
            dirtyAIProviderIDs.subtract(saved)
            message = failures.isEmpty
                ? .success("已保存".localizedForApp)
                : .failure(failures.joined(separator: "\n"))
            isSaving = false
        }
    }
}

// MARK: - 收藏模型弹窗

private struct AIProviderFavoriteModelsSheet: View {
    let models: [AIProviderModel]
    @Binding var selection: [String]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(Array(models.enumerated()), id: \.element.id) { index, item in
                        if index > 0 {
                            Divider().overlay(QuartetTheme.divider).padding(.leading, 54)
                        }
                        row(item)
                    }
                }
                .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(QuartetTheme.divider.opacity(0.8)))
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 24)
            }
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle("管理收藏模型")
        }
    }

    private func row(_ item: AIProviderModel) -> some View {
        let selected = selection.contains(item.modelId)
        return Button {
            if selected {
                selection = selection.filter { $0 != item.modelId }
            } else {
                selection = selection + [item.modelId]
            }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: selected ? "star.fill" : "star")
                    .font(.quartet(.regular, weight: .semibold))
                    .foregroundStyle(selected ? QuartetTheme.accent : QuartetTheme.secondaryText)
                    .frame(width: 28)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.name)
                        .font(.quartet(.control, weight: .semibold))
                        .foregroundStyle(QuartetTheme.primaryText)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let detail = item.description, !detail.isEmpty {
                        Text(detail)
                            .font(.quartet(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                Spacer(minLength: 8)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 60)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("ai-provider-defaults-favorite-\(item.modelId)")
    }
}
