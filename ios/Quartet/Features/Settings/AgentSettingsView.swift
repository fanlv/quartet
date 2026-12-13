import PhotosUI
import SwiftUI

private enum AgentEditorPicker: String, Identifiable {
    case directory
    case aiProvider
    case model
    case thoughtLevel

    var id: String { rawValue }
}

private enum AgentPendingAction {
    case edit(AgentSummary)
    case setMain(AgentSummary)
    case delete(AgentSummary)
}

@MainActor
struct AgentSettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    @State private var agents: [AgentSummary] = []
    @State private var aiProviders: [AIProviderSummary] = []
    @State private var defaultWorkdir = ""
    @State private var isLoading = true
    @State private var isWorking = false
    @State private var loadError = ""
    @State private var supportError = ""
    @State private var agentWarnings: [String] = []
    @State private var message: AIProviderSettingsMessage?
    @State private var isCreating = false
    @State private var editingAgent: AgentDetails?
    @State private var actionAgent: AgentSummary?
    @State private var pendingAction: AgentPendingAction?
    @State private var deletingAgent: AgentSummary?

    private var canWrite: Bool { model.can("config.write") }

    var body: some View {
        Group {
            if isLoading && agents.isEmpty {
                AIProviderSettingsLoadingView(title: "正在加载 Agent…")
            } else if agents.isEmpty && !loadError.isEmpty {
                AIProviderSettingsLoadFailure(detail: loadError) { Task { await load() } }
            } else {
                content
            }
        }
        .background(QuartetTheme.canvas)
        .task { await initialLoad() }
        .onChange(of: model.connectionRevision) { _, _ in
            guard scenePhase == .active, !isLoading, !isWorking, editingAgent == nil, !isCreating else { return }
            Task { await load() }
        }
        .toolbar {
            if canWrite {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { isCreating = true } label: {
                        Image(systemName: "plus")
                    }
                    .disabled(isWorking)
                    .accessibilityLabel("新建 Agent")
                    .accessibilityIdentifier("agent-settings-add")
                }
                .sharedBackgroundVisibility(.hidden)
            }
        }
        .sheet(isPresented: $isCreating) {
            AgentEditorView(
                agent: nil,
                aiProviders: aiProviders,
                suggestedWorkdir: defaultWorkdir,
                onSaved: applySavedAgent
            )
            .presentationDetents([.large])
            .quartetSheetStyle()
        }
        .sheet(item: $editingAgent) { agent in
            AgentEditorView(
                agent: agent,
                aiProviders: aiProviders,
                suggestedWorkdir: defaultWorkdir,
                onSaved: applySavedAgent
            )
            .presentationDetents([.large])
            .quartetSheetStyle()
        }
        .sheet(item: $actionAgent, onDismiss: { applyPendingAction() }) { agent in
            AgentActionsSheet(
                agent: agent,
                onEdit: {
                    pendingAction = .edit(agent)
                    actionAgent = nil
                },
                onSetMain: agent.isMainAgent ? nil : {
                    pendingAction = .setMain(agent)
                    actionAgent = nil
                },
                onDelete: agent.isMainAgent ? nil : {
                    pendingAction = .delete(agent)
                    actionAgent = nil
                }
            )
            .presentationDetents([.medium])
            .quartetSheetStyle()
        }
        .alert("删除 Agent？", isPresented: deleteAlertBinding) {
            Button("关闭", role: .cancel) { deletingAgent = nil }
            Button("删除", role: .destructive) { deleteSelectedAgent() }
        } message: {
            if let agent = deletingAgent {
                Text(AppLanguage.localizedFormat(
                    "删除“%@”？已有对话将保留。",
                    agent.displayName
                ))
            }
        }
    }

    private var content: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                overviewCard

                if !loadError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: loadError)
                }
                if !supportError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: supportError)
                }
                if !agentWarnings.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: agentWarnings.joined(separator: "\n\n"))
                }
                if let message {
                    AIProviderSettingsMessageView(message)
                        .accessibilityIdentifier("agent-settings-feedback")
                }

                if agents.isEmpty {
                    emptyCard
                } else {
                    ForEach(Array(agents.enumerated()), id: \.element.id) { index, agent in
                        agentCard(agent, index: index)
                    }
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .refreshable { await load() }
    }

    private var overviewCard: some View {
        AIProviderSettingsCard("Agent", systemImage: "folder.badge.gearshape") {
            if canWrite {
                Button { regenerateColors() } label: {
                    HStack(spacing: 8) {
                        if isWorking { ProgressView().tint(QuartetTheme.accent) }
                        Label("重新生成颜色", systemImage: "arrow.triangle.2.circlepath")
                    }
                    .font(.quartet(.control, weight: .semibold))
                    .foregroundStyle(QuartetTheme.accentDeep)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 46)
                    .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(isWorking || agents.isEmpty)
                .opacity(isWorking || agents.isEmpty ? 0.45 : 1)
                .accessibilityIdentifier("agent-settings-regenerate-colors")
            } else {
                aiProviderSettingsHint("当前账号只能查看 Agent。")
            }
        }
    }

    private var emptyCard: some View {
        AIProviderSettingsCard {
            ContentUnavailableView {
                Label("暂无 Agent", systemImage: "folder")
                    .font(.quartet(.control, weight: .semibold))
            } actions: {
                if canWrite {
                    Button("新建 Agent") { isCreating = true }
                        .buttonStyle(.borderedProminent)
                        .tint(QuartetTheme.accent)
                }
            }
        }
    }

    private func agentCard(_ agent: AgentSummary, index: Int) -> some View {
        AIProviderSettingsCard {
            Button {
                openAgent(agent.id)
            } label: {
                HStack(alignment: .top, spacing: 12) {
                    AgentAvatarView(name: agent.displayName, url: agent.avatarUrl, tint: QuartetTheme.agentTint(agent), size: 36)

                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 8) {
                            Text(agent.displayName)
                                .font(.quartet(.control, weight: .semibold))
                                .foregroundStyle(QuartetTheme.primaryText)
                                .multilineTextAlignment(.leading)
                            if agent.isMainAgent {
                                Text("主 Agent")
                                    .font(.quartet(.compact, weight: .bold))
                                    .foregroundStyle(QuartetTheme.accentDeep)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(QuartetTheme.accent.opacity(0.1), in: Capsule())
                            }
                        }

                        Text(agent.workdir.isEmpty ? "未设置本机目录".localizedForApp : agent.workdir)
                            .font(.quartet(.detail, design: .monospaced))
                            .foregroundStyle(QuartetTheme.secondaryText)
                            .lineLimit(2)
                            .truncationMode(.middle)
                            .multilineTextAlignment(.leading)

                        if !agent.description.isEmpty {
                            Text(agent.description)
                                .font(.quartet(.detail))
                                .foregroundStyle(QuartetTheme.secondaryText)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }

                        if !agentDefaultSummary(agent).isEmpty {
                            Text(agentDefaultSummary(agent))
                                .font(.quartet(.compact))
                                .foregroundStyle(QuartetTheme.secondaryText)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Image(systemName: "chevron.right")
                        .font(.quartet(.compact, weight: .bold))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .padding(.top, 3)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isWorking)
            .accessibilityIdentifier("agent-settings-row-\(agent.id)")

            if canWrite {
                aiProviderSettingsDivider()
                HStack(spacing: 8) {
                    agentActionButton(
                        title: agent.favorite ? "取消收藏" : "收藏",
                        systemImage: agent.favorite ? "star.fill" : "star",
                        tint: agent.favorite ? QuartetTheme.warning : QuartetTheme.secondaryText,
                        identifier: "agent-settings-favorite-\(agent.id)",
                        disabled: isWorking
                    ) { toggleFavorite(agent) }

                    Spacer(minLength: 4)

                    agentActionButton(
                        title: "上移",
                        systemImage: "arrow.up",
                        identifier: "agent-settings-move-up-\(agent.id)",
                        disabled: isWorking || !canMove(agent, at: index, offset: -1)
                    ) { moveAgent(at: index, offset: -1) }

                    agentActionButton(
                        title: "下移",
                        systemImage: "arrow.down",
                        identifier: "agent-settings-move-down-\(agent.id)",
                        disabled: isWorking || !canMove(agent, at: index, offset: 1)
                    ) { moveAgent(at: index, offset: 1) }

                    Button {
                        actionAgent = agent
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.quartet(.control, weight: .semibold))
                            .foregroundStyle(QuartetTheme.primaryText)
                            .frame(width: 40, height: 40)
                            .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(isWorking)
                    .accessibilityLabel("更多操作")
                    .accessibilityIdentifier("agent-settings-more-\(agent.id)")
                }
            }
        }
    }

    private func agentActionButton(
        title: String,
        systemImage: String,
        tint: Color = QuartetTheme.primaryText,
        identifier: String,
        disabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 40, height: 40)
                .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.4 : 1)
        .accessibilityLabel(title.localizedForApp)
        .accessibilityIdentifier(identifier)
    }

    private var deleteAlertBinding: Binding<Bool> {
        Binding(
            get: { deletingAgent != nil },
            set: { if !$0 { deletingAgent = nil } }
        )
    }

    private func applyPendingAction() {
        guard let pendingAction else { return }
        self.pendingAction = nil
        switch pendingAction {
        case .edit(let agent):
            openAgent(agent.id)
        case .setMain(let agent):
            setMainAgent(agent)
        case .delete(let agent):
            deletingAgent = agent
        }
    }

    private func initialLoad() async {
        guard agents.isEmpty else { return }
        await load()
    }

    private func load() async {
        guard !isWorking else { return }
        isLoading = true
        loadError = ""
        supportError = ""
        message = nil
        do {
            let client = try model.apiClient()
            let response = try await client.agents()
            applyAgentList(response)
            isLoading = false

            var supportFailures: [String] = []
            do {
                let response = try await client.defaultAgentWorkdir()
                defaultWorkdir = response.workdir
            } catch {
                supportFailures.append(aiProviderSettingsErrorDetail(error))
            }
            if model.can("ai-provider.read") {
                do {
                    aiProviders = try await client.aiProviders().aiProviderList.filter(\.available)
                } catch {
                    aiProviders = []
                    supportFailures.append(aiProviderSettingsErrorDetail(error))
                }
            }
            supportError = supportFailures.joined(separator: "\n\n")
        } catch is CancellationError {
            return
        } catch {
            loadError = aiProviderSettingsErrorDetail(error)
            isLoading = false
        }
    }

    private func applyAgentList(_ response: AgentsResponse) {
        agents = response.agents
        agentWarnings = response.warnings ?? []
        model.applyAgentSnapshot(response.agents)
    }

    private func applySavedAgent(_ saved: AgentSummary) {
        if let index = agents.firstIndex(where: { $0.id == saved.id }) {
            agents[index] = saved
        } else {
            agents.append(saved)
        }
        agents = sorted(agents)
        model.applyAgentSnapshot(agents)
        message = .success("Agent 已保存".localizedForApp)
    }

    private func openAgent(_ id: String) {
        performMutation { client in
            self.editingAgent = try await client.agent(id: id)
        }
    }

    private func toggleFavorite(_ agent: AgentSummary) {
        performMutation { client in
            let response = try await client.setAgentFavorite(id: agent.id, favorite: !agent.favorite)
            self.applyAgentList(response)
            self.message = .success((agent.favorite ? "已取消收藏" : "已收藏").localizedForApp)
        }
    }

    private func setMainAgent(_ agent: AgentSummary) {
        performMutation { client in
            let response = try await client.setMainAgent(id: agent.id)
            self.applyAgentList(response)
            self.message = .success("主 Agent 已更新".localizedForApp)
        }
    }

    private func canMove(_ agent: AgentSummary, at index: Int, offset: Int) -> Bool {
        let target = index + offset
        guard agents.indices.contains(target) else { return false }
        return !agent.isMainAgent && !agents[target].isMainAgent
            && agents[target].favorite == agent.favorite
    }

    private func moveAgent(at index: Int, offset: Int) {
        let target = index + offset
        guard agents.indices.contains(index), canMove(agents[index], at: index, offset: offset) else { return }
        var reordered = agents
        reordered.swapAt(index, target)
        performMutation { client in
            let response = try await client.reorderAgents(reordered.map(\.id))
            self.applyAgentList(response)
            self.message = .success("Agent 顺序已更新".localizedForApp)
        }
    }

    private func regenerateColors() {
        performMutation { client in
            let response = try await client.regenerateAgentColors()
            self.applyAgentList(response)
            self.message = .success("Agent 颜色已重新生成".localizedForApp)
        }
    }

    private func deleteSelectedAgent() {
        guard let agent = deletingAgent, !agent.isMainAgent else { return }
        deletingAgent = nil
        performMutation { client in
            try await client.deleteAgent(id: agent.id)
            let response = try await client.agents()
            self.applyAgentList(response)
            self.message = .success("Agent 已删除".localizedForApp)
            await self.model.refreshDashboard(
                userInitiated: false,
                presentFailure: false,
                disconnectOnFailure: false
            )
        }
    }

    private func performMutation(_ operation: @escaping @MainActor (APIClient) async throws -> Void) {
        guard !isWorking else { return }
        isWorking = true
        message = nil
        Task { @MainActor in
            defer { isWorking = false }
            do {
                try await operation(model.apiClient())
            } catch is CancellationError {
                return
            } catch {
                message = .failure(aiProviderSettingsErrorDetail(error))
            }
        }
    }

    private func agentDefaultSummary(_ agent: AgentSummary) -> String {
        let aiProvider = agent.defaultAIProvider?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let model = agent.defaultModel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !aiProvider.isEmpty || !model.isEmpty else { return "" }
        let aiProviderName = aiProviders.first { $0.aiProviderId == aiProvider || $0.type == aiProvider }?.displayName
        return AppLanguage.localizedFormat(
            "默认：%@ / %@",
            aiProviderName?.isEmpty == false ? aiProviderName! : (aiProvider.isEmpty ? "—" : aiProvider),
            model.isEmpty ? "—" : model
        )
    }

    private func sorted(_ list: [AgentSummary]) -> [AgentSummary] {
        list.sorted { lhs, rhs in
            if lhs.isMainAgent != rhs.isMainAgent { return lhs.isMainAgent }
            if lhs.favorite != rhs.favorite { return lhs.favorite }
            if lhs.sortOrder != rhs.sortOrder { return lhs.sortOrder < rhs.sortOrder }
            if lhs.createdAt != rhs.createdAt { return lhs.createdAt < rhs.createdAt }
            return lhs.id < rhs.id
        }
    }
}

@MainActor
private struct AgentEditorView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    let agent: AgentSummary?
    let aiProviders: [AIProviderSummary]
    let suggestedWorkdir: String
    let onSaved: (AgentSummary) -> Void

    @State private var title: String
    @State private var agentDescription: String
    @State private var workdir: String
    @State private var defaultAIProviderID: String
    @State private var defaultModelID: String
    @State private var defaultThoughtLevel: String
    @State private var instructions: String
    @State private var avatarSelection: PhotosPickerItem?
    @State private var avatarData: Data?
    @State private var isLoadingAvatar = false
    @State private var thoughtLevels: AIProviderThoughtLevelState?
    @State private var isLoadingThoughtLevels = false
    @State private var thoughtLevelError = ""
    @State private var picker: AgentEditorPicker?
    @State private var isSaving = false
    @State private var message: AIProviderSettingsMessage?

    init(
        agent: AgentDetails?,
        aiProviders: [AIProviderSummary],
        suggestedWorkdir: String,
        onSaved: @escaping (AgentSummary) -> Void
    ) {
        let summary = agent?.summary
        self.agent = summary
        self.aiProviders = aiProviders
        self.suggestedWorkdir = suggestedWorkdir
        self.onSaved = onSaved
        _title = State(initialValue: summary?.title ?? "")
        _agentDescription = State(initialValue: summary?.description ?? "")
        _workdir = State(initialValue: summary?.workdir ?? suggestedWorkdir)
        _defaultAIProviderID = State(initialValue: summary?.defaultAIProvider ?? "")
        _defaultModelID = State(initialValue: summary?.defaultModel ?? "")
        _defaultThoughtLevel = State(initialValue: summary?.defaultThoughtLevel ?? "")
        _instructions = State(initialValue: agent?.instructions ?? "")
    }

    private var isEditing: Bool { agent != nil }
    private var canWrite: Bool { model.can("config.write") }
    private var canBrowseDirectories: Bool { model.can("file.read") }
    private var selectedAIProvider: AIProviderSummary? {
        aiProviders.first { $0.aiProviderId == defaultAIProviderID || $0.type == defaultAIProviderID }
    }
    private var canSelectAIProviderDefaults: Bool { model.can("ai-provider.read") && !aiProviders.isEmpty }
    private var availableModels: [AIProviderModel] { selectedAIProvider?.models?.availableModels ?? [] }
    private var thoughtLevelModelID: String {
        if !defaultModelID.isEmpty { return defaultModelID }
        return selectedAIProvider?.models?.currentModelId ?? selectedAIProvider?.modelId ?? ""
    }
    private var avatarURL: String? {
        avatarData == nil ? agent?.avatarUrl : nil
    }
    private var canSave: Bool {
        canWrite && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !isSaving && !isLoadingAvatar
    }
    private var browseStartPath: String {
        let current = workdir.trimmingCharacters(in: .whitespacesAndNewlines)
        return current.isEmpty ? suggestedWorkdir : current
    }
    private var directoryBrowseRoot: String {
        let suggested = suggestedWorkdir.trimmingCharacters(in: .whitespacesAndNewlines)
        let current = browseStartPath
        guard !suggested.isEmpty else { return current }
        return current == suggested || current.hasPrefix(suggested + "/") ? suggested : current
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    detailsCard
                        .disabled(!canWrite || isSaving)
                    defaultsCard
                        .disabled(!canWrite || isSaving)
                    instructionsCard
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle(canWrite ? (isEditing ? "编辑 Agent" : "新建 Agent") : "Agent")
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if canWrite {
                    AIProviderSettingsSaveBar(
                        title: isEditing ? "保存 Agent" : "创建 Agent",
                        savingTitle: "正在保存…",
                        isSaving: isSaving,
                        isEnabled: canSave,
                        message: message,
                        identifier: "agent-editor-save",
                        action: save
                    )
                }
            }
        }
        .sheet(item: $picker) { target in
            pickerSheet(target)
        }
        .interactiveDismissDisabled(isSaving)
        .task { await loadSuggestedWorkdirIfNeeded() }
        .task(id: avatarSelection) { await loadAvatar(avatarSelection) }
        .task(id: [selectedAIProvider?.type ?? "", thoughtLevelModelID]) { await loadThoughtLevels() }
    }

    private var detailsCard: some View {
        AIProviderSettingsCard("基本信息", systemImage: "folder") {
            if agent?.isMainAgent == true {
                aiProviderSettingsHint("主 Agent")
            }

            let nameField = AIProviderSettingsTextField(
                title: "名称",
                text: $title,
                identifier: "agent-editor-title",
                placeholder: "Agent 名称"
            )
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .bottom, spacing: 12) {
                    avatarField.fixedSize(horizontal: true, vertical: false)
                    nameField.frame(minWidth: 180)
                }
                VStack(alignment: .leading, spacing: 8) {
                    avatarField
                    nameField
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                aiProviderSettingsFieldLabel("描述")
                TextField("可选描述".localizedForApp, text: $agentDescription, axis: .vertical)
                    .font(.quartet(.control))
                    .lineLimit(2...5)
                    .quartetSettingsField()
                    .accessibilityIdentifier("agent-editor-description")
            }

            VStack(alignment: .leading, spacing: 6) {
                aiProviderSettingsFieldLabel("本机工作目录")
                HStack(spacing: 8) {
                    TextField("/path/to/workdir", text: $workdir)
                        .font(.quartet(.control, design: .monospaced))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .quartetSettingsField()
                        .accessibilityIdentifier("agent-editor-workdir")
                    Button {
                        quartetDismissKeyboard()
                        picker = .directory
                    } label: {
                        Image(systemName: "folder")
                            .font(.quartet(.control, weight: .semibold))
                            .foregroundStyle(QuartetTheme.accentDeep)
                            .frame(width: 48, height: 48)
                            .quartetSettingsFieldSurface()
                    }
                    .buttonStyle(.plain)
                    .disabled(browseStartPath.isEmpty || !canBrowseDirectories)
                    .opacity(browseStartPath.isEmpty || !canBrowseDirectories ? 0.45 : 1)
                    .accessibilityLabel("浏览目录")
                    .accessibilityIdentifier("agent-editor-browse")
                }
                aiProviderSettingsHint(
                    canBrowseDirectories
                        ? "目录选择器浏览的是 Quartet 服务所在设备，而不是当前 iPhone。"
                        : "当前账号缺少 file.read 权限，请手动输入 Quartet 服务所在设备上的绝对目录。"
                )
            }
        }
    }

    private var avatarField: some View {
        HStack(spacing: 8) {
            AgentAvatarView(
                name: title, url: avatarURL, tint: agent.map { QuartetTheme.agentTint($0) } ?? QuartetTheme.accent,
                size: 44, preview: avatarData.flatMap { UIImage(data: $0) }
            )
            if canWrite {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { avatarActions }
                        .fixedSize(horizontal: true, vertical: false)
                    VStack(alignment: .leading, spacing: 4) { avatarActions }
                }
            }
        }
    }

    @ViewBuilder
    private var avatarActions: some View {
        PhotosPicker(selection: $avatarSelection, matching: .images) {
            Label("选择头像", systemImage: "photo")
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.bordered)
        .tint(QuartetTheme.accentDeep)
        .disabled(isLoadingAvatar)
        .accessibilityIdentifier("agent-editor-avatar")

        if avatarURL != nil || avatarData?.isEmpty == false {
            Button(role: .destructive) {
                avatarData = Data()
            } label: {
                Text("移除头像")
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .tint(QuartetTheme.failed)
            .disabled(isLoadingAvatar)
        }
    }

    private var defaultsCard: some View {
        AIProviderSettingsCard("默认运行参数", systemImage: "slider.horizontal.3") {
            AIProviderSettingsSelectionRow(
                title: "默认 AI 提供商",
                value: selectedAIProvider.map(aiProviderName) ?? (defaultAIProviderID.isEmpty ? "使用系统默认" : defaultAIProviderID),
                placeholder: defaultAIProviderID.isEmpty,
                identifier: "agent-editor-ai-provider"
            ) { picker = .aiProvider }
            .disabled(!canSelectAIProviderDefaults)
            .opacity(canSelectAIProviderDefaults ? 1 : 0.55)

            if !defaultAIProviderID.isEmpty, !availableModels.isEmpty || selectedAIProvider == nil {
                AIProviderSettingsSelectionRow(
                    title: "默认模型",
                    value: modelName(defaultModelID),
                    placeholder: defaultModelID.isEmpty,
                    identifier: "agent-editor-model"
                ) { picker = .model }
                .disabled(!canSelectAIProviderDefaults)
                .opacity(canSelectAIProviderDefaults ? 1 : 0.55)
            }

            if !defaultAIProviderID.isEmpty {
                AIProviderSettingsSelectionRow(
                    title: "默认思考级别",
                    value: thoughtLevels?.availableThoughtLevels.first { $0.id == defaultThoughtLevel }?.name
                        ?? (defaultThoughtLevel.isEmpty ? "使用 AI 提供商默认" : defaultThoughtLevel),
                    placeholder: defaultThoughtLevel.isEmpty,
                    identifier: "agent-editor-thought-level"
                ) { picker = .thoughtLevel }
                .disabled(isLoadingThoughtLevels)
                if !thoughtLevelError.isEmpty { aiProviderSettingsHint(thoughtLevelError) }
            }

            aiProviderSettingsHint("发送消息前可以改选 AI 提供商、模型和思考级别。")

            if !model.can("ai-provider.read") {
                aiProviderSettingsHint("当前账号缺少 ai-provider.read 权限，无法选择默认 AI 提供商；已有值会保持不变。")
            } else if aiProviders.isEmpty {
                aiProviderSettingsHint("当前没有可用的 AI 提供商。")
            }
        }
    }

    private var instructionsCard: some View {
        AIProviderSettingsCard {
            if canWrite {
                AIProviderSettingsTextEditor(
                    title: "AGENTS.md",
                    text: $instructions,
                    identifier: "agent-editor-instructions",
                    minHeight: 140
                )
                .disabled(isSaving)
            } else {
                aiProviderSettingsFieldLabel("AGENTS.md")
                Text(instructions)
                    .font(.quartet(.control, design: .monospaced))
                    .textSelection(.enabled)
            }
        }
    }

    @ViewBuilder
    private func pickerSheet(_ target: AgentEditorPicker) -> some View {
        switch target {
        case .directory:
            DirectoryPathPickerView(
                variableName: "工作目录",
                rootDirectory: directoryBrowseRoot,
                initialPath: browseStartPath,
                allowsFileSelection: false,
                navigationTitle: "选择工作目录",
                rootLabel: "浏览根目录",
                accessibilityIdentifierPrefix: "agent-directory-picker"
            ) { path in
                workdir = path
            }
            .presentationDetents([.large])
            .quartetSheetStyle()
        case .aiProvider:
            QuartetChoiceSheet(
                title: "选择默认 AI 提供商",
                choices: [QuartetChoice(id: "", title: "使用系统默认")]
                    + aiProviders.map { QuartetChoice(id: $0.aiProviderId, title: aiProviderName($0), detail: $0.aiProviderId) },
                selection: Binding(
                    get: { selectedAIProvider?.aiProviderId ?? defaultAIProviderID },
                    set: { selection in
                        guard selection != (selectedAIProvider?.aiProviderId ?? defaultAIProviderID) else { return }
                        defaultModelID = ""
                        defaultThoughtLevel = ""
                        defaultAIProviderID = selection
                    }
                ),
                accessibilityPrefix: "agent-editor-ai-provider-choice"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        case .model:
            QuartetChoiceSheet(
                title: "选择默认模型",
                choices: [QuartetChoice(id: "", title: "使用 AI 提供商默认")]
                    + availableModels.map { QuartetChoice(id: $0.modelId, title: $0.name, detail: $0.description) },
                selection: Binding(
                    get: { defaultModelID },
                    set: { selection in
                        if selection != defaultModelID { defaultThoughtLevel = "" }
                        defaultModelID = selection
                    }
                ),
                accessibilityPrefix: "agent-editor-model-choice"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        case .thoughtLevel:
            QuartetChoiceSheet(
                title: "默认思考级别",
                choices: [QuartetChoice(id: "", title: "使用 AI 提供商默认")]
                    + (thoughtLevels?.availableThoughtLevels ?? []).map { QuartetChoice(id: $0.id, title: $0.name, detail: $0.description) },
                selection: $defaultThoughtLevel,
                accessibilityPrefix: "agent-editor-thought-level-choice"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
    }

    private func save() {
        guard canSave else { return }
        isSaving = true
        message = nil
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanDescription = agentDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanWorkdir = workdir.trimmingCharacters(in: .whitespacesAndNewlines)
        Task { @MainActor in
            do {
                let client = try model.apiClient()
                let saved = try await client.saveAgent(id: agent?.id, body: SaveAgentRequest(
                    expectedVersion: agent?.version,
                    title: cleanTitle,
                    description: cleanDescription,
                    workdir: cleanWorkdir,
                    defaultAIProvider: defaultAIProviderID,
                    defaultModel: defaultModelID,
                    defaultThoughtLevel: defaultThoughtLevel,
                    instructions: instructions,
                    avatarBase64: avatarData?.base64EncodedString()
                ))
                onSaved(saved.summary)
                dismiss()
            } catch is CancellationError {
                return
            } catch {
                message = .failure(aiProviderSettingsErrorDetail(error))
                isSaving = false
            }
        }
    }

    private func loadSuggestedWorkdirIfNeeded() async {
        guard agent == nil, workdir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        do {
            let response = try await model.apiClient().defaultAgentWorkdir()
            guard workdir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            workdir = response.workdir
        } catch is CancellationError {
            return
        } catch {
            message = .failure(aiProviderSettingsErrorDetail(error))
        }
    }

    private func loadAvatar(_ selection: PhotosPickerItem?) async {
        guard let selection else { return }
        isLoadingAvatar = true
        message = nil
        defer {
            isLoadingAvatar = false
            avatarSelection = nil
        }
        do {
            guard let data = try await selection.loadTransferable(type: Data.self), let image = UIImage(data: data) else {
                throw APIError(summary: "图片数据无效", detail: "无法读取所选头像。".localizedForApp)
            }
            try Task.checkCancellation()
            avatarData = try ChatAttachmentProcessor.prepareImageUpload(image: image).data
        } catch is CancellationError {
            return
        } catch {
            message = .failure(aiProviderSettingsErrorDetail(error))
        }
    }

    private func loadThoughtLevels() async {
        thoughtLevels = nil
        thoughtLevelError = ""
        isLoadingThoughtLevels = false
        guard canWrite, let provider = selectedAIProvider, !thoughtLevelModelID.isEmpty else { return }
        isLoadingThoughtLevels = true
        defer { if !Task.isCancelled { isLoadingThoughtLevels = false } }
        do {
            let response = try await model.relinkACPThoughtLevels(aiProviderType: provider.type, modelID: thoughtLevelModelID)
            try Task.checkCancellation()
            thoughtLevels = response
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            thoughtLevelError = aiProviderSettingsErrorDetail(error)
        }
    }

    private func aiProviderName(_ aiProvider: AIProviderSummary) -> String {
        aiProvider.displayName.isEmpty ? aiProvider.aiProviderId : aiProvider.displayName
    }

    private func modelName(_ id: String) -> String {
        guard !id.isEmpty else { return "使用 AI 提供商默认" }
        return availableModels.first { $0.modelId == id }?.name ?? id
    }
}

private struct AgentActionsSheet: View {
    let agent: AgentSummary
    let onEdit: () -> Void
    let onSetMain: (() -> Void)?
    let onDelete: (() -> Void)?

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                actionRow(
                    title: "编辑 Agent",
                    detail: "名称、目录与默认参数".localizedForApp,
                    systemImage: "pencil",
                    tint: QuartetTheme.accentDeep,
                    identifier: "agent-action-edit",
                    action: onEdit
                )
                .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .stroke(QuartetTheme.divider.opacity(0.8), lineWidth: 1)
                }

                if let onSetMain {
                    actionRow(
                        title: "设为主 Agent",
                        detail: "用于群聊直接发送和全局新建对话".localizedForApp,
                        systemImage: "person.crop.circle.badge.checkmark",
                        tint: QuartetTheme.accentDeep,
                        identifier: "agent-action-set-main",
                        action: onSetMain
                    )
                    .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .stroke(QuartetTheme.divider.opacity(0.8), lineWidth: 1)
                    }
                }

                if let onDelete {
                    actionRow(
                        title: "删除",
                        detail: "已有对话将保留".localizedForApp,
                        systemImage: "trash.fill",
                        tint: QuartetTheme.failed,
                        isDestructive: true,
                        identifier: "agent-action-delete",
                        action: onDelete
                    )
                    .background(QuartetTheme.failed.opacity(0.07), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .stroke(QuartetTheme.failed.opacity(0.18), lineWidth: 1)
                    }
                }

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .background(QuartetTheme.canvas)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text(agent.displayName)
                        .font(.quartet(.regular, weight: .semibold))
                        .foregroundStyle(QuartetTheme.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .accessibilityAddTraits(.isHeader)
                }
            }
        }
    }

    private func actionRow(
        title: String,
        detail: String,
        systemImage: String,
        tint: Color,
        isDestructive: Bool = false,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(role: isDestructive ? .destructive : nil, action: action) {
            HStack(spacing: 12) {
                Image(systemName: systemImage)
                    .font(.quartet(.control, weight: .semibold))
                    .foregroundStyle(tint)
                    .frame(width: 38, height: 38)
                    .background(tint.opacity(0.11), in: Circle())

                VStack(alignment: .leading, spacing: 3) {
                    Text(title.localizedForApp)
                        .font(.quartet(.control, weight: .semibold))
                        .foregroundStyle(isDestructive ? QuartetTheme.failed : QuartetTheme.primaryText)
                    Text(detail)
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Image(systemName: "chevron.right")
                    .font(.quartet(.compact, weight: .bold))
                    .foregroundStyle(QuartetTheme.secondaryText.opacity(0.7))
            }
            .padding(.horizontal, 13)
            .frame(minHeight: 64)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }
}
