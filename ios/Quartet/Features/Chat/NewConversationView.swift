import AVFoundation
import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import UIKit

struct ChatRoute: Hashable {
    let summary: JobSummary
    var initialMessage: String?
    /// Stable across SwiftUI destination/view-model reconstruction so the
    /// server can deduplicate a replay of the one-shot initial message.
    var initialMessageID: String?
    var initialAttachments: [PendingUpload]?
    var aiProviderType: String?
    var modelID: String?
    var modeID: String?
    var thoughtLevelID: String?
    var initialImagePaths: [String]?
    var initialFileAttachments: [FileAttachment]?
    var targetSessionID: String?

    init(
        summary: JobSummary,
        initialMessage: String? = nil,
        initialMessageID: String? = nil,
        initialAttachments: [PendingUpload]? = nil,
        aiProviderType: String? = nil,
        modelID: String? = nil,
        modeID: String? = nil,
        thoughtLevelID: String? = nil,
        initialImagePaths: [String]? = nil,
        initialFileAttachments: [FileAttachment]? = nil,
        targetSessionID: String? = nil
    ) {
        self.summary = summary
        self.initialMessage = initialMessage
        self.initialMessageID = initialMessageID
        self.initialAttachments = initialAttachments
        self.aiProviderType = aiProviderType
        self.modelID = modelID
        self.modeID = modeID
        self.thoughtLevelID = thoughtLevelID
        self.initialImagePaths = initialImagePaths
        self.initialFileAttachments = initialFileAttachments
        self.targetSessionID = targetSessionID
    }
}

struct CreateJobIntentPayload: Equatable {
    let workspaceID: String
    let aiProviderType: String
    let modelID: String
    let modeID: String?
    let thoughtLevelID: String?
    let workdir: String
}

struct CreateJobIntent {
    let id: String
    let payload: CreateJobIntentPayload
}

private struct NewConversationAIProviderModelSelection: Hashable {
    let aiProviderID: String
    let aiProviderType: String
    let modelID: String
}

/// 运行配置里的“选一个”入口，统一走 `QuartetChoiceSheet`。
private enum NewConversationPicker: String, Identifiable {
    case aiProvider
    case model
    case mode
    case thoughtLevel

    var id: String { rawValue }

    /// 弹窗标题；`QuartetChoiceSheet` 内部负责本地化。
    var title: String {
        switch self {
        case .aiProvider: "选择 AI 提供商"
        case .model: "选择模型"
        case .mode: "选择模式"
        case .thoughtLevel: "选择思考等级"
        }
    }
}

struct NewConversationView: View {
    @EnvironmentObject private var model: AppModel
    let workspaceID: String
    @Binding var creating: Bool
    @Binding var createIntent: CreateJobIntent?
    let onCreated: (ChatRoute) -> Void

    /// “选择 AI 提供商”弹窗副标题要显示的版本号与用量。全局单例，跨弹窗复用缓存与节流。
    @ObservedObject private var aiProviderUsageSummaries = AIProviderUsageSummaryStore.shared

    @State private var aiProviders: [AIProviderSummary] = []
    @State private var aiProviderPreferences: [String: AIProviderPreferences] = [:]
    @State private var aiProviderID = ""
    @State private var modelID = ""
    @State private var modeID = ""
    @State private var thoughtLevelID = ""
    @State private var preferredThoughtLevelID: String?
    @State private var hasExplicitConfigurationSelection = false
    @State private var linkedThoughtLevels: AIProviderThoughtLevelState?
    @State private var linkedThoughtLevelSelection: NewConversationAIProviderModelSelection?
    @State private var thoughtLevelRequestID: UUID?
    @State private var message = ""
    @State private var restoredMessageDraft = false
    @State private var sentMessageHistory: [SentMessageHistoryItem] = []
    @State private var selectedPhotos: [PhotosPickerItem] = []
    @State private var pendingAttachments: [PendingUpload] = []
    @State private var attachmentImportCount = 0
    @State private var activeImageEdit: ImageAttachmentEditRequest?
    @State private var editingAttachmentID: UUID?
    @State private var deferredImageEditError: PresentedError?
    @State private var showsPhotoPicker = false
    @State private var showsCameraPicker = false
    @State private var showsDocumentPicker = false
    @State private var showsMessageLibrary = false
    @State private var showsWorkspaceDirectory = false
    @State private var showsTerminal = false
    @State private var picker: NewConversationPicker?
    @State private var loading = true
    @State private var waitingForValidation = false
    @State private var validationTimedOut = false
    @State private var localError: PresentedError?
    @FocusState private var composerFocused: Bool

    private var workspace: WorkspaceSummary? { model.workspaces.first { $0.id == workspaceID } }
    private var canBrowseWorkspaceDirectory: Bool { workspace != nil && model.can("file.read") }
    private var draftAttachments: ChatDraftAttachments { ChatDraftAttachments(local: $pendingAttachments, model: model) }
    private var isImportingAttachments: Bool { attachmentImportCount > 0 || model.chatFileImportCount > 0 }
    private var aiProvider: AIProviderSummary? { aiProviders.first { $0.id == aiProviderID } }
    private var aiProviderName: String {
        guard let aiProvider else { return "选择 AI 提供商" }
        return aiProvider.displayName.isEmpty ? aiProvider.type : aiProvider.displayName
    }
    private var modelName: String {
        aiProvider?.models?.availableModels.first(where: { $0.modelId == modelID })?.name
            ?? (modelID.isEmpty ? "选择模型" : modelID)
    }
    private var modeName: String {
        aiProvider?.modes?.availableModes.first(where: { $0.id == modeID })?.name
            ?? (modeID.isEmpty ? "跟随 AI 提供商" : modeID)
    }
    private var thoughtLevelName: String {
        if isLinkingThoughtLevels { return "正在刷新…" }
        return linkedThoughtLevels?.availableThoughtLevels.first(where: { $0.id == thoughtLevelID })?.name
            ?? (thoughtLevelID.isEmpty ? "跟随 AI 提供商" : thoughtLevelID)
    }
    private var thoughtLevelSelection: NewConversationAIProviderModelSelection? {
        guard let aiProvider, aiProvider.available, !modelID.isEmpty, aiProvider.models != nil else { return nil }
        return NewConversationAIProviderModelSelection(aiProviderID: aiProvider.aiProviderId, aiProviderType: aiProvider.type, modelID: modelID)
    }
    private var isLinkingThoughtLevels: Bool {
        guard let selection = thoughtLevelSelection else { return false }
        return linkedThoughtLevelSelection != selection
    }
    private var cannotCreate: Bool {
        creating
            || !model.connectionState.isConnected
            || isLinkingThoughtLevels
            || isImportingAttachments
            || workspaceID.isEmpty
            || aiProvider?.available != true
            || (message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draftAttachments.all.isEmpty)
    }
    private var currentCreatePayload: CreateJobIntentPayload? {
        guard let workspace, let aiProvider else { return nil }
        return CreateJobIntentPayload(
            workspaceID: workspace.id,
            aiProviderType: aiProvider.type,
            modelID: modelID,
            modeID: modeID.isEmpty ? nil : modeID,
            thoughtLevelID: thoughtLevelID.isEmpty ? nil : thoughtLevelID,
            workdir: workspace.workdir
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            if !aiProviders.isEmpty || canBrowseWorkspaceDirectory {
                configurationMenu
                    .disabled(creating)
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .padding(.horizontal, 16)
            }
            Spacer()
                .contentShape(Rectangle())
                .onTapGesture { composerFocused = false }
            aiProviderStatusNotice
                .padding(.horizontal, 12)
            composer.tracksChatComposerVisibility()
        }
        .task(id: model.connectionRevision) {
            guard model.connectionState.isConnected else { return }
            await load(preserveSelection: true)
        }
        .task(id: workspaceID) {
            loadSentMessageHistory()
            model.refreshMessagePresets(workspaceID: workspaceID)
        }
        .task(id: thoughtLevelSelection) {
            await refreshThoughtLevels(for: thoughtLevelSelection)
        }
        .onAppear {
            guard !restoredMessageDraft else { return }
            restoredMessageDraft = true
            message = model.restoreNewConversationDraft(in: workspaceID)
            seedImageEditorUITestAttachmentIfNeeded()
        }
        .onChange(of: message) { _, content in
            guard restoredMessageDraft else { return }
            model.saveNewConversationDraft(content, in: workspaceID)
        }
        .onChange(of: selectedPhotos) { _, items in
            guard !items.isEmpty else { return }
            Task { await loadPhotos(items) }
        }
        .photosPicker(
            isPresented: $showsPhotoPicker,
            selection: $selectedPhotos,
            maxSelectionCount: nil,
            matching: .images
        )
        .sheet(item: $localError) { ErrorDetailView(error: $0) }
        .sheet(item: $picker) { picker in
            QuartetChoiceSheet(
                title: picker.title,
                choices: choices(for: picker),
                selection: selectionBinding(for: picker),
                accessibilityPrefix: "new-task-\(picker.rawValue)-option",
                favoriteIDs: picker == .model ? favoriteModelIDs : []
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
            .task {
                guard picker == .aiProvider else { return }
                await loadAIProviderUsageSummaries()
            }
        }
        .sheet(isPresented: $showsCameraPicker) {
            CameraImagePicker(
                onImagePicked: { image in
                    showsCameraPicker = false
                    addCameraImage(image)
                },
                onCancel: { showsCameraPicker = false }
            )
            .quartetSheetStyle()
        }
        .fullScreenCover(item: $activeImageEdit, onDismiss: imageEditorDidDismiss) { request in
            ImageAttachmentEditor(
                request: request,
                onCancel: cancelImageEditing,
                onComplete: completeImageEditing
            )
        }
        .fullScreenCover(isPresented: $showsTerminal) {
            TerminalView(target: .workspace(id: workspaceID))
                .quartetSheetStyle()
        }
        .sheet(isPresented: $showsWorkspaceDirectory) {
            if let workspace {
                WorkspaceDirectoryBrowserView(
                    workspaceTitle: workspace.displayName,
                    workspaceRoot: workspace.workdir
                )
                .id(workspace.workdir)
                .quartetSheetStyle()
            }
        }
        .sheet(isPresented: $showsDocumentPicker) {
            DocumentAttachmentPicker(
                onDocumentsPicked: { urls in
                    showsDocumentPicker = false
                    Task { await loadDocuments(urls) }
                },
                onCancel: { showsDocumentPicker = false }
            )
            .quartetSheetStyle()
        }
        .sheet(isPresented: $showsMessageLibrary) {
            MessagePresetHistorySheet(
                currentMessage: $message,
                workspaceID: workspaceID,
                history: sentMessageHistory,
                onApplyHistory: applyHistory
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
    }

    private var composer: some View {
        let uploads = draftAttachments.all
        return ChatComposerCard {
            if !uploads.isEmpty {
                ChatPendingAttachmentStrip(
                    uploads: uploads,
                    onEdit: editImageAttachment,
                    onRemove: { draftAttachments.replace(id: $0) }
                )
                .padding(.horizontal, 12)
                .padding(.top, 12)
            }

            if isImportingAttachments {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("正在处理附件…")
                }
                .font(.chat(.detail))
                .foregroundStyle(QuartetTheme.secondaryText)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 15)
                .padding(.top, 10)
                .accessibilityElement(children: .combine)
            }

            ChatComposerInput(
                placeholder: "描述你想完成的事情…",
                text: $message,
                focus: $composerFocused,
                identifier: "new-conversation-message"
            )

            ChatComposerToolbar {
                configurationControls
                ChatComposerDurationChip(label: "0ms")
                ChatComposerTokenChip(totalTokens: 0, tokenUsageEstimated: true)
                if let aiProvider {
                    AIProviderUsageStrip(command: aiProvider.type, displayName: aiProviderName)
                        .id(aiProvider.type)
                }
                if model.can("stats.read") {
                    SystemResourcesCard(placement: .composer)
                }

                Button {
                    composerFocused = false
                    loadSentMessageHistory()
                    showsMessageLibrary = true
                } label: {
                    ChatComposerActionIcon(icon: "clock.arrow.circlepath")
                }
                .buttonStyle(.plain)
                .accessibilityLabel("预置消息与历史")
                .accessibilityHint("打开后可从分组列表中选择")
                .accessibilityIdentifier("new-task-message-history")

                ChatComposerAttachmentButton(
                    hasAttachments: !uploads.isEmpty,
                    dismissKeyboard: { composerFocused = false },
                    onPhotoLibrary: { showsPhotoPicker = true },
                    onCamera: requestCameraAccess,
                    onFile: { showsDocumentPicker = true },
                    identifier: "new-task-attachment-menu"
                )

                ChatComposerSendControls(draft: $message, dismissKeyboard: { composerFocused = false }) {
                    Button {
                        composerFocused = false
                        Task { await create() }
                    } label: {
                        if creating {
                            ProgressView()
                                .controlSize(.small)
                                .frame(width: 30, height: 30)
                        } else {
                            ChatComposerActionIcon(
                                icon: "arrow.up",
                                foreground: cannotCreate ? QuartetTheme.secondaryText : QuartetTheme.onAccent,
                                background: cannotCreate ? QuartetTheme.elevated : QuartetTheme.accent,
                                weight: .bold
                            )
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(cannotCreate)
                    .accessibilityLabel(creating ? Text("正在创建…") : Text("发送消息"))
                    .accessibilityIdentifier("new-conversation-create")
                }
            }
            .simultaneousGesture(TapGesture().onEnded { composerFocused = false })

            if let workspace {
                ChatComposerWorkspaceFooter(
                    name: workspace.displayName,
                    workdir: workspace.workdir,
                    dismissKeyboard: { composerFocused = false }
                )
            }
        }
        .disabled(creating)
        .chatComposerDock()
    }

    private var configurationControls: some View {
        Group {
            if loading, aiProviders.isEmpty {
                ProgressView()
                    .controlSize(.small)
                    .frame(minWidth: 44, minHeight: 44)
                    .accessibilityLabel("正在准备任务")
            } else if aiProviders.isEmpty {
                Button("重新检查") { Task { await load() } }
                    .font(.chat(.detail, weight: .semibold))
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("new-task-reload-ai-providers")
            } else {
                configurationButton(.aiProvider, label: ComposerMetadataChip(
                    aiProviderIconUrl: aiProvider?.iconUrl,
                    text: aiProviderName.localizedForApp,
                    accessibilityLabel: "AIProvider，\(aiProviderName.localizedForApp)"
                ))
                configurationButton(.model, label: ComposerMetadataChip(
                    icon: "cpu",
                    text: modelName.localizedForApp,
                    accessibilityLabel: "模型，\(modelName.localizedForApp)"
                ))
                .disabled(orderedModels.isEmpty)

                if isLinkingThoughtLevels || linkedThoughtLevels?.availableThoughtLevels.isEmpty == false {
                    configurationButton(.thoughtLevel, label: ComposerMetadataChip(
                        icon: isLinkingThoughtLevels ? "arrow.trianglehead.2.clockwise.rotate.90" : "brain.head.profile",
                        text: thoughtLevelName.localizedForApp,
                        accessibilityLabel: "思考等级，\(thoughtLevelName.localizedForApp)"
                    ))
                    .disabled(isLinkingThoughtLevels)
                }
            }
        }
    }

    private var configurationMenu: some View {
        Menu {
            if aiProvider?.modes?.availableModes.isEmpty == false {
                Button { picker = .mode } label: {
                    Label("模式 · \(modeName)", systemImage: "point.3.connected.trianglepath.dotted")
                }
            }
            if canBrowseWorkspaceDirectory {
                Button {
                    composerFocused = false
                    showsWorkspaceDirectory = true
                } label: {
                    Label("查看目录".localizedForApp, systemImage: "folder")
                }
                .accessibilityIdentifier("new-task-workspace-files")
            }
            if model.can("terminal.open") {
                Button { showsTerminal = true } label: {
                    Label("打开终端", systemImage: "terminal")
                }
                .accessibilityIdentifier("new-task-terminal")
            }
        } label: {
            ChatComposerActionIcon(icon: "ellipsis")
        }
        .buttonStyle(.plain)
        .accessibilityLabel("运行配置")
        .accessibilityIdentifier("new-task-configuration")
    }

    private func configurationButton(_ target: NewConversationPicker, label: ComposerMetadataChip) -> some View {
        Button {
            composerFocused = false
            picker = target
        } label: {
            label.chatComposerTapTarget()
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("new-task-\(target.rawValue)-selector")
    }

    @ViewBuilder
    private var aiProviderStatusNotice: some View {
        if let aiProvider, !aiProvider.available {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    if aiProvider.isValidationPending && waitingForValidation {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: aiProvider.isValidationPending ? "clock" : "exclamationmark.triangle.fill")
                    }
                    Text(aiProvider.isValidationPending
                        ? (validationTimedOut ? "AI 提供商验证尚未完成" : "AI 提供商 \(aiProvider.availabilityLabel)，正在自动重试")
                        : "AI 提供商当前不可用")
                        .font(.quartet(.control, weight: .semibold))
                }
                if let error = aiProvider.error, !error.isEmpty {
                    Text(error)
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.failed)
                        .textSelection(.enabled)
                }
                if !waitingForValidation {
                    Button("重新检查") { Task { await load(preserveSelection: true) } }
                        .font(.quartet(.detail, weight: .semibold))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12))
        }
    }

    private var rowDivider: some View { Divider().overlay(QuartetTheme.divider) }

    private func load(preserveSelection: Bool = false) async {
        loading = true
        waitingForValidation = false
        validationTimedOut = false
        defer { loading = false }
        do {
            aiProviderPreferences = try await model.aiProviderPreferences()
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            present(error)
            aiProviderPreferences = [:]
        }
        do {
            var didInitializeSelection = preserveSelection && !aiProviderID.isEmpty
            var receivedSnapshot = false
            for attempt in 1...15 {
                try Task.checkCancellation()
                let snapshot = try await model.aiProviderCatalog()
                try Task.checkCancellation()
                receivedSnapshot = true
                guard !snapshot.isEmpty else {
                    throw APIError(summary: "没有可用的 AI 提供商", detail: "GET /api/v1/ai-provider/list 返回空列表。")
                }
                let selectedWasAvailable = aiProvider?.available == true
                aiProviders = snapshot
                if !didInitializeSelection || !snapshot.contains(where: { $0.id == aiProviderID }) {
                    applyWorkspaceDefaults()
                    didInitializeSelection = true
                } else if !hasExplicitConfigurationSelection {
                    // Validation can make the remembered AI Provider available after the first snapshot.
                    applyWorkspaceDefaults()
                } else if !selectedWasAvailable, aiProvider?.available == true {
                    applyAIProviderDefaults(includeWorkspaceDefault: true)
                }
                loading = false

                let hasPending = snapshot.contains(where: \.isValidationPending)
                if !hasPending {
                    waitingForValidation = false
                    return
                }
                waitingForValidation = true
                if attempt < 15 { try await Task.sleep(for: .seconds(2)) }
            }
            waitingForValidation = false
            validationTimedOut = receivedSnapshot
        } catch is CancellationError {
            return
        } catch {
            waitingForValidation = false
            present(error)
        }
    }

    private func applyWorkspaceDefaults() {
        let requested = workspace?.defaultAIProvider?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasWorkspaceDefault = !(requested ?? "").isEmpty
        let remembered = model.lastNewConversationConfiguration
        let rememberedAIProvider = remembered.flatMap { selection in
            aiProviders.first { $0.available && $0.aiProviderId == selection.aiProviderID }
        }
        let fallback = aiProviders.first(where: \.available) ?? aiProviders.first
        if hasWorkspaceDefault, let requested {
            aiProviderID = aiProviders.first(where: {
                $0.available && ($0.type == requested || $0.aiProviderId == requested)
            })?.id ?? fallback?.id ?? ""
        } else {
            aiProviderID = rememberedAIProvider?.id ?? fallback?.id ?? ""
        }
        let selectedRemembered = !hasWorkspaceDefault && rememberedAIProvider?.id == aiProviderID
        applyAIProviderDefaults(includeWorkspaceDefault: true, remembered: selectedRemembered ? remembered : nil)
    }

    private func selectAIProvider(_ id: String) {
        guard aiProviderID != id else { return }
        hasExplicitConfigurationSelection = true
        let previousSelection = thoughtLevelSelection
        aiProviderID = id
        applyAIProviderDefaults(includeWorkspaceDefault: false)
        if let selection = thoughtLevelSelection, selection == previousSelection {
            linkedThoughtLevels = nil
            linkedThoughtLevelSelection = nil
            thoughtLevelID = ""
            Task { await refreshThoughtLevels(for: selection) }
        }
        rememberCurrentConfiguration()
    }

    private func selectModel(_ id: String) {
        guard modelID != id else { return }
        hasExplicitConfigurationSelection = true
        modelID = id
        preferredThoughtLevelID = nil
        invalidateThoughtLevelsIfNeeded()
        rememberCurrentConfiguration()
    }

    private func rememberCurrentConfiguration() {
        guard let aiProvider, aiProvider.available else { return }
        model.recordNewConversationConfiguration(NewConversationConfiguration(
            aiProviderID: aiProvider.aiProviderId,
            modelID: modelID,
            modeID: modeID,
            thoughtLevelID: thoughtLevelID
        ))
    }

    private func applyAIProviderDefaults(
        includeWorkspaceDefault: Bool = false,
        remembered: NewConversationConfiguration? = nil
    ) {
        guard let aiProvider else { return }
        let preferences = aiProviderPreferences[aiProvider.aiProviderId] ?? aiProviderPreferences[aiProvider.type]
        let availableModels = aiProvider.models?.availableModels ?? []
        let workspaceMatchesAIProvider = workspace?.defaultAIProvider == aiProvider.type || workspace?.defaultAIProvider == aiProvider.aiProviderId
        let workspaceModel = includeWorkspaceDefault && workspaceMatchesAIProvider ? workspace?.defaultModel : nil
        modelID = validID(workspaceModel, in: availableModels.map(\.modelId))
            ?? validID(remembered?.modelID, in: availableModels.map(\.modelId))
            ?? validID(preferences?.defaultModelID, in: availableModels.map(\.modelId))
            ?? availableModels.first?.modelId
            ?? aiProvider.modelId

        let availableModes = aiProvider.modes?.availableModes.map(\.id) ?? []
        let rememberedMode = remembered.flatMap { selection in
            selection.modeID.isEmpty ? "" : validID(selection.modeID, in: availableModes)
        }
        modeID = rememberedMode
            ?? validID(preferences?.defaultMode, in: availableModes)
            ?? validID(aiProvider.modes?.currentModeId, in: availableModes)
            ?? ""

        preferredThoughtLevelID = modelID == remembered?.modelID ? remembered?.thoughtLevelID : nil
        invalidateThoughtLevelsIfNeeded()
    }

    private func invalidateThoughtLevelsIfNeeded() {
        guard linkedThoughtLevelSelection != thoughtLevelSelection else { return }
        linkedThoughtLevels = nil
        linkedThoughtLevelSelection = nil
        thoughtLevelID = ""
    }

    private func refreshThoughtLevels(for selection: NewConversationAIProviderModelSelection?) async {
        guard let selection else {
            linkedThoughtLevels = nil
            linkedThoughtLevelSelection = nil
            thoughtLevelRequestID = nil
            thoughtLevelID = ""
            return
        }
        invalidateThoughtLevelsIfNeeded()
        let requestID = UUID()
        thoughtLevelRequestID = requestID
        do {
            let state = try await model.relinkACPThoughtLevels(
                aiProviderType: selection.aiProviderType,
                modelID: selection.modelID
            )
            try Task.checkCancellation()
            guard thoughtLevelSelection == selection, thoughtLevelRequestID == requestID else { return }
            let preferences = aiProviderPreferences[selection.aiProviderID] ?? aiProviderPreferences[selection.aiProviderType]
            let available = state.availableThoughtLevels.map(\.id)
            linkedThoughtLevels = state
            linkedThoughtLevelSelection = selection
            let rememberedThoughtLevel = preferredThoughtLevelID.flatMap { id in
                id.isEmpty ? "" : validID(id, in: available)
            }
            thoughtLevelID = rememberedThoughtLevel
                ?? validID(preferences?.defaultThoughtLevel, in: available)
                ?? validID(state.currentThoughtLevelId, in: available)
                ?? ""
            if hasExplicitConfigurationSelection {
                rememberCurrentConfiguration()
            }
        } catch is CancellationError {
            return
        } catch {
            guard thoughtLevelSelection == selection, thoughtLevelRequestID == requestID else { return }
            linkedThoughtLevels = AIProviderThoughtLevelState(
                availableThoughtLevels: [],
                currentThoughtLevelId: ""
            )
            linkedThoughtLevelSelection = selection
            thoughtLevelID = ""
            present(error)
        }
    }

    private func validID(_ candidate: String?, in available: [String]) -> String? {
        guard let candidate, available.contains(candidate) else { return nil }
        return candidate
    }

    private var favoriteModelIDs: Set<String> {
        guard let aiProvider else { return [] }
        return Set((aiProviderPreferences[aiProvider.aiProviderId] ?? aiProviderPreferences[aiProvider.type])?.favoriteModelIDs ?? [])
    }

    private var orderedModels: [AIProviderModel] {
        let available = aiProvider?.models?.availableModels ?? []
        let favoriteOrder = (aiProvider.flatMap { aiProviderPreferences[$0.aiProviderId] ?? aiProviderPreferences[$0.type] })?.favoriteModelIDs ?? []
        let byID = Dictionary(available.map { ($0.modelId, $0) }, uniquingKeysWith: { first, _ in first })
        let favorites = favoriteOrder.compactMap { byID[$0] }
        let favoriteSet = Set(favoriteOrder)
        return favorites + available.filter { !favoriteSet.contains($0.modelId) }
    }

    private func choices(for picker: NewConversationPicker) -> [QuartetChoice] {
        switch picker {
        case .aiProvider:
            return aiProviders.map { item in
                let name = item.displayName.isEmpty ? item.type : item.displayName
                return .aiProvider(
                    id: item.id,
                    title: name,
                    command: item.type,
                    note: item.available ? nil : item.availabilityLabel,
                    disabled: !item.available && item.id != aiProviderID,
                    usage: aiProviderUsageSummaries.summary(aiProvider: item),
                    retry: { Task { await loadAIProviderUsageSummaries() } }
                )
            }
        case .model:
            return orderedModels.map(QuartetChoice.composerModel)
        case .mode:
            return [QuartetChoice(id: "", title: "跟随 AI 提供商", detail: "使用 AI 提供商自身的默认模式")]
                + (aiProvider?.modes?.availableModes ?? []).map { QuartetChoice(id: $0.id, title: $0.name) }
        case .thoughtLevel:
            return [QuartetChoice(id: "", title: "跟随 AI 提供商", detail: "使用 AI 提供商自身的默认思考等级")]
                + (linkedThoughtLevels?.availableThoughtLevels ?? []).map { QuartetChoice(id: $0.id, title: $0.name) }
        }
    }

    /// 打开“选择 AI 提供商”弹窗时读取每个 AI 提供商的版本号与用量：先出缓存，再后台刷新。
    /// 失败不占用节流窗口，所以行内“重试”按钮直接再调一次。
    private func loadAIProviderUsageSummaries() async {
        await aiProviderUsageSummaries.load(aiProviders: aiProviders, model: model)
    }

    private func selectionBinding(for picker: NewConversationPicker) -> Binding<String> {
        switch picker {
        case .aiProvider:
            return Binding(get: { aiProviderID }, set: { selectAIProvider($0) })
        case .model:
            return Binding(get: { modelID }, set: { selectModel($0) })
        case .mode:
            return Binding(get: { modeID }, set: {
                hasExplicitConfigurationSelection = true
                modeID = $0
                rememberCurrentConfiguration()
            })
        case .thoughtLevel:
            return Binding(get: { thoughtLevelID }, set: {
                hasExplicitConfigurationSelection = true
                thoughtLevelID = $0
                rememberCurrentConfiguration()
            })
        }
    }

    private func create() async {
        guard !cannotCreate, let aiProvider, let payload = currentCreatePayload else { return }
        let generation = model.currentConnectionGeneration
        let submittedMessage = message
        let submittedImports = model.importedChatAttachments
        let submittedAttachments = pendingAttachments + submittedImports
        creating = true
        defer { creating = false }
        do {
            if createIntent?.payload != payload {
                createIntent = CreateJobIntent(
                    id: UUID().uuidString.lowercased(),
                    payload: payload
                )
            }
            guard let createIntent else { return }
            let request = CreateJobRequest(
                modelId: payload.modelID,
                aiProviderType: payload.aiProviderType,
                acpMode: payload.modeID,
                acpThoughtLevel: payload.thoughtLevelID,
                workdir: payload.workdir,
                workspaceId: payload.workspaceID,
                clientMessageId: createIntent.id
            )
            let jobID = try await model.createJob(request: request)
            guard generation == model.currentConnectionGeneration else { return }
            self.createIntent = nil
            model.recordNewConversationConfiguration(NewConversationConfiguration(
                aiProviderID: aiProvider.aiProviderId,
                modelID: payload.modelID,
                modeID: payload.modeID ?? "",
                thoughtLevelID: payload.thoughtLevelID ?? ""
            ))
            model.saveNewConversationDraft("", in: workspaceID)
            model.consumeImportedChatAttachments(submittedImports)
            do {
                sentMessageHistory = try model.recordSentMessage(
                    submittedMessage,
                    attachments: submittedAttachments,
                    workspaceID: payload.workspaceID
                )
            } catch {
                model.present(error)
            }
            let now = Int64(Date().timeIntervalSince1970 * 1_000)
            let summary = JobSummary(
                id: jobID,
                title: "新任务",
                modelId: payload.modelID,
                status: "pending",
                mode: "interactive",
                workspaceId: payload.workspaceID,
                workdir: payload.workdir,
                createdAt: now,
                updatedAt: now,
                pinnedAt: nil,
                sessionCount: 0,
                scheduleId: nil,
                shareToken: nil,
                aiProviderId: payload.aiProviderType,
                acpMode: payload.modeID,
                acpThoughtLevel: payload.thoughtLevelID
            )
            model.beginOptimisticJobExecution(id: jobID, fallback: summary)
            onCreated(ChatRoute(
                summary: summary,
                initialMessage: submittedMessage.trimmingCharacters(in: .whitespacesAndNewlines),
                initialMessageID: "initial-\(createIntent.id)",
                initialAttachments: submittedAttachments,
                aiProviderType: payload.aiProviderType,
                modelID: payload.modelID,
                modeID: payload.modeID,
                thoughtLevelID: payload.thoughtLevelID,
                initialImagePaths: nil,
                initialFileAttachments: nil,
                targetSessionID: nil
            ))
            await model.reloadJobs()
        } catch {
            guard generation == model.currentConnectionGeneration else { return }
            if isDefinitelyRejected(error) {
                createIntent = nil
            }
            present(error)
        }
    }

    private func isDefinitelyRejected(_ error: Error) -> Bool {
        (error as? APIError)?.requestWasRejected == true
    }

    private func loadSentMessageHistory() {
        do {
            sentMessageHistory = try model.sentMessageHistory(workspaceID: workspaceID)
        } catch {
            present(error)
        }
    }

    private func applyHistory(_ item: SentMessageHistoryItem) -> Bool {
        do {
            let attachments = try model.sentMessageHistoryAttachments(for: item)
            message = item.composerContent
            pendingAttachments = attachments
            selectedPhotos = []
            return true
        } catch {
            present(error)
            return false
        }
    }

    private func loadPhotos(_ items: [PhotosPickerItem]) async {
        attachmentImportCount += 1
        defer { attachmentImportCount -= 1 }
        var uploads: [PendingUpload] = []
        var failures: [String] = []
        for (index, item) in items.enumerated() {
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else {
                    throw APIError(summary: "图片为空", detail: "照片选择器没有返回图片数据。")
                }
                let contentType = item.supportedContentTypes.first
                uploads.append(try ChatAttachmentProcessor.prepareImageUpload(
                    data: data,
                    suggestedFilename: "ios-\(UUID().uuidString).\(contentType?.preferredFilenameExtension ?? "jpg")",
                    contentType: contentType
                ))
            } catch {
                failures.append("第 \(index + 1) 张图片：\(attachmentErrorDetail(error))")
            }
        }
        selectedPhotos = []
        pendingAttachments.append(contentsOf: uploads)
        presentAttachmentFailures(failures)
    }

    private func seedImageEditorUITestAttachmentIfNeeded() {
#if DEBUG
        guard model.seedsImageEditorUITestAttachment, pendingAttachments.isEmpty else { return }
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        let image = UIGraphicsImageRenderer(size: CGSize(width: 1_200, height: 800), format: format).image { context in
            UIColor(red: 0.12, green: 0.24, blue: 0.48, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 600, height: 800))
            UIColor(red: 0.92, green: 0.58, blue: 0.18, alpha: 1).setFill()
            context.fill(CGRect(x: 600, y: 0, width: 600, height: 800))
        }
        guard let data = image.jpegData(compressionQuality: 0.9) else { return }
        pendingAttachments = [PendingUpload(
            data: data,
            filename: "image-editor-e2e.jpg",
            mimeType: "image/jpeg",
            isImage: true
        )]
#endif
    }

    private func addCameraImage(_ image: UIImage) {
        do {
            pendingAttachments.append(try ChatAttachmentProcessor.prepareImageUpload(
                image: image,
                suggestedFilename: "camera-\(UUID().uuidString).jpg"
            ))
        } catch {
            present(error)
        }
    }

    private func editImageAttachment(_ upload: PendingUpload) {
        guard upload.isImage, let image = UIImage(data: upload.data) else {
            present(APIError(
                summary: "图片数据无效".localizedForApp,
                detail: AppLanguage.localizedFormat("无法打开 %@ 进行编辑。", upload.filename)
            ))
            return
        }
        composerFocused = false
        editingAttachmentID = upload.id
        activeImageEdit = ImageAttachmentEditRequest(
            image: image,
            suggestedFilename: upload.filename
        )
    }

    private func completeImageEditing(_ image: UIImage, suggestedFilename: String) {
        do {
            let upload = try ChatAttachmentProcessor.prepareImageUpload(
                image: image,
                suggestedFilename: suggestedFilename
            )
            guard let id = editingAttachmentID, draftAttachments.replace(id: id, with: upload) else {
                throw APIError(
                    summary: "无法保存图片".localizedForApp,
                    detail: "原附件已不存在，请重新选择图片。".localizedForApp
                )
            }
        } catch {
            if let error = error as? APIError {
                deferredImageEditError = PresentedError(title: error.summary, detail: error.detail)
            } else {
                deferredImageEditError = PresentedError(
                    title: "图片编辑失败".localizedForApp,
                    detail: String(describing: error)
                )
            }
        }
        activeImageEdit = nil
        editingAttachmentID = nil
    }

    private func cancelImageEditing() {
        activeImageEdit = nil
        editingAttachmentID = nil
    }

    private func imageEditorDidDismiss() {
        editingAttachmentID = nil
        if let deferredImageEditError {
            self.deferredImageEditError = nil
            localError = deferredImageEditError
        }
    }

    private func loadDocuments(_ urls: [URL]) async {
        attachmentImportCount += 1
        defer { attachmentImportCount -= 1 }
        var uploads: [PendingUpload] = []
        var failures: [String] = []
        for url in urls {
            do {
                uploads.append(try await ChatAttachmentProcessor.readDocumentUpload(url, isLocalCopy: true))
            } catch {
                failures.append("\(url.lastPathComponent)：\(attachmentErrorDetail(error))")
            }
        }
        pendingAttachments.append(contentsOf: uploads)
        presentAttachmentFailures(failures)
    }

    private func attachmentErrorDetail(_ error: Error) -> String {
        if let error = error as? APIError { return "\(error.summary)\n\(error.detail)" }
        return String(describing: error)
    }

    private func presentAttachmentFailures(_ failures: [String]) {
        guard !failures.isEmpty else { return }
        present(APIError(summary: "部分附件读取失败", detail: failures.joined(separator: "\n\n")))
    }

    private func requestCameraAccess() {
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            present(APIError(summary: "相机不可用", detail: "当前设备没有可用相机。"))
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            showsCameraPicker = true
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { granted in
                Task { @MainActor in
                    if granted {
                        showsCameraPicker = true
                    } else {
                        present(APIError(summary: "没有相机权限", detail: "请在系统设置中允许 Sophia 访问相机后重试。"))
                    }
                }
            }
        case .denied, .restricted:
            present(APIError(summary: "没有相机权限", detail: "请在系统设置中允许 Sophia 访问相机后重试。"))
        @unknown default:
            present(APIError(summary: "相机权限状态未知", detail: "系统返回了未知的相机权限状态。"))
        }
    }

    private func present(_ error: Error) {
        if let error = error as? APIError {
            localError = PresentedError(title: error.summary, detail: error.detail)
        } else {
            localError = PresentedError(title: "操作失败", detail: String(describing: error))
        }
    }
}

/// 首页、任务列表和启动页共用的工作空间弹窗。
struct WorkspaceLaunchPicker: View {
    @Environment(\.dismiss) private var dismiss

    let workspaces: [WorkspaceSummary]
    let selectedWorkspaceID: String?
    /// 传 true 时在列表首位插入“全部工作空间”一行，选中它会回调 nil。
    var includesAllOption: Bool = false
    let accessibilityIdentifierPrefix: String
    let onSelect: (String?) -> Void

    var body: some View {
        NavigationStack {
            Group {
                if workspaces.isEmpty, !includesAllOption {
                    ContentUnavailableView(
                        "没有可用的工作空间",
                        systemImage: "square.stack.3d.up.slash",
                        description: Text("请先在 Web 端创建工作空间。")
                    )
                } else {
                    ScrollView {
                        LazyVStack(spacing: 0) {
                            if includesAllOption {
                                workspaceRow(
                                    id: nil,
                                    title: "ALL",
                                    detail: "显示所有工作空间的任务",
                                    tint: QuartetTheme.accent
                                )
                            }

                            ForEach(Array(workspaces.enumerated()), id: \.element.id) { index, workspace in
                                if index > 0 || includesAllOption {
                                    Divider()
                                        .overlay(QuartetTheme.divider)
                                        .padding(.leading, 62)
                                }
                                workspaceRow(
                                    id: workspace.id,
                                    title: workspace.displayName,
                                    detail: workspace.workdir,
                                    tint: QuartetTheme.workspaceTint(workspace)
                                )
                            }
                        }
                        .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .stroke(QuartetTheme.divider.opacity(0.8), lineWidth: 1)
                        }
                        .padding(.horizontal, 20)
                        .padding(.top, 8)
                        .padding(.bottom, 20)
                    }
                }
            }
            .background(QuartetTheme.canvas)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text("选择工作空间")
                        .font(.quartet(.regular, weight: .semibold))
                        .foregroundStyle(QuartetTheme.primaryText)
                        .accessibilityAddTraits(.isHeader)
                }
            }
        }
    }

    private func workspaceRow(
        id: String?,
        title: String,
        detail: String,
        tint: Color
    ) -> some View {
        let selected = id == selectedWorkspaceID
        return Button {
            onSelect(id)
            dismiss()
        } label: {
            HStack(spacing: 12) {
                Circle()
                    .fill(tint.opacity(0.11))
                    .frame(width: 38, height: 38)
                    .overlay {
                        Circle()
                            .fill(tint)
                            .frame(width: 10, height: 10)
                    }
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 3) {
                    Text(title.localizedForApp)
                        .font(.quartet(.regular, weight: .semibold))
                        .foregroundStyle(QuartetTheme.primaryText)
                        .lineLimit(1)
                    Text(detail.localizedForApp)
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                Spacer(minLength: 8)

                if selected {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.quartet(.regular, weight: .semibold))
                        .foregroundStyle(QuartetTheme.accent)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 13)
            .frame(minHeight: 64)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title)，\(detail)")
        .accessibilityValue(selected ? "已选择" : "")
        .accessibilityHint("选择此工作空间并关闭弹窗")
        .accessibilityIdentifier("\(accessibilityIdentifierPrefix)\(id ?? "all")")
    }
}

struct MessagePresetHistorySheet: View {
    @Binding var currentMessage: String
    let workspaceID: String?
    let history: [SentMessageHistoryItem]
    let onApplyHistory: (SentMessageHistoryItem) -> Bool

    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss
    @State private var pendingPreset: MessagePreset?

    private struct RefreshRequest: Equatable {
        let workspaceID: String
        let connectionRevision: UInt64
        let presetsRevision: UInt64
        let canSync: Bool
    }

    private var refreshRequest: RefreshRequest? {
        guard scenePhase == .active, model.canLoadMessagePresets,
              let workspaceID, !workspaceID.isEmpty else { return nil }
        return RefreshRequest(
            workspaceID: workspaceID,
            connectionRevision: model.connectionRevision,
            presetsRevision: model.messagePresetsRevision,
            canSync: model.phase == .connected
        )
    }

    var body: some View {
        let request = refreshRequest
        let snapshot = workspaceID.flatMap { model.messagePresetSnapshots[$0] }
        let projectPresets = snapshot?.project ?? []
        let global = workspaceID?.isEmpty == false && snapshot?.unavailable != true
            ? model.globalMessagePresetSnapshot : nil
        let globalPresets = global ?? []
        let errors = snapshot?.errors ?? []
        let loading = request != nil && snapshot?.project == nil && global == nil && errors.isEmpty
            && (request?.canSync == true || snapshot == nil)
        let hasContent = !projectPresets.isEmpty || !globalPresets.isEmpty || !history.isEmpty

        NavigationStack {
            Group {
                if loading, !hasContent, errors.isEmpty {
                    VStack(spacing: 14) {
                        ProgressView()
                            .controlSize(.large)
                            .tint(QuartetTheme.accent)
                        Text("正在读取预置消息…")
                            .font(.quartet(.control))
                            .foregroundStyle(QuartetTheme.secondaryText)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if !hasContent, errors.isEmpty {
                    ContentUnavailableView(
                        "暂无预置消息或历史",
                        systemImage: "text.badge.plus",
                        description: Text("可在 Web 端设置预置消息；成功发送的消息会保存在最近发送中。")
                    )
                } else {
                    List {
                        if loading {
                            HStack(spacing: 10) {
                                ProgressView().controlSize(.small)
                                Text("正在刷新预置消息…")
                            }
                            .foregroundStyle(QuartetTheme.secondaryText)
                        }

                        if !errors.isEmpty {
                            Section("加载错误") {
                                ForEach(Array(errors.enumerated()), id: \.offset) { _, error in
                                    Text(error)
                                        .font(.quartet(.detail, design: .monospaced))
                                        .foregroundStyle(QuartetTheme.failed)
                                        .textSelection(.enabled)
                                }
                            }
                        }

                        Section {
                            presetRows(projectPresets, source: .currentProject, scope: "project")
                            presetRows(globalPresets, source: .allProjects, scope: "global")

                            if !history.isEmpty {
                                ForEach(history) { item in
                                    Button { applyHistory(item) } label: {
                                        MessageLibraryRow(
                                            title: historyPreview(item),
                                            subtitle: historySubtitle(item),
                                            icon: "clock.arrow.circlepath",
                                            source: .recentlySent
                                        )
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(historyPreview(item))
                                    .accessibilityValue(MessageLibrarySource.recentlySent.title.localizedForApp)
                                    .accessibilityHint("替换当前输入内容")
                                    .accessibilityIdentifier("sent-message-history-item-\(item.id)")
                                }
                            }
                        }
                    }
                    .scrollContentBackground(.hidden)
                }
            }
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle("预置消息与历史")
            .alert(
                "输入框已有内容",
                isPresented: Binding(
                    get: { pendingPreset != nil },
                    set: { if !$0 { pendingPreset = nil } }
                )
            ) {
                Button("追加") { applyPendingPreset(append: true) }
                Button("替换") { applyPendingPreset(append: false) }
                Button("关闭", role: .cancel) { pendingPreset = nil }
            } message: {
                Text("请选择替换当前草稿，或把预置消息追加到草稿末尾。")
            }
        }
        .task(id: request) {
            guard let request else { return }
            model.refreshMessagePresets(workspaceID: request.workspaceID)
            while request.canSync && !Task.isCancelled {
                try? await Task.sleep(for: AppModel.messagePresetsRefreshInterval)
                if Task.isCancelled { break }
                model.refreshMessagePresets(workspaceID: request.workspaceID)
            }
        }
    }

    @ViewBuilder
    private func presetRows(
        _ presets: [MessagePreset],
        source: MessageLibrarySource,
        scope: String
    ) -> some View {
        if !presets.isEmpty {
            ForEach(presets) { preset in
                Button { selectPreset(preset) } label: {
                    MessageLibraryRow(
                        title: preset.name?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                            ? preset.name!
                            : messagePreview(preset.content),
                        subtitle: preset.name?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                            ? messagePreview(preset.content)
                            : nil,
                        icon: preset.content.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
                            ? "terminal"
                            : "text.bubble",
                        source: source
                    )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(preset.name?.isEmpty == false ? preset.name! : messagePreview(preset.content))
                .accessibilityValue(source.title.localizedForApp)
                .accessibilityHint(currentMessage.isEmpty ? "填入消息输入框" : "选择追加或替换当前输入内容")
                .accessibilityIdentifier("message-preset-\(scope)-\(preset.id)")
            }
        }
    }

    private func selectPreset(_ preset: MessagePreset) {
        if currentMessage.isEmpty {
            applyPreset(preset, append: false)
        } else {
            pendingPreset = preset
        }
    }

    private func applyPendingPreset(append: Bool) {
        guard let pendingPreset else { return }
        self.pendingPreset = nil
        applyPreset(pendingPreset, append: append)
    }

    private func applyPreset(_ preset: MessagePreset, append: Bool) {
        if append, !currentMessage.isEmpty {
            currentMessage += "\n\n\(preset.content)"
        } else {
            currentMessage = preset.content
        }
        dismiss()
    }

    private func applyHistory(_ item: SentMessageHistoryItem) {
        if onApplyHistory(item) { dismiss() }
    }

    private func historyPreview(_ item: SentMessageHistoryItem) -> String {
        let preview = messagePreview(item.composerContent)
        if preview != "（空）".localizedForApp { return preview }
        if item.imageAttachmentCount > 0 { return "[图片]".localizedForApp }
        if item.fileAttachmentCount > 0 { return "[文件]".localizedForApp }
        return preview
    }

    private func historySubtitle(_ item: SentMessageHistoryItem) -> String {
        var parts = [
            Date(timeIntervalSince1970: Double(item.createdAt) / 1_000)
                .formatted(date: .abbreviated, time: .shortened)
        ]
        if item.imageAttachmentCount > 0 {
            parts.append("\("[图片]".localizedForApp) ×\(item.imageAttachmentCount)")
        }
        if item.fileAttachmentCount > 0 {
            parts.append("\("[文件]".localizedForApp) ×\(item.fileAttachmentCount)")
        }
        return parts.joined(separator: " · ")
    }

    private func messagePreview(_ content: String) -> String {
        let value = content
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
        guard !value.isEmpty else { return "（空）".localizedForApp }
        return value.count > 120 ? "\(value.prefix(120))…" : value
    }
}

private enum MessageLibrarySource: Equatable {
    case currentProject
    case allProjects
    case recentlySent

    var title: String {
        switch self {
        case .currentProject: "当前项目"
        case .allProjects: "全部项目"
        case .recentlySent: "最近发送"
        }
    }

    var tint: Color {
        switch self {
        case .currentProject: QuartetTheme.messageSourceCurrentProject
        case .allProjects: QuartetTheme.messageSourceAllProjects
        case .recentlySent: QuartetTheme.messageSourceHistory
        }
    }
}

private struct MessageLibraryRow: View {
    let title: String
    let subtitle: String?
    let icon: String
    let source: MessageLibrarySource

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.accent)
                .frame(width: 32, height: 32)
                .background(QuartetTheme.accent.opacity(0.1), in: RoundedRectangle(cornerRadius: 9, style: .continuous))

            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(title)
                        .font(.quartet(.control, weight: .medium))
                        .foregroundStyle(QuartetTheme.primaryText)
                        .lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    Text(source.title.localizedForApp)
                        .font(.quartet(.compact, weight: .medium))
                        .foregroundStyle(source.tint)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(
                            source.tint.opacity(0.1),
                            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                        )
                        .overlay {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(source.tint.opacity(0.2), lineWidth: 1)
                        }
                        .accessibilityHidden(true)
                }
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.quartet(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .lineLimit(2)
                }
            }

            Image(systemName: "chevron.right")
                .font(.quartet(.compact, weight: .bold))
                .foregroundStyle(QuartetTheme.secondaryText.opacity(0.7))
                .padding(.top, 8)
        }
        .padding(.vertical, 5)
        .contentShape(Rectangle())
    }
}
