import SwiftUI
import UIKit

struct ComposerDraft: Hashable, Sendable {
    let text: String
    let attachments: [PendingUpload]
}

struct OutboxRequestContext: Hashable, Sendable {
    let targetSessionID: String?
    let modelID: String?
    let aiProviderType: String?
    let thoughtLevelID: String?
    let bypassCommand: Bool
}

struct DraftAIProviderConfiguration {
    let id: String
    var modelID: String?
    var thoughtLevelID: String?
}

struct LocalOutboxItem: Identifiable, Hashable, Sendable {
    enum State: Hashable, Sendable {
        case queued
        case uploading
        case sending
        case awaitingEcho
        case failed(detail: String, requiresNewMessageID: Bool)
    }

    let id: String
    let draft: ComposerDraft
    let createdAt: Int64
    let isInitialDraft: Bool
    let requestContext: OutboxRequestContext
    var remoteImagePaths: [String]
    var remoteFileAttachments: [FileAttachment]
    var uploadedLocalAttachmentCount: Int
    var state: State

    var displayText: String {
        let trimmed = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            let hasFile = draft.attachments.contains { !$0.isImage } || !remoteFileAttachments.isEmpty
            return hasFile ? "[file]" : "[image]"
        }
        return trimmed.isEmpty ? "…" : trimmed
    }

    var attachments: [PendingUpload] {
        draft.attachments
    }

    var statusTitle: String {
        switch state {
        case .queued: "QUEUED"
        case .uploading: "UPLOADING"
        case .sending: "SENDING"
        case .awaitingEcho: "SYNCING"
        case .failed: "FAILED"
        }
    }

    var failureDetail: String? {
        if case let .failed(detail, _) = state { return detail }
        return nil
    }

    var isFailed: Bool {
        if case .failed = state { return true }
        return false
    }

    var isCancelable: Bool {
        if case .queued = state { return true }
        return false
    }

    var retryRequiresNewMessageID: Bool {
        if case let .failed(_, requiresNewMessageID) = state { return requiresNewMessageID }
        return false
    }

    var isVisibleInTimeline: Bool {
        if case .awaitingEcho = state { return true }
        return false
    }

    var summaryLine: String {
        let trimmed = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if !draft.attachments.isEmpty {
            let hasFile = draft.attachments.contains { !$0.isImage }
            return (hasFile ? "[file]" : "[image]").localizedForApp
        }
        if !remoteFileAttachments.isEmpty { return "[file]".localizedForApp }
        if !remoteImagePaths.isEmpty { return "[image]".localizedForApp }
        return "空消息".localizedForApp
    }
}

enum StreamConnectionState: Equatable {
    case offline
    case connecting
    case live
    case reconnecting
}

@MainActor
final class ChatServerClock {
    private var anchor: (serverTimeMs: Int64, uptime: TimeInterval)?

    func reset() {
        anchor = nil
    }

    func update(_ serverTimeMs: Int64?) {
        guard let serverTimeMs, serverTimeMs > 0 else { return }
        let uptime = ProcessInfo.processInfo.systemUptime
        if let anchor {
            let projected = anchor.serverTimeMs + Int64((uptime - anchor.uptime) * 1_000)
            guard serverTimeMs > projected else { return }
        }
        anchor = (serverTimeMs, uptime)
    }

    func now() -> Int64 {
        guard let anchor else {
            return Int64(Date().timeIntervalSince1970 * 1_000)
        }
        let elapsed = max(0, ProcessInfo.processInfo.systemUptime - anchor.uptime)
        return anchor.serverTimeMs + Int64(elapsed * 1_000)
    }
}

@MainActor
final class ChatViewModel: ObservableObject {
    private struct PrefetchedHistoryPage {
        let sessionID: String
        let sessionIndex: Int
        let messages: [ChatMessage]
        let page: MessagePageInfo
    }

    @Published var messages: [ChatMessage] = []
    @Published var outbox: [LocalOutboxItem] = []
    @Published var serverQueue = MessageQueueSnapshot(jobId: "", version: 0, paused: false, pauseReason: nil, willContinue: false, active: nil, items: [])
    @Published var deletingQueueIDs: Set<String> = []
    @Published var title = ""
    @Published private(set) var jobAgent: JobAgentIdentity?
    @Published private(set) var jobWorkdir: String?
    @Published private(set) var sessionWorkdir: String?
    @Published private(set) var authoritativeTitleVersion = 0
    @Published var status = "pending"
    @Published var loading = true
    @Published private(set) var hasMoreEarlierMessages = false
    @Published var sending = false
    @Published private var streamState: StreamConnectionState = .offline
    @Published var errorDetail: String?
    @Published var restoreDraft: ComposerDraft?
    @Published var restoreDraftVersion = 0
    @Published var scrollAnchor = 0
    @Published var terminalStateVersion = 0
    @Published private(set) var totalTokens = 0
    @Published private(set) var tokenUsageEstimated = true
    @Published private(set) var runStartedAt: Int64?
    @Published private(set) var runFinishedAt: Int64?
    @Published private(set) var accumulatedDurationMs: Int64 = 0

    private var client: APIClient?
    private var jobID = ""
    private(set) var sessionID: String?
    private var preferredSessionID: String?
    @Published private var modelID: String?
    @Published private var aiProviderType: String?
    @Published private var aiProviderDisplayName: String?
    @Published private var aiProviderIconUrl: String?
    @Published private var thoughtLevelID: String?
    @Published var draftAIProvider: DraftAIProviderConfiguration?
    private var lastEventID: UInt64 = 0
    private var lastGraphEventID: UInt64 = 0
    private var streamTask: Task<Void, Never>?
    private var canStream = false
    private var streamGeneration: UInt64 = 0
    private var pendingDeltas: [PendingDelta] = []
    private var deltaFlushTask: Task<Void, Never>?
    private var scrollAnchorThrottleTask: Task<Void, Never>?
    private var graphReconcileTask: Task<Void, Never>?
    private var graphMonitorTask: Task<Void, Never>?
    private var didSeedInitialDraft = false
    private var knownQueuedItems: [String: QueuedJobMessage] = [:]
    private var aiProviderDisplayInfoByReference: [String: AIProviderDisplayInfo] = [:]
    private var currentTurnIncludedInAccumulatedDuration = true
    private var interactiveAccumulatedDurationMs: Int64 = 0
    private var graphBaseDurationMs: Int64 = 0
    private var graphRunningStartedAts: [Int64] = []
    let serverClock = ChatServerClock()
    private var isTurnRunning = false
    private var isProcessingOutbox = false
    private var isGraph = false
    private var isGroupChat = false
    private var graphRunLive = false
    private var historySessionIDs: [String] = []
    private var unscopedInteractiveSessionIDs: Set<String> = []
    private var oldestLoadedSessionIndex = -1
    private var historyPageInfoBySession: [String: MessagePageInfo] = [:]
    private var prefetchedHistoryPage: PrefetchedHistoryPage?
    private var historyPrefetchTask: Task<Void, Never>?
    private var tokenUsageTask: Task<Void, Never>?
    private var historyGeneration: UInt64 = 0
    /// Session whose transcript `messages` currently shows. A newest page for
    /// this session is spliced into the list; a page for any other session
    /// replaces it.
    private var loadedMessagesSessionID: String?
    /// False while a history load is in flight. Placing the bubble for the
    /// running queue message needs to know whether the list has history above
    /// it, which is only true once the page has been applied — until then the
    /// caller re-applies the queue snapshot, so skipping is free.
    private var historyWindowEstablished = false

    private static let historyPageSize = 80

    var isRunning: Bool { isTurnRunning }
    var isReplyRunning: Bool { isTurnRunning && (graphRunLive || runFinishedAt == nil) }
    var activeRoundStartedAt: Int64? {
        !isGraph && isTurnRunning && runFinishedAt == nil ? runStartedAt : nil
    }
    var expectsExecution: Bool {
        if isTurnRunning { return true }
        return outbox.contains { item in
            switch item.state {
            case .queued, .uploading, .sending, .awaitingEcho:
                return true
            case .failed:
                return false
            }
        }
    }
    var hasQueuedMessages: Bool {
        outbox.contains { if case .queued = $0.state { return true } else { return false } }
    }
    var timelineOutboxItems: [LocalOutboxItem] {
        // 常态下 outbox 是空的，先短路掉全量 ID Set 的构造 —— 这两个属性都在 body 里读。
        guard !outbox.isEmpty else { return [] }
        let optimisticMessageIDs = Set(messages.map(\.id))
        return outbox.filter { $0.isVisibleInTimeline && !optimisticMessageIDs.contains($0.id) }
    }
    var composerOutboxItems: [LocalOutboxItem] {
        guard !outbox.isEmpty else { return [] }
        let optimisticMessageIDs = Set(messages.map(\.id))
        return outbox.filter { item in
            switch item.state {
            case .queued, .uploading, .sending:
                return !optimisticMessageIDs.contains(item.id)
            case .failed:
                return true
            case .awaitingEcho:
                return false
            }
        }
    }
    var aiProviderDisplayLabel: String {
        displayValue(aiProviderDisplayName) ?? displayValue(aiProviderType) ?? "未指定 AI 提供商".localizedForApp
    }
    var aiProviderDisplayIconUrl: String? { displayValue(aiProviderIconUrl) }
    var aiProviderRuntimeType: String? { displayValue(aiProviderType) }
    var canSwitchAIProvider: Bool { !loading && !isGraph && !isGroupChat && preferredSessionID == nil }
    var configurationSessionID: String? { displayValue(preferredSessionID) ?? displayValue(sessionID) }
    var modelIDForDisplay: String? { displayValue(modelID) }
    var aiProviderReferenceForDisplay: String? { displayValue(aiProviderType) }
    var aiProviderDisplayInfo: AIProviderDisplayInfo? {
        guard let reference = aiProviderReferenceForDisplay else { return nil }
        return aiProviderDisplayInfoByReference[reference]
    }
    var thoughtLevelIDForDisplay: String? { displayValue(thoughtLevelID) }
    var replyIdentity: ChatReplyIdentity {
        ChatReplyIdentity(
            aiProviderReference: aiProviderDisplayInfo?.aiProviderId ?? aiProviderReferenceForDisplay,
            aiProviderName: aiProviderDisplayLabel,
            iconUrl: aiProviderDisplayIconUrl,
            modelID: modelIDForDisplay,
            thoughtLevelID: thoughtLevelIDForDisplay
        )
    }
    var showsDuration: Bool {
        accumulatedDurationMs > 0 || !graphRunningStartedAts.isEmpty
            || (runStartedAt != nil && !currentTurnIncludedInAccumulatedDuration)
    }

    func durationLabel(at _: Date) -> String {
        let now = serverClock.now()
        let graphLiveDuration = graphRunningStartedAts.reduce(Int64(0)) { total, start in
            total + max(0, now - start)
        }
        let currentTurnDuration: Int64
        if let runStartedAt, !currentTurnIncludedInAccumulatedDuration {
            currentTurnDuration = max(0, (runFinishedAt ?? now) - runStartedAt)
        } else {
            currentTurnDuration = 0
        }
        return Self.formatDuration(accumulatedDurationMs + graphLiveDuration + currentTurnDuration)
    }

    func applyACPConfiguration(
        _ response: SetACPConfigResponse,
        target: ACPConfigTarget,
        selectedModelID: String?,
        selectedThoughtLevelID: String?
    ) {
        if let models = response.models {
            modelID = displayValue(models.currentModelId) ?? modelID
        } else if target == .model {
            modelID = displayValue(selectedModelID) ?? modelID
        }

        if let thoughtLevels = response.thoughtLevels {
            thoughtLevelID = displayValue(thoughtLevels.currentThoughtLevelId)
        } else if target == .model {
            thoughtLevelID = nil
        } else if target == .thoughtLevel {
            thoughtLevelID = displayValue(selectedThoughtLevelID) ?? thoughtLevelID
        }
    }

    func reconcileThoughtLevelID(_ refreshedThoughtLevelID: String) {
        thoughtLevelID = displayValue(refreshedThoughtLevelID)
    }

    func start(
        route: ChatRoute,
        client: APIClient,
        initialDetail: JobDetail? = nil,
        onJobUnavailable: ((APIError) -> Void)? = nil
    ) async {
        guard !Task.isCancelled else { return }
        canStream = true
        stopStreaming()
        let generation = streamGeneration
        historyGeneration &+= 1
        historyPrefetchTask?.cancel()
        historyPrefetchTask = nil
        tokenUsageTask?.cancel()
        tokenUsageTask = nil
        prefetchedHistoryPage = nil
        let changesJob = !jobID.isEmpty && jobID != route.summary.id
        if changesJob {
            messages = []
            loadedMessagesSessionID = nil
            draftAIProvider = nil
            outbox = []
            serverQueue = MessageQueueSnapshot(jobId: route.summary.id, version: 0, paused: false, pauseReason: nil, willContinue: false, active: nil, items: [])
            sessionID = nil
            aiProviderDisplayName = nil
            aiProviderIconUrl = nil
            aiProviderDisplayInfoByReference = [:]
            totalTokens = 0
            tokenUsageEstimated = true
            runStartedAt = nil
            runFinishedAt = nil
            accumulatedDurationMs = 0
            currentTurnIncludedInAccumulatedDuration = true
            interactiveAccumulatedDurationMs = 0
            graphBaseDurationMs = 0
            graphRunningStartedAts = []
            serverClock.reset()
            knownQueuedItems = [:]
            unscopedInteractiveSessionIDs = []
        }
        historySessionIDs = []
        oldestLoadedSessionIndex = -1
        historyPageInfoBySession = [:]
        hasMoreEarlierMessages = false
        historyWindowEstablished = false
        if changesJob || self.client?.baseURL != client.baseURL {
            jobAgent = nil
        }
        self.client = client
        jobID = route.summary.id
        isGraph = route.summary.mode == "graph"
        isGroupChat = false
        jobWorkdir = route.summary.workdir
        sessionWorkdir = nil
        title = route.summary.displayTitle
        status = route.summary.status
        preferredSessionID = route.targetSessionID
        modelID = route.modelID ?? route.summary.modelId
        aiProviderType = route.aiProviderType ?? route.summary.aiProviderId
        thoughtLevelID = route.thoughtLevelID
        loading = true
        errorDetail = nil
        let seededInitialDraftID = seedInitialDraftIfNeeded(route: route)

        do {
            let detail: JobDetail
            if let initialDetail, initialDetail.id == jobID {
                detail = initialDetail
            } else {
                do {
                    detail = try await client.job(id: jobID)
                } catch let error as APIError where error.httpStatusCode == 404 && onJobUnavailable != nil {
                    guard generation == streamGeneration, !Task.isCancelled else { return }
                    onJobUnavailable?(error)
                    return
                }
            }
            guard generation == streamGeneration, !Task.isCancelled else { return }
            isGroupChat = detail.groupChat
            jobAgent = detail.agent
            serverClock.update(detail.serverTime)
            if !isGraph {
                do {
                    applyServerQueue(try await client.messageQueue(jobID: jobID))
                } catch {
                    errorDetail = errorText(error)
                }
            }
            applyAuthoritativeTitle(detail.title)
            jobWorkdir = detail.workdir
            status = detail.status
            applyInteractiveAccumulatedDuration(detail.totalTurnDurationMs)
            runStartedAt = detail.status == "running" ? detail.startedAt : nil
            runFinishedAt = nil
            currentTurnIncludedInAccumulatedDuration = detail.status != "running"
            lastEventID = detail.lastEventSeq
            lastGraphEventID = 0
            var graphDefaultSessionID: String?
            if isGraph {
                let graphSnapshot = try await client.graphRunStatus(jobID: jobID)
                let graphStatus = graphSnapshot.run?.status
                graphRunLive = graphStatus.map(isLiveGraphStatus) ?? false
                applyGraphDuration(graphSnapshot)
                graphDefaultSessionID = latestGraphSessionID(in: graphSnapshot)
                if detail.status != "running", let graphStatus {
                    status = graphStatus
                }
            } else {
                graphRunLive = false
            }
            guard generation == streamGeneration, !Task.isCancelled else { return }
            isTurnRunning = graphRunLive
                || detail.status == "running"
                || (detail.status == "pending" && hasPriorConversation(detail))
                || serverQueue.willContinue
            finishMessages(from: detail)

            let interactiveSessions = detail.sessionIds ?? []
            if preferredSessionID == nil, route.opensLatestSession {
                preferredSessionID = interactiveSessions.last(where: { !$0.isEmpty })
            }
            let fallbackSession = interactiveSessions.last ?? detail.graphSessionIds?.last
            let requestedSession = preferredSessionID?.trimmingCharacters(in: .whitespacesAndNewlines)
            sessionID = (requestedSession?.isEmpty == false ? requestedSession : nil) ?? graphDefaultSessionID ?? fallbackSession
            if !isGraph {
                aiProviderType = detail.initialAIProviderId ?? aiProviderType
            }
            if interactiveSessions.isEmpty && requestedSession?.isEmpty != false {
                modelID = detail.firstModelId ?? modelID
                thoughtLevelID = detail.initialAcpThoughtLevel ?? thoughtLevelID
            }
            if let reference = displayValue(aiProviderType),
               let aiProviderInfo = await resolveAIProviderDisplayInfo(reference: reference) {
                aiProviderDisplayName = resolvedAIProviderName(aiProviderInfo)
                aiProviderIconUrl = displayValue(aiProviderInfo.iconUrl)
            }

            if requestedSession?.isEmpty == false, let sessionID {
                historySessionIDs = [sessionID]
                oldestLoadedSessionIndex = 0
                try await loadHistory(sessionID: sessionID)
            } else if !interactiveSessions.isEmpty {
                try await loadInteractiveHistory(sessionIDs: interactiveSessions)
            } else if let sessionID {
                historySessionIDs = [sessionID]
                oldestLoadedSessionIndex = 0
                try await loadHistory(sessionID: sessionID)
            } else {
                messages = []
                loadedMessagesSessionID = nil
                historyWindowEstablished = true
            }
            if !isGraph { applyServerQueue(serverQueue) }

            guard generation == streamGeneration, !Task.isCancelled else { return }
            loading = false
            if isTurnRunning || sessionID != nil || route.initialMessage != nil || !(route.initialAttachments ?? []).isEmpty || route.initialImagePaths != nil || route.initialFileAttachments != nil {
                startStreaming()
            }
            scheduleOutboxProcessing()
        } catch {
            guard generation == streamGeneration, !Task.isCancelled else { return }
            loading = false
            let detail = errorText(error)
            errorDetail = detail
            restoreInitialDraftIfNeeded(id: seededInitialDraftID, detail: detail)
        }
    }

    func startUITestPreview(route: ChatRoute, includesLongTimeline: Bool = false) {
        stopStreaming()
        jobID = route.summary.id
        isGraph = route.summary.mode == "graph"
        graphRunLive = isGraph && ["pending", "running", "stepStopping", "sessionStopping"].contains(route.summary.status)
        jobAgent = nil
        jobWorkdir = route.summary.workdir
        sessionWorkdir = nil
        title = route.summary.displayTitle
        status = route.summary.status
        sessionID = "session-preview"
        modelID = route.modelID ?? route.summary.modelId
        aiProviderType = route.aiProviderType ?? route.summary.aiProviderId
        thoughtLevelID = route.thoughtLevelID ?? route.summary.acpThoughtLevel
        aiProviderDisplayName = "TraeCode"
        aiProviderIconUrl = "✨"
        totalTokens = 12_480
        runStartedAt = Int64(Date().addingTimeInterval(-83).timeIntervalSince1970 * 1_000)
        runFinishedAt = isGraph || route.summary.status == "running" ? nil : Int64(Date().timeIntervalSince1970 * 1_000)
        accumulatedDurationMs = 0
        interactiveAccumulatedDurationMs = 0
        graphBaseDurationMs = 0
        currentTurnIncludedInAccumulatedDuration = false
        var previewMessages = [
            ChatMessage(
                id: "preview-user", kind: .user,
                content: "请检查 iOS 端的核心交互和状态展示。", detail: nil,
                isFinished: true, isFailed: false, timestamp: nil
            ),
            ChatMessage(
                id: "preview-assistant", kind: .assistant,
                content: "已完成第一轮检查。运行状态和操作反馈都已同步。", detail: nil,
                isFinished: true, isFailed: false, timestamp: nil
            )
        ]
        if let initialMessage = route.initialMessage, !initialMessage.isEmpty {
            previewMessages.insert(
                ChatMessage(
                    id: "preview-initial", kind: .user, content: initialMessage, detail: nil,
                    isFinished: true, isFailed: false, timestamp: nil
                ),
                at: 0
            )
        }
        if includesLongTimeline {
            previewMessages.append(contentsOf: (1...8).map { index in
                ChatMessage(
                    id: "preview-history-\(index)", kind: .assistant,
                    content: "第 \(index) 条历史回复，用于验证长对话滚动到顶部后的首条消息位置。", detail: nil,
                    isFinished: true, isFailed: false, timestamp: nil
                )
            })
        }
        messages = previewMessages
        loadedMessagesSessionID = sessionID
        historyWindowEstablished = true
        isTurnRunning = route.summary.status == "running"
        loading = false
        bumpScrollAnchor()
    }

    @discardableResult
    func enqueueDraft(
        text: String,
        attachments: [PendingUpload],
        remoteImagePaths: [String] = [],
        remoteFileAttachments: [FileAttachment] = [],
        isInitialDraft: Bool = false,
        clientMessageID: String? = nil
    ) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty || !remoteImagePaths.isEmpty || !remoteFileAttachments.isEmpty else { return nil }
        let item = LocalOutboxItem(
            id: clientMessageID ?? UUID().uuidString.lowercased(),
            draft: ComposerDraft(text: trimmed, attachments: attachments),
            createdAt: Int64(Date().timeIntervalSince1970 * 1_000),
            isInitialDraft: isInitialDraft,
            requestContext: currentRequestContext(bypassCommand: isInitialDraft),
            remoteImagePaths: remoteImagePaths,
            remoteFileAttachments: remoteFileAttachments,
            uploadedLocalAttachmentCount: 0,
            state: .queued
        )
        outbox.append(item)
        if isInitialDraft && attachments.isEmpty {
            upsertOptimisticUserMessage(for: item)
        }
        bumpScrollAnchor()
        scheduleOutboxProcessing()
        return item.id
    }

    func cancelOutboxItem(id: String) {
        outbox.removeAll { $0.id == id && $0.isCancelable }
        bumpScrollAnchor()
    }

    func deleteQueuedMessage(id: String) async {
        guard let client else { return }
        guard deletingQueueIDs.insert(id).inserted else { return }
        defer { deletingQueueIDs.remove(id) }
        do {
            applyServerQueue(try await client.deleteQueuedMessage(jobID: jobID, messageID: id))
        } catch {
            errorDetail = errorText(error)
        }
    }

    func showQueueError(_ item: QueuedJobMessage) {
        guard let detail = item.error, !detail.isEmpty else { return }
        errorDetail = detail
    }

    func continueQueue() async {
        guard let client else { return }
        do {
            applyServerQueue(try await client.continueMessageQueue(jobID: jobID))
            if serverQueue.willContinue {
                isTurnRunning = true
                startStreaming()
            }
        } catch {
            errorDetail = errorText(error)
        }
    }

    func retryOutboxItem(id: String) {
        guard let index = outbox.firstIndex(where: { $0.id == id }) else { return }
        let item = outbox[index]
        let startsNewExecution = item.retryRequiresNewMessageID
        if startsNewExecution {
            messages.removeAll { $0.id == item.id && $0.isOptimistic }
        }
        outbox[index] = LocalOutboxItem(
            id: startsNewExecution ? UUID().uuidString.lowercased() : item.id,
            draft: item.draft,
            createdAt: startsNewExecution ? Int64(Date().timeIntervalSince1970 * 1_000) : item.createdAt,
            isInitialDraft: item.isInitialDraft,
            requestContext: startsNewExecution
                ? currentRequestContext(bypassCommand: item.isInitialDraft)
                : item.requestContext,
            remoteImagePaths: item.remoteImagePaths,
            remoteFileAttachments: item.remoteFileAttachments,
            uploadedLocalAttachmentCount: item.uploadedLocalAttachmentCount,
            state: .queued
        )
        scheduleOutboxProcessing()
    }

    private func currentRequestContext(bypassCommand: Bool) -> OutboxRequestContext {
        if !bypassCommand, canSwitchAIProvider, let draftAIProvider {
            return OutboxRequestContext(
                targetSessionID: nil,
                modelID: displayValue(draftAIProvider.modelID),
                aiProviderType: draftAIProvider.id,
                thoughtLevelID: displayValue(draftAIProvider.thoughtLevelID),
                bypassCommand: false
            )
        }
        return OutboxRequestContext(
            targetSessionID: preferredSessionID ?? (isGraph || isGroupChat ? sessionID : nil),
            modelID: modelID,
            aiProviderType: aiProviderType,
            thoughtLevelID: thoughtLevelID,
            bypassCommand: bypassCommand
        )
    }

    func restoreOutboxItem(id: String) {
        guard let index = outbox.firstIndex(where: { $0.id == id }) else { return }
        let item = outbox.remove(at: index)
        messages.removeAll { $0.id == id && $0.isOptimistic }
        publishRestore(item.draft)
        bumpScrollAnchor()
    }

    func pauseStreaming() {
        canStream = false
        stopStreaming()
    }

    private func stopStreaming() {
        // 先把缓冲落地再停：否则最后一个 flush 周期内到达的文本会随 flush task 一起被丢掉。
        flushPendingDeltas()
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        // 刚才那次 flush 排的是一个节流中的滚动锚点，直接 cancel 等于把最后一段文本对应的
        // 跟随请求也丢掉。`bumpScrollAnchor()` 会取消节流并立刻 bump，正好把它落地。
        bumpScrollAnchor()
        streamGeneration &+= 1
        streamTask?.cancel()
        streamTask = nil
        graphReconcileTask?.cancel()
        graphReconcileTask = nil
        graphMonitorTask?.cancel()
        graphMonitorTask = nil
        streamState = .offline
    }

    func markStopped() {
        status = "stopped"
        let now = serverClock.now()
        runFinishedAt = now
        finishOpenMessages(outcome: "stopped", timestamp: now)
        isTurnRunning = false
        scheduleSnapshotRefresh()
    }

    private func seedInitialDraftIfNeeded(route: ChatRoute) -> String? {
        guard !didSeedInitialDraft else { return nil }
        let hasInitialContent = (route.initialMessage?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            || !(route.initialAttachments ?? []).isEmpty
            || !(route.initialImagePaths ?? []).isEmpty
            || !(route.initialFileAttachments ?? []).isEmpty
        guard hasInitialContent else { return nil }

        didSeedInitialDraft = true
        return enqueueDraft(
            text: route.initialMessage?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
            attachments: route.initialAttachments ?? [],
            remoteImagePaths: route.initialImagePaths ?? [],
            remoteFileAttachments: route.initialFileAttachments ?? [],
            isInitialDraft: true,
            clientMessageID: route.initialMessageID
        )
    }

    private func restoreInitialDraftIfNeeded(id: String?, detail: String) {
        guard let id, let index = outbox.firstIndex(where: { $0.id == id }) else { return }
        let item = outbox.remove(at: index)
        messages.removeAll { $0.id == id && $0.isOptimistic }
        publishRestore(item.draft)
        errorDetail = detail
        bumpScrollAnchor()
    }

    private func loadHistory(sessionID: String) async throws {
        guard let client else { return }
        // 同一 session 的重新读取只是把最新一页 splice 回列表，用户已经翻进来的更早几页
        // 还在。这种情况下必须保留翻页游标：把它退回最新一页，会让接下来的每一次向前
        // 翻页先把已经在列表里的页重新拉一遍、去重后什么都没加载，表现成「转了一下没反应」。
        // 上一次也走单 session 这条路径才算延续，否则 `oldestLoadedSessionIndex` 指的是
        // 另一个会话列表里的位置，沿用会错位。
        let continuesSameSession = loadedMessagesSessionID == sessionID && historySessionIDs == [sessionID]
        historyGeneration &+= 1
        historyPrefetchTask?.cancel()
        historyPrefetchTask = nil
        prefetchedHistoryPage = nil
        historySessionIDs = [sessionID]
        if !continuesSameSession {
            oldestLoadedSessionIndex = 0
            historyPageInfoBySession[sessionID] = nil
        }
        let response = try await client.sessionMessages(id: sessionID, limit: Self.historyPageSize)
        let aiProviderInfo = await resolveAIProviderDisplayInfo(for: response)
        applySessionMetadata(response, aiProviderInfo: aiProviderInfo)
        let historyMessages = convertHistoryMessages(response, aiProviderInfo: aiProviderInfo)
        // 上面有 await，缓冲里可能又攒了新 delta；紧贴写入点 flush，别让它们在替换之后才落地。
        flushPendingDeltas()
        applyNewestHistoryPage(historyMessages, sessionID: sessionID)
        if !continuesSameSession {
            historyPageInfoBySession[sessionID] = response.page ?? MessagePageInfo(hasMoreBefore: false, beforeCursor: nil)
        }
        updateHasMoreEarlierMessages()
        removeEchoedOutboxItems()
        bumpScrollAnchor()
        preloadEarlierMessages()
        refreshSessionTokenUsage(sessionID: sessionID, generation: historyGeneration)
    }

    private func loadInteractiveHistory(sessionIDs: [String]) async throws {
        guard let client else { return }
        let nonEmptySessionIDs = sessionIDs.filter { !$0.isEmpty }
        guard let currentSessionID = nonEmptySessionIDs.last else { return }
        let keepsPagingPosition = oldestLoadedSessionIndex >= 0
            && nonEmptySessionIDs.starts(with: historySessionIDs)
            && nonEmptySessionIDs.count <= historySessionIDs.count + 1
        historyGeneration &+= 1
        let generation = historyGeneration
        historyPrefetchTask?.cancel()
        historyPrefetchTask = nil
        prefetchedHistoryPage = nil
        historySessionIDs = nonEmptySessionIDs
        if !keepsPagingPosition {
            oldestLoadedSessionIndex = nonEmptySessionIDs.count - 1
            historyPageInfoBySession = [:]
        }
        let response = try await client.sessionMessages(id: currentSessionID, limit: Self.historyPageSize)
        let aiProviderInfo = await resolveAIProviderDisplayInfo(for: response)
        guard generation == historyGeneration, currentSessionID == sessionID, !Task.isCancelled else { return }
        let combined = convertHistoryMessages(response, aiProviderInfo: aiProviderInfo)
        applySessionMetadata(response, aiProviderInfo: aiProviderInfo)
        if historyPageInfoBySession[currentSessionID] == nil {
            historyPageInfoBySession[currentSessionID] = response.page ?? MessagePageInfo(hasMoreBefore: false, beforeCursor: nil)
        }
        flushPendingDeltas()
        applyNewestHistoryPage(combined, sessionID: currentSessionID)
        unscopedInteractiveSessionIDs.insert(currentSessionID)
        updateHasMoreEarlierMessages()
        removeEchoedOutboxItems()
        bumpScrollAnchor()
        preloadEarlierMessages()
        refreshSessionTokenUsage(sessionID: currentSessionID, generation: historyGeneration)
    }

    /// 还有更早历史吗：看最老那个已加载 session 的游标，以及它前面是否还有别的 session。
    /// 判断依据和 `fetchEarlierPage` 推进游标时用的完全一致——没有 `beforeCursor` 就取不到
    /// 下一页，这里不能报告成「还有更早」，否则顶部会挂着一个永远取不出东西的加载态。
    private func updateHasMoreEarlierMessages() {
        guard historySessionIDs.indices.contains(oldestLoadedSessionIndex) else {
            hasMoreEarlierMessages = false
            return
        }
        let pageInfo = historyPageInfoBySession[historySessionIDs[oldestLoadedSessionIndex]]
        let oldestSessionHasMore = pageInfo?.hasMoreBefore == true && pageInfo?.beforeCursor != nil
        hasMoreEarlierMessages = oldestSessionHasMore || oldestLoadedSessionIndex > 0
    }

    /// Applies a freshly-read newest history page to the visible timeline.
    ///
    /// Splice the newest page into the current conversation so earlier pages
    /// and live bubbles keep their positions when a provider switch adds a session.
    private func applyNewestHistoryPage(_ page: [ChatMessage], sessionID: String) {
        let previousSessionIsInConversation = !isGraph && preferredSessionID == nil
            && loadedMessagesSessionID.map { historySessionIDs.contains($0) } == true
        if loadedMessagesSessionID == sessionID || previousSessionIsInConversation {
            messages = Self.mergeLatestHistoryPage(existing: messages, page: page)
        } else if isGraph && graphRunLive {
            // A live Graph run advanced to another node's session. The page
            // becomes the list, but bubbles that are still streaming carry over.
            mergeGraphHistory(page)
        } else {
            messages = page
        }
        loadedMessagesSessionID = sessionID
        historyWindowEstablished = true
    }

    func loadEarlierMessages(minimumTurns: Int, fillingViewport: Bool) async throws -> Int {
        guard !Task.isCancelled, hasMoreEarlierMessages else { return 0 }
        let expectedGeneration = historyGeneration
        let oldestIndex = oldestLoadedSessionIndex
        guard historySessionIDs.indices.contains(oldestIndex) else { return 0 }
        let oldestSessionID = historySessionIDs[oldestIndex]
        let beforeCursor = historyPageInfoBySession[oldestSessionID]?.beforeCursor
        if let historyPrefetchTask { await historyPrefetchTask.value }
        guard !Task.isCancelled, historyGeneration == expectedGeneration else { return 0 }

        let pageLimit = fillingViewport ? 1 : 8
        var pages: [PrefetchedHistoryPage] = []
        var knownIDs = Set(messages.lazy.filter { !$0.isRoundHeadPinned }.map(\.id))
        var turns = 0
        var failed = false
        do {
            var next = prefetchedHistoryPage
            var index = oldestIndex
            var pageInfo = historyPageInfoBySession[oldestSessionID]
            while pages.count < pageLimit {
                if next == nil {
                    next = try await fetchEarlierPage(generation: expectedGeneration, from: index, after: pageInfo)
                }
                guard !Task.isCancelled, historyGeneration == expectedGeneration else { return 0 }
                guard let page = next else { break }
                pages.append(page)
                for message in page.messages where knownIDs.insert(message.id).inserted {
                    if message.kind == .user { turns += 1 }
                }
                if turns >= minimumTurns || (!page.page.hasMoreBefore && page.sessionIndex == 0) { break }
                index = page.sessionIndex
                pageInfo = page.page
                next = nil
            }
        } catch {
            guard !Task.isCancelled, historyGeneration == expectedGeneration else { return 0 }
            errorDetail = errorText(error)
            if pages.isEmpty { throw error }
            failed = true
        }

        // Commit the fetched prefix and its cursor together. A cancelled request
        // must leave the previous cursor available to the next reader.
        guard !Task.isCancelled, historyGeneration == expectedGeneration,
              oldestIndex == oldestLoadedSessionIndex,
              beforeCursor == historyPageInfoBySession[oldestSessionID]?.beforeCursor,
              let oldest = pages.last else { return 0 }
        prefetchedHistoryPage = nil
        for page in pages { historyPageInfoBySession[page.sessionID] = page.page }
        oldestLoadedSessionIndex = oldest.sessionIndex
        updateHasMoreEarlierMessages()

        let collected = pages.reversed().flatMap(\.messages)
        flushPendingDeltas()
        let pinnedIDs = Set(messages.filter(\.isRoundHeadPinned).map(\.id))
        var seenIDs = Set(messages.map(\.id)).subtracting(pinnedIDs)
        var uniqueEarlier: [ChatMessage] = []
        for message in collected where !seenIDs.contains(message.id) {
            seenIDs.insert(message.id)
            uniqueEarlier.append(message)
        }
        if !uniqueEarlier.isEmpty {
            let collectedIDs = Set(uniqueEarlier.map(\.id))
            messages = Self.prependEarlierPage(uniqueEarlier, into: messages, pageIDs: collectedIDs)
        }
        if !failed { preloadEarlierMessages() }
        return uniqueEarlier.count
    }

    /// Prepends an earlier page while keeping pinned round heads above it.
    ///
    /// A pinned round head stands in for a record that lives above the loaded
    /// window, so it can never be ordered relative to a page: the page carries
    /// the real record (then the stand-in is dropped), or the record is older
    /// still (then the stand-in stays at the very front).
    private static func prependEarlierPage(
        _ earlier: [ChatMessage], into existing: [ChatMessage], pageIDs: Set<String>
    ) -> [ChatMessage] {
        guard existing.contains(where: \.isRoundHeadPinned) else { return earlier + existing }
        var pinned: [ChatMessage] = []
        var body: [ChatMessage] = []
        for message in existing {
            if !message.isRoundHeadPinned {
                body.append(message)
            } else if !pageIDs.contains(message.id) {
                pinned.append(message)
            }
        }
        return pinned + earlier + body
    }

    private func fetchEarlierPage(
        generation: UInt64, from oldestIndex: Int, after pageInfo: MessagePageInfo?
    ) async throws -> PrefetchedHistoryPage? {
        guard let client else { return nil }
        let beforeCursor = pageInfo?.hasMoreBefore == true ? pageInfo?.beforeCursor : nil
        let index = beforeCursor != nil ? oldestIndex : oldestIndex - 1
        guard historySessionIDs.indices.contains(index) else { return nil }
        let currentSessionID = historySessionIDs[index]

        let response = try await client.sessionMessages(
            id: currentSessionID,
            beforeCursor: beforeCursor,
            limit: Self.historyPageSize
        )
        guard historyGeneration == generation, historySessionIDs.indices.contains(index),
              historySessionIDs[index] == currentSessionID else { return nil }
        let aiProviderInfo = await resolveAIProviderDisplayInfo(for: response)
        guard historyGeneration == generation else { return nil }
        // A session that was displayed live keeps its original IDs when it
        // becomes an earlier page after a provider switch.
        let isNewestInteractiveSession = !isGraph
            && (index == historySessionIDs.count - 1 || unscopedInteractiveSessionIDs.contains(currentSessionID))
        let earlier = convertHistoryMessages(
            response,
            idPrefix: isNewestInteractiveSession || isGraph ? nil : currentSessionID,
            aiProviderInfo: aiProviderInfo
        )
        let nextPage = if let page = response.page, page.hasMoreBefore,
                          let cursor = page.beforeCursor, !cursor.isEmpty, cursor != beforeCursor {
            page
        } else {
            MessagePageInfo(hasMoreBefore: false, beforeCursor: nil)
        }
        return PrefetchedHistoryPage(
            sessionID: currentSessionID, sessionIndex: index, messages: earlier, page: nextPage
        )
    }

    private func ensureEarlierPagePrefetched() async {
        guard prefetchedHistoryPage == nil, hasMoreEarlierMessages else { return }
        let index = oldestLoadedSessionIndex
        guard historySessionIDs.indices.contains(index) else { return }
        let generation = historyGeneration
        let pageInfo = historyPageInfoBySession[historySessionIDs[index]]
        do {
            let page = try await fetchEarlierPage(generation: generation, from: index, after: pageInfo)
            if historyGeneration == generation {
                prefetchedHistoryPage = page
            }
        } catch {
            if historyGeneration == generation { errorDetail = errorText(error) }
        }
    }

    private func preloadEarlierMessages() {
        guard hasMoreEarlierMessages, prefetchedHistoryPage == nil, historyPrefetchTask == nil else { return }
        historyPrefetchTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.ensureEarlierPagePrefetched()
            guard !Task.isCancelled else { return }
            self.historyPrefetchTask = nil
        }
    }

    private func refreshSessionTokenUsage(sessionID: String, generation: UInt64) {
        guard let client else { return }
        tokenUsageTask?.cancel()
        tokenUsageTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                try await Task.sleep(for: .milliseconds(300))
                let response = try await client.sessionTokenUsage(id: sessionID)
                guard self.historyGeneration == generation, self.sessionID == sessionID else { return }
                self.totalTokens = response.tokenUsage.totalTokens
                self.tokenUsageEstimated = response.tokenUsage.estimated
                self.tokenUsageTask = nil
            } catch {
                if Task.isCancelled { return }
                guard self.historyGeneration == generation else { return }
                self.errorDetail = self.errorText(error)
                self.tokenUsageTask = nil
            }
        }
    }

    // Match the Web client's history projection: assistant tool-call metadata
    // creates the card, then the later role=tool row fills its result/status.
    // Keeping this pairing structured is important because a single free-form
    // detail string cannot distinguish a tool name from streamed arguments.
    private func convertHistoryMessages(
        _ response: SessionMessagesResponse,
        idPrefix: String? = nil,
        aiProviderInfo: AIProviderDisplayInfo?
    ) -> [ChatMessage] {
        func scopedID(_ id: String) -> String {
            idPrefix.map { "\($0):\(id)" } ?? id
        }

        // Keep one canonical base projection per history row, then expand the
        // assistant/tool relationship into the richer timeline below.
        let history = response.messages
        let isLatestSession = idPrefix == nil
        let currentSessionID = idPrefix ?? ""
        let baseMessages = history.map {
            ChatMessage(history: $0, idPrefix: isLatestSession ? nil : currentSessionID)
        }
        var converted: [ChatMessage] = []
        var toolIndexByCallID: [String: Int] = [:]

        for (offset, item) in history.enumerated() {
            if item.role == "assistant" {
                var assistant = baseMessages[offset]
                assistant.detail = nil
                if item.isThinking == true || !item.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !(item.reasoningContent ?? "").isEmpty || !(item.imageUrls ?? []).isEmpty || item.roundUsage != nil {
                    converted.append(assistant)
                }

                for call in item.toolCalls ?? [] {
                    let callID = scopedID(call.id)
                    let toolName = call.name == "undefined" ? "" : call.name
                    toolIndexByCallID[callID] = converted.count
                    converted.append(ChatMessage(
                        id: callID,
                        kind: .tool,
                        content: "",
                        detail: nil,
                        isFinished: false,
                        isFailed: false,
                        timestamp: item.finishedAt ?? item.thoughtFinishedAt ?? item.startedAt,
                        toolCallID: call.id,
                        toolName: toolName,
                        toolArguments: call.arguments,
                        toolStatus: .processing,
                        sourceSessionID: idPrefix
                    ))
                }
                continue
            }

            if item.role == "tool" {
                let rawCallID = item.toolCallId ?? item.id
                let callID = scopedID(rawCallID)
                let finalStatus: ChatMessage.ToolStatus = item.placeholder == true
                    ? .placeholder
                    : (item.failed == true ? .error : .success)
                if let index = toolIndexByCallID[callID] {
                    converted[index].content = item.content
                    converted[index].isFinished = true
                    converted[index].isFailed = item.failed == true
                    converted[index].toolStatus = finalStatus
                    converted[index].placeholderReason = item.placeholderReason
                    converted[index].finishedAt = item.finishedAt
                    converted[index].toolStartedAt = item.startedAt
                    converted[index].imagePaths = item.imageUrls ?? []
                    if let startedAt = item.startedAt { converted[index].timestamp = startedAt }
                } else {
                    var orphan = baseMessages[offset]
                    orphan.toolCallID = rawCallID
                    orphan.toolStatus = finalStatus
                    converted.append(orphan)
                    toolIndexByCallID[callID] = converted.count - 1
                }
                continue
            }

            converted.append(baseMessages[offset])
        }

        // A call without a persisted result was interrupted. Do not paint it
        // as successful after reload.
        for index in converted.indices where converted[index].kind == .tool && !converted[index].isFinished {
            converted[index].isFinished = true
            converted[index].toolStatus = .placeholder
            converted[index].placeholderReason = "unknown"
        }
        let identity = ChatReplyIdentity(
            aiProviderReference: aiProviderInfo?.aiProviderId ?? displayValue(response.type),
            aiProviderName: resolvedAIProviderName(aiProviderInfo) ?? displayValue(response.type),
            iconUrl: displayValue(aiProviderInfo?.iconUrl),
            modelID: displayValue(response.modelId),
            thoughtLevelID: displayValue(response.acpThoughtLevel)
        )
        for index in converted.indices where converted[index].kind != .user && converted[index].kind != .system {
            converted[index].replyIdentity = identity
        }
        return converted
    }

    private func startStreaming() {
        guard canStream, streamTask == nil, let client else { return }
        let jobID = self.jobID
        streamGeneration &+= 1
        let generation = streamGeneration
        if isGraph && graphRunLive {
            startGraphMonitor()
        } else {
            graphMonitorTask?.cancel()
            graphMonitorTask = nil
        }
        streamState = .connecting
        streamTask = Task { @MainActor [weak self] in
            var attempts = 0
            while !Task.isCancelled {
                guard let self else { return }
                let resumeID = self.lastEventID
                do {
                    if self.isGraph && self.graphRunLive {
                        try await client.streamGraphEvents(
                            jobID: jobID,
                            lastEventID: self.lastGraphEventID,
                            onOpen: {
                                guard self.streamGeneration == generation, !Task.isCancelled else { return }
                                self.streamState = .live
                                self.errorDetail = nil
                            },
                            onEvent: { event, id in
                                guard self.streamGeneration == generation, !Task.isCancelled else { return }
                                self.applyGraph(event, id: id)
                            }
                        )
                    } else {
                        try await client.streamEvents(
                            jobID: jobID,
                            lastEventID: resumeID,
                            onOpen: {
                                guard self.streamGeneration == generation, !Task.isCancelled else { return }
                                self.streamState = .live
                                self.errorDetail = nil
                                self.scheduleOutboxProcessing()
                            },
                            onEvent: { event, id in
                                guard self.streamGeneration == generation, !Task.isCancelled else { return }
                                self.apply(event, id: id)
                            }
                        )
                    }
                    guard self.streamGeneration == generation, !Task.isCancelled else { return }
                    attempts = 0
                    self.streamState = .reconnecting
                    try await Task.sleep(for: .seconds(1))
                } catch is CancellationError {
                    return
                } catch {
                    guard self.streamGeneration == generation, !Task.isCancelled else { return }
                    attempts += 1
                    self.streamState = .reconnecting
                    self.errorDetail = self.errorText(error)
                    do {
                        try await Task.sleep(for: .seconds(min(8, attempts * 2)))
                        self.lastGraphEventID = 0
                        try await self.refreshSnapshotAndHistory()
                    } catch is CancellationError {
                        return
                    } catch {
                        guard self.streamGeneration == generation, !Task.isCancelled else { return }
                        self.errorDetail = self.errorText(error)
                    }
                }
            }
        }
    }

    private func waitForStreamReady() async throws {
        for _ in 0..<150 {
            try Task.checkCancellation()
            if streamState == .live { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw APIError(
            summary: "实时连接超时",
            detail: "GET /api/v1/job/\(jobID)/events 在 15 秒内未建立连接，消息尚未发送。"
        )
    }

    private func scheduleOutboxProcessing() {
        guard !isProcessingOutbox else { return }
        Task { @MainActor [weak self] in
            await self?.processOutboxIfPossible()
        }
    }

    private func processOutboxIfPossible() async {
        guard !isProcessingOutbox else { return }
        guard canStream, !loading, !sending else { return }
        // Graph messages retain their existing client-side serialization. The
        // durable server queue only applies to ordinary interactive Jobs.
        if isGraph && isTurnRunning { return }
        guard let index = outbox.firstIndex(where: {
            if case .queued = $0.state { return true }
            return false
        }) else { return }

        isProcessingOutbox = true
        defer {
            isProcessingOutbox = false
            if outbox.contains(where: { if case .queued = $0.state { return true }; return false }) {
                scheduleOutboxProcessing()
            }
        }
        await dispatchOutboxItem(at: index)
    }

    private func dispatchOutboxItem(at index: Int) async {
        guard outbox.indices.contains(index), let client else { return }
        let itemID = outbox[index].id
        sending = true
        defer { sending = false }

        do {
            outbox[index].state = .sending
            if outbox[index].attachments.isEmpty
                || outbox[index].uploadedLocalAttachmentCount >= outbox[index].attachments.count {
                upsertOptimisticUserMessage(for: outbox[index])
            }
            startStreaming()
            try await waitForStreamReady()

            while let refreshed = outbox.firstIndex(where: { $0.id == itemID }),
                  outbox[refreshed].uploadedLocalAttachmentCount < outbox[refreshed].attachments.count {
                outbox[refreshed].state = .uploading
                let attachment = outbox[refreshed].attachments[outbox[refreshed].uploadedLocalAttachmentCount]
                let uploaded = try await client.uploadFile(
                    data: attachment.data,
                    filename: attachment.filename,
                    mimeType: attachment.mimeType
                )
                guard let refreshed = outbox.firstIndex(where: { $0.id == itemID }) else { return }
                if attachment.isImage {
                    outbox[refreshed].remoteImagePaths.append(uploaded.path)
                } else {
                    outbox[refreshed].remoteFileAttachments.append(uploaded)
                }
                outbox[refreshed].uploadedLocalAttachmentCount += 1
            }

            guard let refreshed = outbox.firstIndex(where: { $0.id == itemID }) else { return }
            upsertOptimisticUserMessage(for: outbox[refreshed])
            let item = outbox[refreshed]
            outbox[refreshed].state = .sending
            let content = item.displayText
            let response = try await client.sendMessage(
                jobID: jobID,
                body: SendMessageRequest(
                    messages: [.init(
                        id: item.id,
                        content: content,
                        timestamp: item.createdAt,
                        imageUrls: item.remoteImagePaths.isEmpty ? nil : item.remoteImagePaths,
                        fileAttachments: item.remoteFileAttachments.isEmpty ? nil : item.remoteFileAttachments
                    )],
                    modelId: item.requestContext.modelID,
                    aiProviderType: item.requestContext.aiProviderType,
                    sessionId: item.requestContext.targetSessionID,
                    clientMessageId: item.id,
                    acpThoughtLevel: item.requestContext.thoughtLevelID,
                    bypassCommand: item.requestContext.bypassCommand
                )
            )
            await reconcileSendResponse(response, itemID: itemID)
        } catch {
            let detail = errorText(error)
            if let failedIndex = outbox.firstIndex(where: { $0.id == itemID }),
               case .failed = outbox[failedIndex].state {
                errorDetail = outbox[failedIndex].failureDetail ?? detail
            } else if let failedIndex = outbox.firstIndex(where: { $0.id == itemID }) {
                outbox[failedIndex].state = .failed(detail: detail, requiresNewMessageID: false)
                publishRestore(outbox[failedIndex].draft)
                errorDetail = detail
            }
            // The POST result may be unknown while JOB_STARTED already arrived
            // over SSE. Do not reopen the queue/composer as idle in that case.
            isTurnRunning = status == "running"
            bumpScrollAnchor()
        }
    }

    private func reconcileSendResponse(_ response: SendMessageResponse, itemID: String) async {
        if response.status == "command_dispatched" || response.status == "command_duplicate" {
            if let event = response.event {
                applyCommandEvent(event, fallbackClientMessageID: itemID)
            }
            outbox.removeAll { $0.id == itemID }
            bumpScrollAnchor()
            return
        }
        if response.status == "queued" {
            if let current = outbox.first(where: { $0.id == itemID }), case .awaitingEcho = current.state {
                return
            }
            if let queue = response.queue { applyServerQueue(queue) }
            messages.removeAll { $0.id == itemID && $0.isOptimistic }
            outbox.removeAll { $0.id == itemID }
            isTurnRunning = serverQueue.willContinue
            bumpScrollAnchor()
            return
        }
        if response.status == "deleted" {
            if let queue = response.queue { applyServerQueue(queue) }
            messages.removeAll { $0.id == itemID && $0.isOptimistic }
            outbox.removeAll { $0.id == itemID }
            bumpScrollAnchor()
            return
        }
        guard response.status == "started" || response.isDuplicate else {
            markOutboxFailed(
                itemID: itemID,
                detail: "POST /api/v1/job/\(jobID)/message 返回未知状态：\(response.status)"
            )
            return
        }
        if let responseID = response.clientMessageId, responseID != itemID {
            markOutboxFailed(
                itemID: itemID,
                detail: "服务端返回 clientMessageId=\(responseID)，但当前消息是 \(itemID)。"
            )
            return
        }
        guard response.isDuplicate else {
            setAwaitingEcho(itemID: itemID)
            return
        }
        if response.messageState == "queued" || response.messageState == "blocked" || response.messageState == "deleted" {
            if let current = outbox.first(where: { $0.id == itemID }), case .awaitingEcho = current.state {
                return
            }
            if let queue = response.queue { applyServerQueue(queue) }
            messages.removeAll { $0.id == itemID && $0.isOptimistic }
            outbox.removeAll { $0.id == itemID }
            isTurnRunning = serverQueue.willContinue
            bumpScrollAnchor()
            return
        }

        switch response.messageState {
        case "processing":
            setAwaitingEcho(itemID: itemID)
            do {
                try await refreshSnapshotAndHistory()
                if let index = outbox.firstIndex(where: { $0.id == itemID }) {
                    outbox[index].state = .awaitingEcho
                }
                if outbox.contains(where: { $0.id == itemID }) {
                    isTurnRunning = true
                    status = "running"
                } else {
                    // The history already contains the stable clientMessageId.
                    // Treat the durable history as newer than a stale processing
                    // receipt and keep the authoritative snapshot status.
                    isTurnRunning = status == "running" || status == "pending"
                }
            } catch {
                // The durable receipt already proved the original request is in
                // progress. Keep following its SSE stream; a transient snapshot
                // failure must not turn it into a locally retryable send.
                errorDetail = errorText(error)
                isTurnRunning = true
                status = "running"
            }
        case "completed":
            do {
                try await refreshSnapshotAndHistory()
            } catch {
                errorDetail = errorText(error)
            }
            outbox.removeAll { $0.id == itemID }
            isTurnRunning = serverQueue.willContinue
            if isGraph { stopStreaming() }
            scheduleOutboxProcessing()
            bumpScrollAnchor()
        case "queued", "blocked":
            if let queue = response.queue { applyServerQueue(queue) }
            messages.removeAll { $0.id == itemID && $0.isOptimistic }
            outbox.removeAll { $0.id == itemID }
            isTurnRunning = serverQueue.willContinue
            bumpScrollAnchor()
        case "failed", "stopped", "interrupted":
            let failedItem = outbox.first(where: { $0.id == itemID })
            do {
                try await refreshSnapshotAndHistory()
            } catch {
                errorDetail = errorText(error)
            }
            let state = response.messageState ?? "unknown"
            let detail = "服务端确认消息 \(itemID) 已被处理，但最终状态为 \(state)。草稿和附件已恢复，可使用新的消息 ID 重试。"
            markOutboxFailed(itemID: itemID, detail: detail, requiresNewMessageID: true, fallback: failedItem)
            isTurnRunning = serverQueue.willContinue
            if isGraph { stopStreaming() }
        case let state?:
            markOutboxFailed(
                itemID: itemID,
                detail: "POST /api/v1/job/\(jobID)/message 返回未知 messageState：\(state)"
            )
        case nil:
            markOutboxFailed(
                itemID: itemID,
                detail: "POST /api/v1/job/\(jobID)/message 返回 duplicate，但缺少 messageState。"
            )
        }
    }

    private func setAwaitingEcho(itemID: String) {
        guard let index = outbox.firstIndex(where: { $0.id == itemID }) else { return }
        outbox[index].state = .awaitingEcho
        upsertOptimisticUserMessage(for: outbox[index])
        isTurnRunning = true
        status = "running"
        bumpScrollAnchor()
    }

    private func upsertOptimisticUserMessage(for item: LocalOutboxItem) {
        flushPendingDeltas()
        if let index = messages.lastIndex(where: { $0.id == item.id }) {
            messages[index].content = item.draft.text
            messages[index].imagePaths = item.remoteImagePaths
            messages[index].fileAttachments = item.remoteFileAttachments
            messages[index].isFailed = false
            return
        }
        messages.append(ChatMessage(
            id: item.id,
            kind: .user,
            content: item.draft.text,
            detail: nil,
            isFinished: true,
            isFailed: false,
            timestamp: item.createdAt,
            imagePaths: item.remoteImagePaths,
            fileAttachments: item.remoteFileAttachments,
            isOptimistic: true
        ))
    }

    private func markOutboxFailed(
        itemID: String,
        detail: String,
        requiresNewMessageID: Bool = false,
        fallback: LocalOutboxItem? = nil
    ) {
        if let index = outbox.firstIndex(where: { $0.id == itemID }) {
            outbox[index].state = .failed(detail: detail, requiresNewMessageID: requiresNewMessageID)
            publishRestore(outbox[index].draft)
            if let messageIndex = messages.lastIndex(where: { $0.id == itemID }) {
                messages[messageIndex].isFailed = true
            }
        } else if let fallback {
            // A history refresh may already have replaced the optimistic item
            // with its persisted user message. Restore the draft without adding
            // a second copy of that same message to the timeline.
            publishRestore(fallback.draft)
        } else {
            errorDetail = detail
            bumpScrollAnchor()
            return
        }
        removeEchoedOutboxItems()
        errorDetail = detail
        bumpScrollAnchor()
    }

    private func refreshSnapshotAndHistory() async throws {
        guard let client else { return }
        let generation = streamGeneration
        let snapshot = try await client.job(id: jobID)
        guard generation == streamGeneration, !Task.isCancelled else { return }
        isGroupChat = snapshot.groupChat
        serverClock.update(snapshot.serverTime)
        if !isGraph {
            do { applyServerQueue(try await client.messageQueue(jobID: jobID)) }
            catch { errorDetail = errorText(error) }
        }
        applyAuthoritativeTitle(snapshot.title)
        jobAgent = snapshot.agent
        jobWorkdir = snapshot.workdir
        status = snapshot.status
        applyInteractiveAccumulatedDuration(snapshot.totalTurnDurationMs)
        runStartedAt = snapshot.status == "running" ? snapshot.startedAt : nil
        runFinishedAt = nil
        currentTurnIncludedInAccumulatedDuration = snapshot.status != "running"
        lastEventID = snapshot.lastEventSeq
        if isGraph {
            let graphSnapshot = try await client.graphRunStatus(jobID: jobID)
            let graphStatus = graphSnapshot.run?.status
            graphRunLive = graphStatus.map(isLiveGraphStatus) ?? false
            applyGraphDuration(graphSnapshot)
            if snapshot.status != "running", let graphStatus {
                status = graphStatus
            }
        }
        guard generation == streamGeneration, !Task.isCancelled else { return }
        finishMessages(from: snapshot)
        let interactiveSessions = snapshot.sessionIds ?? []
        let fallbackSession = interactiveSessions.last ?? snapshot.graphSessionIds?.last
        sessionID = preferredSessionID ?? fallbackSession
        if interactiveSessions.isEmpty && preferredSessionID == nil {
            aiProviderType = snapshot.initialAIProviderId ?? aiProviderType
            modelID = snapshot.firstModelId ?? modelID
            thoughtLevelID = snapshot.initialAcpThoughtLevel ?? thoughtLevelID
        }
        if preferredSessionID != nil, let sessionID {
            try await loadHistory(sessionID: sessionID)
        } else if !interactiveSessions.isEmpty {
            try await loadInteractiveHistory(sessionIDs: interactiveSessions)
        } else if let sessionID {
            try await loadHistory(sessionID: sessionID)
        }
        if !isGraph { applyServerQueue(serverQueue) }
        isTurnRunning = graphRunLive
            || snapshot.status == "running"
            || (snapshot.status == "pending" && hasPriorConversation(snapshot))
            || serverQueue.willContinue
    }

    private func applyGraph(_ event: GraphStreamEvent, id: UInt64?) {
        if let id { lastGraphEventID = id }
        serverClock.update(event.createdAt)

        let payload = event.payload ?? [:]
        let eventSessionID = payload["sessionId"]
        let belongsToVisibleSession = eventSessionID == nil || sessionID == nil || eventSessionID == sessionID

        // 收敛点：除纯 delta 之外的任何事件都可能读 `messages`，统一在分发前把缓冲落地，
        // 免得每个分支各自记得 flush。
        if !Self.deltaEventTypes.contains(event.type) { flushPendingDeltas() }

        switch event.type {
        case "aiProviderMessageStart":
            guard belongsToVisibleSession, let messageID = payload["messageId"], !messageID.isEmpty else { return }
            upsert(
                id: messageID, kind: .assistant, content: "", detail: nil,
                finished: false, failed: false, timestamp: event.createdAt
            )
        case "aiProviderMessageDelta":
            guard belongsToVisibleSession, let messageID = payload["messageId"], !messageID.isEmpty else { return }
            append(
                id: messageID, kind: .assistant,
                text: payload["delta"] ?? event.message ?? "", timestamp: event.createdAt
            )
        case "aiProviderMessageEnd":
            guard belongsToVisibleSession else { return }
            finish(id: payload["messageId"], timestamp: event.createdAt)
        case "aiProviderThoughtStart":
            guard belongsToVisibleSession, let messageID = payload["messageId"], !messageID.isEmpty else { return }
            upsert(
                id: messageID, kind: .thought, content: "", detail: nil,
                finished: false, failed: false, timestamp: event.createdAt
            )
        case "aiProviderThoughtDelta":
            guard belongsToVisibleSession, let messageID = payload["messageId"], !messageID.isEmpty else { return }
            append(
                id: messageID, kind: .thought,
                text: payload["delta"] ?? event.message ?? "", timestamp: event.createdAt
            )
        case "aiProviderThoughtEnd":
            guard belongsToVisibleSession else { return }
            finish(id: payload["messageId"], timestamp: event.createdAt)
        case "aiProviderToolStart":
            guard belongsToVisibleSession, let toolID = payload["toolCallId"], !toolID.isEmpty else { return }
            upsert(
                id: toolID, kind: .tool, content: "", detail: nil,
                finished: false, failed: false, timestamp: event.createdAt
            )
            configureTool(id: toolID, name: payload["toolName"], status: payload["status"], startedAt: event.createdAt)
        case "aiProviderToolArgs":
            guard belongsToVisibleSession, let toolID = payload["toolCallId"], !toolID.isEmpty else { return }
            appendToolArguments(id: toolID, text: payload["delta"] ?? "", replace: payload["replace"] == "true")
        case "aiProviderToolResult":
            guard belongsToVisibleSession, let toolID = payload["toolCallId"], !toolID.isEmpty else { return }
            if payload["stitched"] == "true", let index = messages.lastIndex(where: { $0.id == toolID }) {
                messages[index].content = payload["delta"] ?? event.message ?? messages[index].content
                messages[index].isFinished = true
                messages[index].isFailed = payload["status"] == "Error"
                messages[index].toolStatus = ChatMessage.ToolStatus(serverValue: payload["status"])
                messages[index].finishedAt = event.createdAt
                bumpScrollAnchor()
            } else {
                append(
                    id: toolID, kind: .tool,
                    text: payload["delta"] ?? event.message ?? "", timestamp: event.createdAt
                )
                // 紧接着要按 id 读回这条消息，所以这里必须让上面的追加立即落地。
                flushPendingDeltas()
                if let index = messages.lastIndex(where: { $0.id == toolID }) {
                    messages[index].isFailed = payload["status"] == "Error"
                    messages[index].toolStatus = ChatMessage.ToolStatus(serverValue: payload["status"])
                }
            }
        case "aiProviderToolEnd":
            guard belongsToVisibleSession else { return }
            if let toolID = payload["toolCallId"], let index = messages.lastIndex(where: { $0.id == toolID }) {
                messages[index].isFailed = payload["status"] == "Error"
                messages[index].toolStatus = ChatMessage.ToolStatus(serverValue: payload["status"])
                if let reason = payload["placeholderReason"], !reason.isEmpty {
                    messages[index].placeholderReason = reason
                    messages[index].toolStatus = .placeholder
                }
            }
            finish(id: payload["toolCallId"], timestamp: event.createdAt)
        case "error":
            let detail = event.error?.fullDetail
            errorDetail = detail?.isEmpty == false ? detail : (event.message ?? "Graph run stream reported an error")
            scheduleGraphReconcile(immediate: true)
        case "instanceStarted", "instanceCompleted", "instanceFailed", "instanceSkipped",
             "edgeResolved", "loopIteration", "progressUpdated":
            scheduleGraphReconcile(immediate: event.type == "progressUpdated" || event.message == "session opened")
        default:
            break
        }
    }

    private func scheduleGraphReconcile(immediate: Bool) {
        guard graphReconcileTask == nil, client != nil else { return }
        graphReconcileTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.graphReconcileTask = nil }
            if !immediate {
                do {
                    try await Task.sleep(for: .milliseconds(400))
                } catch {
                    return
                }
            }
            let wasLive = self.graphRunLive
            do {
                try await self.refreshGraphRunState()
            } catch {
                self.errorDetail = self.errorText(error)
                return
            }
            guard wasLive, !self.graphRunLive else { return }
            if let sessionID = self.sessionID {
                do {
                    try await self.loadHistory(sessionID: sessionID)
                } catch {
                    self.errorDetail = self.errorText(error)
                }
            }
            self.finishOpenMessages(outcome: self.status, timestamp: Int64(Date().timeIntervalSince1970 * 1_000))
            self.streamTask?.cancel()
            self.streamTask = nil
            self.graphMonitorTask?.cancel()
            self.graphMonitorTask = nil
            self.streamState = .offline
            self.startStreaming()
        }
    }

    private func refreshGraphRunState() async throws {
        guard let client else { return }
        let snapshot = try await client.graphRunStatus(jobID: jobID)
        guard let run = snapshot.run else { return }
        applyGraphDuration(snapshot)
        status = run.status
        graphRunLive = isLiveGraphStatus(run.status)
        isTurnRunning = graphRunLive
        if preferredSessionID == nil, let latestSession = latestGraphSessionID(in: snapshot), latestSession != sessionID {
            sessionID = latestSession
            try await loadHistory(sessionID: latestSession)
        }
        if let error = run.lastError?.fullDetail, !error.isEmpty {
            errorDetail = error
        } else if let error = snapshot.progress?.lastError, !error.isEmpty {
            errorDetail = error
        } else {
            errorDetail = nil
        }
    }

    private func startGraphMonitor() {
        guard graphMonitorTask == nil, client != nil else { return }
        graphMonitorTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(2))
                } catch {
                    return
                }
                guard let self, self.graphRunLive else { return }
                self.scheduleGraphReconcile(immediate: true)
            }
        }
    }

    private func mergeGraphHistory(_ persisted: [ChatMessage]) {
        let persistedIDs = Set(persisted.map(\.id))
        let inFlight = messages.filter { message in
            !persistedIDs.contains(message.id) && (message.isOptimistic || !message.isFinished || message.kind == .system)
        }
        messages = persisted + inFlight
    }

    /// True for a bubble that is a live artefact of the current round rather
    /// than settled history: a command/system bubble (never persisted), an
    /// optimistic message still waiting for its echo, or one still streaming.
    private static func isTransientBubble(_ message: ChatMessage) -> Bool {
        message.kind == .system || message.isOptimistic || !message.isFinished
    }

    /// Splices the newest history page into the in-memory timeline.
    ///
    /// `page` only describes the TAIL of the transcript and says nothing about
    /// anything before it. Everything it does not cover lives only in `existing`
    /// and has to stay in front of it: the earlier pages the user scrolled in,
    /// and — on a turn long enough to push it out of the newest page — the user
    /// message that started the round. So the page is used as the spine for the
    /// region it covers, and bubbles it cannot carry keep their position instead
    /// of being re-appended at the end (which renders an older bubble below a
    /// newer one).
    ///
    ///     [ existing before the page ] [ page, with live bubbles in place ]
    ///
    /// Inside the covered region a settled bubble the page does not carry is
    /// dropped: one persisted assistant record collapses several streamed
    /// bubbles and only the last streaming id survives into history, so keeping
    /// the pre-collapse bubbles would render the same text twice. Transient
    /// bubbles are not on disk yet and are kept.
    static func mergeLatestHistoryPage(existing: [ChatMessage], page: [ChatMessage]) -> [ChatMessage] {
        guard !page.isEmpty else { return existing }
        guard !existing.isEmpty else { return page }

        // Pinned round heads stand for a record above the page, so no page can
        // order them: restore them at the very front, and drop the ones whose
        // real record this page finally carries.
        let pageIDs = Set(page.map(\.id))
        var pinned: [ChatMessage] = []
        var body: [ChatMessage] = []
        for message in existing {
            if !message.isRoundHeadPinned {
                body.append(message)
            } else if !pageIDs.contains(message.id) {
                pinned.append(message)
            }
        }

        var pagePositionByID: [String: Int] = [:]
        for (position, message) in page.enumerated() where pagePositionByID[message.id] == nil {
            pagePositionByID[message.id] = position
        }
        // A live thought bubble's id and the persisted thought_msg_id can differ
        // for a moment, so id dedup alone would render the same thought twice.
        let pageThoughts = Set(page.filter { $0.kind == .thought && !$0.content.isEmpty }.map(\.content))
        func isSuperseded(_ message: ChatMessage) -> Bool {
            if pagePositionByID[message.id] != nil { return true }
            return message.kind == .thought && !message.content.isEmpty && pageThoughts.contains(message.content)
        }

        let existingByID = Dictionary(body.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        // Keep the in-memory copy while it is still accumulating deltas: the
        // persisted record can be shorter than what is already on screen.
        func spineEntry(_ pageMessage: ChatMessage) -> ChatMessage {
            guard let live = existingByID[pageMessage.id],
                  live.content.count > pageMessage.content.count else { return pageMessage }
            return live
        }

        guard let spineStart = body.firstIndex(where: { pagePositionByID[$0.id] != nil }) else {
            // No overlap at all: treat the settled prefix as older history and
            // keep only the trailing run of transient bubbles behind the page.
            var tailStart = body.count
            while tailStart > 0, isTransientBubble(body[tailStart - 1]) { tailStart -= 1 }
            var merged = pinned
            merged.append(contentsOf: body[..<tailStart])
            merged.append(contentsOf: page)
            merged.append(contentsOf: body[tailStart...].filter { !isSuperseded($0) })
            return dedupedByID(merged)
        }

        var out = Array(body[..<spineStart])
        var pageCursor = 0
        func layPageThrough(_ position: Int) {
            while pageCursor <= position {
                out.append(spineEntry(page[pageCursor]))
                pageCursor += 1
            }
        }
        for message in body[spineStart...] {
            if let position = pagePositionByID[message.id] {
                layPageThrough(position)
            } else if !isSuperseded(message), isTransientBubble(message) {
                out.append(message)
            }
        }
        layPageThrough(page.count - 1)
        var merged = pinned
        merged.append(contentsOf: out)
        return dedupedByID(merged)
    }

    /// Drops repeated ids, keeping the first occurrence. A reconnect can replay
    /// a tool id the page already carries, and a duplicate id in `messages`
    /// breaks SwiftUI's identity-based diffing.
    static func dedupedByID(_ messages: [ChatMessage]) -> [ChatMessage] {
        var seen = Set<String>()
        var out: [ChatMessage] = []
        out.reserveCapacity(messages.count)
        for message in messages {
            if seen.insert(message.id).inserted { out.append(message) }
        }
        return out
    }

    private func latestGraphSessionID(in snapshot: GraphRunStatusResponse) -> String? {
        snapshot.instances?
            .compactMap { instance -> (String, Int64)? in
                guard let candidate = instance.displaySessionId ?? instance.sessionId, !candidate.isEmpty else { return nil }
                return (candidate, instance.startedAt ?? 0)
            }
            .max(by: { $0.1 < $1.1 })?
            .0
    }

    private func isLiveGraphStatus(_ status: String) -> Bool {
        ["pending", "running", "stepStopping", "sessionStopping"].contains(status)
    }

    private func apply(_ event: ServerEvent, id: UInt64?) {
        if let id { lastEventID = id }
        serverClock.update(event.timestamp)
        let previousSessionID = sessionID
        if let sessionId = event.sessionId, !sessionId.isEmpty {
            if !isGraph, let preferredSessionID, sessionId != preferredSessionID { return }
            sessionID = sessionId
        }
        // 同上：非 delta 事件统一先把缓冲落地。
        if !Self.deltaEventTypes.contains(event.type) { flushPendingDeltas() }
        switch event.type {
        case "JOB_STARTED":
            status = "running"
            isTurnRunning = true
            runStartedAt = event.timestamp ?? runStartedAt
            runFinishedAt = nil
            currentTurnIncludedInAccumulatedDuration = false
        case "RUN_STARTED":
            if !isGraph, let sid = displayValue(event.sessionId), let provider = displayValue(event.aiProviderId) {
                if preferredSessionID == nil, !historySessionIDs.contains(sid) {
                    historySessionIDs.append(sid)
                    if oldestLoadedSessionIndex < 0 { oldestLoadedSessionIndex = 0 }
                }
                unscopedInteractiveSessionIDs.insert(sid)
                if preferredSessionID != nil || historySessionIDs.last == sid {
                    let changedSession = previousSessionID != sid || aiProviderType != provider
                    aiProviderType = provider
                    let displayInfo = aiProviderDisplayInfo
                    aiProviderDisplayName = resolvedAIProviderName(displayInfo)
                    aiProviderIconUrl = displayValue(displayInfo?.iconUrl)
                    modelID = event.modelId ?? (changedSession ? nil : modelID)
                    thoughtLevelID = event.acpThoughtLevel ?? (changedSession ? nil : thoughtLevelID)
                    if changedSession {
                        totalTokens = 0
                        tokenUsageEstimated = true
                    }
                }
            }
            isTurnRunning = true
            runStartedAt = event.timestamp ?? runStartedAt
            runFinishedAt = nil
            currentTurnIncludedInAccumulatedDuration = false
            if let clientMessageID = event.clientMessageId {
                let queued = knownQueuedItems[clientMessageID]
                if let queued,
                   !messages.contains(where: { $0.id == clientMessageID }) {
                    insertRunningQueueMessage(queued, timestamp: event.timestamp ?? queued.createdAt, isOptimistic: false)
                }
                if serverQueue.items.contains(where: { $0.id == clientMessageID }) {
                    serverQueue = MessageQueueSnapshot(
                        jobId: serverQueue.jobId, version: serverQueue.version, paused: serverQueue.paused,
                        pauseReason: serverQueue.pauseReason, willContinue: true,
                        active: queued,
                        items: serverQueue.items.filter { $0.id != clientMessageID }
                    )
                }
                setAwaitingEcho(itemID: clientMessageID)
            }
        case "RUN_FINISHED":
            runFinishedAt = event.timestamp ?? runFinishedAt
            finishOpenMessages(outcome: "completed", timestamp: event.timestamp)
            // RUN_FINISHED closes the AI Provider round, but the backend publishes the
            // authoritative JOB_* terminal event only after it has persisted the
            // Job transition. Keep the local queue paused until that event arrives;
            // sending here races the backend's still-running gate and returns 409.
        case "JOB_COMPLETED":
            status = "completed"
            isTurnRunning = false
            runFinishedAt = event.timestamp ?? runFinishedAt
            applyTerminalDuration(event)
            let outcome = event.runOutcome ?? "completed"
            publishTerminalStateChange()
            applyRunOutcome(outcome)
            finishOpenMessages(outcome: outcome, timestamp: event.timestamp)
            scheduleSnapshotRefresh()
        case "JOB_FAILED":
            status = "failed"
            isTurnRunning = false
            runFinishedAt = event.timestamp ?? runFinishedAt
            applyTerminalDuration(event)
            let outcome = event.runOutcome ?? "failed"
            publishTerminalStateChange()
            applyRunOutcome(outcome)
            if let message = event.message, !message.isEmpty { errorDetail = message }
            finishOpenMessages(outcome: outcome, timestamp: event.timestamp)
            scheduleSnapshotRefresh()
        case "JOB_STOPPED":
            status = "stopped"
            isTurnRunning = false
            runFinishedAt = event.timestamp ?? runFinishedAt
            applyTerminalDuration(event)
            let outcome = event.runOutcome ?? "stopped"
            publishTerminalStateChange()
            applyRunOutcome(outcome)
            finishOpenMessages(outcome: outcome, timestamp: event.timestamp)
            scheduleSnapshotRefresh()
        case "RUN_ERROR":
            errorDetail = [event.code, event.message].compactMap { $0 }.joined(separator: "\n")
        case "COMMAND_SYSTEM_MESSAGE":
            applyCommandEvent(event)
        case "CUSTOM":
            applyCustomEvent(event)
        case "TEXT_MESSAGE_START":
            guard let messageID = event.messageId else { return }
            let kind: ChatMessage.Kind = event.external?.isThinking == true ? .thought : .assistant
            upsert(id: messageID, kind: kind, content: "", detail: nil, finished: false, failed: false, timestamp: event.timestamp)
        case "TEXT_MESSAGE_CONTENT":
            guard let messageID = event.messageId else { return }
            let kind: ChatMessage.Kind = event.external?.isThinking == true ? .thought : .assistant
            append(id: messageID, kind: kind, text: event.delta ?? "", timestamp: event.timestamp)
        case "TEXT_MESSAGE_END":
            finish(id: event.messageId, timestamp: event.timestamp)
        case "TOOL_CALL_START":
            guard let toolID = event.toolCallId else { return }
            upsert(id: toolID, kind: .tool, content: "", detail: nil, finished: false, failed: false, timestamp: event.timestamp)
            configureTool(id: toolID, name: event.toolCallName, status: event.toolCallStatus, startedAt: event.timestamp)
        case "TOOL_CALL_ARGS":
            guard let toolID = event.toolCallId else { return }
            appendToolArguments(id: toolID, text: event.delta ?? "", replace: event.replace == true)
        case "TOOL_CALL_RESULT":
            guard let toolID = event.toolCallId else { return }
            append(id: toolID, kind: .tool, text: event.delta ?? "", timestamp: event.timestamp)
            // 紧接着要按 id 读回这条消息，所以这里必须让上面的追加立即落地。
            flushPendingDeltas()
            if let index = messages.lastIndex(where: { $0.id == toolID }) {
                messages[index].isFailed = event.toolCallStatus == "Error"
                messages[index].toolStatus = ChatMessage.ToolStatus(serverValue: event.toolCallStatus)
            }
        case "TOOL_CALL_END":
            if let toolID = event.toolCallId, let index = messages.lastIndex(where: { $0.id == toolID }) {
                messages[index].toolStatus = ChatMessage.ToolStatus(serverValue: event.toolCallStatus ?? (messages[index].isFailed ? "Error" : "Success"))
            }
            finish(id: event.toolCallId, timestamp: event.timestamp)
        case "TOOL_CALL_STITCHED":
            guard let toolID = event.toolCallId else { return }
            if let index = messages.lastIndex(where: { $0.id == toolID }) {
                messages[index].content = event.delta ?? messages[index].content
                messages[index].isFinished = true
                messages[index].isFailed = event.toolCallStatus == "Error"
                messages[index].toolStatus = ChatMessage.ToolStatus(serverValue: event.toolCallStatus)
                messages[index].finishedAt = event.timestamp
            }
        default:
            break
        }
    }

    private func applyCustomEvent(_ event: ServerEvent) {
        switch event.name {
        case "token_usage":
            if let tokens = event.value?.totalTokens {
                totalTokens = tokens
                tokenUsageEstimated = event.value?.estimated ?? true
            }
        case "round_usage":
            if let usage = event.value?.roundUsage, !messages.contains(where: { $0.id == usage.id }) {
                messages.append(ChatMessage(
                    id: usage.id, kind: .assistant, content: "", detail: nil,
                    isFinished: true, isFailed: false, timestamp: usage.finishedAt, roundUsage: usage
                ))
                bumpScrollAnchor()
            }
        case "job_title_updated":
            if let updatedTitle = event.value?.title, !updatedTitle.isEmpty {
                applyAuthoritativeTitle(updatedTitle)
            }
        case "message_queue_changed":
            if let version = event.value?.version, version > serverQueue.version, let client {
                Task { [weak self] in
                    guard let self else { return }
                    do { self.applyServerQueue(try await client.messageQueue(jobID: self.jobID)) }
                    catch { self.errorDetail = self.errorText(error) }
                }
            }
        default:
            break
        }
    }

    private func applyAuthoritativeTitle(_ title: String) {
        guard !title.isEmpty, title != self.title else { return }
        self.title = title
        authoritativeTitleVersion &+= 1
    }

    private func applyCommandEvent(_ event: ServerEvent, fallbackClientMessageID: String? = nil) {
        guard let text = event.text, !text.isEmpty else { return }
        let messageID = event.clientMessageId ?? fallbackClientMessageID ?? UUID().uuidString
        upsert(
            id: messageID,
            kind: .system,
            content: text,
            detail: nil,
            finished: true,
            failed: false,
            timestamp: event.timestamp
        )
        // Commands are transient and never enter session history. Remove the
        // optimistic outbox copy as soon as either delivery path arrives; the
        // matching inline/SSE copy then upserts the same stable system message.
        if event.clientMessageId != nil || fallbackClientMessageID != nil {
            outbox.removeAll { $0.id == messageID }
        }
    }

    private func upsert(id: String, kind: ChatMessage.Kind, content: String, detail: String?, finished: Bool, failed: Bool, timestamp: Int64?) {
        flushPendingDeltas()
        if let index = messages.lastIndex(where: { $0.id == id }) {
            guard !messages[index].isFinished else { return }
            messages[index].kind = kind
            messages[index].detail = detail ?? messages[index].detail
            return
        }
        messages.append(ChatMessage(
            id: id,
            kind: kind,
            content: content,
            detail: detail,
            isFinished: finished,
            isFailed: failed,
            timestamp: timestamp,
            replyIdentity: kind != .user && kind != .system ? replyIdentity : nil
        ))
        bumpScrollAnchor()
    }

    private func append(id: String, kind: ChatMessage.Kind, text: String, timestamp: Int64?) {
        enqueueDelta(.text(id: id, kind: kind, text: text, timestamp: timestamp))
    }

    private func applyAppend(id: String, kind: ChatMessage.Kind, text: String, timestamp: Int64?) {
        if let index = messages.lastIndex(where: { $0.id == id }) {
            guard !messages[index].isFinished else { return }
            messages[index].content += text
        } else {
            messages.append(ChatMessage(
                id: id,
                kind: kind,
                content: text,
                detail: nil,
                isFinished: false,
                isFailed: false,
                timestamp: timestamp,
                replyIdentity: kind != .user && kind != .system ? replyIdentity : nil
            ))
        }
    }

    // MARK: - SSE delta 合流

    /// 每个 delta 原本都直接改 `@Published messages` 并发布一次时间线版本，于是几十个
    /// delta/秒就是几十次全列表求值。这里把纯文本追加按到达顺序攒进缓冲，由一次 flush
    /// 一次性应用并只发布一次版本 —— UI 更新频率与 delta
    /// 到达速率解耦，具体节奏见 `deltaFlushInterval`（短文本 25Hz，长文本降到 4Hz）。
    ///
    /// 所有依赖 `messages` 一致状态的操作都必须先调 `flushPendingDeltas()`。
    private enum PendingDelta {
        case text(id: String, kind: ChatMessage.Kind, text: String, timestamp: Int64?)
        case toolArguments(id: String, text: String, replace: Bool)
    }

    /// 可以进缓冲的纯 delta 事件；其余事件一律先 flush 再处理。
    static let deltaEventTypes: Set<String> = [
        "aiProviderMessageDelta", "aiProviderThoughtDelta", "aiProviderToolArgs",
        "TEXT_MESSAGE_CONTENT", "TOOL_CALL_ARGS",
    ]

    private func enqueueDelta(_ delta: PendingDelta) {
        switch delta {
        case .text(let id, let kind, let text, let timestamp):
            // 相邻的同目标追加并成一条，flush 时少一轮字符串拷贝。
            if case .text(let lastID, _, let lastText, _) = pendingDeltas.last, lastID == id {
                pendingDeltas[pendingDeltas.count - 1] = .text(
                    id: id, kind: kind, text: lastText + text, timestamp: timestamp
                )
            } else {
                pendingDeltas.append(delta)
            }
        case .toolArguments(let id, let text, let replace):
            // replace 语义会丢弃之前的内容，不能和前面的追加合并。
            if !replace,
               case .toolArguments(let lastID, let lastText, let lastReplace) = pendingDeltas.last,
               lastID == id {
                pendingDeltas[pendingDeltas.count - 1] = .toolArguments(
                    id: id, text: lastText + text, replace: lastReplace
                )
            } else {
                pendingDeltas.append(delta)
            }
        }
        scheduleDeltaFlush()
    }

    private func scheduleDeltaFlush() {
        guard deltaFlushTask == nil else { return }
        let interval = deltaFlushInterval
        deltaFlushTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: interval)
            // 取消时必须原地返回：`stopStreaming()` 已经把缓冲落地并清空了任务引用，这里再
            // 写一次 nil 会把之后新排的 flush 任务引用清掉，于是下一个 delta 又排一个并发的
            // flush，同一份缓冲被两条任务抢着消费。
            guard let self, !Task.isCancelled else { return }
            self.deltaFlushTask = nil
            self.flushPendingDeltas()
        }
    }

    /// flush 间隔随正在流式输出的那条消息的长度放大。
    ///
    /// 流式阶段已经跳过 Markdown 完整解析，但 `Text` 的断行与 ScrollView 的确定布局仍会
    /// 随全文长度增长。把长文本降到 4Hz 左右，肉眼读不出跟随差别，主线程却能稳定完成布局。
    ///
    /// delta 追加在时间线末尾；正文和工具参数是两条独立流，必须取两者较长值。
    private var deltaFlushInterval: Duration {
        let streamedByteCount = max(
            messages.last?.content.utf8.count ?? 0,
            messages.last?.toolArguments?.utf8.count ?? 0
        )
        switch streamedByteCount {
        case ..<4_000: return .milliseconds(40)
        case ..<16_000: return .milliseconds(120)
        default: return .milliseconds(250)
        }
    }

    private func flushPendingDeltas() {
        guard !pendingDeltas.isEmpty else { return }
        let deltas = pendingDeltas
        pendingDeltas.removeAll(keepingCapacity: true)
        for delta in deltas {
            switch delta {
            case .text(let id, let kind, let text, let timestamp):
                applyAppend(id: id, kind: kind, text: text, timestamp: timestamp)
            case .toolArguments(let id, let text, let replace):
                applyToolArguments(id: id, text: text, replace: replace)
            }
        }
        bumpScrollAnchorThrottled()
    }

    private func configureTool(id: String, name: String?, status: String?, startedAt: Int64?) {
        flushPendingDeltas()
        guard let index = messages.lastIndex(where: { $0.id == id }), !messages[index].isFinished else { return }
        messages[index].toolCallID = id
        if let name, !name.isEmpty { messages[index].toolName = name }
        messages[index].toolStartedAt = startedAt ?? messages[index].toolStartedAt
        messages[index].toolStatus = ChatMessage.ToolStatus(serverValue: status)
    }

    private func appendToolArguments(id: String, text: String, replace: Bool) {
        enqueueDelta(.toolArguments(id: id, text: text, replace: replace))
    }

    private func applyToolArguments(id: String, text: String, replace: Bool) {
        guard let index = messages.lastIndex(where: { $0.id == id }) else { return }
        messages[index].toolArguments = replace ? text : (messages[index].toolArguments ?? "") + text
    }

    private func finish(id: String?, timestamp: Int64? = nil) {
        // 必须先 flush：`applyAppend` 会跳过已 finished 的消息，顺序反了会丢掉尾部文本。
        flushPendingDeltas()
        guard let id, let index = messages.lastIndex(where: { $0.id == id }) else { return }
        messages[index].isFinished = true
        messages[index].finishedAt = timestamp ?? messages[index].finishedAt
        if messages[index].kind == .tool, messages[index].toolStatus == .processing {
            messages[index].toolStatus = messages[index].isFailed ? .error : .success
        }
        // 让最终 Markdown 布局落定后再更新滚动位置。
        bumpScrollAnchorThrottled()
    }

    private func finishMessages(from snapshot: JobDetail) {
        guard !graphRunLive, ["completed", "failed", "stopped"].contains(snapshot.status),
              !pendingDeltas.isEmpty || messages.contains(where: { !$0.isFinished }) else { return }
        // The next queued turn may start while the terminal snapshot is in flight.
        finishOpenMessages(
            outcome: snapshot.lastRunOutcome ?? snapshot.status,
            timestamp: snapshot.finishedAt,
            startedThrough: snapshot.finishedAt ?? snapshot.serverTime
        )
    }

    private func finishOpenMessages(outcome: String = "completed", timestamp: Int64? = nil, startedThrough: Int64? = nil) {
        flushPendingDeltas()
        for index in messages.indices {
            guard !messages[index].isFinished else { continue }
            if let startedThrough, let startedAt = messages[index].timestamp, startedAt > startedThrough { continue }
            messages[index].isFinished = true
            messages[index].finishedAt = timestamp ?? messages[index].finishedAt
            guard messages[index].kind == .tool, messages[index].toolStatus == .processing else { continue }
            if outcome == "completed" {
                messages[index].toolStatus = .success
            } else {
                messages[index].toolStatus = .placeholder
                messages[index].placeholderReason = outcome == "failed" ? "job_failed" : "interrupted"
            }
        }
        bumpScrollAnchor()
    }

    private func applyServerQueue(_ snapshot: MessageQueueSnapshot) {
        guard snapshot.jobId == jobID else { return }
        if serverQueue.jobId == jobID, snapshot.version < serverQueue.version { return }
        for item in snapshot.items { knownQueuedItems[item.id] = item }
        if let active = snapshot.active {
            knownQueuedItems[active.id] = active
            if preferredSessionID == nil || active.sessionId == preferredSessionID {
                // The loader re-applies the snapshot once the history window
                // is known, so the active bubble can be placed in that window.
                if historyWindowEstablished, !messages.contains(where: { $0.id == active.id }) {
                    insertRunningQueueMessage(active, timestamp: active.createdAt, isOptimistic: true)
                }
            }
        }
        serverQueue = snapshot
        isTurnRunning = snapshot.willContinue || status == "running" || graphRunLive
    }

    /// Places the bubble for the message the backend is running right now.
    ///
    /// The run persists that message before the AI Provider produces anything, so
    /// "not in `messages`" does NOT mean "not on disk": the list only holds the
    /// newest history page, and a long turn pushes the message that started it
    /// above that window. Appending in that case renders the user's own message
    /// BELOW the replies to it. Pin it to the front of the window instead;
    /// backwards paging brings in the real record and drops this stand-in.
    private func insertRunningQueueMessage(_ item: QueuedJobMessage, timestamp: Int64?, isOptimistic: Bool) {
        flushPendingDeltas()
        let bubble = ChatMessage(
            id: item.id, kind: .user, content: item.summaryLine, detail: nil,
            isFinished: true, isFailed: false, timestamp: timestamp,
            imagePaths: item.imagePaths, fileAttachments: item.fileAttachments, isOptimistic: isOptimistic
        )
        let newestLoaded = messages.compactMap(\.timestamp).max() ?? 0
        if hasMoreEarlierMessages, let timestamp, timestamp < newestLoaded {
            var pinned = bubble
            pinned.isRoundHeadPinned = true
            messages.insert(pinned, at: 0)
        } else {
            messages.append(bubble)
        }
    }

    private func scheduleSnapshotRefresh() {
        guard client != nil else { return }
        Task { [weak self] in
            guard let self else { return }
            do {
                try await self.refreshSnapshotAndHistory()
                self.reconcileAwaitingEchoIfNeeded()
                self.scheduleOutboxProcessing()
                if self.isGraph && !self.serverQueue.willContinue { self.stopStreaming() }
            } catch {
                self.errorDetail = self.errorText(error)
            }
        }
    }

    private func removeEchoedOutboxItems() {
        flushPendingDeltas()
        let serverIDs = Set(messages.filter { !$0.isOptimistic }.map(\.id))
        outbox.removeAll { item in
            switch item.state {
            case .awaitingEcho, .failed:
                return serverIDs.contains(item.id)
            default:
                return false
            }
        }
    }

    private func reconcileAwaitingEchoIfNeeded() {
        flushPendingDeltas()
        let serverIDs = Set(messages.filter { !$0.isOptimistic }.map(\.id))
        for index in outbox.indices {
            guard case .awaitingEcho = outbox[index].state else { continue }
            if serverIDs.contains(outbox[index].id) {
                continue
            }
            outbox[index].state = .failed(
                detail: "消息已提交，但当前会话历史未出现该条消息。草稿和附件已恢复，可重试。",
                requiresNewMessageID: true
            )
            publishRestore(outbox[index].draft)
        }
        removeEchoedOutboxItems()
    }

    private func publishRestore(_ draft: ComposerDraft) {
        restoreDraft = draft
        restoreDraftVersion &+= 1
    }

    private func publishTerminalStateChange() {
        terminalStateVersion &+= 1
    }

    private func applyRunOutcome(_ outcome: String) {
        guard outcome != "completed" else { return }
        let detail = outcome == "stopped"
            ? "消息对应的运行已停止。草稿和附件已恢复，可按需重试。"
            : "消息对应的运行失败。草稿和附件已恢复，可按需重试。"
        guard let index = outbox.firstIndex(where: { $0.state == .awaitingEcho }) else { return }
        let failedItem = outbox[index]
        outbox[index].state = .failed(detail: detail, requiresNewMessageID: true)
        if let messageIndex = messages.lastIndex(where: { $0.id == failedItem.id && $0.isOptimistic }) {
            messages[messageIndex].isFailed = true
        }
        publishRestore(failedItem.draft)
        removeEchoedOutboxItems()
        bumpScrollAnchor()
    }

    private func bumpScrollAnchor() {
        scrollAnchorThrottleTask?.cancel()
        scrollAnchorThrottleTask = nil
        scrollAnchor &+= 1
    }

    /// 流式追加专用的时间线内容版本，按 240ms 节流。
    ///
    /// 视图只用它判断“用户浏览历史期间是否有新内容”；跟随态交给 `.sizeChanges`
    /// 底部锚定，不再每个 delta 调 `scrollTo`。版本发布本身也会使顶层视图求值，所以仍保留节流。
    ///
    /// 离散事件继续走 `bumpScrollAnchor()`，它会取消挂起的节流并立即发布新版本。
    private func bumpScrollAnchorThrottled() {
        guard scrollAnchorThrottleTask == nil else { return }
        scrollAnchorThrottleTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(240))
            guard let self, !Task.isCancelled else { return }
            self.scrollAnchorThrottleTask = nil
            self.scrollAnchor &+= 1
        }
    }

    private func hasPriorConversation(_ detail: JobDetail) -> Bool {
        detail.sessionCount > 0 || messages.contains { !$0.isOptimistic }
    }

    private func applySessionMetadata(_ response: SessionMessagesResponse, aiProviderInfo: AIProviderDisplayInfo?) {
        modelID = response.modelId
        sessionWorkdir = response.workdir
        if let reference = displayValue(response.type) {
            aiProviderType = reference
        } else if isGraph {
            aiProviderType = nil
        }
        thoughtLevelID = response.acpThoughtLevel
        totalTokens = response.tokenUsage?.totalTokens ?? totalTokens
        tokenUsageEstimated = response.tokenUsage?.estimated ?? tokenUsageEstimated
        let displayInfo = aiProviderInfo ?? aiProviderDisplayInfo
        aiProviderDisplayName = resolvedAIProviderName(displayInfo)
        aiProviderIconUrl = displayValue(displayInfo?.iconUrl)
    }

    private func resolveAIProviderDisplayInfo(for response: SessionMessagesResponse) async -> AIProviderDisplayInfo? {
        guard let reference = displayValue(response.type) else { return nil }
        if let embedded = response.aiProviders?[reference] {
            aiProviderDisplayInfoByReference[reference] = embedded
            return embedded
        }
        return await resolveAIProviderDisplayInfo(reference: reference)
    }

    private func resolveAIProviderDisplayInfo(reference: String) async -> AIProviderDisplayInfo? {
        if let cached = aiProviderDisplayInfoByReference[reference] { return cached }
        guard let client else { return nil }
        do {
            let info = try await client.resolveAIProviderDisplayInfo(ids: [reference]).aiProviders[reference]
            if let info { aiProviderDisplayInfoByReference[reference] = info }
            return info
        } catch {
            errorDetail = errorText(error)
            return nil
        }
    }

    private func resolvedAIProviderName(_ info: AIProviderDisplayInfo?) -> String? {
        guard let info, let name = displayValue(info.displayName) else { return nil }
        return info.deleted ? "\(name)（已删除）" : name
    }

    private func applyTerminalDuration(_ event: ServerEvent) {
        if let total = event.totalTurnDurationMs {
            applyInteractiveAccumulatedDuration(total)
            currentTurnIncludedInAccumulatedDuration = true
        }
        guard currentTurnIncludedInAccumulatedDuration else { return }
        runStartedAt = nil
        runFinishedAt = nil
    }

    private func applyGraphDuration(_ snapshot: GraphRunStatusResponse) {
        guard isGraph else { return }
        let live = snapshot.instances ?? []
        let liveKeys = Set(live.map { $0.key.backendKey })
        let archived = snapshot.run?.archivedInstances?.compactMap { key, instance in
            liveKeys.contains(key) ? nil : instance
        } ?? []
        let timed = (live + archived).filter { instance in
            ["prompt", "clarify", "shell"].contains(instance.nodeType.lowercased())
                && instance.preferredSessionID != nil
        }
        graphBaseDurationMs = timed.reduce(Int64(0)) { $0 + max(0, $1.durationMs ?? 0) }
        refreshAccumulatedDuration()
        graphRunningStartedAts = timed.compactMap { instance in
            instance.status == "running" ? instance.startedAt : nil
        }
        if graphRunLive {
            runStartedAt = nil
            runFinishedAt = nil
            currentTurnIncludedInAccumulatedDuration = true
        }
    }

    private func applyInteractiveAccumulatedDuration(_ milliseconds: Int64) {
        interactiveAccumulatedDurationMs = max(0, milliseconds)
        refreshAccumulatedDuration()
    }

    private func refreshAccumulatedDuration() {
        accumulatedDurationMs = interactiveAccumulatedDurationMs + graphBaseDurationMs
    }

    private func displayValue(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        return trimmed
    }

    // 与 Web 端 formatTokenCount 保持一致：保留两位小数让数字在每一轮之间可见地增长，
    // 过百万切 M，否则长上下文模型会显示成 "1234.57K"。
    static func formatDuration(_ milliseconds: Int64) -> String {
        guard milliseconds >= 1_000 else { return "\(milliseconds)ms" }
        if milliseconds < 60_000 {
            return String(format: "%.1fs", Double(milliseconds) / 1_000)
        }
        if milliseconds < 3_600_000 {
            return "\(milliseconds / 60_000)m \((milliseconds % 60_000) / 1_000)s"
        }
        return "\(milliseconds / 3_600_000)h \((milliseconds % 3_600_000) / 60_000)m"
    }

    private func errorText(_ error: Error) -> String {
        if let error = error as? APIError { return error.detail }
        return String(describing: error)
    }
}
