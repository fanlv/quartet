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
                SophiaChoiceSheet(
                    title: picker.title,
                    choices: [SophiaChoice(id: "", title: "保持当前")] + options,
                    selection: value,
                    accessibilityPrefix: "message-preset-\(picker.rawValue)-option",
                    statusMessage: picker == .thoughtLevel ? thoughtLevelStatus : nil
                )
                .presentationDetents([.medium, .large])
                .sophiaSheetStyle()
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
                    .font(.sophia(.control))
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .sophiaSettingsField()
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

    private func choices(for picker: ChatLaunchConfigurationPicker) -> [SophiaChoice] {
        let options: [SophiaChoice]
        switch picker {
        case .aiProvider:
            options = providers.map { SophiaChoice(id: $0.id, title: $0.displayName) }
        case .model:
            options = pool.flatMap { $0.models?.availableModels ?? [] }.map(SophiaChoice.composerModel)
        case .thoughtLevel:
            let catalogLevels = pool.flatMap { item in
                row.modelID.isEmpty || provider == nil || modelID == item.models?.currentModelId
                    ? item.thoughtLevels?.availableThoughtLevels ?? [] : []
            }
            options = (linkedLevels?.availableThoughtLevels ?? catalogLevels).map {
                SophiaChoice(id: $0.id, title: $0.name, detail: $0.description)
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

@MainActor
struct MessagePresetSettingsView: View {
    @EnvironmentObject private var model: AppModel

    @State private var revision = ""
    @State private var rows: [MessagePresetRow] = []
    @State private var providers: [AIProviderSummary] = []
    @State private var providerLoadError = ""
    @State private var isLoading = true
    @State private var loadError = ""
    @State private var isSaving = false
    @State private var isDirty = false
    @State private var message: AIProviderSettingsMessage?

    private var canEditPresets: Bool {
        model.canWriteMessagePresets && !isLoading && !isSaving && loadError.isEmpty
    }

    var body: some View {
        Group {
            if isLoading {
                AIProviderSettingsLoadingView(title: "正在加载预置消息…")
            } else {
                editor
            }
        }
        .background(SophiaTheme.canvas)
        .task { await load() }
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
    }

    private var editor: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                Text("配置消息")
                    .font(.sophia(.regular, weight: .semibold))
                    .foregroundStyle(SophiaTheme.primaryText)
                    .accessibilityAddTraits(.isHeader)

                if !providerLoadError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: providerLoadError)
                }
                if !loadError.isEmpty {
                    AIProviderSettingsMessageView(kind: .failure, text: loadError)
                } else {
                    presetList
                }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if model.canWriteMessagePresets && loadError.isEmpty && (!rows.isEmpty || isDirty) {
                AIProviderSettingsSaveBar(
                    title: "保存预置消息",
                    savingTitle: "正在保存…",
                    isSaving: isSaving,
                    isEnabled: isDirty,
                    message: message,
                    identifier: "message-preset-save",
                    action: save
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

    @ViewBuilder
    private var presetList: some View {
        if rows.isEmpty {
            AIProviderSettingsCard {
                VStack(spacing: 12) {
                    Text("暂无配置消息".localizedForApp)
                        .font(.sophia(.control, weight: .semibold))
                        .foregroundStyle(SophiaTheme.primaryText)
                        .multilineTextAlignment(.center)
                    if model.canWriteMessagePresets {
                        addPresetButton(prominent: true)
                    }
                }
                .frame(maxWidth: .infinity)
            }
        } else {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                presetCard(row, index: index)
            }
            if model.canWriteMessagePresets {
                AIProviderSettingsCard {
                    addPresetButton(prominent: false)
                }
            }
        }
    }

    private func addPresetButton(prominent: Bool) -> some View {
        let disabled = !canEditPresets
        return Button {
            sophiaDismissKeyboard()
            addRow()
        } label: {
            Label("添加预置消息", systemImage: "plus")
                .font(.sophia(.control, weight: .semibold))
                .foregroundStyle(prominent ? SophiaTheme.onAccent : SophiaTheme.accent)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 46)
                .background(
                    prominent ? SophiaTheme.accent : SophiaTheme.accent.opacity(0.1),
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
            if model.canWriteMessagePresets {
                HStack(spacing: 8) {
                    Spacer(minLength: 8)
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
                .font(.sophia(.control))
                .autocorrectionDisabled()
                .disabled(!canEditPresets)
                .sophiaSettingsField()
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
            sophiaDismissKeyboard()
            action()
        } label: {
            Image(systemName: systemImage)
                .font(.sophia(.control, weight: .semibold))
                .foregroundStyle(destructive ? SophiaTheme.failed : SophiaTheme.accent)
                .frame(width: 44, height: 44)
                .background(
                    (destructive ? SophiaTheme.failed : SophiaTheme.accent).opacity(0.1),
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
                    .font(.sophia(.control))
                    .foregroundStyle(SophiaTheme.secondaryText)
                    .padding(.horizontal, 15)
                    .padding(.vertical, 18)
                    .allowsHitTesting(false)
            }
            TextEditor(text: text)
                .font(.sophia(.control))
                .scrollContentBackground(.hidden)
                .disabled(!canEditPresets)
                .padding(10)
                .frame(minHeight: 120)
        }
        .sophiaSettingsFieldSurface()
        .accessibilityLabel("消息正文".localizedForApp)
        .accessibilityIdentifier("message-preset-content-field")
    }

    private func load() async {
        guard revision.isEmpty else { return }
        isLoading = true
        defer { isLoading = false }
        do {
            let response = try await model.messagePresets()
            try Task.checkCancellation()
            apply(response)
        } catch is CancellationError {
            return
        } catch {
            loadError = aiProviderSettingsErrorDetail(error)
        }
    }

    private func apply(_ response: MessagePresetsResponse) {
        revision = response.revision
        rows = response.config.messages.map { preset in
            MessagePresetRow(
                presetID: preset.id, name: preset.name ?? "", content: preset.content,
                aiProviderID: preset.aiProviderId ?? "", modelID: preset.modelId ?? "", thoughtLevelID: preset.thoughtLevel ?? ""
            )
        }
        loadError = ""
        isDirty = false
    }

    private func save() {
        guard canEditPresets && isDirty else { return }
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
            defer { isSaving = false }
            do {
                let response = try await model.saveMessagePresets(revision: revision, messages: messages)
                apply(response)
                message = .success("预置消息已保存".localizedForApp)
            } catch is CancellationError {
                return
            } catch {
                message = .failure(aiProviderSettingsErrorDetail(error))
            }
        }
    }

    // MARK: - 条目编辑

    private func addRow() {
        guard canEditPresets else { return }
        rows.append(MessagePresetRow(presetID: "preset-\(UUID().uuidString)", name: "", content: ""))
        isDirty = true
        message = nil
    }

    private func removeRow(_ id: UUID) {
        guard canEditPresets else { return }
        rows.removeAll { $0.id == id }
        isDirty = true
        message = nil
    }

    private func moveRow(_ id: UUID, by offset: Int) {
        guard canEditPresets, let index = rows.firstIndex(where: { $0.id == id }) else { return }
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
