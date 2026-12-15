import SwiftUI

/// 预置消息的一行。`id` 只用于列表复用，`presetID` 才是提交给后端的稳定 ID。
private struct MessagePresetRow: Identifiable, Equatable {
    let id = UUID()
    var presetID: String
    var name: String
    var content: String
    var aiProviderID = ""
    var modelID = ""
    var thoughtLevelID = ""
}

private struct MessagePresetConfigurationFields: View {
    @EnvironmentObject private var model: AppModel
    @Binding var row: MessagePresetRow
    let providers: [AIProviderSummary]
    let isEditable: Bool

    @State private var picker: ChatLaunchConfigurationPicker?
    @StateObject private var linkedThoughtLevels = AIProviderThoughtLevelStore()

    private var provider: AIProviderSummary? { MessagePreset.aiProvider(in: providers, matching: row.aiProviderID) }
    private var pool: [AIProviderSummary] {
        if row.aiProviderID.isEmpty { return providers }
        return provider.map { [$0] } ?? []
    }
    private var modelID: String { row.modelID.isEmpty ? provider?.models?.currentModelId ?? "" : row.modelID }
    private var linkedLevels: AIProviderThoughtLevelState? {
        provider.flatMap { linkedThoughtLevels.state(aiProviderType: $0.type, modelID: modelID) }
    }
    private var canLinkThoughtLevels: Bool {
        isEditable && model.can("job.execute") && provider?.models != nil && !modelID.isEmpty
    }
    private var thoughtLevelError: String? {
        provider.flatMap { linkedThoughtLevels.error(aiProviderType: $0.type, modelID: modelID) }
    }

    var body: some View {
        field(.aiProvider, title: "提供商", value: $row.aiProviderID)
        field(.model, title: "模型", value: $row.modelID)
        field(.thoughtLevel, title: "思考等级", value: $row.thoughtLevelID)
            .sheet(item: $picker) { picker in
                let value = selection(for: picker)
                let options = choices(for: picker)
                QuartetChoiceSheet(
                    title: picker.title,
                    choices: [QuartetChoice(id: "", title: "保持当前")] + options,
                    selection: value,
                    accessibilityPrefix: "message-preset-\(picker.rawValue)-option",
                    statusMessage: picker == .thoughtLevel ? thoughtLevelStatus : nil
                )
                .presentationDetents([.medium, .large])
                .quartetSheetStyle()
                .task {
                    if picker == .thoughtLevel, let provider, canLinkThoughtLevels {
                        linkedThoughtLevels.load(aiProviderType: provider.type, modelID: modelID, fallback: nil, using: model)
                    }
                }
            }
        if let thoughtLevelError {
            AIProviderSettingsMessageView(kind: .failure, text: thoughtLevelError)
        }
    }

    @ViewBuilder
    private func field(_ picker: ChatLaunchConfigurationPicker, title: String, value: Binding<String>) -> some View {
        let options = choices(for: picker)
        let current = value.wrappedValue
        let identifier = "message-preset-\(picker.rawValue)-field"
        let canLoadChoices = picker == .thoughtLevel && canLinkThoughtLevels && linkedLevels == nil && thoughtLevelError == nil
        if options.isEmpty && !canLoadChoices {
            VStack(alignment: .leading, spacing: 6) {
                aiProviderSettingsFieldLabel(title)
                    .accessibilityHidden(true)
                TextField("保持当前", text: value)
                    .font(.quartet(.control))
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .quartetSettingsField()
                    .accessibilityLabel(title.localizedForApp)
                    .accessibilityIdentifier(identifier)
            }
            .disabled(!isEditable)
        } else {
            AIProviderSettingsSelectionRow(
                title: title,
                value: current.isEmpty ? "保持当前" : options.first(where: { $0.id == current })?.title ?? current,
                placeholder: current.isEmpty,
                identifier: identifier
            ) { self.picker = picker }
            .disabled(!isEditable)
        }
    }

    private var thoughtLevelStatus: String? {
        if let thoughtLevelError { return thoughtLevelError }
        if let provider, linkedThoughtLevels.isLoading(aiProviderType: provider.type, modelID: modelID) {
            return "正在读取该模型的思考等级…"
        }
        return nil
    }

    private func choices(for picker: ChatLaunchConfigurationPicker) -> [QuartetChoice] {
        let options: [QuartetChoice]
        switch picker {
        case .aiProvider:
            options = providers.map { QuartetChoice(id: $0.id, title: $0.displayName) }
        case .model:
            options = pool.flatMap { $0.models?.availableModels ?? [] }.map(QuartetChoice.composerModel)
        case .thoughtLevel:
            let catalogLevels = pool.flatMap { item in
                row.modelID.isEmpty || provider == nil || modelID == item.models?.currentModelId
                    ? item.thoughtLevels?.availableThoughtLevels ?? [] : []
            }
            options = (linkedLevels?.availableThoughtLevels ?? catalogLevels).map {
                QuartetChoice(id: $0.id, title: $0.name, detail: $0.description)
            }
        }
        var seen = Set<String>()
        return options.filter { seen.insert($0.id).inserted }
    }

    private func selection(for picker: ChatLaunchConfigurationPicker) -> Binding<String> {
        switch picker {
        case .aiProvider: $row.aiProviderID
        case .model: $row.modelID
        case .thoughtLevel: $row.thoughtLevelID
        }
    }
}

/// 配置范围：全部项目、某个Agent，或Agent已删除后残留的未绑定配置。
private enum MessagePresetScope: Equatable {
    case global
    case agent(String)
    case orphan(String)

    static let agentPrefix = "agent:"
    static let orphanPrefix = "orphan:"

    var key: String {
        switch self {
        case .global: "global"
        case .agent(let id): Self.agentPrefix + id
        case .orphan(let id): Self.orphanPrefix + id
        }
    }

    init(key: String) {
        if key.hasPrefix(Self.agentPrefix) {
            self = .agent(String(key.dropFirst(Self.agentPrefix.count)))
        } else if key.hasPrefix(Self.orphanPrefix) {
            self = .orphan(String(key.dropFirst(Self.orphanPrefix.count)))
        } else {
            self = .global
        }
    }
}

/// 需要弹窗选择的两件事：切换配置范围，以及把未绑定配置重新绑定到某个Agent。
private enum MessagePresetPicker: String, Identifiable {
    case scope
    case rebindTarget

    var id: String { rawValue }
}

/// 与 Web 端“预置消息”设置一致：维护全部项目或单个项目可复用的消息和启动配置，
/// 并处理Agent删除后残留的未绑定配置。
@MainActor
struct MessagePresetSettingsView: View {
    /// 与后端 `maxMessagesPerScope` 对齐，超出后后端会直接拒绝保存。
    private static let maxPresetsPerScope = 100

    @EnvironmentObject private var model: AppModel

    @State private var scopeKey = ""
    @State private var revision = "missing"
    @State private var rows: [MessagePresetRow] = []
    @State private var orphans: [OrphanMessagePreset] = []
    @State private var orphanErrors: [String] = []
    @State private var providers: [AIProviderSummary] = []
    @State private var providerLoadError = ""
    @State private var isLoading = true
    @State private var loadError = ""
    @State private var isSaving = false
    @State private var isDirty = false
    @State private var message: AIProviderSettingsMessage?
    @State private var picker: MessagePresetPicker?
    @State private var stagedScopeKey: String?
    @State private var pendingScopeKey: String?
    @State private var confirmsOrphanDelete = false
    @State private var loadSequence = 0

    private var canReadGlobal: Bool { model.can("config.read") }
    private var canWriteGlobal: Bool { model.can("config.write") }
    private var canReadAgent: Bool { model.can("message-presets.read") }
    private var canWriteAgent: Bool { model.can("message-presets.write") }

    private var activeScope: MessagePresetScope { MessagePresetScope(key: scopeKey) }

    private var canWriteScope: Bool {
        switch activeScope {
        case .global: canWriteGlobal
        case .agent: canWriteAgent
        case .orphan: false
        }
    }

    private var canEditPresets: Bool {
        canWriteScope && !isLoading && !isSaving && loadError.isEmpty
    }

    private var isOrphanScope: Bool {
        if case .orphan = activeScope { return true }
        return false
    }

    private var activeOrphan: OrphanMessagePreset? {
        guard case .orphan(let id) = activeScope else { return nil }
        return orphans.first { ($0.config.agentId ?? "") == id }
    }

    var body: some View {
        Group {
            if isLoading && rows.isEmpty && scopeKey.isEmpty {
                AIProviderSettingsLoadingView(title: "正在加载预置消息…")
            } else if scopeKey.isEmpty {
                emptyState
            } else {
                editor
            }
        }
        .background(QuartetTheme.canvas)
        .task { await initialLoad() }
        .task(id: model.connectionRevision) {
            guard model.can("ai-provider.read") else { return }
            do {
                let catalog = try await model.aiProviderCatalog()
                try Task.checkCancellation()
                providers = catalog.filter(\.available)
                providerLoadError = ""
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                providerLoadError = aiProviderSettingsErrorDetail(error)
            }
        }
        .onChange(of: scopeKey) { _, key in
            guard !key.isEmpty else { return }
            Task { await load(scopeKey: key) }
        }
        // 首页还没拉到Agent列表时进设置页，等列表到达后再选中默认范围。
        .onChange(of: model.agents.map(\.id)) { _, _ in
            guard scopeKey.isEmpty else { return }
            scopeKey = defaultScopeKey()
        }
        .sheet(item: $picker, onDismiss: { pickerDidDismiss() }) { picker in
            pickerSheet(picker)
        }
        .alert("放弃未保存的修改？", isPresented: discardAlertBinding) {
            Button("关闭", role: .cancel) { pendingScopeKey = nil }
            Button("放弃修改", role: .destructive) {
                guard let next = pendingScopeKey else { return }
                pendingScopeKey = nil
                message = nil
                scopeKey = next
            }
        } message: {
            Text("当前范围的预置消息有未保存修改，切换配置范围会丢弃这些修改。")
        }
        .alert("删除这份未绑定配置？", isPresented: $confirmsOrphanDelete) {
            Button("关闭", role: .cancel) {}
            Button("确认删除", role: .destructive) { deleteOrphan() }
        } message: {
            Text("配置文件会被删除，且无法恢复。")
        }
    }

    // MARK: - 页面骨架

    private var emptyState: some View {
        ScrollView {
            AIProviderSettingsCard("预置消息", systemImage: "text.bubble") {
                aiProviderSettingsHint("保存常用消息，在对话中选用后填入输入框，可编辑后发送。")
                aiProviderSettingsHint(canReadGlobal || canReadAgent
                    ? "当前还没有可配置的项目，请先在 Web 端创建Agent。"
                    : "当前账号没有 config.read 或 message-presets.read 权限，无法查看预置消息。")
                if !loadError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: loadError)
                }
                ForEach(orphanErrors, id: \.self) { error in
                    AIProviderSettingsMessageView(kind: .failure, text: error)
                }
            }
            .padding(18)
        }
    }

    private var editor: some View {
        ScrollView {
            LazyVStack(spacing: 12) {
                scopeCard
                if let orphan = activeOrphan {
                    orphanActionsCard(orphan)
                }
                ForEach(orphanErrors, id: \.self) { error in
                    AIProviderSettingsMessageView(kind: .failure, text: error)
                }
                if !providerLoadError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: providerLoadError)
                }
                if !loadError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: loadError)
                }
                if isLoading {
                    AIProviderSettingsCard {
                        aiProviderSettingsHint("正在加载预置消息…")
                    }
                } else if loadError.isEmpty {
                    presetList
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if canWriteScope && !isLoading && loadError.isEmpty && (!rows.isEmpty || isDirty) {
                AIProviderSettingsSaveBar(
                    title: "保存预置消息",
                    savingTitle: "正在保存…",
                    isSaving: isSaving,
                    isEnabled: isDirty,
                    message: message,
                    identifier: "message-preset-save",
                    action: { save() }
                )
            } else if let message {
                AIProviderSettingsMessageView(message)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 10)
                    .background(.ultraThinMaterial)
                    .accessibilityIdentifier("message-preset-feedback")
            }
        }
    }

    private var scopeCard: some View {
        AIProviderSettingsCard {
            aiProviderSettingsHint("保存常用消息，在对话中选用后填入输入框，可编辑后发送。")
            AIProviderSettingsSelectionRow(
                title: "配置范围",
                value: activeScopeTitle,
                identifier: "message-preset-scope-picker"
            ) { picker = .scope }
            .disabled(isSaving)
            if !activeScopeWorkdir.isEmpty {
                AIProviderSettingsMonoRow(label: "工作目录", value: activeScopeWorkdir)
            }
            if !canWriteScope && !isOrphanScope {
                aiProviderSettingsHint(readOnlyScopeHint)
            }
        }
    }

    private func orphanActionsCard(_ orphan: OrphanMessagePreset) -> some View {
        AIProviderSettingsCard("未绑定配置", systemImage: "questionmark.folder") {
            aiProviderSettingsHint("这份配置对应的Agent已经不存在，只能删除或重新绑定到现有项目，不能直接编辑。")
            if canWriteGlobal && canWriteAgent {
                Button {
                    quartetDismissKeyboard()
                    message = nil
                    picker = .rebindTarget
                } label: {
                    Label("重新绑定到项目", systemImage: "arrow.triangle.branch")
                        .font(.quartet(.control, weight: .semibold))
                        .foregroundStyle(QuartetTheme.accent)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(
                            QuartetTheme.accent.opacity(0.1),
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                }
                .buttonStyle(.plain)
                .disabled(isSaving || rebindTargets.isEmpty)
                .opacity(isSaving || rebindTargets.isEmpty ? 0.45 : 1)
                .accessibilityIdentifier("message-preset-rebind")
                if rebindTargets.isEmpty {
                    aiProviderSettingsHint("当前没有可绑定的项目。")
                }
            }
            if canWriteGlobal {
                Button {
                    quartetDismissKeyboard()
                    confirmsOrphanDelete = true
                } label: {
                    Label("删除未绑定配置", systemImage: "trash")
                        .font(.quartet(.control, weight: .semibold))
                        .foregroundStyle(QuartetTheme.failed)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(
                            QuartetTheme.failed.opacity(0.1),
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                }
                .buttonStyle(.plain)
                .disabled(isSaving)
                .opacity(isSaving ? 0.45 : 1)
                .accessibilityIdentifier("message-preset-delete-orphan")
            } else {
                aiProviderSettingsHint("当前账号没有 config.write 权限，不能删除或重新绑定这份配置。")
            }
            AIProviderSettingsMonoRow(label: "原Agent ID", value: orphan.config.agentId ?? "")
        }
    }

    @ViewBuilder
    private var presetList: some View {
        if rows.isEmpty {
            AIProviderSettingsCard {
                VStack(spacing: 12) {
                    Text("当前范围暂无预置消息".localizedForApp)
                        .font(.quartet(.control, weight: .semibold))
                        .foregroundStyle(QuartetTheme.primaryText)
                        .multilineTextAlignment(.center)
                    if canWriteScope {
                        addPresetButton(prominent: true)
                    }
                }
                .frame(maxWidth: .infinity)
            }
        } else {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                presetCard(row, index: index)
            }
            if canWriteScope {
                AIProviderSettingsCard {
                    addPresetButton(prominent: false)
                    aiProviderSettingsHint(rows.count >= Self.maxPresetsPerScope
                        ? "已达到 100 条上限，先删除一些条目再添加。"
                        : "名称最多 80 个字符，正文最多 32 KB，单个范围最多 100 条。")
                }
            }
        }
    }

    private func addPresetButton(prominent: Bool) -> some View {
        let disabled = !canEditPresets || rows.count >= Self.maxPresetsPerScope
        return Button {
            quartetDismissKeyboard()
            addRow()
        } label: {
            Label("添加预置消息", systemImage: "plus")
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(prominent ? QuartetTheme.onAccent : QuartetTheme.accent)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 46)
                .background(
                    prominent ? QuartetTheme.accent : QuartetTheme.accent.opacity(0.1),
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.45 : 1)
        .accessibilityIdentifier("message-preset-add")
    }

    private func presetCard(_ row: MessagePresetRow, index: Int) -> some View {
        let binding = bindingFor(row)
        return AIProviderSettingsCard {
            HStack(spacing: 8) {
                Text(AppLanguage.localizedFormat("第 %d 条", index + 1))
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.secondaryText)
                Spacer(minLength: 8)
                if canWriteScope {
                    orderButton(
                        systemImage: "arrow.up",
                        label: presetActionLabel("上移预置消息 %@", row: row, index: index),
                        identifier: "message-preset-move-up",
                        disabled: index == 0
                    ) { moveRow(row.id, by: -1) }
                    orderButton(
                        systemImage: "arrow.down",
                        label: presetActionLabel("下移预置消息 %@", row: row, index: index),
                        identifier: "message-preset-move-down",
                        disabled: index == rows.count - 1
                    ) { moveRow(row.id, by: 1) }
                    orderButton(
                        systemImage: "trash",
                        label: presetActionLabel("删除预置消息 %@", row: row, index: index),
                        identifier: "message-preset-delete-row",
                        disabled: false,
                        destructive: true
                    ) { removeRow(row.id) }
                }
            }
            TextField("名称（选填，最多 80 个字符）", text: binding.name)
                .font(.quartet(.control))
                .autocorrectionDisabled()
                .disabled(!canEditPresets)
                .quartetSettingsField()
                .accessibilityIdentifier("message-preset-name-field")
            contentEditor(binding.content)
            MessagePresetConfigurationFields(row: binding, providers: providers, isEditable: canEditPresets)
        }
    }

    private func orderButton(
        systemImage: String,
        label: String,
        identifier: String,
        disabled: Bool,
        destructive: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            quartetDismissKeyboard()
            action()
        } label: {
            Image(systemName: systemImage)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(destructive ? QuartetTheme.failed : QuartetTheme.accent)
                .frame(width: 44, height: 44)
                .background(
                    (destructive ? QuartetTheme.failed : QuartetTheme.accent).opacity(0.1),
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
        }
        .buttonStyle(.plain)
        .disabled(disabled || isSaving)
        .opacity(disabled || isSaving ? 0.4 : 1)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }

    private func contentEditor(_ text: Binding<String>) -> some View {
        ZStack(alignment: .topLeading) {
            if text.wrappedValue.isEmpty {
                Text("消息正文".localizedForApp)
                    .font(.quartet(.control))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .padding(.horizontal, 15)
                    .padding(.vertical, 18)
                    .allowsHitTesting(false)
            }
            TextEditor(text: text)
                .font(.quartet(.control))
                .scrollContentBackground(.hidden)
                .disabled(!canEditPresets)
                .padding(10)
                .frame(minHeight: 120)
        }
        .quartetSettingsFieldSurface()
        .accessibilityLabel("消息正文".localizedForApp)
        .accessibilityIdentifier("message-preset-content-field")
    }

    // MARK: - 弹窗

    @ViewBuilder
    private func pickerSheet(_ picker: MessagePresetPicker) -> some View {
        switch picker {
        case .scope:
            QuartetChoiceSheet(
                title: "配置范围",
                sections: scopeSections,
                selection: Binding(get: { scopeKey }, set: requestScope),
                accessibilityPrefix: "message-preset-scope"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        case .rebindTarget:
            QuartetChoiceSheet(
                title: "重新绑定到项目",
                choices: rebindTargets.map { agent in
                    QuartetChoice(id: agent.id, title: agent.displayName, detail: agent.workdir, detailTruncationMode: .middle)
                },
                selection: Binding(get: { "" }, set: { rebind(to: $0) }),
                accessibilityPrefix: "message-preset-rebind-target"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
    }

    private var discardAlertBinding: Binding<Bool> {
        Binding(
            get: { pendingScopeKey != nil },
            set: { presented in if !presented { pendingScopeKey = nil } }
        )
    }

    // MARK: - 配置范围

    private var scopeSections: [QuartetChoiceSheet.Section] {
        var sections: [QuartetChoiceSheet.Section] = []
        if canReadGlobal {
            sections.append(.init(title: nil, choices: [
                QuartetChoice(id: MessagePresetScope.global.key, title: "全部项目"),
            ]))
        }
        if canReadAgent && !model.agents.isEmpty {
            sections.append(.init(title: "项目", choices: model.agents.map { agent in
                QuartetChoice(
                    id: MessagePresetScope.agent(agent.id).key,
                    title: agent.displayName,
                    detail: agent.workdir,
                    detailTruncationMode: .middle,
                    tint: QuartetTheme.agentTint(agent)
                )
            }))
        }
        if canReadGlobal && !orphans.isEmpty {
            sections.append(.init(title: "未绑定配置", choices: orphans.map { orphan in
                QuartetChoice(
                    id: MessagePresetScope.orphan(orphan.config.agentId ?? "").key,
                    title: orphanName(orphan),
                    detail: orphan.config.agentWorkdir,
                    detailTruncationMode: .middle,
                    tint: QuartetTheme.warning
                )
            }))
        }
        return sections
    }

    private var rebindTargets: [AgentSummary] {
        model.agents.filter { agent in
            !orphans.contains { ($0.config.agentId ?? "") == agent.id }
        }
    }

    private var activeScopeTitle: String {
        switch activeScope {
        case .global:
            return "全部项目"
        case .agent(let id):
            return model.agents.first { $0.id == id }?.displayName ?? id
        case .orphan:
            guard let activeOrphan else { return scopeKey }
            return AppLanguage.localizedFormat("未绑定：%@", orphanName(activeOrphan))
        }
    }

    private var activeScopeWorkdir: String {
        switch activeScope {
        case .global:
            return ""
        case .agent(let id):
            return model.agents.first { $0.id == id }?.workdir ?? ""
        case .orphan:
            return activeOrphan?.config.agentWorkdir ?? ""
        }
    }

    private var readOnlyScopeHint: String {
        if case .global = activeScope {
            return "当前账号没有 config.write 权限，只能查看全部项目的预置消息。"
        }
        return "当前账号没有 message-presets.write 权限，只能查看这个项目的预置消息。"
    }

    private func orphanName(_ orphan: OrphanMessagePreset) -> String {
        let id = orphan.config.agentId ?? ""
        let title = orphan.config.agentTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return title.isEmpty ? id : title
    }

    private func defaultScopeKey() -> String {
        if canReadGlobal { return MessagePresetScope.global.key }
        if canReadAgent, let first = model.agents.first {
            return MessagePresetScope.agent(first.id).key
        }
        return ""
    }

    /// 用户点选范围时先拦一道：有未保存修改就让用户确认是否放弃。
    private func requestScope(_ key: String) {
        guard key != scopeKey else { return }
        guard isDirty else {
            message = nil
            scopeKey = key
            return
        }
        // 确认弹窗要等选择弹窗收起后再出，否则同一时刻的两个 presentation 会互相顶掉。
        stagedScopeKey = key
    }

    private func pickerDidDismiss() {
        guard let staged = stagedScopeKey else { return }
        stagedScopeKey = nil
        pendingScopeKey = staged
    }

    // MARK: - 读取与保存

    private func initialLoad() async {
        guard scopeKey.isEmpty else { return }
        await loadOrphans()
        let initial = defaultScopeKey()
        guard !initial.isEmpty else {
            isLoading = false
            return
        }
        // 赋值会触发 onChange 里的读取，这里不再重复请求。
        scopeKey = initial
    }

    private func loadOrphans() async {
        guard canReadGlobal else {
            orphans = []
            orphanErrors = []
            return
        }
        do {
            let response = try await model.orphanMessagePresets()
            orphans = response.configs ?? []
            orphanErrors = (response.errors ?? []).map { "\($0.file): \($0.error)" }
        } catch {
            orphans = []
            orphanErrors = [aiProviderSettingsErrorDetail(error)]
        }
    }

    private func load(scopeKey key: String) async {
        loadSequence += 1
        let sequence = loadSequence
        isLoading = true
        loadError = ""
        do {
            switch MessagePresetScope(key: key) {
            case .global:
                let response = try await model.globalMessagePresets()
                guard sequence == loadSequence else { return }
                apply(response.revision, messages: response.config.messages ?? [])
            case .agent(let id):
                let response = try await model.agentMessagePresets(agentID: id)
                guard sequence == loadSequence else { return }
                apply(response.revision, messages: response.config.messages ?? [])
            case .orphan(let id):
                guard let orphan = orphans.first(where: { ($0.config.agentId ?? "") == id }) else {
                    throw APIError(
                        summary: "未绑定配置不存在",
                        detail: "未绑定配置不存在或已被修改，请刷新后重试。\nAgent ID：\(id)"
                    )
                }
                apply(orphan.revision, messages: orphan.config.messages ?? [])
            }
        } catch {
            guard sequence == loadSequence else { return }
            revision = "missing"
            rows = []
            isDirty = false
            loadError = aiProviderSettingsErrorDetail(error)
        }
        guard sequence == loadSequence else { return }
        isLoading = false
    }

    private func apply(_ newRevision: String, messages: [MessagePreset]) {
        revision = newRevision
        rows = messages.map { preset in
            MessagePresetRow(
                presetID: preset.id, name: preset.name ?? "", content: preset.content,
                aiProviderID: preset.aiProviderId ?? "", modelID: preset.modelId ?? "", thoughtLevelID: preset.thoughtLevel ?? ""
            )
        }
        isDirty = false
    }

    private func save() {
        guard canEditPresets && isDirty else { return }
        // 范围和修订都在进 Task 前取好：保存过程中用户切换范围时，不能把两个范围的状态混起来。
        let scope = activeScope
        let savedRevision = revision
        let messages = rows.map { row in
            MessagePreset(
                id: row.presetID,
                name: row.name.trimmingCharacters(in: .whitespacesAndNewlines),
                content: row.content,
                aiProviderId: row.aiProviderID.isEmpty ? nil : row.aiProviderID,
                modelId: row.modelID.isEmpty ? nil : row.modelID,
                thoughtLevel: row.thoughtLevelID.isEmpty ? nil : row.thoughtLevelID
            )
        }
        isSaving = true
        message = nil
        Task { @MainActor in
            do {
                let response: MessagePresetScopeResponse
                switch scope {
                case .global:
                    response = try await model.saveGlobalMessagePresets(
                        revision: savedRevision,
                        messages: messages
                    )
                case .agent(let id):
                    response = try await model.saveAgentMessagePresets(
                        agentID: id,
                        revision: savedRevision,
                        messages: messages
                    )
                case .orphan:
                    isSaving = false
                    return
                }
                // 保存过程中用户切走了范围就只提示结果，不再把响应写回当前列表。
                if scope == activeScope {
                    apply(response.revision, messages: response.config.messages ?? [])
                }
                message = .success("预置消息已保存".localizedForApp)
                await loadOrphans()
            } catch {
                message = .failure(aiProviderSettingsErrorDetail(error))
            }
            isSaving = false
        }
    }

    private func deleteOrphan() {
        guard canWriteGlobal, case .orphan(let id) = activeScope, let orphan = activeOrphan else { return }
        isSaving = true
        message = nil
        Task { @MainActor in
            do {
                try await model.deleteOrphanMessagePresets(agentID: id, revision: orphan.revision)
                isDirty = false
                await loadOrphans()
                message = .success("未绑定配置已删除".localizedForApp)
                let next = defaultScopeKey()
                if next.isEmpty {
                    scopeKey = ""
                    rows = []
                    revision = "missing"
                } else {
                    scopeKey = next
                }
            } catch {
                message = .failure(aiProviderSettingsErrorDetail(error))
            }
            isSaving = false
        }
    }

    private func rebind(to targetAgentID: String) {
        guard canWriteGlobal, canWriteAgent, !targetAgentID.isEmpty,
              case .orphan(let id) = activeScope, let orphan = activeOrphan else { return }
        isSaving = true
        message = nil
        Task { @MainActor in
            do {
                // 后端只接受目标项目还没有预置消息的情况，先探一次避免把用户的配置覆盖掉。
                let target = try await model.agentMessagePresets(agentID: targetAgentID)
                guard target.revision == "missing" else {
                    message = .failure("目标项目已经有预置消息，请先处理目标配置后再重新绑定。".localizedForApp)
                    isSaving = false
                    return
                }
                try await model.rebindOrphanMessagePresets(
                    agentID: id,
                    revision: orphan.revision,
                    targetAgentID: targetAgentID
                )
                isDirty = false
                await loadOrphans()
                message = .success("未绑定配置已重新绑定".localizedForApp)
                scopeKey = MessagePresetScope.agent(targetAgentID).key
            } catch {
                message = .failure(aiProviderSettingsErrorDetail(error))
            }
            isSaving = false
        }
    }

    // MARK: - 条目编辑

    private func addRow() {
        guard canEditPresets, rows.count < Self.maxPresetsPerScope else { return }
        rows.append(MessagePresetRow(presetID: "preset-\(UUID().uuidString)", name: "", content: ""))
        isDirty = true
        message = nil
    }

    private func removeRow(_ id: UUID) {
        guard canWriteScope else { return }
        rows.removeAll { $0.id == id }
        isDirty = true
        message = nil
    }

    private func moveRow(_ id: UUID, by offset: Int) {
        guard canWriteScope, let index = rows.firstIndex(where: { $0.id == id }) else { return }
        let target = index + offset
        guard rows.indices.contains(target) else { return }
        rows.swapAt(index, target)
        isDirty = true
        message = nil
    }

    /// 按行 ID 定位，避免在增删和排序过程中把编辑内容写到别的行上。
    private func bindingFor(_ row: MessagePresetRow) -> Binding<MessagePresetRow> {
        Binding(
            get: { rows.first { $0.id == row.id } ?? row },
            set: { newValue in
                guard canEditPresets, let index = rows.firstIndex(where: { $0.id == row.id }) else { return }
                rows[index] = newValue
                isDirty = true
                message = nil
            }
        )
    }

    private func presetActionLabel(_ format: String, row: MessagePresetRow, index: Int) -> String {
        let name = row.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let subject = name.isEmpty ? AppLanguage.localizedFormat("第 %d 条", index + 1) : name
        return AppLanguage.localizedFormat(format, subject)
    }
}
