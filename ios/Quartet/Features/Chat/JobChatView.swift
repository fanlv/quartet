import AVFoundation
import PhotosUI
import SwiftUI
import UIKit

private enum ChatConfigurationPicker: String, Identifiable {
    case model
    case thoughtLevel

    var id: String { rawValue }
    var title: String {
        switch self {
        case .model: "选择模型"
        case .thoughtLevel: "选择思考等级"
        }
    }
}

private struct ChatAIProviderModelSelection: Hashable {
    let jobID: String
    let aiProviderType: String
    let modelID: String
}

/// 聊天时间线只保留“跟随最新”和“浏览历史”两个互斥状态。
/// 浏览态记录进入时的内容版本，用于提示这期间是否又收到了新内容。
private enum ChatTimelineMode: Equatable {
    case following
    case browsing(anchor: Int)

    var isFollowing: Bool {
        if case .following = self { return true }
        return false
    }

    var browsingAnchor: Int? {
        if case .browsing(let anchor) = self { return anchor }
        return nil
    }
}

private enum ChatTimelineWindow {
    /// 默认非懒加载窗口有明确上限，避免长会话首次创建几百个 Markdown 视图。
    static let initialMessageCount = 80
    static let earlierTurnCount = 4
    static let automaticPageLimit = 8
    static let earlierControlHeight: CGFloat = 44
    /// 顶部翻页哨兵只负责可见性检测，保持固定的 1pt 高度，不把首条消息下推。
    /// 加载指示器放在 ScrollView 浮层中，状态切换不改变内容高度。
    static let earlierSentinelHeight: CGFloat = 1
}

struct JobChatView<HomeActions: View>: View {
    private struct StreamRequest: Equatable {
        let jobID: String
        let connectionRevision: UInt64
    }

    @EnvironmentObject private var appModel: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.taskListChatID) private var taskListChatID
    @StateObject private var chat: ChatViewModel
    let route: ChatRoute
    private let homeActions: HomeActions
    private let openHomeJobDetails: ((JobSummary) -> Void)?
    private let onJobUnavailable: ((APIError) -> Void)?
    @State private var initialDetail: JobDetail?

    @State private var draft = ""
    @State private var restoredPersistentDraftJobID: String?
    @State private var selectedPhotos: [PhotosPickerItem] = []
    @State private var showsPhotoPicker = false
    @State private var pendingAttachments: [PendingUpload] = []
    @State private var attachmentImportCount = 0
    @State private var activeImageEdit: ImageAttachmentEditRequest?
    @State private var editingAttachmentID: UUID?
    @State private var deferredImageEditError: APIError?
    @State private var confirmsStop = false
    @State private var showsCameraPicker = false
    @State private var showsDocumentPicker = false
    @State private var showsMessageLibrary = false
    @State private var sentMessageHistory: [SentMessageHistoryItem] = []
    @State private var timelineMode: ChatTimelineMode = .following
    @State private var userIsScrollingTimeline = false
    @State private var timelineTopIsVisible = false
    @State private var timelineBottomIsVisible = true
    @State private var timelineScrollable: Bool?
    @State private var automaticHistoryPages = 0
    /// 渲染窗口的起点：body 开头要跳过多少条更早历史。
    ///
    /// 首次打开时从最新一页开始。浏览历史后，保留已展开的起点，流式追加和回到底部
    /// 都沿用这个窗口。向前翻页时按需扩大窗口。
    @State private var hiddenEarlierMessageCount: Int?
    /// 翻页期间的还原锚点：翻页前视口顶部那条消息，新内容进入视图树后把它重新对齐回顶部。
    @State private var pendingTimelineAnchorID: String?
    @State private var timelineAnchorRestoreRequests = 0
    @State private var earlierPageLoadInFlight = false
    @State private var earlierPageTask: Task<Void, Never>?
    @State private var followBottomRequests = 0
    /// 时间线内容区的实际宽度（已扣掉列表的水平内边距），气泡按它算宽度上限。
    @State private var timelineContentWidth: CGFloat = 0
    @State private var openReplyProcesses: Set<String> = []
    @State private var openToolGroups: Set<String> = []
    @State private var openToolCalls: Set<String> = []
    @State private var configuredModels: AIProviderModelState?
    @State private var configuredThoughtLevels: AIProviderThoughtLevelState?
    @State private var configuredThoughtLevelSelection: ChatAIProviderModelSelection?
    @State private var thoughtLevelRequestID: UUID?
    @State private var aiProviderPreferences: [String: AIProviderPreferences] = [:]
    @State private var loadedAIProviderCatalog: StreamRequest?
    @State private var changingACPConfiguration = false
    @State private var configurationPicker: ChatConfigurationPicker?
    @State private var gitBranch = ""
    @State private var linkOpener = ChatLinkOpener()
    @State private var webDestination: ChatWebDestination?
    @FocusState private var composerFocused: Bool

    private var draftAttachments: ChatDraftAttachments { ChatDraftAttachments(local: $pendingAttachments, model: appModel) }
    private var isImportingAttachments: Bool { attachmentImportCount > 0 || appModel.chatFileImportCount > 0 }

    init(
        route: ChatRoute,
        initialDetail: JobDetail? = nil,
        chat: ChatViewModel? = nil,
        openHomeJobDetails: ((JobSummary) -> Void)? = nil,
        onJobUnavailable: ((APIError) -> Void)? = nil,
        @ViewBuilder homeActions: () -> HomeActions = { EmptyView() }
    ) {
        self.route = route
        self.homeActions = homeActions()
        self.openHomeJobDetails = openHomeJobDetails
        self.onJobUnavailable = onJobUnavailable
        _chat = StateObject(wrappedValue: chat ?? ChatViewModel())
        _initialDetail = State(initialValue: initialDetail)
    }

    var body: some View {
        let streamRequest = scenePhase == .active && appModel.phase == .connected
            ? StreamRequest(jobID: route.summary.id, connectionRevision: appModel.connectionRevision)
            : nil
        Group {
            if openHomeJobDetails != nil {
                chatContent
                    .quartetNavigationTitle(Text(verbatim: chatTitle), accessibilityIdentifier: "home-conversation-title")
            } else {
                chatContent
                    .ignoresSafeArea(.container, edges: .bottom)
                    .quartetNavigationTitle(chatTitle)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            HStack(spacing: 0) { jobActions }
                        }
                        .sharedBackgroundVisibility(.hidden)
                    }
                    .quartetPlainNavigationBackButton()
            }
        }
        .onAppear {
            restorePersistentDraft()
        }
        .onChange(of: route.summary.id) { _, _ in
            restorePersistentDraft()
        }
        .onChange(of: draft) { _, content in
            guard restoredPersistentDraftJobID == route.summary.id else { return }
            appModel.saveJobConversationDraft(content, jobID: route.summary.id)
        }
        .task(id: streamRequest) {
            guard streamRequest != nil, !Task.isCancelled else { return }
            if appModel.isRunningUITests {
                chat.startUITestPreview(
                    route: route,
                    includesLongTimeline: appModel.seedsLongChatUITestTimeline
                )
                return
            }
            do {
                let client = try appModel.apiClient()
                let detail = initialDetail
                initialDetail = nil
                await chat.start(route: route, client: client, initialDetail: detail, onJobUnavailable: onJobUnavailable)
            } catch {
                appModel.present(error)
            }
        }
        .task(id: streamRequest) {
            guard let streamRequest, appModel.can("ai-provider.read") else { return }
            do {
                _ = try await appModel.aiProviderCatalog()
                try Task.checkCancellation()
                loadedAIProviderCatalog = streamRequest
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                appModel.present(error)
            }
        }
        .task(id: thoughtLevelSelection) {
            await refreshThoughtLevels(for: thoughtLevelSelection)
        }
        .task(id: route.summary.id) {
            do {
                aiProviderPreferences = try await appModel.aiProviderPreferences()
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                aiProviderPreferences = [:]
                appModel.present(error)
            }
        }
        .task(id: workspaceContextKey) {
            appModel.refreshMessagePresets(workspaceID: route.summary.workspaceId)
            await loadGitBranch()
        }
        .onDisappear {
            cancelEarlierPageLoad()
            chat.pauseStreaming()
        }
        .onChange(of: streamRequest) { _, request in
            guard request == nil else { return }
            cancelEarlierPageLoad()
            chat.pauseStreaming()
        }
        .onChange(of: selectedPhotos) { _, items in
            guard !items.isEmpty else { return }
            Task { await loadPhotos(items) }
        }
        .photosPicker(isPresented: $showsPhotoPicker, selection: $selectedPhotos, maxSelectionCount: nil, matching: .images)
        .onChange(of: chat.restoreDraftVersion) { _, _ in
            guard let restored = chat.restoreDraft else { return }
            draft = restored.text
            pendingAttachments = restored.attachments
            selectedPhotos = []
        }
        .onChange(of: chat.authoritativeTitleVersion) { _, _ in
            appModel.synchronizeJobTitle(
                id: route.summary.id,
                title: chat.title,
                fallback: route.summary
            )
            Task { await appModel.reloadJobs() }
        }
        .onChange(of: chat.terminalStateVersion) { _, _ in
            guard route.summary.mode != "graph" else { return }
            Task { await appModel.reloadJobs() }
        }
        .onChange(of: chat.expectsExecution) { wasExpected, isExpected in
            if isExpected {
                // The dashboard stays mounted underneath this NavigationStack. Mirror every
                // execution-start signal back into its shared snapshot so a late JOB_STARTED /
                // RUN_STARTED can repair an earlier transient idle state while the POST, SSE and
                // history reconciliation race each other.
                appModel.beginOptimisticJobExecution(id: route.summary.id, fallback: route.summary)
                return
            }
            guard wasExpected else { return }
            appModel.cancelOptimisticJobExecution(id: route.summary.id)
            Task { await appModel.reloadJobs() }
        }
        .alert("停止当前执行？", isPresented: $confirmsStop) {
            Button("关闭", role: .cancel) {}
            Button("停止", role: .destructive) {
                Task {
                    do {
                        try await appModel.stopJob(id: route.summary.id)
                        chat.markStopped()
                    } catch {
                        appModel.present(error)
                    }
                }
            }
        } message: {
            Text((chat.serverQueue.items.isEmpty
                ? "正在执行的 AI 提供商将收到停止请求。"
                : "正在执行的 AI 提供商将收到停止请求，后续排队消息会保留并暂停，需手动继续。").localizedForApp)
        }
        .sheet(isPresented: $showsCameraPicker) {
            CameraImagePicker(
                onImagePicked: { image in
                    showsCameraPicker = false
                    Task { await setCameraImage(image) }
                },
                onCancel: {
                    showsCameraPicker = false
                }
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
        .sheet(isPresented: $showsDocumentPicker) {
            DocumentAttachmentPicker(
                onDocumentsPicked: { urls in
                    showsDocumentPicker = false
                    Task { await loadDocuments(urls) }
                },
                onCancel: {
                    showsDocumentPicker = false
                }
            )
            .quartetSheetStyle()
        }
        .sheet(isPresented: $showsMessageLibrary) {
            MessagePresetHistorySheet(
                currentMessage: $draft,
                workspaceID: route.summary.workspaceId,
                history: sentMessageHistory,
                onApplyHistory: applyHistory
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
        .sheet(item: $configurationPicker) { picker in
            QuartetChoiceSheet(
                title: picker.title,
                choices: configurationOptions(for: picker),
                selection: Binding(
                    get: { configurationSelectionID(for: picker) ?? "" },
                    set: { id in
                        Task {
                            switch picker {
                            case .model:
                                await selectModel(id)
                            case .thoughtLevel:
                                await selectThoughtLevel(id)
                            }
                        }
                    }
                ),
                accessibilityPrefix: "chat-configuration-option",
                favoriteIDs: picker == .model ? favoriteModelIDs : []
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
        .fullScreenCover(item: $webDestination) { destination in
            NavigationStack {
                ChatWebViewPage(
                    destination: destination,
                    onError: { appModel.present($0) }
                )
            }
            .quartetSheetStyle()
        }
    }

    private var chatTitle: String {
        chat.title.isEmpty ? route.summary.displayTitle : chat.title
    }

    private var chatContent: some View {
        VStack(spacing: 0) {
            if openHomeJobDetails != nil {
                WrappingHStack(spacing: 0, rowAlignment: .center) {
                    homeActions
                    jobActions
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 8)
            }
            if let agent = chat.jobAgent {
                HStack(spacing: 6) {
                    AgentAvatarView(name: agent.name, url: agent.avatarUrl, tint: QuartetTheme.workspaceTint(agent.id, color: agent.color), size: 24)
                    Text(agent.name).lineLimit(1)
                    if agent.deleted == true { Text("已删除") }
                }
                .font(.chat(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.secondaryText)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 18)
                .padding(.vertical, 5)
                .accessibilityIdentifier("chat-agent-identity")
            }
            messageList
            composer.tracksChatComposerVisibility()
        }
        .background(QuartetTheme.canvas)
        .font(.chat(.regular))
    }

    @ViewBuilder
    private var jobActions: some View {
        if openHomeJobDetails == nil, appModel.can("job.read"), let taskListChatID {
            TaskListToolbarButton { taskListChatID.wrappedValue = route.summary.id }
        }
        TerminalToolbarButton(target: .job(id: route.summary.id), identifier: "chat-terminal")
        WorkspaceDirectoryToolbarButton(
            workspaceTitle: workspaceName ?? route.summary.workspaceId ?? "工作空间".localizedForApp,
            workspaceRoot: workspaceWorkdir,
            identifier: "chat-workspace-files",
            width: openHomeJobDetails == nil ? 30 : 44
        )
        Group {
            if let openHomeJobDetails {
                Button { openHomeJobDetails(currentJobSummary) } label: { jobDetailsIcon }
                    .accessibilityIdentifier("home-job-details")
            } else {
                NavigationLink { JobDetailView(summary: currentJobSummary) } label: { jobDetailsIcon }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Job 详情")
    }

    private var jobDetailsIcon: some View {
        Image(systemName: "info.circle")
            .font(.quartet(.regular, weight: .semibold))
            .foregroundStyle(QuartetTheme.accent)
            .frame(width: openHomeJobDetails == nil ? 30 : 44, height: 44)
            .contentShape(Rectangle())
    }

    private var currentJobSummary: JobSummary {
        appModel.jobSummary(id: route.summary.id) ?? route.summary
    }

    /// 只渲染最近一段历史，确保非懒加载容器的工作量有界。
    ///
    /// 钉在最前面的轮首占位不占窗口配额：它代表的就是「已加载窗口之上那条用户消息」，
    /// 而窗口的跳过量是相对它之后那段算的，所以它总是被单独放回列表最前面。
    private var timelineMessages: [ChatMessage] {
        let pinnedCount = pinnedRoundHeadCount
        let body = chat.messages.dropFirst(pinnedCount + hiddenTimelineMessageCount)
        guard pinnedCount > 0 else { return Array(body) }
        return Array(chat.messages.prefix(pinnedCount)) + Array(body)
    }

    private var timeline: (rows: [ChatTimelineRow], hasLiveProcess: Bool) {
        ChatTimelineRow.project(
            timelineMessages,
            openProcesses: openReplyProcesses,
            hasUnloadedEarlier: chat.hasMoreEarlierMessages && hiddenTimelineMessageCount == 0,
            isRunning: chat.isReplyRunning,
            activeRoundStartedAt: chat.activeRoundStartedAt
        )
    }

    private var pinnedRoundHeadCount: Int {
        chat.messages.prefix(while: { $0.isRoundHeadPinned }).count
    }

    /// 轮首占位始终渲染，不参与窗口配额，所以窗口只在它之后的这段里挪动。
    private var timelineBodyCount: Int {
        max(0, chat.messages.count - pinnedRoundHeadCount)
    }

    private var initialTimelineSkip: Int {
        return max(0, timelineBodyCount - ChatTimelineWindow.initialMessageCount)
    }

    private func skipToTurnStart(_ skip: Int) -> Int {
        let pinnedCount = pinnedRoundHeadCount
        return ChatTimelineRow.startOfTurn(chat.messages, at: pinnedCount + skip, lowerBound: pinnedCount) - pinnedCount
    }

    /// 窗口之上、还没渲染出来的更早历史条数。
    ///
    /// 描述窗口的是「跳过多少条」而不是「渲染多少条」，这一点是位置稳定的关键：
    /// 尾部追加、历史折叠、翻页 prepend 都不改这个数，窗口起点对应的那条消息就不会变，
    /// 视口上方的内容高度也就不会凭空增减。
    private var hiddenTimelineMessageCount: Int {
        // 固化值不小于当前可用条数说明列表被整体换过（切会话 / 切 Graph 结点），
        // 这时固化的起点已经没有意义，回落到尾部对齐，免得渲染出一个空窗口。
        guard let fixed = hiddenEarlierMessageCount, fixed < timelineBodyCount else {
            return skipToTurnStart(initialTimelineSkip)
        }
        return max(0, fixed)
    }

    private var hasEarlierTimelineHistory: Bool {
        hiddenTimelineMessageCount > 0 || chat.hasMoreEarlierMessages
    }

    private var showEarlierHistoryControl: Bool {
        hasEarlierTimelineHistory && (timelineScrollable == true || !timelineMode.isFollowing
            || (automaticHistoryPages >= ChatTimelineWindow.automaticPageLimit && !earlierPageLoadInFlight))
    }

    private var automaticHistoryStep: Int? {
        guard timelineScrollable == false, timelineMode.isFollowing, !chat.loading,
              hasEarlierTimelineHistory, !earlierPageLoadInFlight,
              automaticHistoryPages < ChatTimelineWindow.automaticPageLimit else { return nil }
        return automaticHistoryPages
    }

    private var timelineHasPendingUpdates: Bool {
        guard let anchor = timelineMode.browsingAnchor else { return false }
        return anchor != chat.scrollAnchor
    }

    private func beginTimelineBrowsing() {
        guard timelineMode.isFollowing else { return }
        cancelEarlierPageLoad()
        // 首次浏览时固定起点，以便后续在浏览和跟随之间切换时继续使用同一窗口。
        hiddenEarlierMessageCount = hiddenTimelineMessageCount
        timelineMode = .browsing(anchor: chat.scrollAnchor)
    }

    /// 非懒加载窗口里的底部位置是完整布局后的真实位置，不再经过离屏 cell 高度估算。
    private func scrollTimelineToBottom(_ proxy: ScrollViewProxy) {
        withTransaction(Transaction(animation: nil)) {
            proxy.scrollTo("chat-bottom", anchor: .bottom)
        }
    }

    /// 回到跟随最新时保留已展开的历史，并撤销还没完成的历史定位。
    private func enterTimelineFollow() {
        guard !timelineMode.isFollowing else { return }
        cancelEarlierPageLoad()
        timelineMode = .following
    }

    private func resumeTimelineFollow(_ proxy: ScrollViewProxy) {
        enterTimelineFollow()
        scrollTimelineToBottom(proxy)
    }

    private func cancelEarlierPageLoad() {
        earlierPageTask?.cancel()
        earlierPageTask = nil
        earlierPageLoadInFlight = false
        pendingTimelineAnchorID = nil
    }

    /// 列表填满前逐页补齐。在顶部翻页时，合并够一批对话轮后再恢复阅读位置。
    private func loadEarlierTimelineMessages(automatically: Bool = false) {
        guard !earlierPageLoadInFlight, pendingTimelineAnchorID == nil else { return }
        guard hasEarlierTimelineHistory else { return }
        let anchorID = automatically ? nil : timelineMessages.first(where: { !$0.isRoundHeadPinned })?.id
        let hidden = hiddenTimelineMessageCount
        let pinnedCount = pinnedRoundHeadCount
        var nextIndex = pinnedCount + hidden
        var remainingTurns = automatically ? 1 : ChatTimelineWindow.earlierTurnCount
        while nextIndex > pinnedCount, remainingTurns > 0 {
            nextIndex -= 1
            if chat.messages[nextIndex].kind == .user { remainingTurns -= 1 }
        }
        let nextSkip = nextIndex - pinnedCount
        if automatically { automaticHistoryPages += 1 }

        if remainingTurns == 0 || !chat.hasMoreEarlierMessages {
            if nextSkip < hidden { revealEarlierHistory(skipping: nextSkip, anchorID: anchorID) }
            return
        }

        earlierPageLoadInFlight = true
        earlierPageTask = Task {
            var loadedCount = 0
            do {
                loadedCount = try await chat.loadEarlierMessages(minimumTurns: remainingTurns, fillingViewport: automatically)
            } catch {
                if automatically, !Task.isCancelled { automaticHistoryPages = ChatTimelineWindow.automaticPageLimit }
            }
            guard !Task.isCancelled else { return }
            earlierPageTask = nil
            if loadedCount > 0 || nextSkip < hidden {
                revealEarlierHistory(skipping: nextSkip, anchorID: anchorID)
            } else {
                earlierPageLoadInFlight = false
            }
        }
    }

    private func revealEarlierHistory(skipping count: Int, anchorID: String?) {
        hiddenEarlierMessageCount = count
        earlierPageLoadInFlight = anchorID != nil
        if let anchorID {
            requestTimelineAnchorRestore(anchorID)
        }
    }

    /// 内容变更和位置还原必须落在同一次视图更新里：先让新内容进入视图树，再把锚点
    /// 对齐回视口顶部。用专用的请求计数当触发信号，流式追加不会误触发它。
    private func requestTimelineAnchorRestore(_ anchorID: String) {
        pendingTimelineAnchorID = anchorID
        timelineAnchorRestoreRequests &+= 1
    }

    /// 显式把锚点滚回视口顶部。
    ///
    /// 翻页在视口上方插进来的整页内容全靠这一次还原抵掉，缺了它滚动条就会瞬间跑到
    /// 顶部附近。位置维持必须是这样一条显式命令：滚动容器只保证「内容尺寸变化时按
    /// `.sizeChanges` 锚点处理」，从不保证「插入内容时替你认住某一行」。
    private func restorePendingTimelineAnchor(_ proxy: ScrollViewProxy) {
        guard let anchorID = pendingTimelineAnchorID else { return }
        pendingTimelineAnchorID = nil
        earlierPageLoadInFlight = false
        // 锚点必须真的在渲染列表里，`scrollTo` 才有可对齐的目标。
        guard timelineMessages.contains(where: { $0.id == anchorID }) else { return }
        withTransaction(Transaction(animation: nil)) {
            // A folded process or tool group can represent the original message.
            let anchorID = timeline.rows.first { $0.contains(messageID: anchorID) }?.id ?? anchorID
            proxy.scrollTo(anchorID, anchor: .top)
        }
    }

    private var messageList: some View {
        GeometryReader { viewport in
            messageList(viewportHeight: viewport.size.height)
        }
    }

    private func messageList(viewportHeight: CGFloat) -> some View {
        // 位置维持全程走单向命令：`proxy.scrollTo` 只在本文件明确调用时滚动。
        // 双向绑定的 `ScrollPosition` 会把滚动结果写回状态，容器何时拿这个值去重新
        // 定位内容并无契约保证，正是「滚动条偶发瞬间跳到顶部」这类问题的来源。
        ScrollViewReader { proxy in
            let timeline = self.timeline
            let rowSpacing: CGFloat = 10
            ScrollView {
                // 聊天气泡高度会在流式输出时持续变化。这里必须使用完整测量的 VStack；
                // LazyVStack 会估算离屏高度，工具/思考卡收起时可能把视口留在没有 cell 的空白区。
                VStack(spacing: 0) {
                    // 顶部翻页哨兵：无条件渲染，高度恒定。
                    //
                    // 条件渲染过的哨兵被移除时收不到可见性回调，`timelineTopIsVisible` 会
                    // 一直停在旧值；加载动画若参与布局，又会在视口上方凭空增减高度，
                    // 把用户正在读的位置顶走。所以哨兵始终是一条透明细线，动画单独浮在列表顶部。
                    Color.clear
                        .frame(maxWidth: .infinity)
                        .frame(height: ChatTimelineWindow.earlierSentinelHeight)
                        .onScrollVisibilityChange { isVisible in
                            timelineTopIsVisible = isVisible
                            guard isVisible, userIsScrollingTimeline, timelineScrollable == true else { return }
                            loadEarlierTimelineMessages()
                        }

                    VStack(spacing: rowSpacing) {
                        if chat.loading && chat.messages.isEmpty && chat.outbox.isEmpty {
                            VStack(spacing: 12) {
                                ProgressView()
                                Text("正在同步对话…")
                                    .font(.chat(.detail))
                                    .foregroundStyle(QuartetTheme.secondaryText)
                            }
                            .padding(.top, 80)
                        }
                        if showEarlierHistoryControl {
                            Button {
                                beginTimelineBrowsing()
                                loadEarlierTimelineMessages()
                            } label: {
                                Text("查看更早消息".localizedForApp)
                                    .font(.chat(.detail))
                                    .foregroundStyle(QuartetTheme.secondaryText)
                                    .frame(height: ChatTimelineWindow.earlierControlHeight)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(earlierPageLoadInFlight)
                            .accessibilityIdentifier("chat-load-earlier-button")
                        }
                        if !timeline.rows.isEmpty {
                            VStack(spacing: 0) {
                                ForEach(timeline.rows.enumerated(), id: \.element.id) { index, row in
                                    let nextIndex = index + 1
                                    let needsSpacing = nextIndex < timeline.rows.count
                                        && !(row.isExecutionActivity && timeline.rows[nextIndex].isExecutionActivity)
                                    Group {
                                        switch row {
                                        case .message(let message, let showThinking):
                                            ChatBubble(
                                                message: message,
                                                showThinking: showThinking,
                                                contentWidth: timelineContentWidth
                                            )
                                            .equatable()
                                            .accessibilityIdentifier("chat-message-\(message.id)")
                                        case .provider(_, let name, let iconUrl, let modelID):
                                            ChatReplyProvider(
                                                name: name ?? chat.aiProviderDisplayLabel,
                                                iconUrl: iconUrl ?? chat.aiProviderDisplayIconUrl,
                                                agent: chat.jobAgent,
                                                modelID: modelID ?? chat.modelIDForDisplay
                                            )
                                        case .tools(let messages):
                                            ToolActivityGroup(messages: messages, openGroups: $openToolGroups, openCalls: $openToolCalls)
                                        case .process(let process, let expanded):
                                            ReplyProcessDisclosure(process: process, expanded: expanded) {
                                                beginTimelineBrowsing()
                                                if expanded {
                                                    openReplyProcesses.subtract(process.messageIDs)
                                                } else if let first = process.messageIDs.first {
                                                    openReplyProcesses.insert(first)
                                                }
                                            }
                                        }
                                    }
                                    .id(row.id)
                                    .padding(.bottom, needsSpacing ? rowSpacing : 0)
                                }
                            }
                        }
                        ForEach(chat.timelineOutboxItems) { item in
                            OutboxBubble(item: item, contentWidth: timelineContentWidth)
                                .id(item.id)
                        }
                        if chat.isReplyRunning && !timeline.hasLiveProcess {
                            HStack(spacing: 9) {
                                Spacer(minLength: 0)
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(QuartetTheme.accent)
                                Text("AI 正在思考...")
                                    .font(.chat(.control, weight: .medium))
                                    .foregroundStyle(QuartetTheme.secondaryText)
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 4)
                            .padding(.vertical, 6)
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel("AI 正在思考")
                        }
                        Color.clear
                            .frame(height: 1)
                            .id("chat-bottom")
                            .onScrollVisibilityChange { isVisible in
                                timelineBottomIsVisible = isVisible
                                guard !userIsScrollingTimeline else { return }
                                if isVisible {
                                    enterTimelineFollow()
                                }
                            }
                    }
                }
                .onGeometryChange(for: CGFloat.self) { geometry in
                    geometry.size.width
                } action: { width in
                    timelineContentWidth = width
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 18)
                // 至少撑满可视区并把自然内容放在顶部。这样短会话不会被初始的底部滚动
                // 锚点整体下推；长会话仍可依靠该锚点打开在最新消息处。
                .frame(minHeight: viewportHeight, alignment: .top)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            // 跟随态由容器把内容尺寸变化锚到底部，流式输出不必每个 delta 都下滚动命令；
            // 浏览态交回默认行为（保持内容偏移），新内容不会把视口从阅读位置拽走。
            .defaultScrollAnchor(timelineMode.isFollowing ? .bottom : nil, for: .sizeChanges)
            .accessibilityIdentifier("chat-timeline")
            .onScrollGeometryChange(for: Bool.self) { geometry in
                let controlHeight = showEarlierHistoryControl ? ChatTimelineWindow.earlierControlHeight + rowSpacing : 0
                let overflow = geometry.contentSize.height - geometry.containerSize.height
                return overflow > controlHeight + 1
            } action: { _, scrollable in
                timelineScrollable = scrollable
            }
            .overlay(alignment: .top) {
                if earlierPageLoadInFlight {
                    ProgressView()
                        .controlSize(.small)
                        .tint(QuartetTheme.accent)
                        .frame(height: 18)
                        .padding(.horizontal, 8)
                        .background(QuartetTheme.canvas.opacity(0.94), in: Capsule())
                        .accessibilityLabel("加载更多".localizedForApp)
                        .accessibilityIdentifier("chat-load-earlier")
                        .allowsHitTesting(false)
                }
            }
            .overlay(alignment: .bottom) { backToBottomButton(proxy) }
            // 链接拦截统一在列表这一层注入，动作由 `linkOpener` 持有、全程同一个值。
            .environment(\.openURL, linkOpener.action)
            .environment(\.chatServerClock, chat.serverClock)
            .onAppear {
                linkOpener.presentError = { [appModel] error in appModel.present(error) }
                linkOpener.presentDestination = { destination in webDestination = destination }
                configureLinkOpener()
            }
            .onChange(of: workspaceContextKey) { _, _ in configureLinkOpener() }
            .onChange(of: chat.sessionID) { _, _ in
                openReplyProcesses.removeAll()
                openToolGroups.removeAll()
                openToolCalls.removeAll()
                automaticHistoryPages = 0
                if route.summary.mode == "graph" {
                    cancelEarlierPageLoad()
                    hiddenEarlierMessageCount = nil
                    timelineMode = .following
                }
            }
            .onChange(of: automaticHistoryStep, initial: true) { _, step in
                if step != nil { loadEarlierTimelineMessages(automatically: true) }
            }
            .simultaneousGesture(TapGesture().onEnded { composerFocused = false })
            .onScrollPhaseChange { oldPhase, newPhase in
                let wasUserScrolling = oldPhase.isScrolling && oldPhase != .animating
                let isUserScrolling = newPhase.isScrolling && newPhase != .animating
                userIsScrollingTimeline = isUserScrolling
                if isUserScrolling, timelineScrollable == true {
                    beginTimelineBrowsing()
                    // 可见性回调只在「变化」时触发，用户停在顶部再次起滑时不会重放，
                    // 所以这里按当前状态补一次。
                    if timelineTopIsVisible {
                        loadEarlierTimelineMessages()
                    }
                    return
                }
                if newPhase == .idle, wasUserScrolling, timelineBottomIsVisible {
                    enterTimelineFollow()
                }
            }
            .onChange(of: followBottomRequests) { _, _ in
                resumeTimelineFollow(proxy)
            }
            // 翻页的新内容已经进入这次视图树，把翻页前视口顶部那条重新对齐回顶部。
            .onChange(of: timelineAnchorRestoreRequests) { _, _ in
                restorePendingTimelineAnchor(proxy)
            }
            .onChange(of: route.summary.id) { _, _ in
                cancelEarlierPageLoad()
                timelineMode = .following
                hiddenEarlierMessageCount = nil
                automaticHistoryPages = 0
                userIsScrollingTimeline = false
                timelineTopIsVisible = false
                timelineBottomIsVisible = true
                scrollTimelineToBottom(proxy)
            }
        }
    }

    @ViewBuilder
    private func backToBottomButton(_ proxy: ScrollViewProxy) -> some View {
        if !timelineMode.isFollowing, !timelineBottomIsVisible {
            Button {
                composerFocused = false
                resumeTimelineFollow(proxy)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.down")
                        .font(.chat(.detail, weight: .bold))
                    Text(timelineHasPendingUpdates ? "有新内容".localizedForApp : "回到底部".localizedForApp)
                        .font(.chat(.detail, weight: .medium))
                }
                .foregroundStyle(QuartetTheme.onAccent)
                .padding(.horizontal, 13)
                .padding(.vertical, 8)
                .background(QuartetTheme.accent, in: Capsule())
                .shadow(color: Color.black.opacity(0.18), radius: 6, y: 2)
            }
            .buttonStyle(.plain)
            .padding(.bottom, 12)
            .accessibilityLabel(
                timelineHasPendingUpdates ? "有新内容，回到底部".localizedForApp : "回到底部".localizedForApp
            )
            .accessibilityHint("恢复自动跟随最新内容".localizedForApp)
            .accessibilityIdentifier("chat-back-to-bottom")
        }
    }

    private var composer: some View {
        let uploads = draftAttachments.all
        let hasPendingAttachment = !uploads.isEmpty
        return VStack(spacing: 10) {
            if let error = chat.errorDetail ?? aiProviderAvailabilityError {
                Button {
                    appModel.present(APIError(summary: "对话错误", detail: error))
                } label: {
                    HStack {
                        Image(systemName: "exclamationmark.triangle.fill")
                        Text(error).lineLimit(2)
                        Spacer()
                        Text("详情")
                    }
                    .font(.chat(.detail))
                    .foregroundStyle(QuartetTheme.failed)
                }
            }

            if !chat.composerOutboxItems.isEmpty {
                VStack(spacing: 8) {
                    ForEach(chat.composerOutboxItems) { item in
                        OutboxRow(
                            item: item,
                            retryDisabled: aiProviderSendDisabled,
                            onCancel: { chat.cancelOutboxItem(id: item.id) },
                            onRetry: { chat.retryOutboxItem(id: item.id) },
                            onRestore: { chat.restoreOutboxItem(id: item.id) }
                        )
                    }
                }
            }

            if !chat.serverQueue.items.isEmpty || chat.serverQueue.paused {
                VStack(spacing: 0) {
                    if chat.serverQueue.paused {
                        HStack {
                            Text(chat.serverQueue.pauseReason == "blocked" ? "队列已阻塞，请删除失败消息" : "队列已暂停")
                                .font(.chat(.detail, weight: .semibold))
                                .foregroundStyle(QuartetTheme.secondaryText)
                            Spacer()
                            if chat.serverQueue.pauseReason != "blocked" {
                                Button("继续队列") { Task { await chat.continueQueue() } }
                                    .font(.chat(.detail, weight: .semibold))
                                    .disabled(aiProviderSendDisabled)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                    }
                    ScrollView {
                        VStack(spacing: 0) {
                            ForEach(Array(chat.serverQueue.items.enumerated()), id: \.element.id) { index, item in
                                ServerQueueRow(
                                    index: index + 1, item: item,
                                    showsDivider: index < chat.serverQueue.items.count - 1,
                                    deleting: chat.deletingQueueIDs.contains(item.id),
                                    onShowError: { chat.showQueueError(item) },
                                    onDelete: { Task { await chat.deleteQueuedMessage(id: item.id) } }
                                )
                            }
                        }
                    }
                    // 队列面板必须按行数收缩：ScrollView 在竖直方向是贪心的，只写 maxHeight
                    // 会让一条排队消息也撑满上限，在输入框上方留出一大片空白。fixedSize 让它
                    // 先取内容理想高度，再由 maxHeight 截断成可滚动列表。
                    .frame(maxHeight: 156)
                    .fixedSize(horizontal: false, vertical: true)
                    .scrollBounceBehavior(.basedOnSize)
                }
                .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(QuartetTheme.divider, lineWidth: 1)
                )
            }

            ChatComposerCard {
                if hasPendingAttachment {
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

                ChatComposerInput(placeholder: "继续对话…", text: $draft, focus: $composerFocused)

                ChatComposerToolbar {
                    composerContext

                    ChatComposerTokenChip(
                        totalTokens: chat.totalTokens,
                        tokenUsageEstimated: chat.tokenUsageEstimated
                    )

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
                    .accessibilityIdentifier("chat-message-history")

                    ChatComposerAttachmentButton(
                        hasAttachments: hasPendingAttachment,
                        dismissKeyboard: { composerFocused = false },
                        onPhotoLibrary: { showsPhotoPicker = true },
                        onCamera: requestCameraAccess,
                        onFile: { showsDocumentPicker = true }
                    )

                    if chat.isRunning {
                        Button(role: .destructive) {
                            composerFocused = false
                            confirmsStop = true
                        } label: {
                            ChatComposerActionIcon(
                                icon: "stop.fill",
                                foreground: QuartetTheme.onAccent,
                                background: QuartetTheme.chatStop,
                                weight: .bold
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("停止生成")
                        .accessibilityIdentifier("chat-stop")
                    }

                    ChatComposerSendControls(draft: $draft, dismissKeyboard: { composerFocused = false }) {
                        Button {
                            composerFocused = false
                            enqueueDraft()
                        } label: {
                            ChatComposerActionIcon(
                                icon: "arrow.up",
                                foreground: sendDisabled ? QuartetTheme.secondaryText : QuartetTheme.onAccent,
                                background: sendDisabled ? QuartetTheme.elevated : QuartetTheme.accent,
                                weight: .bold
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(sendDisabled)
                        .opacity(chat.sending ? 0.55 : 1)
                        .accessibilityLabel("发送消息")
                        .accessibilityIdentifier("chat-send")
                    }
                    .id(route.summary.id)

                    if appModel.can("stats.read") {
                        SystemResourcesCard(placement: .composer)
                    }

                    composerAIProviderUsage
                }
                .simultaneousGesture(TapGesture().onEnded { composerFocused = false })

                if route.summary.workspaceId != nil || workspaceWorkdir != nil {
                    ChatComposerWorkspaceFooter(
                        workspaceID: route.summary.workspaceId,
                        name: workspaceName ?? route.summary.workspaceId,
                        workdir: workspaceWorkdir,
                        gitBranch: gitBranch,
                        dismissKeyboard: { composerFocused = false }
                    )
                }
            }

            if !chat.isRunning && (!chat.serverQueue.items.isEmpty || chat.hasQueuedMessages) {
                Text(chat.serverQueue.paused ? "服务端队列已暂停，继续后会按顺序发送。" : "队列中的消息会由服务端依次发送，可在执行前删除。")
                    .font(.chat(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .chatComposerDock()
    }

    private var composerContext: some View {
        Group {
            ComposerMetadataChip(
                aiProviderIconUrl: selectedAIProvider?.iconUrl ?? chat.aiProviderDisplayIconUrl,
                text: composerAIProviderLabel,
                accessibilityLabel: "AIProvider，\(composerAIProviderLabel)"
            )
            Button {
                composerFocused = false
                configurationPicker = .model
            } label: {
                ComposerMetadataChip(
                    icon: changingACPConfiguration ? "arrow.trianglehead.2.clockwise.rotate.90" : "cpu",
                    text: modelDisplayLabel,
                    accessibilityLabel: "模型，\(modelDisplayLabel)"
                )
                .chatComposerTapTarget()
            }
            .buttonStyle(.plain)
            .disabled(aiProviderSendDisabled || availableModels.isEmpty || changingACPConfiguration)
            .accessibilityIdentifier("chat-model-selector")
            if !availableThoughtLevels.isEmpty || thoughtLevelDisplayLabel != nil {
                let thoughtLevel = isRefreshingThoughtLevels
                    ? "正在刷新思考等级…".localizedForApp
                    : thoughtLevelDisplayLabel ?? "思考等级"
                Button {
                    composerFocused = false
                    configurationPicker = .thoughtLevel
                } label: {
                    ComposerMetadataChip(
                        icon: changingACPConfiguration ? "arrow.trianglehead.2.clockwise.rotate.90" : thoughtLevelIcon,
                        text: thoughtLevel,
                        accessibilityLabel: thoughtLevelAccessibilityLabel
                    )
                    .chatComposerTapTarget()
                }
                .buttonStyle(.plain)
                .disabled(!canSelectThoughtLevel)
                .accessibilityIdentifier("chat-thought-level-selector")
            }
            // 只在运行中挂 TimelineView：运行结束后 `runFinishedAt` 已定，标签与时间无关，
            // 再让它每秒重算会连带整行胶囊（自定义 WrappingHStack Layout）每秒重排一次。
            if chat.isRunning && chat.showsDuration {
                TimelineView(.periodic(from: .now, by: 1)) { timeline in
                    ChatComposerDurationChip(label: chat.durationLabel(at: timeline.date))
                }
            } else {
                ChatComposerDurationChip(label: chat.durationLabel(at: .now))
            }
        }
    }

    private var composerAIProviderUsage: some View {
        Group {
            if !aiProviderSendDisabled, let aiProviderType = aiProviderRuntimeType {
                AIProviderUsageStrip(
                    command: aiProviderType,
                    displayName: chat.aiProviderDisplayLabel
                )
            }
        }
    }

    private var sendDisabled: Bool {
        chat.loading
            || aiProviderSendDisabled
            || isImportingAttachments
            || (draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draftAttachments.all.isEmpty)
    }

    private var modelDisplayLabel: String {
        if let modelID = chat.modelIDForDisplay,
           let name = configuredModels?.availableModels.first(where: { $0.modelId == modelID })?.name,
           !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return name
        }
        return AIProviderConfigurationDisplay.modelName(
            chat.modelIDForDisplay,
            aiProviderReference: chat.aiProviderReferenceForDisplay,
            aiProviders: appModel.aiProviderCatalogSnapshot
        ) ?? "未指定 Model".localizedForApp
    }

    private var aiProviderRuntimeType: String? {
        selectedAIProvider?.type ?? chat.aiProviderRuntimeType
    }

    private var thoughtLevelDisplayLabel: String? {
        if let thoughtLevelID = chat.thoughtLevelIDForDisplay,
           configuredThoughtLevelSelection == thoughtLevelSelection,
           let name = configuredThoughtLevels?.availableThoughtLevels
            .first(where: { $0.id == thoughtLevelID })?.name,
           !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return name
        }
        if catalogThoughtLevelsMatchCurrentModel {
            return AIProviderConfigurationDisplay.thoughtLevelName(
                chat.thoughtLevelIDForDisplay,
                aiProviderReference: chat.aiProviderReferenceForDisplay,
                aiProviders: appModel.aiProviderCatalogSnapshot
            )
        }
        return chat.thoughtLevelIDForDisplay
    }

    private var thoughtLevelSelection: ChatAIProviderModelSelection? {
        guard !chat.loading,
              !aiProviderSendDisabled,
              let aiProvider = selectedAIProvider,
              let modelID = chat.modelIDForDisplay,
              aiProvider.models != nil else {
            return nil
        }
        return ChatAIProviderModelSelection(
            jobID: route.summary.id,
            aiProviderType: aiProvider.type,
            modelID: modelID
        )
    }

    private var catalogThoughtLevelsMatchCurrentModel: Bool {
        guard !chat.loading, let modelID = chat.modelIDForDisplay else { return false }
        return selectedAIProvider?.models?.currentModelId == modelID
    }

    private var currentConfiguredThoughtLevels: AIProviderThoughtLevelState? {
        guard configuredThoughtLevelSelection == thoughtLevelSelection else { return nil }
        return configuredThoughtLevels
    }

    private var fallbackThoughtLevels: AIProviderThoughtLevelState? {
        guard catalogThoughtLevelsMatchCurrentModel else { return nil }
        return selectedAIProvider?.thoughtLevels
    }

    private var displayedThoughtLevels: AIProviderThoughtLevelState? {
        currentConfiguredThoughtLevels ?? fallbackThoughtLevels
    }

    private var isRefreshingThoughtLevels: Bool {
        thoughtLevelSelection != nil && configuredThoughtLevelSelection != thoughtLevelSelection
    }

    private var thoughtLevelIcon: String {
        isRefreshingThoughtLevels ? "arrow.trianglehead.2.clockwise.rotate.90" : "brain.head.profile"
    }

    private var canSelectThoughtLevel: Bool {
        !aiProviderSendDisabled && !availableThoughtLevels.isEmpty && !changingACPConfiguration && !isRefreshingThoughtLevels
    }

    private var thoughtLevelAccessibilityLabel: String {
        if isRefreshingThoughtLevels {
            return "正在刷新思考等级"
        }
        return thoughtLevelDisplayLabel.map { "思考等级，\($0)" } ?? "思考等级"
    }

    private var selectedAIProvider: AIProviderSummary? {
        guard let reference = chat.aiProviderReferenceForDisplay else { return nil }
        let catalogID = chat.aiProviderDisplayInfo?.aiProviderId ?? reference
        return appModel.aiProviderCatalogSnapshot.first { aiProvider in
            aiProvider.aiProviderId == catalogID || aiProvider.type == reference
        }
    }

    private var aiProviderCatalogLoaded: Bool {
        loadedAIProviderCatalog == StreamRequest(
            jobID: route.summary.id,
            connectionRevision: appModel.connectionRevision
        )
    }

    private var aiProviderUnavailable: Bool {
        if let selectedAIProvider { return !selectedAIProvider.available }
        if chat.aiProviderDisplayInfo?.deleted == true { return true }
        return aiProviderCatalogLoaded && (
            chat.aiProviderReferenceForDisplay != nil || !appModel.aiProviderCatalogSnapshot.contains(where: \.available)
        )
    }

    private var aiProviderSendDisabled: Bool {
        aiProviderUnavailable || (appModel.can("ai-provider.read") && !aiProviderCatalogLoaded)
    }

    private var composerAIProviderLabel: String {
        let name = selectedAIProvider?.displayName ?? chat.aiProviderDisplayLabel
        if aiProviderUnavailable && chat.aiProviderDisplayInfo?.deleted != true {
            guard chat.aiProviderReferenceForDisplay != nil else { return "AI 提供商当前不可用".localizedForApp }
            return AppLanguage.localizedFormat("%@（不可用）", name)
        }
        return name
    }

    private var aiProviderAvailabilityError: String? {
        guard aiProviderUnavailable, let error = selectedAIProvider?.error, !error.isEmpty else { return nil }
        return error
    }

    private var availableModels: [AIProviderModel] {
        configuredModels?.availableModels ?? selectedAIProvider?.models?.availableModels ?? []
    }

    private var selectedAIProviderPreferences: AIProviderPreferences? {
        if let selectedAIProvider {
            return aiProviderPreferences[selectedAIProvider.aiProviderId] ?? aiProviderPreferences[selectedAIProvider.type]
        }
        guard let reference = chat.aiProviderReferenceForDisplay else { return nil }
        return aiProviderPreferences[reference]
    }

    private var favoriteModelIDs: Set<String> {
        Set(selectedAIProviderPreferences?.favoriteModelIDs ?? [])
    }

    private var orderedModels: [AIProviderModel] {
        let favoriteOrder = selectedAIProviderPreferences?.favoriteModelIDs ?? []
        guard !favoriteOrder.isEmpty else { return availableModels }

        let modelsByID = Dictionary(
            availableModels.map { ($0.modelId, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        var appended = Set<String>()
        let favorites = favoriteOrder.compactMap { modelID -> AIProviderModel? in
            guard appended.insert(modelID).inserted else { return nil }
            return modelsByID[modelID]
        }
        return favorites + availableModels.filter { !appended.contains($0.modelId) }
    }

    private var availableThoughtLevels: [AIProviderOption] {
        displayedThoughtLevels?.availableThoughtLevels ?? []
    }

    private func configurationOptions(for picker: ChatConfigurationPicker) -> [QuartetChoice] {
        switch picker {
        case .model:
            return orderedModels.map(QuartetChoice.composerModel)
        case .thoughtLevel:
            return availableThoughtLevels.map {
                QuartetChoice(id: $0.id, title: $0.name, detail: $0.description)
            }
        }
    }

    private func configurationSelectionID(for picker: ChatConfigurationPicker) -> String? {
        switch picker {
        case .model:
            return chat.modelIDForDisplay
        case .thoughtLevel:
            return chat.thoughtLevelIDForDisplay
        }
    }

    private var workspaceName: String? {
        appModel.workspaces.first(where: { $0.id == route.summary.workspaceId })?.displayName
    }

    private var workspaceWorkdir: String? {
        let value = route.summary.workdir
            ?? appModel.workspaces.first(where: { $0.id == route.summary.workspaceId })?.workdir
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
            return nil
        }
        return value
    }

    private var workspaceContextKey: String {
        [
            route.summary.workspaceId,
            workspaceWorkdir,
            appModel.can("file.read") ? "file.read" : "no-file.read"
        ]
        .compactMap { $0 }
        .joined(separator: "::")
    }

    private func configureLinkOpener() {
        linkOpener.configure(
            baseURL: try? appModel.apiClient().baseURL,
            workdir: workspaceWorkdir,
            jobID: route.summary.id,
            canReadFiles: appModel.can("file.read")
        )
    }

    private func selectModel(_ modelID: String) async {
        guard modelID != chat.modelIDForDisplay else { return }
        await applyACPConfiguration(target: .model, modelID: modelID, thoughtLevelID: nil)
    }

    private func selectThoughtLevel(_ thoughtLevelID: String) async {
        guard thoughtLevelID != chat.thoughtLevelIDForDisplay else { return }
        await applyACPConfiguration(
            target: .thoughtLevel,
            modelID: chat.modelIDForDisplay,
            thoughtLevelID: thoughtLevelID
        )
    }

    private func refreshThoughtLevels(for selection: ChatAIProviderModelSelection?) async {
        guard let selection else {
            configuredThoughtLevels = nil
            configuredThoughtLevelSelection = nil
            thoughtLevelRequestID = nil
            return
        }
        guard configuredThoughtLevelSelection != selection else { return }

        configuredThoughtLevels = nil
        configuredThoughtLevelSelection = nil
        let requestID = UUID()
        thoughtLevelRequestID = requestID
        do {
            // AI 提供商目录只保存最近一次探测的模型联动结果；用无 session 的预览链路
            // 按当前聊天恢复出的 AI 提供商 + 模型重新关联，避免改动正在使用的 ACP 会话。
            let state = try await appModel.relinkACPThoughtLevels(
                aiProviderType: selection.aiProviderType,
                modelID: selection.modelID
            )
            try Task.checkCancellation()
            guard thoughtLevelSelection == selection, thoughtLevelRequestID == requestID else { return }

            let availableIDs = Set(state.availableThoughtLevels.map(\.id))
            let persistedThoughtLevelID = chat.thoughtLevelIDForDisplay
            let currentThoughtLevelID = persistedThoughtLevelID.flatMap {
                availableIDs.contains($0) ? $0 : nil
            } ?? state.currentThoughtLevelId
            let refreshed = AIProviderThoughtLevelState(
                availableThoughtLevels: state.availableThoughtLevels,
                currentThoughtLevelId: currentThoughtLevelID
            )
            configuredThoughtLevels = refreshed
            configuredThoughtLevelSelection = selection
            thoughtLevelRequestID = nil
            chat.reconcileThoughtLevelID(currentThoughtLevelID)
        } catch is CancellationError {
            return
        } catch {
            guard thoughtLevelSelection == selection, thoughtLevelRequestID == requestID else { return }
            configuredThoughtLevels = AIProviderThoughtLevelState(
                availableThoughtLevels: [],
                currentThoughtLevelId: ""
            )
            configuredThoughtLevelSelection = selection
            thoughtLevelRequestID = nil
            appModel.present(error)
        }
    }

    private func applyACPConfiguration(
        target: ACPConfigTarget,
        modelID: String?,
        thoughtLevelID: String?
    ) async {
        guard !aiProviderSendDisabled, !changingACPConfiguration else { return }
        let sessionID = chat.configurationSessionID
        guard sessionID != nil || selectedAIProvider != nil else {
            appModel.present(APIError(
                summary: "无法切换 AI 提供商配置",
                detail: "当前会话没有可用的 sessionId，也无法从 AI 提供商列表解析 \(chat.aiProviderReferenceForDisplay ?? "<empty>")。"
            ))
            return
        }

        changingACPConfiguration = true
        defer { changingACPConfiguration = false }
        do {
            let response = try await appModel.setACPConfig(SetACPConfigRequest(
                target: target,
                sessionId: sessionID,
                aiProviderType: sessionID == nil ? selectedAIProvider?.type : nil,
                model: modelID,
                thoughtLevel: target == .model ? nil : thoughtLevelID
            ))
            if let models = response.models { configuredModels = models }
            chat.applyACPConfiguration(
                response,
                target: target,
                selectedModelID: modelID,
                selectedThoughtLevelID: thoughtLevelID
            )
            if target == .model {
                configuredThoughtLevels = response.thoughtLevels ?? AIProviderThoughtLevelState(
                    availableThoughtLevels: [],
                    currentThoughtLevelId: ""
                )
            } else if let thoughtLevels = response.thoughtLevels {
                configuredThoughtLevels = thoughtLevels
            }
            configuredThoughtLevelSelection = thoughtLevelSelection
            thoughtLevelRequestID = nil
        } catch is CancellationError {
            return
        } catch {
            appModel.present(error)
        }
    }

    private func loadGitBranch() async {
        gitBranch = ""
        guard let workspaceWorkdir else { return }
        guard appModel.can("file.read") else { return }
        if appModel.isRunningUITests {
            gitBranch = "main"
            return
        }
        do {
            let response = try await appModel.apiClient().gitBranch(path: workspaceWorkdir)
            guard response.code == 0 else {
                throw APIError(
                    summary: "无法读取 Git 分支",
                    detail: "GET /api/v1/git-branch?path=\(workspaceWorkdir) 返回 code=\(response.code)。"
                )
            }
            guard !Task.isCancelled else { return }
            gitBranch = response.branch.trimmingCharacters(in: .whitespacesAndNewlines)
        } catch is CancellationError {
            return
        } catch {
            appModel.present(error)
        }
    }

    private func enqueueDraft() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let submittedImports = appModel.importedChatAttachments
        let attachments = pendingAttachments + submittedImports
        guard !sendDisabled else { return }
        do {
            try appModel.recordSentMessage(
                text,
                attachments: attachments,
                workspaceID: route.summary.workspaceId
            )
        } catch {
            appModel.present(error)
        }
        guard chat.enqueueDraft(text: text, attachments: attachments) != nil else { return }
        appModel.consumeImportedChatAttachments(submittedImports)
        appModel.beginOptimisticJobExecution(id: route.summary.id, fallback: route.summary)
        appModel.clearJobConversationDraft(jobID: route.summary.id)
        // 发送就是“我不看历史了”，恢复跟随并回到底部。
        followBottomRequests &+= 1
        draft = ""
        pendingAttachments = []
        selectedPhotos = []
    }

    private func restorePersistentDraft() {
        let jobID = route.summary.id
        draft = appModel.jobConversationDraft(jobID: jobID)
        restoredPersistentDraftJobID = jobID
    }

    private func loadSentMessageHistory() {
        do {
            sentMessageHistory = try appModel.sentMessageHistory(workspaceID: route.summary.workspaceId)
        } catch {
            appModel.present(error)
        }
    }

    private func applyHistory(_ item: SentMessageHistoryItem) -> Bool {
        do {
            let attachments = try appModel.sentMessageHistoryAttachments(for: item)
            draft = item.composerContent
            pendingAttachments = attachments
            selectedPhotos = []
            return true
        } catch {
            appModel.present(error)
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
        pendingAttachments.append(contentsOf: uploads)
        selectedPhotos = []
        presentAttachmentFailures(failures)
    }

    private func setCameraImage(_ image: UIImage) async {
        do {
            pendingAttachments.append(try ChatAttachmentProcessor.prepareImageUpload(
                image: image,
                suggestedFilename: "camera-\(UUID().uuidString).jpg"
            ))
        } catch {
            appModel.present(error)
        }
    }

    private func editImageAttachment(_ upload: PendingUpload) {
        guard upload.isImage, let image = UIImage(data: upload.data) else {
            appModel.present(APIError(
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
        } catch let error as APIError {
            deferredImageEditError = error
        } catch {
            deferredImageEditError = APIError(
                summary: "图片编辑失败".localizedForApp,
                detail: String(describing: error)
            )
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
            appModel.present(deferredImageEditError)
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
        appModel.present(APIError(summary: "部分附件读取失败", detail: failures.joined(separator: "\n\n")))
    }

    private func requestCameraAccess() {
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            appModel.present(APIError(summary: "相机不可用", detail: "当前设备没有可用相机。"))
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
                        appModel.present(APIError(summary: "没有相机权限", detail: "请在系统设置中允许 Sophia 访问相机后重试。"))
                    }
                }
            }
        case .denied, .restricted:
            appModel.present(APIError(summary: "没有相机权限", detail: "请在系统设置中允许 Sophia 访问相机后重试。"))
        @unknown default:
            appModel.present(APIError(summary: "相机权限状态未知", detail: "系统返回了未知的相机权限状态。"))
        }
    }

}
