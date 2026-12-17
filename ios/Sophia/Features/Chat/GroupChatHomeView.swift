import SwiftUI

private let groupChatPageRows = 80

struct GroupChatHomeView<HomeActions: View>: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale
    @State private var composerFocused = false
    let isVisible: Bool
    let onOpen: (ChatRoute) -> Void
    let onOpenJobDetails: (JobSummary) -> Void
    @ViewBuilder let homeActions: () -> HomeActions

    @State private var history = History()
    @State private var livePages: [GroupChatPage] = []
    @State private var providerCatalog: [AIProviderSummary] = []
    @State private var jobEnabled = false
    @State private var draft = ""
    @State private var targetID: String?
    @State private var reply: GroupChatMessage?
    @State private var agentMentionRequest = 0
    @State private var configurationChoices: ConfigurationChoices?
    @State private var pendingAttachments: [PendingUpload] = []
    @State private var uploaded: [UUID: FileAttachment] = [:]
    @State private var attachmentImportCount = 0
    @State private var showsMessageLibrary = false
    @State private var sentMessageHistory: [SentMessageHistoryItem] = []
    @State private var configurationPicker: ChatLaunchConfigurationPicker?
    @State private var showsAgents = false
    @State private var isSending = false
    @State private var isLoadingOlder = false
    @State private var isFollowing = true
    @State private var timelineEdges = TimelineEdges()
    @State private var windowStart: WindowStart?
    @State private var followingRowCount = groupChatPageRows
    @State private var automaticHistoryPages = 0
    @State private var failedHistoryCursor: String?
    @State private var earlierPageTask: Task<Void, Never>?
    @State private var loadError: Error?
    @State private var intents: [String: GroupChatSendIntent] = [:]
    @State private var timelineTracking = TimelineTracking()
    @State private var pendingScroll: TimelineScroll?
    @State private var scrollRequests = 0
    @State private var webDestination: ChatWebDestination?
    @State private var serverClock = ChatServerClock()
    @State private var showsRunningSessions = false
    @State private var previewedRunningSessionID: String?
    @State private var isOpeningConversation = false

    private struct LoadContext: Equatable {
        let generation: UInt64
        let active: Bool
        let connected: Bool
    }

    private enum TimelineCardStatus {
        case disconnected
        case empty
    }

    private static var automaticPageLimit: Int { 3 }

    private struct WindowStart {
        let id: String
        let earlierRows: Int
    }

    private struct TimelineEdges: Equatable {
        var atTop = false
        var atBottom = true
        var scrollable: Bool?
        var rowCount = 0
    }

    private enum TimelineScroll {
        case bottom
        case row(String, UnitPoint)
    }

    private struct History {
        let pages: [GroupChatPage]
        let rows: [GroupChatMessage]
        let locatedReply: GroupChatMessage?

        init(pages: [GroupChatPage] = [], locatedReply: GroupChatMessage? = nil) {
            self.pages = pages
            self.locatedReply = locatedReply
            var unique: [String: GroupChatMessage] = [:]
            var seenJobs: Set<String> = []
            for page in pages {
                // Pages contain full job snapshots. Keep the newest snapshot for
                // a job, including when a queued row receives a session ID.
                for message in page.messages where !seenJobs.contains(message.jobId) {
                    unique[message.id] = message
                }
                seenJobs.formUnion(page.messages.lazy.map(\.jobId))
            }
            if let locatedReply { unique[locatedReply.id] = locatedReply }
            rows = unique.values.sorted { first, second in
                if first.timestamp != second.timestamp { return first.timestamp < second.timestamp }
                let firstIsUser = first.role == "user"
                let secondIsUser = second.role == "user"
                if firstIsUser != secondIsUser { return firstIsUser }
                if first.referenceID != second.referenceID { return first.referenceID < second.referenceID }
                return first.id < second.id
            }
        }

        static func replacingHead(in pages: [GroupChatPage], with page: GroupChatPage) -> [GroupChatPage] {
            guard let previous = pages.first, !page.nextCursor.isEmpty else { return [page] }
            if previous.nextCursor == page.nextCursor { return [page] + pages.dropFirst() }

            let jobs = Set(page.messages.lazy.map(\.jobId))
            let overflow = previous.messages.filter { !jobs.contains($0.jobId) }
            // Without an overlapping job, start from the new cursor.
            if !previous.messages.isEmpty, overflow.count == previous.messages.count { return [page] }
            let overflowJobs = Set(overflow.lazy.map(\.jobId))
            let firstOlder = pages.dropFirst().first
            let older = GroupChatPage(
                messages: overflow + (firstOlder?.messages.filter { !overflowJobs.contains($0.jobId) } ?? []),
                nextCursor: firstOlder?.nextCursor ?? previous.nextCursor,
                revision: firstOlder?.revision ?? previous.revision, unchanged: nil, runningSessions: nil, serverTime: nil
            )
            return [page, older] + pages.dropFirst(2)
        }
    }

    // 滚动中的可见行和手势阶段不需要触发视图更新。
    @MainActor
    private final class TimelineTracking {
        var refreshGeneration: UInt = 0
        var earlierGeneration: UInt = 0
        var locateGeneration: UInt = 0
        var userIsScrolling = false
        var visibleIDs: [String] = []
    }

    private struct RowPresentation: Equatable {
        let providers: [AIProviderSummary]
        let canSend: Bool
        let isSending: Bool
        let locale: Locale
        let dynamicTypeSize: DynamicTypeSize
        let loadContext: LoadContext
    }

    private struct MessageRow<Content: View>: View, Equatable {
        let message: GroupChatMessage
        let width: CGFloat
        let presentation: RowPresentation
        @ViewBuilder let content: () -> Content

        nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.width == rhs.width && lhs.presentation == rhs.presentation && lhs.message == rhs.message
        }

        var body: some View { content() }
    }

    private var loadContext: LoadContext {
        LoadContext(generation: model.currentConnectionGeneration, active: isVisible && scenePhase == .active,
                    connected: model.connectionState.isConnected)
    }

    private var agents: [AgentSummary] { model.agents }
    private var mentionedIDs: [String] { reply == nil ? ChatComposerReferences(draft, includeAgents: true).agentIDs : [] }
    private var primaryID: String? { mentionedIDs.first ?? targetID }
    private var target: AgentSummary? {
        guard let primaryID else { return model.mainAgent }
        return agents.first { $0.id == primaryID }
    }
    private var workdir: String? { reply?.workdir ?? target?.workdir }
    private var agentID: String? { reply?.agentId ?? target?.id }
    private var canSend: Bool { model.can("job.execute") }
    private var canRead: Bool { model.can("job.read") }
    private var canFetchTimeline: Bool { canRead && (!model.isRunningUITests || model.seedsGroupChatUITestTimeline) }
    private var draftAttachments: ChatDraftAttachments { ChatDraftAttachments(local: $pendingAttachments, model: model) }
    private var isImportingAttachments: Bool { attachmentImportCount > 0 || model.chatFileImportCount > 0 }
    private var sendDisabled: Bool {
        let text = ChatComposerReferences(draft, includeAgents: reply == nil).withoutAgents
        return isSending || isImportingAttachments
            || (text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draftAttachments.all.isEmpty)
    }
    private var providers: [AIProviderSummary] { providerCatalog.filter(\.available) }
    private struct LaunchConfiguration {
        let provider: AIProviderSummary?
        let model: String
        let thought: String
    }

    private struct ConfigurationChoices {
        var primaryID: String?
        var aiProviderID: String?
        var modelID: String?
        var thoughtLevelID: String?
    }

    private var choices: ConfigurationChoices? {
        configurationChoices?.primaryID == primaryID ? configurationChoices : nil
    }

    private func launchConfiguration(for agent: AgentSummary?, usingChoices: Bool = false) -> LaunchConfiguration {
        let defaultProvider = providers.first { $0.id == agent?.defaultAIProvider || $0.type == agent?.defaultAIProvider }
        let choices = usingChoices ? choices : nil
        let chosenProvider = providers.first { $0.id == choices?.aiProviderID }
        let provider = chosenProvider ?? defaultProvider ?? providers.first
        let chosenModel = choices?.modelID
        let models = provider?.models?.availableModels ?? []
        let defaultModel = provider == defaultProvider ? agent?.defaultModel : nil
        let model = chosenModel
            ?? defaultModel.flatMap { id in models.contains(where: { $0.modelId == id }) ? id : nil }
            ?? provider?.models?.currentModelId ?? provider?.modelId ?? ""
        let levels = provider?.thoughtLevels?.availableThoughtLevels ?? []
        let defaultThought = provider == defaultProvider && chosenModel == nil ? agent?.defaultThoughtLevel : nil
        let thought = choices?.thoughtLevelID
            ?? defaultThought.flatMap { id in levels.contains(where: { $0.id == id }) ? id : nil }
            ?? provider?.thoughtLevels?.currentThoughtLevelId ?? ""
        return LaunchConfiguration(provider: provider, model: model, thought: thought)
    }

    private var originalReplyProvider: AIProviderSummary? {
        guard let reference = reply?.aiProviderId else { return nil }
        return providerCatalog.first { $0.id == reference || $0.type == reference }
    }

    private var replyProviderOverride: String? {
        guard let reply, let selected = choices?.aiProviderID,
              selected != (originalReplyProvider?.id ?? reply.aiProviderId) else { return nil }
        return selected
    }

    private var configuration: LaunchConfiguration {
        guard let reply else { return launchConfiguration(for: target, usingChoices: true) }
        let overrideID = replyProviderOverride
        let provider = if let overrideID {
            providerCatalog.first { $0.id == overrideID }
        } else {
            originalReplyProvider
        }
        let model = choices?.modelID ?? (overrideID == nil ? reply.modelId : nil)
            ?? provider?.models?.currentModelId ?? provider?.modelId ?? ""
        let thought = choices?.thoughtLevelID ?? (overrideID == nil ? reply.thoughtLevel : nil)
            ?? provider?.thoughtLevels?.currentThoughtLevelId ?? ""
        return LaunchConfiguration(provider: provider, model: model, thought: thought)
    }

    private var provider: AIProviderSummary? { configuration.provider }
    private var availableModels: [AIProviderModel] { provider?.models?.availableModels ?? [] }
    private var availableLevels: [AIProviderOption] { provider?.thoughtLevels?.availableThoughtLevels ?? [] }
    private var selectedModel: String { configuration.model }
    private var selectedThought: String { configuration.thought }

    private var nextCursor: String? {
        guard let cursor = history.pages.last?.nextCursor, !cursor.isEmpty else { return nil }
        return cursor
    }

    private var hiddenRows: Int {
        if let windowStart, let index = history.rows.firstIndex(where: { $0.id == windowStart.id }) {
            return max(0, index - windowStart.earlierRows)
        }
        return max(0, history.rows.count - followingRowCount)
    }

    private var hasEarlierHistory: Bool { hiddenRows > 0 || nextCursor != nil }

    private var showEarlierButton: Bool {
        hasEarlierHistory && timelineEdges.atTop && !isLoadingOlder
            && (!isFollowing || timelineEdges.scrollable == false)
    }

    private var automaticHistoryStep: Int? {
        // A new page must use its own layout, especially after the empty initial frame.
        guard loadContext.active, loadContext.connected, timelineEdges.atTop, timelineEdges.scrollable == false,
              isFollowing, hasEarlierHistory, !isLoadingOlder, automaticHistoryPages < Self.automaticPageLimit,
              timelineEdges.rowCount == history.rows.count - hiddenRows,
              failedHistoryCursor == nil || failedHistoryCursor != nextCursor else { return nil }
        return automaticHistoryPages
    }

    private var runningSessions: [RunningChatSession] {
        guard model.can("job.read") else { return [] }
        return livePages.first?.runningSessions ?? []
    }

    private var runningSessionsStale: Bool {
        loadError != nil || !model.connectionState.isConnected
    }

    private var runningSessionsTitle: Text {
        runningSessionsStale ? Text("上次运行中 \(runningSessions.count)") : Text("运行中的会话")
    }

    var body: some View {
        let agentName = reply?.agent.name ?? target?.displayName
        let title = agentName.map { Text(verbatim: $0) } ?? Text("群聊")
        VStack(spacing: 0) {
            HomeActionBar {
                homeActions()
                conversationActions
            }
            chatContent
        }
        .sophiaNavigationTitle(title, accessibilityIdentifier: "home-agent-title") {
            if canSend && reply == nil {
                Button(action: openAgentPicker) {
                    HStack(spacing: 5) {
                        title
                        Image(systemName: "chevron.down")
                            .font(.sophia(.compact, weight: .semibold))
                            .foregroundStyle(SophiaTheme.secondaryText)
                            .accessibilityHidden(true)
                    }
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("点按选择其他 Agent")
                .disabled(isSending)
            } else {
                title.accessibilityAddTraits(.isHeader)
            }
        }
    }

    @ViewBuilder
    private var conversationActions: some View {
        if let terminalTarget {
            TerminalToolbarButton(target: terminalTarget, identifier: "chat-terminal")
        }
        AgentDirectoryToolbarButton(
            agentTitle: model.mainAgent?.displayName ?? "查看目录".localizedForApp,
            agentRoot: model.mainAgent?.workdir,
            identifier: "chat-agent-files",
            width: 44,
            directoryAccessibilityLabel: "查看目录".localizedForApp,
            remembersHomeDirectory: true
        )
        let jobID = reply?.jobId ?? target.flatMap { agent in
            history.rows.last(where: { $0.agentId == agent.id })?.jobId
        }
        toolbarButton("Job 详情", icon: "info.circle", identifier: "home-job-details") {
            guard let jobID, model.can("job.read"), !isOpeningConversation else { return }
            sophiaDismissKeyboard()
            if let summary = model.jobSummary(id: jobID) {
                onOpenJobDetails(summary)
            } else {
                Task { await withJobDetail(jobID) { onOpenJobDetails($0.summary) } }
            }
        }
        .disabled(jobID == nil || !model.can("job.read") || isOpeningConversation)
    }

    private var terminalTarget: TerminalTarget? {
        if let reply { return .job(id: reply.jobId) }
        return target.map { .agent(id: $0.id) }
    }

    private var chatContent: some View {
        let connection = model.connectionState
        let sessions = runningSessions
        let rowPresentation = RowPresentation(
            providers: providerCatalog, canSend: canSend, isSending: isSending,
            locale: locale, dynamicTypeSize: dynamicTypeSize, loadContext: loadContext
        )
        return GeometryReader { geometry in
            let horizontalPadding = SophiaChatMetrics.timelineHorizontalPadding
            let contentWidth = max(0, geometry.size.width - 2 * horizontalPadding)
            let compact = geometry.size.height < 400
            VStack(spacing: 0) {
                if !sessions.isEmpty {
                    runningSessionsBar(sessions)
                }
                timelineView(width: contentWidth, horizontalPadding: horizontalPadding, presentation: rowPresentation)
                    .overlay {
                        if history.rows.isEmpty, !hasEarlierHistory, loadError == nil, !compact || !composerFocused {
                            Group {
                                if !connection.isConnected, connection.phase == .booting || connection.isReconnecting {
                                    timelineLoading("正在连接", width: contentWidth)
                                } else if !connection.isConnected || !canRead || !history.pages.isEmpty {
                                    GeometryReader { timeline in
                                        timelineStatusCard(connection.isConnected ? .empty : .disconnected, compact: compact)
                                            .padding(.horizontal, 16)
                                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                                            .padding(.bottom, timeline.size.height * 0.24)
                                    }
                                } else if canFetchTimeline, loadContext.active {
                                    timelineLoading("正在加载消息…", width: contentWidth)
                                }
                            }
                            .allowsHitTesting(false)
                        }
                    }
                if let loadError {
                    Button("查看完整错误") { model.present(loadError) }
                        .accessibilityIdentifier("group-chat-load-error")
                }
                if canSend {
                    composer
                        .tracksChatComposerVisibility()
                        .padding(.horizontal, 12)
                        .padding(.top, 10)
                        .padding(.bottom, 12)
                        .frame(maxWidth: .infinity)
                }
            }
        }
        .background(SophiaTheme.canvas)
        .fullScreenCover(item: $webDestination) { destination in
            NavigationStack { ChatWebViewPage(destination: destination, onError: { model.present($0) }) }
        }
        .task(id: loadContext) {
            let context = loadContext
            guard context.active, context.connected, !model.isRunningUITests, model.can("ai-provider.read") else { return }
            do {
                let response = try await model.apiClient().aiProviders()
                guard !Task.isCancelled, loadContext == context else { return }
                providerCatalog = response.aiProviderList
                jobEnabled = response.jobEnable
            } catch {
                if !Task.isCancelled, loadContext == context { model.present(error) }
            }
        }
        .task(id: loadContext) {
            let context = loadContext
            guard context.active, context.connected, canFetchTimeline else { return }
            while !Task.isCancelled && loadContext == context {
                await refresh(context)
                do { try await Task.sleep(for: .milliseconds(1200)) }
                catch { return }
            }
        }
        .onChange(of: loadContext) { _, context in
            if !context.active || !context.connected {
                timelineTracking.locateGeneration &+= 1
                cancelEarlierPage()
                timelineTracking.userIsScrolling = false
            }
        }
        .onDisappear {
            timelineTracking.locateGeneration &+= 1
            cancelEarlierPage()
        }
        .onChange(of: loadContext.generation) { _, _ in
            cancelEarlierPage()
            history = History()
            livePages = []
            isFollowing = true
            timelineEdges = TimelineEdges()
            windowStart = nil
            followingRowCount = groupChatPageRows
            automaticHistoryPages = 0
            failedHistoryCursor = nil
            timelineTracking.userIsScrolling = false
            timelineTracking.visibleIDs = []
            providerCatalog = []
            draft = ""
            resetTarget()
            intents = [:]
            pendingAttachments = []
            uploaded = [:]
            sentMessageHistory = []
            showsMessageLibrary = false
            configurationPicker = nil
            loadError = nil
            serverClock.reset()
            showsRunningSessions = false
            previewedRunningSessionID = nil
        }
        .onChange(of: sessions.map(\.id)) { previousIDs, sessionIDs in
            if let previewedRunningSessionID,
               previewedRunningSessionID == previousIDs.first || !sessionIDs.contains(previewedRunningSessionID) {
                self.previewedRunningSessionID = sessionIDs.first
            }
        }
        .onChange(of: primaryID) { _, id in
            if configurationChoices?.primaryID != id { configurationChoices = nil }
        }
        .sheet(isPresented: $showsAgents) {
            AgentLaunchPicker(agents: agents, selectedAgentID: reply == nil ? target?.id : nil,
                                  accessibilityIdentifierPrefix: "group-chat-agent-picker-") { id in
                showsAgents = false
                if let id { selectAgent(id) }
            }
            .sophiaSheetStyle()
        }
        .sheet(isPresented: $showsRunningSessions) {
            runningSessionsSheet
        }
        .sheet(isPresented: $showsMessageLibrary) {
            MessagePresetHistorySheet(
                currentMessage: $draft,
                agentID: agentID,
                history: sentMessageHistory,
                onApplyHistory: applyHistory,
                onApplyPreset: applyPresetConfiguration
            )
            .presentationDetents([.medium, .large])
            .sophiaSheetStyle()
        }
        .sheet(item: $configurationPicker) { picker in
            SophiaChoiceSheet(
                title: picker.title,
                choices: configurationChoices(for: picker),
                selection: configurationSelection(for: picker),
                accessibilityPrefix: "group-chat-\(picker.rawValue)-option"
            )
            .presentationDetents([.medium, .large])
            .sophiaSheetStyle()
        }
    }

    private func timelineView(width: CGFloat, horizontalPadding: CGFloat, presentation: RowPresentation) -> some View {
        let rows = history.rows.dropFirst(hiddenRows)
        return ScrollViewReader { reader in
            ScrollView {
                VStack(spacing: 0) {
                    // Eager layout keeps row anchors precise when prepending variable-height messages.
                    VStack(spacing: 12) {
                        ForEach(rows) { row in
                            MessageRow(message: row, width: width, presentation: presentation) {
                                messageRow(row, width: width) { reference in
                                    revealReference(reference, for: row)
                                }
                            }
                            .equatable()
                            .id(row.id)
                        }
                    }
                    .scrollTargetLayout()
                    .padding(.horizontal, horizontalPadding)
                    .padding(.vertical, 14)
                    .frame(maxWidth: .infinity)

                    Color.clear.frame(height: 1).id("group-chat-bottom").accessibilityHidden(true)
                }
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.bottom, for: .alignment)
            .defaultScrollAnchor(isFollowing ? .bottom : nil, for: .sizeChanges)
            .scrollDismissesKeyboard(.interactively)
            .accessibilityIdentifier("group-chat-timeline")
            .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.01) { timelineTracking.visibleIDs = $0 }
            .onScrollGeometryChange(for: TimelineEdges.self) { geometry in
                let range = max(0, geometry.contentSize.height - geometry.containerSize.height)
                return TimelineEdges(
                    atTop: geometry.visibleRect.minY <= 1,
                    atBottom: geometry.contentSize.height - geometry.visibleRect.maxY <= min(16, range / 2) + 1,
                    scrollable: range > 1,
                    rowCount: rows.count
                )
            } action: { previous, edges in
                timelineEdges = edges
                if previous.atTop, !edges.atTop { automaticHistoryPages = 0 }
                if edges.atBottom, !previous.atBottom, timelineTracking.userIsScrolling, !isFollowing {
                    followLatest()
                } else if edges.atTop, edges.scrollable == true, timelineTracking.userIsScrolling {
                    loadEarlier()
                }
            }
            .onScrollPhaseChange { _, phase in
                let wasScrolling = timelineTracking.userIsScrolling
                timelineTracking.userIsScrolling = phase == .interacting || phase == .decelerating
                if timelineTracking.userIsScrolling, timelineEdges.scrollable == true {
                    beginBrowsing()
                    if timelineEdges.atTop { loadEarlier() }
                } else if phase == .idle, wasScrolling, timelineEdges.atBottom, !isFollowing {
                    followLatest()
                }
            }
            .onChange(of: automaticHistoryStep, initial: true) { _, step in
                if step != nil { loadEarlier(fillingViewport: true) }
            }
            .onChange(of: scrollRequests) { _, _ in
                restoreTimelineScroll(reader)
            }
            .overlay(alignment: .top) { earlierHistoryControl }
            .overlay(alignment: .bottom) {
                let hasPending = livePages.first?.messages != history.pages.first?.messages
                if !isFollowing, !timelineEdges.atBottom || hasPending || history.locatedReply != nil {
                    ChatBackToBottomButton(
                        hasPending: hasPending,
                        accessibilityID: "group-chat-back-to-bottom"
                    ) {
                        composerFocused = false
                        followLatest()
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var earlierHistoryControl: some View {
        if isLoadingOlder {
            ProgressView()
                .controlSize(.small)
                .tint(SophiaTheme.accent)
                .frame(height: 18)
                .padding(.horizontal, 8)
                .background(SophiaTheme.canvas.opacity(0.94), in: Capsule())
                .accessibilityLabel("加载更多".localizedForApp)
                .accessibilityIdentifier("group-chat-loading-earlier")
                .allowsHitTesting(false)
        } else if showEarlierButton {
            Button("查看更早的消息") { loadEarlier(manually: true) }
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
                .accessibilityIdentifier("group-chat-older")
        }
    }

    private func revealReference(_ reference: String, for row: GroupChatMessage) {
        let sessionID = row.replyToSessionId ?? row.sessionId
        guard let index = history.rows.firstIndex(where: { candidate in
            candidate.jobId == row.jobId && candidate.sessionId == sessionID &&
                (candidate.referenceID == reference || candidate.references?.contains(reference) == true)
        }) else {
            Task { await openConversation(jobID: row.jobId, sessionID: sessionID) }
            return
        }
        cancelEarlierPage()
        beginBrowsing()
        let id = history.rows[index].id
        if index < hiddenRows { windowStart = WindowStart(id: id, earlierRows: 0) }
        requestTimelineScroll(.row(id, .center))
    }

    private func timelineLoading(_ title: LocalizedStringKey, width: CGFloat) -> some View {
        let label = timelineLoadingLabel(title)
        return ViewThatFits(in: .vertical) {
            VStack(spacing: 16) {
                timelineLoadingRows(width: width)
                label
            }
            .padding(.vertical, 14)

            label
                .padding(.vertical, 6)
        }
        .padding(.horizontal, SophiaChatMetrics.timelineHorizontalPadding)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .clipped()
    }

    private func timelineLoadingLabel(_ title: LocalizedStringKey) -> some View {
        HStack(spacing: 8) {
            ProgressView()
                .controlSize(.small)
                .tint(SophiaTheme.accentDeep)
                .accessibilityHidden(true)
            Text(title)
                .font(.sophia(.detail))
                .foregroundStyle(SophiaTheme.secondaryText)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func timelineLoadingRows(width: CGFloat) -> some View {
        let bubbleWidth = min(width * 0.42, 176)
        let replyWidth = min(width * 0.62, 284)
        return VStack(alignment: .leading, spacing: 14) {
            UnevenRoundedRectangle(
                topLeadingRadius: 14, bottomLeadingRadius: 14, bottomTrailingRadius: 5, topTrailingRadius: 14
            )
            .fill(SophiaTheme.elevated)
            .frame(width: bubbleWidth, height: 32)
            .overlay(alignment: .leading) {
                Capsule()
                    .fill(SophiaTheme.divider)
                    .frame(width: bubbleWidth * 0.54, height: 6)
                    .padding(.leading, 10)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)

            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(SophiaTheme.elevated)
                        .frame(width: 16, height: 16)
                    Capsule().frame(width: min(replyWidth * 0.28, 52), height: 6)
                }
                Capsule().frame(width: replyWidth, height: 6)
                Capsule().frame(width: replyWidth * 0.68, height: 6)
            }
            .foregroundStyle(SophiaTheme.divider)
        }
        .accessibilityHidden(true)
    }

    private func timelineStatusCard(_ status: TimelineCardStatus, compact: Bool) -> some View {
        let title: LocalizedStringKey
        switch status {
        case .disconnected: title = "连接失败"
        case .empty: title = canSend ? "开始一段对话" : "暂无群聊消息"
        }
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        return HStack(spacing: 14) {
            if !compact && !dynamicTypeSize.isAccessibilitySize {
                timelineStatusMark(status)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.sophia(.large, weight: .semibold))
                    .foregroundStyle(SophiaTheme.primaryText)
                    .accessibilityAddTraits(.isHeader)
                if status == .empty, canRead, !canSend {
                    Text("新消息会自动显示")
                        .font(.sophia(.detail))
                        .foregroundStyle(SophiaTheme.secondaryText)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background {
            shape.fill(SophiaTheme.surface)
                .overlay {
                    shape.fill(LinearGradient(
                        colors: [SophiaTheme.accent.opacity(0.09), .clear],
                        startPoint: .topLeading, endPoint: .trailing
                    ))
                }
        }
        .overlay { shape.strokeBorder(SophiaTheme.divider) }
        .shadow(color: SophiaTheme.accentDeep.opacity(0.08), radius: 14, y: 5)
        .frame(maxWidth: 348)
    }

    private func timelineStatusMark(_ status: TimelineCardStatus) -> some View {
        let back = UnevenRoundedRectangle(
            topLeadingRadius: 11, bottomLeadingRadius: 4, bottomTrailingRadius: 11, topTrailingRadius: 11
        )
        let front = UnevenRoundedRectangle(
            topLeadingRadius: 11, bottomLeadingRadius: 11, bottomTrailingRadius: 4, topTrailingRadius: 11
        )
        return ZStack(alignment: .topLeading) {
            Capsule()
                .fill(SophiaTheme.accentDeep.opacity(0.28))
                .frame(width: 15, height: 2)
                .frame(width: 40, height: 28)
                .background(SophiaTheme.surface, in: back)
                .overlay { back.strokeBorder(SophiaTheme.accentDeep.opacity(0.30)) }

            Group {
                switch status {
                case .disconnected:
                    Image(systemName: "exclamationmark")
                        .font(.sophia(.detail, weight: .semibold))
                        .foregroundStyle(SophiaTheme.failed)
                case .empty:
                    VStack(alignment: .leading, spacing: 3) {
                        Capsule().frame(width: 17, height: 2)
                        Capsule().frame(width: 10, height: 2)
                    }
                    .foregroundStyle(SophiaTheme.accentDeep.opacity(0.65))
                }
            }
            .frame(width: 40, height: 28)
            .background(SophiaTheme.accent.opacity(0.12), in: front)
            .background(SophiaTheme.surface, in: front)
            .overlay { front.strokeBorder(SophiaTheme.accentDeep.opacity(0.30)) }
            .padding(.leading, 16)
            .padding(.top, 18)
        }
        .accessibilityHidden(true)
    }

    private func messageRow(_ row: GroupChatMessage, width: CGFloat, onReference: @escaping (String) -> Void) -> some View {
        let isUser = row.role == "user"
        let provider = providerCatalog.first { $0.id == row.aiProviderId || $0.type == row.aiProviderId }
        return VStack(alignment: isUser ? .trailing : .leading, spacing: 5) {
            if isUser {
                HStack(spacing: 6) {
                    AgentAvatarView(name: row.agent.name, url: row.agent.avatarUrl,
                                    tint: SophiaTheme.agentTint(row.agent.id, color: row.agent.color), size: 22)
                    Text("@\(row.agent.name)").font(.chat(.detail, weight: .semibold))
                    if row.agent.deleted == true { Text("已删除") }
                    if let state = row.state { Text(statusLabel(state)) }
                }
                .font(.chat(.detail))
                .foregroundStyle(SophiaTheme.secondaryText)
            } else {
                ChatReplyProvider(
                    identity: ChatReplyIdentity(aiProviderReference: row.aiProviderId,
                                                aiProviderName: provider?.displayName ?? row.aiProviderId,
                                                iconUrl: provider?.iconUrl, modelID: row.modelId, thoughtLevelID: row.thoughtLevel),
                    aiProviders: providerCatalog,
                    agent: row.agent
                )
            }
            if isUser, let reference = row.replyTo {
                Button {
                    onReference(reference)
                } label: {
                    Text(ChatComposerReferences(row.quote ?? "引用的消息".localizedForApp).display)
                        .lineLimit(1).font(.chat(.detail))
                        .foregroundStyle(SophiaTheme.secondaryText)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(SophiaTheme.elevated, in: RoundedRectangle(cornerRadius: 8))
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("group-chat-reference-\(row.id)")
            }
            Group {
                if isUser {
                    UserMessageBubble(message: ChatMessage(
                        id: row.id, kind: .user, content: row.content, detail: nil,
                        isFinished: true, isFailed: row.error != nil, timestamp: row.timestamp,
                        imagePaths: row.imageUrls ?? [], fileAttachments: row.fileAttachments ?? []
                    ), contentWidth: width) { messageActions(row) }
                } else {
                    GroupChatReplyContent(row: row, width: width, onBrowse: beginBrowsing) {
                        messageActions(row)
                    }
                }
            }
            .environment(\.chatMarkdownWorkdir, row.workdir)
            .environment(\.openURL, OpenURLAction { url in
                let opener = ChatLinkOpener()
                opener.configure(baseURL: try? model.apiClient().baseURL, workdir: row.workdir, jobID: row.jobId, canReadFiles: model.can("file.read"))
                opener.presentError = { model.present($0) }
                opener.presentDestination = { webDestination = $0 }
                opener.action(url)
                return .handled
            })
            if let error = row.error, !error.isEmpty {
                Button("查看完整错误") { model.present(APIError(summary: "执行失败", detail: error)) }
                    .accessibilityIdentifier("group-chat-error-\(row.id)")
            }
        }
        .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
        .contextMenu {
            if canSend, !row.sessionId.isEmpty {
                Button("回复", systemImage: "arrowshape.turn.up.left") {
                    startReply(row)
                }
                .disabled(isSending)
            }
        }
    }

    @ViewBuilder
    private func messageActions(_ row: GroupChatMessage) -> some View {
        if canSend, !row.sessionId.isEmpty {
            Button {
                startReply(row)
            } label: {
                ChatFooterIcon(systemName: "arrowshape.turn.up.left")
            }
            .buttonStyle(.plain)
            .disabled(isSending)
            .accessibilityLabel("回复")
            .accessibilityIdentifier("group-chat-reply-\(row.id)")
        }
        if !row.sessionId.isEmpty {
            Button {
                Task { await openConversation(jobID: row.jobId, sessionID: row.sessionId) }
            } label: {
                ChatFooterIcon(systemName: "arrow.up.right.square")
            }
            .buttonStyle(.plain)
            .accessibilityLabel("查看会话")
            .accessibilityIdentifier("group-chat-open-\(row.id)")
        }
        if canSend, row.state == "processing" || row.state == "streaming" {
            Button { Task { await stop(row) } } label: {
                ChatFooterIcon(systemName: "stop.fill")
                    .foregroundStyle(SophiaTheme.failed)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("停止")
            .accessibilityIdentifier("group-chat-stop-\(row.id)")
        }
        if canSend, row.state == "paused" || row.state == "blocked" {
            Button { Task { await continueQueue(row) } } label: {
                Text("继续").font(.chat(.detail)).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityIdentifier("group-chat-continue-\(row.id)")
        }
    }

    private var composer: some View {
        ChatComposerCard {
            if let reply {
                targetHeader(
                    avatar: AgentAvatarView(name: reply.agent.name, url: reply.agent.avatarUrl,
                                            tint: SophiaTheme.agentTint(reply.agent.id, color: reply.agent.color), size: 24),
                    title: "\("回复".localizedForApp) \(reply.agent.name) · \(reply.title)",
                    workdir: reply.workdir,
                    quote: ChatComposerReferences(reply.content).display
                )
            } else if targetID != nil, mentionedIDs.isEmpty, let target {
                targetHeader(
                    avatar: AgentAvatarView(name: target.displayName, url: target.avatarUrl,
                                            tint: SophiaTheme.agentTint(target), size: 24),
                    title: "@\(target.displayName)",
                    workdir: target.workdir
                )
            }
            ChatPendingAttachmentStrip(
                uploads: draftAttachments.all,
                dismissKeyboard: { composerFocused = false },
                replaceAttachment: replaceAttachment,
                presentError: model.present,
                accessibilityPrefix: "group-chat"
            )
            .disabled(isSending)
            if isImportingAttachments {
                ChatComposerAttachmentProgress()
            }
            ChatComposerInput(
                placeholder: reply != nil ? "输入消息，用 # 引用文件"
                    : primaryID == nil ? "发给主 Agent，或用 @ 提及 Agent" : "用 @ 提及 Agent，用 # 引用文件",
                text: $draft, focus: $composerFocused, identifier: "group-chat-composer", workdir: workdir,
                agents: reply == nil ? agents : nil, agentMentionRequest: agentMentionRequest
            )
            .disabled(isSending)
            composerToolbar
        }
    }

    private func targetHeader(avatar: AgentAvatarView, title: String, workdir: String, quote: String? = nil) -> some View {
        HStack(spacing: 8) {
            avatar
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.chat(.detail, weight: .semibold))
                    .foregroundStyle(SophiaTheme.primaryText)
                    .lineLimit(1)
                if let quote, !quote.isEmpty {
                    Text(quote).lineLimit(1)
                }
                if !workdir.isEmpty {
                    Text(workdir).lineLimit(1).truncationMode(.middle)
                }
            }
            .font(.chat(.detail))
            .foregroundStyle(SophiaTheme.secondaryText)
            .frame(maxWidth: .infinity, alignment: .leading)
            clearTarget
        }
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .background(SophiaTheme.elevated, in: UnevenRoundedRectangle(topLeadingRadius: 20, topTrailingRadius: 20))
    }

    private var composerToolbar: some View {
        let quotaProvider = provider
        let quotaCommand = quotaProvider?.type ?? replyProviderOverride ?? reply?.aiProviderId
        let quotaReference = quotaProvider?.id ?? quotaCommand
        let lastQuotaTurn = history.pages.first?.messages.lazy.filter {
            $0.role == "assistant" && $0.aiProviderId != nil && ($0.aiProviderId == quotaReference || $0.aiProviderId == quotaCommand)
        }
            .compactMap(\.finishedAt).max()
        return ChatComposerToolbar {
            Group {
                composerConfiguration

                if reply == nil {
                    Button { agentMentionRequest += 1 } label: {
                        ChatComposerActionIcon(icon: "at")
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("提及 Agent")
                    .accessibilityIdentifier("group-chat-mention-button")
                }

                ChatComposerHistoryButton(identifier: "group-chat-message-history") {
                    composerFocused = false
                    loadSentMessageHistory()
                    showsMessageLibrary = true
                }
                .disabled(isImportingAttachments)

                ChatComposerAttachmentButton(
                    hasAttachments: !draftAttachments.all.isEmpty,
                    dismissKeyboard: { composerFocused = false },
                    uploads: $pendingAttachments,
                    importCount: $attachmentImportCount,
                    presentError: model.present,
                    identifier: "group-chat-attachment"
                )

                ChatComposerSendControls(draft: $draft, dismissKeyboard: { composerFocused = false }) {
                    Button {
                        composerFocused = false
                        Task { await send() }
                    } label: {
                        if isSending {
                            ProgressView()
                                .controlSize(.small)
                                .frame(width: 30, height: 30)
                        } else {
                            ChatComposerActionIcon(
                                icon: "arrow.up",
                                foreground: sendDisabled ? SophiaTheme.secondaryText : SophiaTheme.onAccent,
                                background: sendDisabled ? SophiaTheme.elevated : SophiaTheme.accent,
                                weight: .bold
                            )
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(sendDisabled)
                    .accessibilityLabel("发送消息")
                    .accessibilityIdentifier("group-chat-send")
                }
            }
            .disabled(isSending)
            if model.can("stats.read") {
                SystemResourcesCard(placement: .composer)
            }
            if model.can("ai-provider.read"), let quotaCommand {
                AIProviderUsageStrip(
                    command: quotaCommand, displayName: quotaProvider?.displayName ?? quotaCommand,
                    refreshKey: lastQuotaTurn, allowsCodexAccountSwitch: true
                )
            }
        }
    }

    @ViewBuilder
    private var composerConfiguration: some View {
        if reply != nil || (target != nil && provider != nil) {
            let providerLabel = provider?.displayName ?? replyProviderOverride ?? reply?.aiProviderId ?? "选择 AI 提供商".localizedForApp
            configurationButton(.aiProvider, label: ComposerMetadataChip(
                aiProviderIconUrl: provider?.iconUrl, text: providerLabel,
                accessibilityLabel: "AIProvider，\(providerLabel)"
            ))
            .disabled(providers.isEmpty)
            if !availableModels.isEmpty || !selectedModel.isEmpty {
                let label = availableModels.first { $0.modelId == selectedModel }?.name
                    ?? (selectedModel.isEmpty ? "选择模型".localizedForApp : selectedModel)
                configurationButton(.model, label: ComposerMetadataChip(icon: "cpu", text: label, accessibilityLabel: "模型，\(label)"))
                    .disabled(availableModels.isEmpty)
            }
            if !availableLevels.isEmpty || choices?.thoughtLevelID?.isEmpty == false || (reply != nil && !selectedThought.isEmpty) {
                let label = availableLevels.first { $0.id == selectedThought }?.name
                    ?? (selectedThought.isEmpty ? "选择思考等级".localizedForApp : selectedThought)
                configurationButton(.thoughtLevel, label: ComposerMetadataChip(icon: "brain.head.profile", text: label, accessibilityLabel: "思考等级，\(label)"))
                    .disabled(availableLevels.isEmpty)
            }
        }
    }

    private func configurationButton(_ picker: ChatLaunchConfigurationPicker, label: ComposerMetadataChip) -> some View {
        Button {
            composerFocused = false
            configurationPicker = picker
        } label: {
            label.chatComposerTapTarget()
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(picker == .aiProvider ? "group-chat-ai-options" : "group-chat-\(picker.rawValue)-selector")
    }

    private func configurationChoices(for picker: ChatLaunchConfigurationPicker) -> [SophiaChoice] {
        switch picker {
        case .aiProvider:
            providers.map { SophiaChoice(id: $0.id, title: $0.displayName) }
        case .model:
            availableModels.map(SophiaChoice.composerModel)
        case .thoughtLevel:
            availableLevels.map { SophiaChoice(id: $0.id, title: $0.name, detail: $0.description) }
        }
    }

    private func configurationSelection(for picker: ChatLaunchConfigurationPicker) -> Binding<String> {
        switch picker {
        case .aiProvider:
            Binding(get: { provider?.id ?? replyProviderOverride ?? reply?.aiProviderId ?? "" }, set: {
                guard $0 != provider?.id else { return }
                configurationChoices = ConfigurationChoices(primaryID: primaryID, aiProviderID: $0)
            })
        case .model:
            Binding(get: { selectedModel }, set: {
                configurationChoices = ConfigurationChoices(primaryID: primaryID, aiProviderID: choices?.aiProviderID, modelID: $0)
            })
        case .thoughtLevel:
            Binding(get: { selectedThought }, set: {
                configurationChoices = ConfigurationChoices(primaryID: primaryID, aiProviderID: choices?.aiProviderID,
                                                            modelID: choices?.modelID, thoughtLevelID: $0)
            })
        }
    }

    private func applyPresetConfiguration(_ preset: MessagePreset, to text: String) {
        guard reply == nil else { return }
        let nextPrimaryID = ChatComposerReferences(text, includeAgents: true).agentIDs.first ?? targetID
        guard preset.hasConfiguration || nextPrimaryID != primaryID else { return }
        let current = configuration
        let selected = preset.aiProviderId.flatMap { MessagePreset.aiProvider(in: providers, matching: $0) }
            ?? (preset.aiProviderId == nil ? current.provider : nil)
        guard let selected else {
            if preset.hasConfiguration {
                reportPresetConfigurationError(AppLanguage.localizedFormat(
                    "预置消息的 AI 提供商不可用（%@）。", preset.aiProviderId ?? "AI 提供商".localizedForApp
                ))
            }
            return
        }
        if let id = preset.modelId, !MessagePreset.supportsModel(id, in: selected) {
            reportPresetConfigurationError(AppLanguage.localizedFormat("%@ 不支持预置消息指定的模型 %@。", selected.displayName, id))
            return
        }
        let nextModel = preset.modelId ?? (MessagePreset.supportsModel(current.model, in: selected) ? current.model : nil)
        let sameModel = selected.id == current.provider?.id && (nextModel ?? "") == current.model
        let keepThought = sameModel || selected.thoughtLevels?.availableThoughtLevels.contains { $0.id == current.thought } == true
        configurationChoices = ConfigurationChoices(
            primaryID: nextPrimaryID,
            aiProviderID: selected.id,
            modelID: nextModel,
            thoughtLevelID: preset.thoughtLevel ?? (keepThought ? current.thought : nil)
        )
    }

    private func reportPresetConfigurationError(_ detail: String) {
        model.present(APIError(summary: "无法应用预置消息的模型配置", detail: detail))
    }

    private func loadSentMessageHistory() {
        sentMessageHistory = []
        do {
            sentMessageHistory = try model.sentMessageHistory()
        } catch {
            model.present(error)
        }
    }

    private func replaceAttachment(_ id: PendingUpload.ID, with replacement: PendingUpload?) -> Bool {
        guard draftAttachments.replace(id: id, with: replacement) else { return false }
        uploaded.removeValue(forKey: id)
        return true
    }

    private func applyHistory(_ item: SentMessageHistoryItem) -> Bool {
        do {
            pendingAttachments = try model.sentMessageHistoryAttachments(for: item)
            uploaded = [:]
            draft = item.composerContent
            return true
        } catch {
            model.present(error)
            return false
        }
    }

    private var clearTarget: some View {
        Button(action: resetTarget) {
            Image(systemName: "xmark")
                .font(.chat(.detail, weight: .semibold))
                .foregroundStyle(SophiaTheme.secondaryText)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isSending)
        .accessibilityLabel("取消")
        .accessibilityIdentifier("group-chat-clear-target")
    }

    private func openAgentPicker() {
        composerFocused = false
        showsAgents = true
    }

    private func selectAgent(_ id: String) {
        draft = ChatComposerReferences(draft, includeAgents: true).withoutAgents
        resetTarget()
        targetID = id
        composerFocused = true
    }

    private func startReply(_ row: GroupChatMessage) {
        draft = ChatComposerReferences(draft, includeAgents: true).withoutAgents
        resetTarget()
        reply = row
        composerFocused = true
    }

    private func resetTarget() {
        reply = nil
        targetID = nil
        configurationChoices = nil
    }

    private func runningSessionsBar(_ sessions: [RunningChatSession]) -> some View {
        let viewAll = Button {
            sophiaDismissKeyboard()
            showsRunningSessions = true
        } label: {
            Text("查看全部")
                .font(.sophia(.detail, weight: .semibold))
                .foregroundStyle(SophiaTheme.accentDeep)
                .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("running-chat-sessions-view-all")
        let preview = runningSessionsPreview(sessions)

        return Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .trailing, spacing: 0) {
                    preview
                    viewAll
                }
            } else {
                HStack(alignment: .top, spacing: 8) {
                    preview
                    viewAll.fixedSize()
                }
            }
        }
        .padding(.horizontal, SophiaChatMetrics.timelineHorizontalPadding)
        .padding(.vertical, 2)
        .overlay(alignment: .bottom) { Divider().overlay(SophiaTheme.divider).allowsHitTesting(false) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(runningSessionsTitle)
        .accessibilityIdentifier("running-chat-sessions")
    }

    @ViewBuilder
    private func runningSessionsPreview(_ sessions: [RunningChatSession]) -> some View {
        if sessions.count == 1, let session = sessions.first {
            runningSessionButton(session, preview: true)
        } else {
            VStack(spacing: 2) {
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 0) {
                        ForEach(sessions) { session in
                            runningSessionButton(session, preview: true)
                                .containerRelativeFrame(.horizontal)
                                .id(session.id)
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollTargetBehavior(.viewAligned(limitBehavior: .alwaysByOne))
                .scrollPosition(id: $previewedRunningSessionID, anchor: .leading)
                .scrollIndicators(.hidden)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("running-chat-sessions-preview")

                runningSessionsPageIndicator(sessions)
            }
            .padding(.bottom, 4)
        }
    }

    private func runningSessionsPageIndicator(_ sessions: [RunningChatSession]) -> some View {
        let page = sessions.firstIndex { $0.id == previewedRunningSessionID } ?? 0
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 4) {
                ForEach(sessions.indices, id: \.self) { index in
                    let isCurrent = index == page
                    Circle()
                        .fill(isCurrent ? SophiaTheme.accentDeep : SophiaTheme.secondaryText.opacity(0.55))
                        .frame(width: 7, height: 7)
                        .scaleEffect(isCurrent ? 1 : 0.7)
                }
            }
            Text(verbatim: "\(page + 1) / \(sessions.count)")
                .font(.sophia(.compact))
                .foregroundStyle(SophiaTheme.secondaryText)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text("第 \(page + 1) 页，共 \(sessions.count) 页"))
        .accessibilityIdentifier("running-chat-sessions-page-indicator")
    }

    private var runningSessionsSheet: some View {
        NavigationStack {
            ScrollView {
                if runningSessions.isEmpty {
                    Text("暂无运行中的会话")
                        .font(.sophia(.detail))
                        .foregroundStyle(SophiaTheme.secondaryText)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                } else {
                    LazyVStack(spacing: 0) {
                        ForEach(runningSessions) { session in
                            if session.id != runningSessions.first?.id {
                                Divider()
                                    .overlay(SophiaTheme.divider)
                                    .padding(.leading, 48)
                                    .padding(.trailing, 14)
                            }
                            runningSessionButton(session, preview: false)
                        }
                    }
                    .sophiaRecordListStyle()
                    .padding(.horizontal, SophiaChatMetrics.timelineHorizontalPadding)
                    .padding(.vertical, 12)
                }
            }
            .background(SophiaTheme.canvas)
            .sophiaNavigationTitle(runningSessionsTitle)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("running-chat-sessions-list")
            .accessibilityAction(.escape) { showsRunningSessions = false }
        }
        .toolbarBackground(SophiaTheme.canvas, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .presentationDetents([.medium, .large])
        .sophiaSheetStyle()
    }

    private func runningSessionButton(_ session: RunningChatSession, preview: Bool) -> some View {
        let title = session.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let agentName = session.agent.name.isEmpty ? "Agent" : session.agent.name
        let titleLabel = Text(verbatim: title.isEmpty ? "未命名会话".localizedForApp : title)
            .font(.sophia(preview ? .detail : .regular, weight: .semibold))
            .foregroundStyle(SophiaTheme.primaryText)

        return Button {
            showsRunningSessions = false
            composerFocused = false
            Task {
                if session.mode == "graph" || session.scheduleId?.isEmpty == false {
                    await openConversation(jobID: session.jobId, sessionID: session.sessionId.isEmpty ? nil : session.sessionId)
                } else {
                    await revealRunningReply(session)
                }
            }
        } label: {
            HStack(spacing: preview ? 6 : 10) {
                AgentAvatarView(name: agentName, url: session.agent.avatarUrl,
                                tint: SophiaTheme.agentTint(session.agent.id, color: session.agent.color),
                                size: preview ? 18 : 24)
                Group {
                    if preview {
                        VStack(alignment: .leading, spacing: 0) {
                            titleLabel
                            Text(verbatim: agentName)
                                .font(.sophia(.compact))
                                .foregroundStyle(SophiaTheme.secondaryText)
                        }
                        .lineLimit(1)
                    } else {
                        titleLabel.fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if preview {
                    TimelineView(.periodic(from: .now, by: 1)) { _ in
                        Text(ChatViewModel.formatDuration(max(0, serverClock.now() - session.startedAt)))
                            .font(.sophia(.compact))
                            .monospacedDigit()
                            .foregroundStyle(SophiaTheme.secondaryText)
                            .fixedSize()
                    }
                }
            }
            .padding(.horizontal, preview ? 8 : 14)
            .padding(.vertical, preview ? 0 : 10)
            .frame(minHeight: preview ? 44 : 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("running-chat-session-\(session.sessionId.isEmpty ? session.jobId : session.sessionId)")
    }

    private func revealRunningReply(_ session: RunningChatSession) async {
        let context = loadContext
        guard context.active, model.can("job.read") else { return }
        timelineTracking.locateGeneration &+= 1
        let generation = timelineTracking.locateGeneration
        func matches(_ row: GroupChatMessage) -> Bool {
            row.jobId == session.jobId && row.sessionId == session.sessionId &&
                row.role == "assistant" && row.state == "streaming"
        }
        func liveReply() -> GroupChatMessage? {
            livePages.first { $0.messages.contains { $0.jobId == session.jobId } }?.messages.first(where: matches)
        }
        do {
            var locatedReply: GroupChatMessage?
            if liveReply() == nil {
                let page = try await model.apiClient().groupChat(runningJobID: session.jobId)
                guard !Task.isCancelled, loadContext == context, generation == timelineTracking.locateGeneration else { return }
                locatedReply = page.messages.first(where: matches)
            }
            let latest = liveReply()
            guard let row = latest ?? locatedReply else {
                model.present(APIError(summary: "正在回复", detail: "当前没有可定位的回复。".localizedForApp))
                return
            }
            cancelEarlierPage()
            isFollowing = false
            history = History(pages: livePages, locatedReply: latest == nil ? locatedReply : nil)
            windowStart = WindowStart(id: row.id, earlierRows: groupChatPageRows - 1)
            requestTimelineScroll(.row(row.id, .top))
        } catch {
            if !Task.isCancelled, loadContext == context, generation == timelineTracking.locateGeneration {
                model.present(error)
            }
        }
    }

    private func statusLabel(_ state: String) -> String {
        switch state {
        case "pending", "queued": "排队中".localizedForApp
        case "processing": "处理中".localizedForApp
        case "blocked", "paused": "已暂停".localizedForApp
        case "streaming": "正在回复".localizedForApp
        case "failed": "执行失败".localizedForApp
        default: state
        }
    }

    private func refresh(_ context: LoadContext) async {
        guard context.active, context.connected, model.can("job.read") else { return }
        timelineTracking.refreshGeneration &+= 1
        let generation = timelineTracking.refreshGeneration
        do {
            let page = try await model.groupChat(revision: livePages.first?.revision)
            guard !Task.isCancelled, loadContext == context, generation == timelineTracking.refreshGeneration else { return }
            serverClock.update(page.serverTime)
            if loadError != nil { loadError = nil }
            guard page.unchanged != true else { return }
            livePages = History.replacingHead(in: livePages, with: page)
            if isFollowing { history = History(pages: livePages) }
        } catch {
            if !Task.isCancelled, loadContext == context, generation == timelineTracking.refreshGeneration { loadError = error }
        }
    }

    private func beginBrowsing() {
        guard isFollowing, timelineEdges.scrollable == true else { return }
        cancelEarlierPage()
        isFollowing = false
    }

    private func followLatest() {
        timelineTracking.locateGeneration &+= 1
        cancelEarlierPage()
        if !isFollowing {
            followingRowCount = max(groupChatPageRows, history.rows.count - hiddenRows)
            windowStart = nil
            isFollowing = true
            history = History(pages: livePages)
        }
        requestTimelineScroll(.bottom)
    }

    private func cancelEarlierPage() {
        timelineTracking.earlierGeneration &+= 1
        earlierPageTask?.cancel()
        earlierPageTask = nil
        isLoadingOlder = false
        pendingScroll = nil
    }

    private func requestTimelineScroll(_ scroll: TimelineScroll) {
        pendingScroll = scroll
        scrollRequests &+= 1
    }

    private func restoreTimelineScroll(_ reader: ScrollViewProxy) {
        guard let pendingScroll else { return }
        self.pendingScroll = nil
        withTransaction(Transaction(animation: nil)) {
            switch pendingScroll {
            case .bottom: reader.scrollTo("group-chat-bottom", anchor: .bottom)
            case .row(let id, let alignment): reader.scrollTo(id, anchor: alignment)
            }
        }
    }

    private func firstVisibleRowID() -> String? {
        let rows = history.rows.dropFirst(hiddenRows)
        if timelineEdges.atTop { return rows.first?.id }
        let visible = Set(timelineTracking.visibleIDs)
        return rows.first { visible.contains($0.id) }?.id
    }

    private func loadEarlier(manually: Bool = false, fillingViewport: Bool = false) {
        let context = loadContext
        guard context.active, model.can("job.read"), !isLoadingOlder, pendingScroll == nil else { return }
        let hidden = hiddenRows
        guard hidden > 0 || nextCursor != nil else { return }
        if manually, timelineEdges.scrollable == true { beginBrowsing() }
        if fillingViewport { automaticHistoryPages += 1 }

        if hidden > 0 {
            if isFollowing {
                followingRowCount += groupChatPageRows
            } else {
                let anchor = firstVisibleRowID()
                let id = history.rows[max(0, hidden - groupChatPageRows)].id
                windowStart = WindowStart(id: id, earlierRows: 0)
                if let anchor { requestTimelineScroll(.row(anchor, .top)) }
            }
            return
        }

        guard context.connected, let before = nextCursor, manually || failedHistoryCursor != before else { return }
        timelineTracking.earlierGeneration &+= 1
        let generation = timelineTracking.earlierGeneration
        isLoadingOlder = true
        failedHistoryCursor = nil
        earlierPageTask = Task {
            defer {
                if generation == timelineTracking.earlierGeneration {
                    isLoadingOlder = false
                    earlierPageTask = nil
                }
            }
            do {
                let page = try await model.groupChat(before: before)
                guard !Task.isCancelled, loadContext == context, generation == timelineTracking.earlierGeneration,
                      nextCursor == before else { return }
                guard page.nextCursor != before else {
                    throw APIError(summary: "加载更多", detail: "GET /api/v1/job/group-chat?before=\(before)\nnextCursor: \(page.nextCursor)")
                }
                let anchor = isFollowing || page.messages.isEmpty ? nil : firstVisibleRowID()
                if !isFollowing, let first = history.rows.first {
                    windowStart = WindowStart(id: first.id, earlierRows: groupChatPageRows)
                }
                if livePages.last?.nextCursor == before { livePages.append(page) }
                history = History(pages: history.pages + [page], locatedReply: history.locatedReply)
                if let anchor { requestTimelineScroll(.row(anchor, .top)) }
            } catch {
                guard !Task.isCancelled, loadContext == context, generation == timelineTracking.earlierGeneration,
                      nextCursor == before else { return }
                failedHistoryCursor = before
                model.present(error)
            }
        }
    }

    private func openConversation(jobID: String, sessionID: String?) async {
        guard isVisible, !isOpeningConversation else { return }
        if let summary = model.jobSummary(id: jobID) {
            onOpen(ChatRoute(summary: summary, targetSessionID: sessionID))
            return
        }
        await withJobDetail(jobID) { detail in
            onOpen(ChatRoute(summary: detail.summary, targetSessionID: sessionID))
        }
    }

    private func withJobDetail(_ jobID: String, action: (JobDetail) -> Void) async {
        guard !isOpeningConversation else { return }
        let context = loadContext
        isOpeningConversation = true
        defer { isOpeningConversation = false }
        do {
            let detail = try await model.jobDetail(id: jobID)
            guard !Task.isCancelled, loadContext == context else { return }
            action(detail)
        } catch {
            if !Task.isCancelled, loadContext == context { model.present(error) }
        }
    }

    private func stop(_ row: GroupChatMessage) async {
        let context = loadContext
        do {
            try await model.stopJob(id: row.jobId)
            if loadContext == context { await refresh(context) }
        } catch {
            if loadContext == context { model.present(error) }
        }
    }

    private func continueQueue(_ row: GroupChatMessage) async {
        let context = loadContext
        do {
            _ = try await model.apiClient().continueMessageQueue(jobID: row.jobId)
            if loadContext == context { await refresh(context) }
        } catch {
            if loadContext == context { model.present(error) }
        }
    }

    private func send() async {
        guard canSend, !sendDisabled else { return }
        let currentReply = reply
        let replyProviderID = replyProviderOverride
        let replyConfiguration = configuration
        if let replyProviderID, replyConfiguration.provider?.available != true {
            model.present(APIError(
                summary: "AI 提供商当前不可用",
                detail: replyConfiguration.provider?.error ?? replyProviderID
            ))
            return
        }
        let references = ChatComposerReferences(draft, includeAgents: currentReply == nil)
        let content = references.withoutAgents.trimmingCharacters(in: .whitespacesAndNewlines)
        let mentioned = references.agentIDs
        let ids = mentioned.isEmpty ? [target?.id ?? primaryID ?? ""] : mentioned
        let recipients: [(id: String, name: String, directory: String, configuration: LaunchConfiguration)]
        recipients = currentReply == nil ? ids.map { id in
            let agent = agents.first { $0.id == id }
            return (id: id, name: agent?.displayName ?? id, directory: agent?.workdir ?? "",
                    configuration: launchConfiguration(for: agent, usingChoices: id == target?.id))
        } : []
        if currentReply == nil, ids.first?.isEmpty == true {
            model.present(APIError(summary: "Agent 不可用", detail: "请在设置中选择主 Agent，或用 @ 选择本次对话的 Agent。".localizedForApp))
            return
        }
        let unavailable = recipients.filter { $0.directory.isEmpty || $0.configuration.provider == nil || !jobEnabled }
        if !unavailable.isEmpty {
            let detail = unavailable.map { $0.name + "\n" + "当前 Agent 缺少可用的工作目录或 AI 提供商。".localizedForApp }
            model.present(APIError(summary: "Agent 不可用", detail: detail.joined(separator: "\n\n")))
            return
        }
        let directories = currentReply.map { [$0.workdir] } ?? recipients.map(\.directory)
        guard references.paths.allSatisfy({ path in directories.contains {
            !$0.isEmpty && path.hasPrefix($0.hasSuffix("/") ? $0 : $0 + "/")
        } }) else {
            model.present(APIError(summary: "请重新引用文件", detail: directories.joined(separator: "\n")))
            return
        }

        let generation = loadContext.generation
        let submittedImports = model.importedChatAttachments
        let pendingUploads = pendingAttachments + submittedImports
        isSending = true
        defer { isSending = false }
        do {
            let client = try model.apiClient()
            var images: [String] = []
            var files: [FileAttachment] = []
            for upload in pendingUploads {
                let file: FileAttachment
                if let existing = uploaded[upload.id] { file = existing } else {
                    file = try await client.uploadFile(data: upload.data, filename: upload.filename, mimeType: upload.mimeType)
                    guard generation == loadContext.generation else { return }
                    uploaded[upload.id] = file
                }
                if upload.isImage { images.append(file.path) } else { files.append(file) }
            }

            let quote = currentReply.map { String(ChatComposerReferences($0.content).display.unicodeScalars.prefix(500)) }
            let deliveries: [(address: String, name: String, payload: GroupChatSendPayload)]
            if let currentReply {
                deliveries = [("job:\(currentReply.jobId)", currentReply.agent.name, GroupChatSendPayload(
                    agentID: currentReply.agentId, workdir: currentReply.workdir, jobID: currentReply.jobId,
                    sessionID: replyProviderID == nil ? currentReply.sessionId : nil,
                    provider: replyProviderID, model: replyConfiguration.model.isEmpty ? nil : replyConfiguration.model,
                    thought: replyConfiguration.thought.isEmpty ? nil : replyConfiguration.thought,
                    content: content, imagePaths: images, files: files, replyTo: currentReply.referenceID,
                    replyToSessionID: replyProviderID == nil ? nil : currentReply.sessionId, quote: quote
                ))]
            } else {
                deliveries = recipients.map { recipient in
                    let config = recipient.configuration
                    return ("agent:\(recipient.id)", recipient.name, GroupChatSendPayload(
                        agentID: recipient.id, workdir: recipient.directory, jobID: nil, sessionID: nil,
                        provider: config.provider?.id, model: config.model, thought: config.thought,
                        content: content, imagePaths: images, files: files, replyTo: nil, replyToSessionID: nil, quote: nil
                    ))
                }
            }

            let pending = deliveries.compactMap { delivery -> (String, GroupChatSendIntent)? in
                if let existing = intents[delivery.address], existing.payload == delivery.payload {
                    return existing.accepted ? nil : (delivery.address, existing)
                }
                let intent = GroupChatSendIntent(payload: delivery.payload, id: UUID().uuidString.lowercased(),
                                        timestamp: Int64(Date().timeIntervalSince1970 * 1000))
                intents[delivery.address] = intent
                return (delivery.address, intent)
            }
            let alreadyAccepted = pending.count < deliveries.count
            let results = await withTaskGroup(of: (String, Result<Void, Error>).self) { group in
                for (address, intent) in pending {
                    group.addTask { [model] in
                        do {
                            try await intent.deliver(client: client, model: model, generation: generation)
                            return (address, .success(()))
                        } catch {
                            return (address, .failure(error))
                        }
                    }
                }
                var results: [String: Result<Void, Error>] = [:]
                for await (address, result) in group { results[address] = result }
                return results
            }
            guard generation == loadContext.generation else { return }

            var errors: [String] = []
            var historyErrors: [String] = []
            var acceptedAgentID: String?
            for delivery in deliveries {
                guard let result = results[delivery.address] else { continue }
                switch result {
                case .success:
                    acceptedAgentID = delivery.payload.agentID
                    intents[delivery.address]?.accepted = true
                case .failure(let error):
                    errors.append(delivery.name + "\n" + errorDetails(error))
                }
            }
            if let acceptedAgentID, !alreadyAccepted {
                do {
                    try model.recordSentMessage(content, attachments: pendingUploads, agentID: acceptedAgentID)
                } catch {
                    historyErrors.append(errorDetails(error))
                }
            }
            if errors.isEmpty {
                intents = [:]
                draft = ""
                resetTarget()
                pendingAttachments = []
                uploaded = [:]
                model.consumeImportedChatAttachments(submittedImports)
            }
            if acceptedAgentID != nil || errors.isEmpty {
                followLatest()
                await refresh(loadContext)
            }
            guard generation == loadContext.generation else { return }
            if !errors.isEmpty {
                model.present(APIError(summary: "发送失败", detail: (errors + historyErrors).joined(separator: "\n\n")))
            } else if !historyErrors.isEmpty {
                model.present(APIError(summary: "无法保存发送历史", detail: historyErrors.joined(separator: "\n\n")))
            }
        } catch {
            if generation == loadContext.generation { model.present(error) }
        }
    }

    private func errorDetails(_ error: Error) -> String {
        if let error = error as? APIError { return error.summary.localizedForApp + "\n" + error.detail }
        return String(describing: error)
    }

}

private struct GroupChatSendPayload: Equatable, Sendable {
    let agentID: String
    let workdir: String
    let jobID: String?
    let sessionID: String?
    let provider: String?
    let model: String?
    let thought: String?
    let content: String
    let imagePaths: [String]
    let files: [FileAttachment]
    let replyTo: String?
    let replyToSessionID: String?
    let quote: String?
}

private struct GroupChatSendIntent: Sendable {
    let payload: GroupChatSendPayload
    let id: String
    let timestamp: Int64
    var accepted = false

    @MainActor
    func deliver(client: APIClient, model: AppModel, generation: UInt64) async throws {
        guard generation == model.currentConnectionGeneration else { throw CancellationError() }
        let jobID: String
        if let existing = payload.jobID {
            jobID = existing
        } else if let provider = payload.provider {
            jobID = try await model.createJob(request: CreateJobRequest(
                modelId: payload.model ?? "", aiProviderType: provider, acpThoughtLevel: payload.thought,
                workdir: payload.workdir, agentId: payload.agentID, clientMessageId: id, groupChat: true
            ))
        } else {
            throw APIError(summary: "Agent 不可用", detail: payload.agentID)
        }
        guard generation == model.currentConnectionGeneration else { throw CancellationError() }
        let response = try await client.sendMessage(jobID: jobID, body: SendMessageRequest(
            messages: [.init(id: id, content: payload.content, timestamp: timestamp,
                             imageUrls: payload.imagePaths, fileAttachments: payload.files,
                             replyTo: payload.replyTo, replyToSessionId: payload.replyToSessionID, quote: payload.quote)],
            modelId: payload.model, aiProviderType: payload.provider, sessionId: payload.sessionID,
            clientMessageId: id, acpThoughtLevel: payload.thought, bypassCommand: true
        ))
        guard response.clientMessageId == id, response.messageState != "deleted" else {
            throw APIError(summary: "发送失败", detail: "POST /api/v1/job/\(jobID)/message\n\(String(reflecting: response))")
        }
    }
}

private struct GroupChatReplyContent<FooterActions: View>: View {
    let row: GroupChatMessage
    let width: CGFloat
    let onBrowse: () -> Void
    @ViewBuilder let footerActions: () -> FooterActions
    @State private var showsProcess = false
    @State private var openToolGroups: Set<String> = []
    @State private var openToolCalls: Set<String> = []

    private var messages: [ChatMessage] {
        var messages = (row.activity ?? []).map { activity in
            let id = "\(row.id):\(activity.kind):\(activity.id)"
            let timestamp = activity.startedAt ?? row.timestamp
            if activity.kind == "tool" {
                let status = ChatMessage.ToolStatus(serverValue: activity.toolCallStatus)
                var tool = ChatMessage(
                    id: id, kind: .tool, content: activity.content, detail: nil,
                    isFinished: status != .processing, isFailed: status == .error, timestamp: timestamp,
                    finishedAt: activity.finishedAt, toolCallID: activity.id,
                    toolName: activity.toolCallName == "undefined" ? nil : activity.toolCallName,
                    toolArguments: activity.toolCallArgs, toolStatus: status, placeholderReason: activity.placeholderReason
                )
                tool.toolStartedAt = activity.startedAt
                return tool
            }
            return ChatMessage(
                id: id, kind: .thought, content: activity.content, detail: nil, isFinished: activity.inProgress != true,
                isFailed: false, timestamp: timestamp, finishedAt: activity.finishedAt, thinkingStartedAt: activity.startedAt
            )
        }
        messages.append(answer)
        return messages
    }

    private var answer: ChatMessage {
        var message = ChatMessage(
            id: row.id + ":answer", kind: .assistant, content: row.content, detail: nil,
            isFinished: row.replying != true, isFailed: false,
            timestamp: row.timestamp, finishedAt: row.finishedAt, roundUsage: row.roundUsage
        )
        if row.state == "streaming" || row.finishedAt != nil {
            message.roundStartedAt = row.startedAt
            message.roundFinishedAt = row.finishedAt
        }
        return message
    }

    var body: some View {
        let answer = answer
        let messages = messages
        let isRunning = row.state == "streaming"
        let timeline = ChatTimelineRow.project(
            messages, openProcesses: showsProcess ? Set(messages.map(\.id)) : [],
            hasUnloadedEarlier: false, isRunning: isRunning, activeRoundStartedAt: row.startedAt ?? row.timestamp
        )
        VStack(alignment: .leading, spacing: 4) {
            ForEach(timeline.rows) { entry in
                switch entry {
                case .message(let message, let showThinking, let showReplyFooter):
                    if message.id != answer.id {
                        ChatBubble(
                            message: message, showThinking: showThinking,
                            showReplyFooter: showReplyFooter, contentWidth: width
                        )
                        .equatable()
                    }
                case .tools(let messages):
                    ToolActivityGroup(messages: messages, openGroups: $openToolGroups, openCalls: $openToolCalls)
                case .process(let process, let expanded):
                    ReplyProcessDisclosure(process: process, expanded: expanded) {
                        onBrowse()
                        showsProcess.toggle()
                    }
                case .provider:
                    EmptyView()
                }
            }
            if isRunning && !timeline.hasLiveProcess && (row.content.isEmpty || row.replying != true) {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text(timeline.phase?.title ?? ChatReplyProcess.Phase.waiting.title)
                }
                .font(.chat(.control))
                .foregroundStyle(SophiaTheme.secondaryText)
            }
            AssistantMessageCard(message: answer, showThinking: false, showsFooterWithoutBody: true) {
                footerActions()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
