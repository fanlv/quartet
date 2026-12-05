import SwiftUI

/// 标题生成与群回复使用支持单次文本生成的 AI 提供商。IM 会话角色还可选择会话模式。
private enum AIProviderRole: String, CaseIterable, Identifiable {
    case title
    case groupReply
    case imSession

    var id: String { rawValue }

    var title: String {
        switch self {
        case .title: "标题生成 AI 提供商"
        case .groupReply: "群聊回复 AI 提供商"
        case .imSession: "IM 会话 AI 提供商"
        }
    }

    var detail: String {
        switch self {
        case .title: "为新对话生成标题，走一次性无会话执行。"
        case .groupReply: "群聊里被 @ 时回复，走一次性无会话执行。"
        case .imSession: "IM 私聊创建或续接交互式 Job 时使用。"
        }
    }

    var icon: String {
        switch self {
        case .title: "text.badge.plus"
        case .groupReply: "bubble.left.and.bubble.right"
        case .imSession: "person.crop.circle.badge.checkmark"
        }
    }

    var supportsMode: Bool { self == .imSession }
    /// 单次文本生成角色根据 AI 提供商声明的能力筛选。
    var requiresHeadlessPrint: Bool { self != .imSession }
}

private enum AIProviderRolePickerTarget: Identifiable {
    case aiProvider(AIProviderRole)
    case model(AIProviderRole)
    case mode(AIProviderRole)
    case thoughtLevel(AIProviderRole)

    var id: String {
        switch self {
        case .aiProvider(let role): "aiProvider-\(role.rawValue)"
        case .model(let role): "model-\(role.rawValue)"
        case .mode(let role): "mode-\(role.rawValue)"
        case .thoughtLevel(let role): "thought-level-\(role.rawValue)"
        }
    }

    var role: AIProviderRole {
        switch self {
        case .aiProvider(let role), .model(let role), .mode(let role), .thoughtLevel(let role): role
        }
    }
}

@MainActor
struct AIProviderRoleSettingsView: View {
    @EnvironmentObject private var model: AppModel
    @StateObject private var thoughtLevels = AIProviderThoughtLevelStore()

    /// “选择 AI 提供商”弹窗副标题要显示的版本号与用量。全局单例，跨弹窗复用缓存与节流。
    @ObservedObject private var aiProviderUsageSummaries = AIProviderUsageSummaryStore.shared

    @State private var aiProviders: [AIProviderSummary] = []
    @State private var headlessAIProviderIDs: Set<String> = []
    @State private var configs: [String: AIProviderRoleConfig] = [:]
    @State private var isLoading = true
    @State private var loadError = ""
    @State private var isSaving = false
    @State private var message: AIProviderSettingsMessage?
    @State private var picker: AIProviderRolePickerTarget?

    private var canWrite: Bool { model.can("config.write") }

    var body: some View {
        Group {
            if isLoading {
                AIProviderSettingsLoadingView(title: "正在加载 AI 提供商角色…")
            } else if !loadError.isEmpty && aiProviders.isEmpty {
                AIProviderSettingsLoadFailure(detail: loadError) { Task { await load() } }
            } else {
                editor
            }
        }
        .background(QuartetTheme.canvas)
        .task { await initialLoad() }
        .sheet(item: $picker) { target in
            pickerSheet(target)
        }
    }

    private var editor: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                AIProviderSettingsCard("AI 提供商角色", systemImage: "person.2.badge.gearshape") {
                    aiProviderSettingsHint("这三个角色由后端自动触发，和手动新建对话时的选择互不影响。")
                    if !canWrite {
                        aiProviderSettingsHint("当前账号没有 config.write 权限，只能查看角色配置。")
                    }
                }
                if !loadError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: loadError)
                }
                ForEach(AIProviderRole.allCases) { role in
                    roleCard(role)
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if canWrite {
                AIProviderSettingsSaveBar(
                    title: "保存角色配置",
                    savingTitle: "正在保存…",
                    isSaving: isSaving,
                    isEnabled: true,
                    message: message,
                    identifier: "ai-provider-role-save",
                    action: { save() }
                )
            }
        }
    }

    private func roleCard(_ role: AIProviderRole) -> some View {
        let config = configs[role.rawValue] ?? AIProviderRoleConfig()
        let pool = aiProviderPool(for: role)
        let selected = pool.first { $0.aiProviderId == config.aiProviderId }
        return AIProviderSettingsCard(role.title, systemImage: role.icon) {
            aiProviderSettingsHint(role.detail)
            AIProviderSettingsSelectionRow(
                title: "提供商",
                value: aiProviderDisplayName(config.aiProviderId, pool: pool),
                placeholder: config.aiProviderId.isEmpty,
                identifier: "ai-provider-role-\(role.rawValue)-ai-provider"
            ) { picker = .aiProvider(role) }
            if pool.isEmpty {
                aiProviderSettingsHint(role.requiresHeadlessPrint
                    ? "当前没有支持单次文本生成的可用 AI 提供商。"
                    : "当前没有可用的 AI 提供商。")
            }
            if let selected, !(selected.models?.availableModels ?? []).isEmpty {
                AIProviderSettingsSelectionRow(
                    title: "模型",
                    value: modelName(effectiveModelID(role), aiProvider: selected),
                    placeholder: effectiveModelID(role).isEmpty,
                    identifier: "ai-provider-role-\(role.rawValue)-model"
                ) { picker = .model(role) }
            }
            if role.supportsMode, let selected, (selected.modes?.availableModes ?? []).count > 0 {
                AIProviderSettingsSelectionRow(
                    title: "模式",
                    value: config.acpMode.isEmpty
                        ? "跟随默认"
                        : optionName(config.acpMode, in: selected.modes?.availableModes ?? []),
                    placeholder: config.acpMode.isEmpty,
                    identifier: "ai-provider-role-\(role.rawValue)-mode"
                ) { picker = .mode(role) }
            }
            if selected != nil, !thoughtLevelOptions(role).isEmpty {
                AIProviderSettingsSelectionRow(
                    title: "思考等级",
                    value: config.acpThoughtLevel.isEmpty
                        ? "跟随默认"
                        : optionName(config.acpThoughtLevel, in: thoughtLevelOptions(role)),
                    placeholder: config.acpThoughtLevel.isEmpty,
                    identifier: "ai-provider-role-\(role.rawValue)-thought-level"
                ) { picker = .thoughtLevel(role) }
            }
            thoughtLevelStatus(role)
        }
    }

    @ViewBuilder
    private func thoughtLevelStatus(_ role: AIProviderRole) -> some View {
        let config = configs[role.rawValue] ?? AIProviderRoleConfig()
        if let aiProvider = aiProviderPool(for: role).first(where: { $0.aiProviderId == config.aiProviderId }) {
            let modelID = effectiveModelID(role)
            if !modelID.isEmpty {
                if thoughtLevels.isLoading(aiProviderType: aiProvider.type, modelID: modelID) {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small).tint(QuartetTheme.secondaryText)
                        Text("正在读取该模型的思考等级…")
                            .font(.quartet(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                    }
                }
                if let detail = thoughtLevels.error(aiProviderType: aiProvider.type, modelID: modelID) {
                    AIProviderSettingsMessageView(kind: .failure, text: detail)
                }
            }
        }
    }

    @ViewBuilder
    private func pickerSheet(_ target: AIProviderRolePickerTarget) -> some View {
        let role = target.role
        let config = configs[role.rawValue] ?? AIProviderRoleConfig()
        let pool = aiProviderPool(for: role)
        let selected = pool.first { $0.aiProviderId == config.aiProviderId }
        switch target {
        case .aiProvider:
            QuartetChoiceSheet(
                title: "选择 AI 提供商",
                choices: aiProviderChoices(role),
                selection: Binding(
                    get: { config.aiProviderId },
                    set: { newValue in selectAIProvider(role, aiProviderId: newValue) }
                ),
                accessibilityPrefix: "ai-provider-role-\(role.rawValue)-ai-provider-option"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
            .task { await loadAIProviderUsageSummaries(role) }
        case .model:
            QuartetChoiceSheet(
                title: "选择模型",
                choices: (selected?.models?.availableModels ?? []).map {
                    QuartetChoice(id: $0.modelId, title: $0.name, detail: $0.description)
                },
                selection: Binding(
                    get: { effectiveModelID(role) },
                    set: { newValue in
                        updateConfig(role) { current in
                            current.modelId = newValue
                            current.acpThoughtLevel = ""
                        }
                    }
                ),
                accessibilityPrefix: "ai-provider-role-\(role.rawValue)-model-option"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        case .mode:
            QuartetChoiceSheet(
                title: "选择模式",
                choices: [QuartetChoice(id: "", title: "跟随默认")]
                    + (selected?.modes?.availableModes ?? []).map {
                        QuartetChoice(id: $0.id, title: $0.name, detail: $0.description)
                    },
                selection: Binding(
                    get: { config.acpMode },
                    set: { newValue in updateConfig(role) { $0.acpMode = newValue } }
                ),
                accessibilityPrefix: "ai-provider-role-\(role.rawValue)-mode-option"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        case .thoughtLevel:
            QuartetChoiceSheet(
                title: "选择思考等级",
                choices: [QuartetChoice(id: "", title: "跟随默认")]
                    + thoughtLevelOptions(role).map {
                        QuartetChoice(id: $0.id, title: $0.name, detail: $0.description)
                    },
                selection: Binding(
                    get: { config.acpThoughtLevel },
                    set: { newValue in updateConfig(role) { $0.acpThoughtLevel = newValue } }
                ),
                accessibilityPrefix: "ai-provider-role-\(role.rawValue)-thought-level-option"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
    }

    // MARK: 选项

    private func aiProviderPool(for role: AIProviderRole) -> [AIProviderSummary] {
        guard role.requiresHeadlessPrint else { return aiProviders }
        return aiProviders.filter { headlessAIProviderIDs.contains($0.aiProviderId) }
    }

    /// 保存过但当前不可用的 AI 提供商仍然列出来，避免用户看不到已生效的配置。
    private func aiProviderChoices(_ role: AIProviderRole) -> [QuartetChoice] {
        let config = configs[role.rawValue] ?? AIProviderRoleConfig()
        let pool = aiProviderPool(for: role)
        var choices = [QuartetChoice(id: "", title: "未设置")]
        if !config.aiProviderId.isEmpty, !pool.contains(where: { $0.aiProviderId == config.aiProviderId }) {
            choices.append(QuartetChoice(id: config.aiProviderId, title: config.aiProviderId, detail: "当前不可用"))
        }
        choices.append(contentsOf: pool.map { aiProvider in
            .aiProvider(
                id: aiProvider.aiProviderId,
                title: aiProvider.displayName.isEmpty ? aiProvider.aiProviderId : aiProvider.displayName,
                command: aiProvider.aiProviderId,
                usage: aiProviderUsageSummaries.summary(aiProvider: aiProvider),
                retry: { Task { await loadAIProviderUsageSummaries(role) } }
            )
        })
        return choices
    }

    /// 打开“选择 AI 提供商”弹窗时读取每个 AI 提供商的版本号与用量：先出缓存，再后台刷新。
    /// 失败不占用节流窗口，所以行内“重试”按钮直接再调一次。
    private func loadAIProviderUsageSummaries(_ role: AIProviderRole) async {
        await aiProviderUsageSummaries.load(aiProviders: aiProviderPool(for: role), model: model)
    }

    private func aiProviderDisplayName(_ aiProviderId: String, pool: [AIProviderSummary]) -> String {
        guard !aiProviderId.isEmpty else { return "未设置".localizedForApp }
        guard let aiProvider = pool.first(where: { $0.aiProviderId == aiProviderId }) else { return aiProviderId }
        return aiProvider.displayName.isEmpty ? aiProvider.aiProviderId : aiProvider.displayName
    }

    private func effectiveModelID(_ role: AIProviderRole) -> String {
        let config = configs[role.rawValue] ?? AIProviderRoleConfig()
        if !config.modelId.isEmpty { return config.modelId }
        let pool = aiProviderPool(for: role)
        return pool.first { $0.aiProviderId == config.aiProviderId }?.models?.currentModelId ?? ""
    }

    private func modelName(_ modelID: String, aiProvider: AIProviderSummary) -> String {
        guard !modelID.isEmpty else { return "未设置".localizedForApp }
        return aiProvider.models?.availableModels.first { $0.modelId == modelID }?.name ?? modelID
    }

    private func optionName(_ optionID: String, in options: [AIProviderOption]) -> String {
        options.first { $0.id == optionID }?.name ?? optionID
    }

    private func thoughtLevelOptions(_ role: AIProviderRole) -> [AIProviderOption] {
        let config = configs[role.rawValue] ?? AIProviderRoleConfig()
        guard let aiProvider = aiProviderPool(for: role).first(where: { $0.aiProviderId == config.aiProviderId }) else { return [] }
        let modelID = effectiveModelID(role)
        guard !modelID.isEmpty else { return [] }
        return thoughtLevels.state(aiProviderType: aiProvider.type, modelID: modelID)?.availableThoughtLevels ?? []
    }

    // MARK: 编辑

    private func updateConfig(_ role: AIProviderRole, _ transform: (inout AIProviderRoleConfig) -> Void) {
        var current = configs[role.rawValue] ?? AIProviderRoleConfig()
        transform(&current)
        configs[role.rawValue] = current
        message = nil
        refreshThoughtLevels(role)
    }

    /// 换 AI 提供商时按新 AI 提供商的当前值重置模型 / 模式 / 思考等级，避免留下不匹配的组合。
    private func selectAIProvider(_ role: AIProviderRole, aiProviderId: String) {
        let pool = aiProviderPool(for: role)
        guard let aiProvider = pool.first(where: { $0.aiProviderId == aiProviderId }) else {
            configs[role.rawValue] = AIProviderRoleConfig(aiProviderId: aiProviderId)
            message = nil
            return
        }
        configs[role.rawValue] = AIProviderRoleConfig(
            aiProviderId: aiProviderId,
            modelId: aiProvider.models?.currentModelId ?? aiProvider.modelId,
            acpMode: role.supportsMode ? (aiProvider.modes?.currentModeId ?? "") : "",
            acpThoughtLevel: aiProvider.thoughtLevels?.currentThoughtLevelId ?? ""
        )
        message = nil
        refreshThoughtLevels(role)
    }

    private func refreshThoughtLevels(_ role: AIProviderRole) {
        let config = configs[role.rawValue] ?? AIProviderRoleConfig()
        guard let aiProvider = aiProviderPool(for: role).first(where: { $0.aiProviderId == config.aiProviderId }) else { return }
        let modelID = effectiveModelID(role)
        guard !modelID.isEmpty else { return }
        thoughtLevels.load(
            aiProviderType: aiProvider.type,
            modelID: modelID,
            fallback: modelID == aiProvider.models?.currentModelId ? aiProvider.thoughtLevels : nil,
            using: model
        )
    }

    // MARK: 数据

    private func initialLoad() async {
        guard aiProviders.isEmpty else { return }
        await load()
    }

    private func load() async {
        isLoading = true
        loadError = ""
        message = nil
        do {
            if model.isRunningUITests {
                async let aiProviderRequest = model.aiProviderCatalog()
                async let catalogRequest = model.managedAIProviderCatalogItems()
                let (aiProviderList, catalogItems) = try await (aiProviderRequest, catalogRequest)
                aiProviders = aiProviderList.filter(\.available)
                headlessAIProviderIDs = Set(catalogItems.filter(\.supportsHeadlessPrint).map(\.aiProviderId))
                let fixture = AIProviderRoleConfig(
                    aiProviderId: aiProviders.first?.aiProviderId ?? "",
                    modelId: aiProviders.first?.models?.currentModelId ?? "",
                    acpMode: "default",
                    acpThoughtLevel: "medium"
                )
                configs = Dictionary(uniqueKeysWithValues: AIProviderRole.allCases.map { ($0.rawValue, fixture) })
            } else {
                let client = try model.apiClient()
                async let aiProviderRequest = client.aiProviders()
                async let catalogRequest = client.aiProviderCatalogItems()
                async let titleRequest = client.titleGenerationAIProvider()
                async let groupRequest = client.groupReplyAIProvider()
                async let imRequest = client.imSessionAIProvider()
                let (aiProviderResponse, catalogResponse, titleResponse, groupResponse, imResponse) =
                    try await (aiProviderRequest, catalogRequest, titleRequest, groupRequest, imRequest)

                aiProviders = aiProviderResponse.aiProviderList.filter(\.available)
                headlessAIProviderIDs = Set(
                    (catalogResponse.aiProviders ?? [])
                        .filter(\.supportsHeadlessPrint)
                        .map(\.aiProviderId)
                )
                configs = [
                    AIProviderRole.title.rawValue: titleResponse.config ?? AIProviderRoleConfig(),
                    AIProviderRole.groupReply.rawValue: groupResponse.config ?? AIProviderRoleConfig(),
                    AIProviderRole.imSession.rawValue: imResponse.config ?? AIProviderRoleConfig(),
                ]
            }
            for role in AIProviderRole.allCases { refreshThoughtLevels(role) }
        } catch {
            loadError = aiProviderSettingsErrorDetail(error)
        }
        isLoading = false
    }

    private func save() {
        isSaving = true
        message = nil
        let titleConfig = configs[AIProviderRole.title.rawValue] ?? AIProviderRoleConfig()
        let groupConfig = configs[AIProviderRole.groupReply.rawValue] ?? AIProviderRoleConfig()
        let imConfig = configs[AIProviderRole.imSession.rawValue] ?? AIProviderRoleConfig()
        Task { @MainActor in
            var failures: [String] = []
            do {
                _ = try await model.apiClient().saveTitleGenerationAIProvider(titleConfig)
            } catch {
                failures.append("\(AIProviderRole.title.title.localizedForApp)：\(aiProviderSettingsErrorDetail(error))")
            }
            do {
                _ = try await model.apiClient().saveGroupReplyAIProvider(groupConfig)
            } catch {
                failures.append("\(AIProviderRole.groupReply.title.localizedForApp)：\(aiProviderSettingsErrorDetail(error))")
            }
            do {
                _ = try await model.apiClient().saveIMSessionAIProvider(imConfig)
            } catch {
                failures.append("\(AIProviderRole.imSession.title.localizedForApp)：\(aiProviderSettingsErrorDetail(error))")
            }
            if failures.isEmpty {
                message = .success("已保存".localizedForApp)
            } else {
                message = .failure(failures.joined(separator: "\n"))
            }
            isSaving = false
        }
    }
}
