import Foundation
import Combine
import Network
import SwiftUI
import UIKit
import UserNotifications

struct NewConversationConfiguration {
    let aiProviderID: String
    let modelID: String
    let thoughtLevelID: String
}

struct TaskPushDestination: Identifiable, Hashable {
    let id = UUID()
    let bindingID: String
    let serverAddress: String
    let userID: String
    let jobID: String
    let sessionID: String?
    let graphRunID: String?
}

struct PushArchivePresentation: Identifiable {
    let id = UUID()
    let messageID: String
}

@MainActor
final class AppModel: ObservableObject {
    enum ConnectionPhase: Equatable, Sendable {
        case booting
        case disconnected
        case connecting
        case connected
    }

    struct ConnectionState: Equatable, Sendable {
        let phase: ConnectionPhase
        let lastSuccessfulSyncAt: Date?
        let lastFailureMessage: String?
        let isStale: Bool
        let hasPendingSync: Bool
        let isReconnecting: Bool

        var isConnected: Bool { phase == .connected }
    }

    struct GraphJobState: Equatable, Sendable {
        let status: String
        let lastError: String?
        /// `JobSummary.updatedAt` of the newest Job record this Graph status was observed against.
        /// The detailed Graph status is only trusted while the Job record has not advanced past it:
        /// every Graph transition also rewrites the Job (bumping `updatedAt`), so a newer Job record
        /// means this entry describes a superseded run state and must not override `job.status`.
        let jobUpdatedAt: Int64
        let updatedAt: Date
    }

    private struct OptimisticJobExecution {
        let baseline: JobSummary
        let display: JobSummary
        let startedAt: Date
    }

    struct MessagePresetSnapshot {
        var project: [MessagePreset]?
        var errors: [String] = []
        var unavailable = false
        fileprivate var hydrated = false
        fileprivate var refreshAfter: ContinuousClock.Instant?
    }

    struct ConversationHomeAccount: Hashable {
        let serverAddress: String
        let userID: String
    }

    private struct ImportedChatAttachment {
        let account: ConversationHomeAccount?
        var upload: PendingUpload
    }

    static let messagePresetsRefreshInterval: Duration = .seconds(60)
    static let defaultServerAddress = "https://devbox.fanlv.fun/"

    @Published var phase: ConnectionPhase = .booting
    @Published var serverAddress: String {
        didSet {
            guard StorageKey.connectionIdentity(for: serverAddress) != StorageKey.connectionIdentity(for: oldValue) else {
                return
            }
            resolvedServerAddress = StorageKey.connectionIdentity(for: serverAddress)
            hasResolvedServerAddress = false
            defaults.removeObject(forKey: StorageKey.resolvedServerAddress)
            defaults.removeObject(forKey: StorageKey.resolvedServerAddressEntryIdentity)
            connectionGeneration &+= 1
            setMessagePresetCacheAccount(nil)
            cancelScheduledReconnect(resetDelay: true)
            _ = invalidateDashboardRequests()
            if phase == .connecting {
                phase = .disconnected
            }
            username = ""
            password = ""
            csrfToken = ""
            permissions = []
            signedInUserID = nil
            lastSyncFailureMessage = nil
            if taskPushDestination?.serverAddress != StorageKey.connectionIdentity(for: serverAddress) {
                taskPushDestination = nil
            }
            presentedPushArchive = nil
            configurePushArchive(nil)
            taskPush.disconnect()
            aiProviderCatalogSnapshot = []
        }
    }
    @Published var username: String = ""
    @Published var password: String = ""
    @Published private(set) var health: HealthResponse?
    @Published private(set) var agents: [AgentSummary] = []
    @Published private(set) var jobs: [JobSummary] = []
    @Published private(set) var aiProviderCatalogSnapshot: [AIProviderSummary] = []
    @Published private(set) var messagePresetSnapshots: [String: MessagePresetSnapshot] = [:]
    @Published private(set) var globalMessagePresetSnapshot: [MessagePreset]?
    @Published private(set) var messagePresetsRevision: UInt64 = 0
    @Published private(set) var codexAccountGeneration: UInt64 = 0
    @Published private(set) var selectedAgentID: String?
    @Published private(set) var hideScheduledJobs: Bool
    @Published private(set) var appLanguage: AppLanguage
    @Published private(set) var isRefreshing = false
    @Published private(set) var isLoadingMore = false
    @Published private(set) var hasMoreJobs = false
    @Published private(set) var lastSuccessfulSyncAt: Date?
    @Published private(set) var lastSyncFailureMessage: String?
    @Published private(set) var isDataStale = false
    @Published private(set) var hasPendingSync = false
    @Published private var isWaitingForReconnect = false
    @Published private(set) var graphJobStates: [String: GraphJobState] = [:]
    @Published private(set) var isRestartingWeb = false
    @Published var presentedError: PresentedError?
    @Published private(set) var permissions: Set<String> = []
    /// 每次全局连接完成后推进，供仍停留在前台的页面重建其短期持有的客户端与流。
    @Published private(set) var connectionRevision: UInt64 = 0
    /// 本机保存的服务地址清单，供设置页和连接页快速切换后端。
    @Published private(set) var serverBookmarks: [ServerBookmark] = []
    @Published private(set) var taskPushDestination: TaskPushDestination?
    @Published var presentedPushArchive: PushArchivePresentation?
    @Published private(set) var hasPushArchiveAccess = false
    @Published private var importedChatDrafts: [ImportedChatAttachment] = []
    @Published private(set) var chatFileImportRevision: UInt64 = 0
    @Published private(set) var chatFileImportCount = 0
    var visibleChatComposers: Set<UUID> = []
    private var isReadingSharedChatFiles = false
    private var shouldRescanSharedChatFiles = false

    let taskPush: TaskPushController
    let pushArchive: PushArchive
    private let defaults: UserDefaults
    private let cacheStore: DashboardCacheStore
    private let messagePresetCacheStore = MessagePresetCacheStore()
    private let sentMessageHistoryStore: SentMessageHistoryStore
    private let serverBookmarkStore: ServerBookmarkStore
    private let uiTestScenario: String?
    private var csrfToken: String = ""
    private var signedInUserID: String?
    private var resolvedServerAddress: String?
    private var hasResolvedServerAddress = false
    private var credentialCacheNamespace: String
    private var nextCursor: String?
    private var hasLoadedCachedDashboard = false
    private var dashboardGeneration: UInt64 = 0
    private var connectionGeneration: UInt64 = 0
    private var messagePresetCacheAccount: MessagePresetCacheStore.Account?
    private var messagePresetRequests: [String: Task<Void, Never>] = [:]
    private var globalMessagePresetsRefreshedAt: ContinuousClock.Instant?
    private var dashboardRefreshTask: Task<Void, Never>?
    private var loadMoreTask: Task<Void, Never>?
    private var isDashboardPolling = false
    private var dashboardPollETag: String?
    private var dashboardPollScope: DashboardPollScope?
    private var uiTestJobs: [JobSummary] = []
    private var uiTestStorageCacheBytes: Int64 = 4_096
    private var uiTestStorageHistoryBytes: [StorageHistoryTarget: Int64] = [.tasks: 32_768, .uploads: 65_536, .pushMessages: 16_384]
#if DEBUG
    private var uiTestUpgradedAIProviderIDs: Set<String> = []
#endif
    /// UI 测试模式下的预置消息存档，键是配置范围（`global` 或 `agent:<id>`）。
    private var uiTestMessagePresets: [String: (revision: String, messages: [MessagePreset])] = [:]
    /// UI 测试模式下的技能存档，键同样是作用域（`global` 或 `agent:<id>`）。
    private var uiTestSkills: [String: [SkillInfo]] = [:]
    /// UI 测试模式下的用户配置存档。
    private var uiTestUserConfig: UserConfig?
    private var optimisticJobExecutions: [String: OptimisticJobExecution] = [:]
    private var pendingTaskPush: TaskPushRoute?
    private var isOpeningTaskPush = false
    private let networkMonitor = NWPathMonitor()
    private var networkAvailable: Bool?
    private var isInForeground = true
    private var reconnectTask: Task<Void, Never>?
    private var reconnectDelay = 1
    private var isLeavingConnection = false

    init(
        defaults: UserDefaults = .standard,
        cacheStore: DashboardCacheStore = DashboardCacheStore(),
        processArguments: [String] = ProcessInfo.processInfo.arguments
    ) {
#if DEBUG
        let detectedUITestScenario = processArguments.first(where: { $0.hasPrefix("--ui-testing-") })
#else
        let detectedUITestScenario: String? = nil
#endif
        let effectiveDefaults: UserDefaults
        if detectedUITestScenario != nil,
           let testDefaults = UserDefaults(suiteName: "fun.fanlv.quartet.ios.ui-tests") {
            if !processArguments.contains("--preserve-ui-test-defaults") {
                testDefaults.removePersistentDomain(forName: "fun.fanlv.quartet.ios.ui-tests")
            }
            effectiveDefaults = testDefaults
        } else {
            effectiveDefaults = defaults
        }
        StorageKey.migrateAgentPreferences(in: effectiveDefaults)
        self.defaults = effectiveDefaults
        taskPush = TaskPushController(defaults: effectiveDefaults)
        pushArchive = PushArchive(directoryName: detectedUITestScenario == nil ? "Quartet" : "QuartetUITests")
        sentMessageHistoryStore = SentMessageHistoryStore(
            defaults: effectiveDefaults,
            directoryName: detectedUITestScenario == nil ? "Quartet" : "QuartetUITests"
        )
        serverBookmarkStore = ServerBookmarkStore(defaults: effectiveDefaults)
        self.cacheStore = detectedUITestScenario == nil
            ? cacheStore
            : DashboardCacheStore(directoryName: "QuartetUITests")
        uiTestScenario = detectedUITestScenario
        hideScheduledJobs = effectiveDefaults.object(forKey: StorageKey.hideScheduledJobs) as? Bool ?? true
        if let storedLanguage = effectiveDefaults.string(forKey: StorageKey.appLanguage),
           let language = AppLanguage(rawValue: storedLanguage) {
            appLanguage = language
        } else {
            // Existing UI tests assert the original Chinese copy. Keep their fixture
            // deterministic while production installs follow the device by default.
            appLanguage = processArguments.contains("--ui-testing-language-en")
                ? .english
                : (detectedUITestScenario == nil ? .system : .simplifiedChinese)
        }
        let storedServerAddress = effectiveDefaults.string(forKey: StorageKey.serverAddress) ?? Self.defaultServerAddress
        let storedServerIdentity = StorageKey.connectionIdentity(for: storedServerAddress)
        let storedResolvedServerAddress = effectiveDefaults.string(forKey: StorageKey.resolvedServerAddress)
        let storedResolvedEntryIdentity = effectiveDefaults.string(forKey: StorageKey.resolvedServerAddressEntryIdentity)
        let storedCredentialNamespace = effectiveDefaults.string(forKey: StorageKey.credentialCacheNamespace) ?? UUID().uuidString
        serverAddress = storedServerAddress
        if storedResolvedEntryIdentity == storedServerIdentity,
           let storedResolvedServerAddress,
           let normalizedResolvedAddress = StorageKey.connectionIdentity(for: storedResolvedServerAddress) {
            resolvedServerAddress = normalizedResolvedAddress
            hasResolvedServerAddress = true
        } else {
            resolvedServerAddress = storedServerIdentity
        }
        credentialCacheNamespace = storedCredentialNamespace
        effectiveDefaults.set(storedCredentialNamespace, forKey: StorageKey.credentialCacheNamespace)
        username = effectiveDefaults.string(forKey: StorageKey.username) ?? ""
        if detectedUITestScenario == nil {
            try? KeychainStore.delete(account: StorageKey.legacyTokenAccount)
            try? KeychainStore.delete(account: StorageKey.legacyTokenAccount(for: storedServerAddress))
        }
        selectedAgentID = effectiveDefaults.string(forKey: StorageKey.selectedAgentID)
        if let timestamp = effectiveDefaults.object(forKey: StorageKey.lastSuccessfulSyncAt) as? Double {
            lastSuccessfulSyncAt = Date(timeIntervalSince1970: timestamp)
        }
        do {
            serverBookmarks = try serverBookmarkStore.load()
        } catch {
            // 清单损坏不阻断启动：列表按空处理，但把完整原文交给用户。
            serverBookmarks = []
            presentedError = PresentedError(
                title: "读取服务器清单失败",
                detail: String(describing: error)
            )
        }
    }

    var activeJobs: [JobSummary] {
        jobs.filter { job in
            let status = displayedStatus(for: job)
            return status == "running" || status == "pending" || status == "stepStopping" || status == "sessionStopping"
        }
    }

    var activeJobCount: Int {
        activeJobs.count
    }

    var selectedAgent: AgentSummary? {
        guard let selectedAgentID else { return nil }
        return agents.first { $0.id == selectedAgentID }
    }

    var mainAgent: AgentSummary? {
        agents.first(where: \.isMainAgent)
    }

    var canPresentDashboard: Bool {
        phase == .connected || (phase != .booting && hasValidatedConnection)
            || hasDashboardContent || hasPushArchiveAccess || taskPushDestination != nil
    }

    var canBrowsePushArchive: Bool { isRunningUITests || hasPushArchiveAccess }

    var isRunningUITests: Bool { uiTestScenario != nil && uiTestScenario != "--ui-testing-live-onboarding" }

#if DEBUG
    var voiceInputUITestTranscript: String? {
        uiTestScenario == "--ui-testing-voice-input" ? "这是一段测试语音。" : nil
    }
#endif

    var seedsImageEditorUITestAttachment: Bool {
#if DEBUG
        uiTestScenario == "--ui-testing-image-editor"
#else
        false
#endif
    }

    var seedsLongChatUITestTimeline: Bool {
#if DEBUG
        uiTestScenario == "--ui-testing-chat-layout"
#else
        false
#endif
    }

    var seedsGroupChatUITestTimeline: Bool {
#if DEBUG
        uiTestScenario == "--ui-testing-group-chat-history" || uiTestScenario == "--ui-testing-group-chat-short-history"
#else
        false
#endif
    }

    var connectionState: ConnectionState {
        ConnectionState(
            phase: phase,
            lastSuccessfulSyncAt: lastSuccessfulSyncAt,
            lastFailureMessage: lastSyncFailureMessage,
            isStale: isDataStale,
            hasPendingSync: hasPendingSync,
            isReconnecting: phase == .connecting || isWaitingForReconnect
        )
    }

    func bootstrap() async {
        guard phase == .booting else { return }
        if uiTestScenario == "--ui-testing-onboarding" || uiTestScenario == "--ui-testing-live-onboarding" {
            serverAddress = Self.defaultServerAddress
            username = ""
            password = ""
            phase = .disconnected
            return
        }
        if uiTestScenario != nil {
            seedUITestDashboard()
            return
        }
        taskPush.retryOtherRevocations()
        startNetworkMonitor()
        let hasValidatedConnection = self.hasValidatedConnection
        if hasValidatedConnection, hasResolvedServerAddress, let resolvedServerAddress,
           let userID = defaults.string(forKey: StorageKey.messagePresetCacheUserID) {
            messagePresetCacheAccount = .init(serverAddress: resolvedServerAddress, userID: userID)
        }
        if hasValidatedConnection {
            await loadCachedDashboardIfNeeded()
        } else {
            await cacheStore.clear()
        }
        if let destination = taskPushDestination,
           destination.serverAddress != StorageKey.connectionIdentity(for: serverAddress) {
            await prepareTaskPushConnection(destination)
            return
        }
        guard hasValidatedConnection || hasTaskPushForCurrentServer else {
            phase = .disconnected
            await openPendingTaskPush()
            return
        }
        if hasValidatedConnection { restorePushArchiveAccount() }
        if !isInForeground || networkAvailable == false {
            phase = .disconnected
            scheduleReconnect()
            await openPendingTaskPush()
            return
        }
        await connect(refreshEntryAddress: true)
    }

    func connect(refreshEntryAddress: Bool = false) async {
        guard phase != .connecting, !isLeavingConnection else { return }
        cancelScheduledReconnect()
        connectionGeneration &+= 1
        cancelMessagePresetRequests()
        let generation = connectionGeneration
        defer {
            if pendingTaskPush != nil, generation == connectionGeneration {
                Task { await openPendingTaskPush() }
            }
        }
        _ = invalidateDashboardRequests()
        let requestedServerAddress = serverAddress
        let requestedUsername = username.trimmingCharacters(in: .whitespacesAndNewlines)
        let hadRequestedCredentials = !requestedUsername.isEmpty && !password.isEmpty
        let previousUserID = signedInUserID ?? messagePresetCacheAccount?.userID ?? pushArchive.account?.userID
        let requiresHealthCheck = !hasValidatedConnection || hadRequestedCredentials
        if hadRequestedCredentials { setMessagePresetCacheAccount(nil) }
        configurePushArchive(hadRequestedCredentials ? nil : pushArchive.account)
        phase = .connecting
        hasPendingSync = true
        if pendingTaskPush != nil { Task { await openPendingTaskPush() } }
        do {
            let entryClient = try APIClient(serverAddress: requestedServerAddress)
            let resolvedBaseURL: URL
            let cachedResolvedBaseURL: URL?
            if hasResolvedServerAddress, let resolvedServerAddress {
                cachedResolvedBaseURL = try APIClient(serverAddress: resolvedServerAddress).baseURL
            } else {
                cachedResolvedBaseURL = nil
            }
            let cachedAddressIsRedirectTarget = cachedResolvedBaseURL != nil
                && cachedResolvedBaseURL != entryClient.baseURL
            if let cachedResolvedBaseURL, !(refreshEntryAddress && cachedAddressIsRedirectTarget) {
                resolvedBaseURL = cachedResolvedBaseURL
            } else {
                resolvedBaseURL = try await entryClient.resolvedBaseURL()
            }
            guard isCurrentConnectionRequest(
                generation: generation,
                requestedServerAddress: requestedServerAddress,
                requestedUsername: requestedUsername
            ) else {
                finishSupersededConnectionIfNeeded(generation: generation)
                return
            }
            if resolvedServerAddress != resolvedBaseURL.absoluteString {
                setMessagePresetCacheAccount(nil)
            }
            resolvedServerAddress = resolvedBaseURL.absoluteString
            let client = try makeClient(
                serverAddress: resolvedBaseURL.absoluteString,
                notifyUnauthorized: false
            )
            async let healthRequest = client.health()
            let validatedHealth = requiresHealthCheck ? try await healthRequest : nil
            if let validatedHealth {
                try validateHealth(validatedHealth)
            }
            let principal: AuthPrincipal
            do {
                principal = try await client.currentUser()
            } catch {
                guard hadRequestedCredentials else {
                    if (error as? APIError)?.httpStatusCode == 503,
                       let response = try? await healthRequest {
                        try validateHealth(response)
                    }
                    throw error
                }
                guard isCurrentConnectionRequest(
                    generation: generation,
                    requestedServerAddress: requestedServerAddress,
                    requestedUsername: requestedUsername
                ) else {
                    finishSupersededConnectionIfNeeded(generation: generation)
                    return
                }
                principal = try await client.login(username: requestedUsername, password: password)
            }
            guard isCurrentConnectionRequest(
                generation: generation,
                requestedServerAddress: requestedServerAddress,
                requestedUsername: requestedUsername
            ) else {
                finishSupersededConnectionIfNeeded(generation: generation)
                return
            }
            if principal.user.mustChangePassword {
                throw APIError(summary: "需要修改密码", detail: "该账号使用临时密码，请先在 Web 页面修改密码后再连接 iOS。")
            }
            let changedUser = previousUserID != nil && previousUserID != principal.user.id
            if hadRequestedCredentials || changedUser {
                lastSyncFailureMessage = nil
            }
            if changedUser {
                agents = []
                jobs = []
                aiProviderCatalogSnapshot = []
                graphJobStates = [:]
                optimisticJobExecutions = [:]
                nextCursor = nil
                hasMoreJobs = false
                rotateCredentialCacheNamespace()
            }
            serverAddress = entryClient.baseURL.absoluteString
            resolvedServerAddress = client.baseURL.absoluteString
            hasResolvedServerAddress = true
            csrfToken = principal.csrfToken
            permissions = Set(principal.permissions)
            signedInUserID = principal.user.id
            setMessagePresetCacheAccount(permissions.contains("message-presets.read")
                ? .init(serverAddress: client.baseURL.absoluteString, userID: principal.user.id)
                : nil)
            username = principal.user.username
            password = ""
            defaults.set(serverAddress, forKey: StorageKey.serverAddress)
            defaults.set(resolvedServerAddress, forKey: StorageKey.resolvedServerAddress)
            defaults.set(
                StorageKey.connectionIdentity(for: serverAddress),
                forKey: StorageKey.resolvedServerAddressEntryIdentity
            )
            defaults.set(username, forKey: StorageKey.username)
            defaults.set(true, forKey: StorageKey.connectionValidated)
            recordCurrentServerBookmark()
            if let validatedHealth { health = validatedHealth }
            if !isRunningUITests {
                if permissions.contains("job.read") {
                    let account = PushArchiveAccount(serverAddress: serverAddress, userID: principal.user.id)
                    defaults.set(try JSONEncoder().encode(account), forKey: StorageKey.pushArchiveAccount)
                    configurePushArchive(account, client: try makeClient())
                } else {
                    defaults.removeObject(forKey: StorageKey.pushArchiveAccount)
                    configurePushArchive(nil)
                }
                taskPush.connect(
                    serverAddress: serverAddress, userID: principal.user.id,
                    client: try makeClient(notifyUnauthorized: false), language: AppLanguage.currentLocale.identifier
                )
            }
            phase = .connected
            connectionRevision &+= 1
            async let dashboardSync: Void = refreshDashboard(
                userInitiated: false,
                presentFailure: true,
                disconnectOnFailure: false
            )
            if !requiresHealthCheck {
                do {
                    let response = try await healthRequest
                    guard generation == connectionGeneration, !Task.isCancelled else { return }
                    try validateHealth(response)
                    health = response
                } catch {
                    guard generation == connectionGeneration, !Task.isCancelled else { return }
                    recordSyncFailure(error)
                    if (error as? APIError)?.isRetryableConnectionFailure != true {
                        present(error)
                    }
                }
            }
            await dashboardSync
        } catch {
            guard generation == connectionGeneration else { return }
            if Task.isCancelled {
                finishSupersededConnectionIfNeeded(generation: generation)
                return
            }
            if let apiError = error as? APIError,
               apiError.httpStatusCode == 401,
               !hadRequestedCredentials {
                await handleUnauthorized(
                    apiError,
                    requestGeneration: generation,
                    requestConnectionIdentity: StorageKey.connectionIdentity(for: serverAddress)
                )
                return
            }
            handleSyncFailure(
                error,
                presentToUser: taskPushDestination == nil && !hasDashboardContent,
                disconnect: true
            )
        }
    }

    private func validateHealth(_ health: HealthResponse) throws {
        guard health.authState != "ready" else { return }
        let stateDetail = health.authError.flatMap { $0.isEmpty ? nil : $0 }.map { "\n\n\($0)" } ?? ""
        throw APIError(
            summary: health.authState == "uninitialized" ? "Quartet 尚未初始化" : "认证配置需要恢复",
            detail: "请先在 Web 页面完成管理员初始化或恢复认证配置。\(stateDetail)"
        )
    }

    func refreshDashboard(
        userInitiated: Bool = true,
        presentFailure: Bool = false,
        clearCachedSnapshot: Bool = false,
        disconnectOnFailure: Bool = true
    ) async {
        if isRunningUITests {
            lastSuccessfulSyncAt = Date()
            lastSyncFailureMessage = nil
            isDataStale = false
            hasPendingSync = false
            return
        }
        guard phase != .connecting || presentFailure else { return }
        guard phase != .disconnected, !isLeavingConnection else { return }
        let generation = beginDashboardRequest()
        let agentID = selectedAgentID
        let excludeScheduled = hideScheduledJobs
        isRefreshing = true
        defer {
            if dashboardGeneration == generation {
                dashboardRefreshTask = nil
                isRefreshing = false
            }
        }
        await cacheStore.advanceGeneration(
            to: generation,
            clearingExistingCache: clearCachedSnapshot
        )
        guard isCurrentDashboardRequest(generation: generation, agentID: agentID) else { return }

        let refreshTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performDashboardRefresh(
                generation: generation,
                agentID: agentID,
                excludeScheduled: excludeScheduled,
                presentFailure: userInitiated || presentFailure,
                disconnectOnFailure: disconnectOnFailure
            )
        }
        dashboardRefreshTask = refreshTask
        await withTaskCancellationHandler {
            await refreshTask.value
        } onCancel: {
            refreshTask.cancel()
        }

    }

    private func performDashboardRefresh(
        generation: UInt64,
        agentID: String?,
        excludeScheduled: Bool,
        presentFailure: Bool,
        disconnectOnFailure: Bool
    ) async {
        var failureAgentID = agentID
        do {
            let client = try makeClient()
            async let agentRequest = client.agents()
            async let visibleJobsRequest = client.jobs(
                agentID: agentID,
                limit: 100,
                excludeScheduled: excludeScheduled
            )
            let (agentResponse, requestedVisibleJobsResponse) = try await (
                agentRequest,
                visibleJobsRequest
            )
            guard isCurrentDashboardRequest(generation: generation, agentID: agentID) else { return }

            agents = agentResponse.agents
            var visibleJobsResponse = requestedVisibleJobsResponse
            if let agentID, !agents.contains(where: { $0.id == agentID }) {
                self.selectedAgentID = nil
                defaults.removeObject(forKey: StorageKey.selectedAgentID)
                jobs = []
                nextCursor = nil
                hasMoreJobs = false
                await cacheStore.clear()
                failureAgentID = nil
                visibleJobsResponse = try await client.jobs(
                    agentID: nil,
                    limit: 100,
                    excludeScheduled: excludeScheduled
                )
                guard isCurrentDashboardRequest(generation: generation, agentID: nil) else { return }
            }
            applyFirstPage(visibleJobsResponse)
            markSyncSucceeded()
            let cacheSnapshot = dashboardCacheSnapshot()
            await cacheStore.save(
                cacheSnapshot,
                generation: generation
            )
        } catch {
            guard isCurrentDashboardRequest(generation: generation, agentID: failureAgentID),
                  !Task.isCancelled else { return }
            handleSyncFailure(
                error,
                presentToUser: presentFailure && taskPushDestination == nil,
                disconnect: disconnectOnFailure
            )
        }
    }

    func selectAgent(_ id: String?) async {
        guard selectedAgentID != id else { return }
        selectedAgentID = id
        if isRunningUITests {
            jobs = filteredUITestJobs(agentID: id)
            return
        }
        if let id {
            defaults.set(id, forKey: StorageKey.selectedAgentID)
        } else {
            defaults.removeObject(forKey: StorageKey.selectedAgentID)
        }
        jobs = []
        nextCursor = nil
        hasMoreJobs = false
        await refreshDashboard(userInitiated: false, clearCachedSnapshot: true)
    }

    func setHideScheduledJobs(_ hidden: Bool) async {
        guard hideScheduledJobs != hidden else { return }
        hideScheduledJobs = hidden
        defaults.set(hidden, forKey: StorageKey.hideScheduledJobs)
        if isRunningUITests {
            jobs = filteredUITestJobs(agentID: selectedAgentID)
            return
        }
        jobs = []
        nextCursor = nil
        hasMoreJobs = false
        await refreshDashboard(userInitiated: false, clearCachedSnapshot: true)
    }

    func setAppLanguage(_ language: AppLanguage) {
        guard appLanguage != language else { return }
        defaults.set(language.rawValue, forKey: StorageKey.appLanguage)
        appLanguage = language
        taskPush.setLanguage(AppLanguage.currentLocale.identifier)
    }

    func reloadJobs() async {
        guard !isRunningUITests else { return }
        guard phase == .connected, !isRefreshing else { return }
        await refreshDashboard(userInitiated: false)
    }

    func pollDashboard() async {
        guard !isRunningUITests,
              phase == .connected,
              !isLeavingConnection,
              !isWaitingForReconnect,
              !isRefreshing,
              !isLoadingMore,
              !isDashboardPolling else { return }

        let generation = dashboardGeneration
        let agentID = selectedAgentID
        let excludeScheduled = hideScheduledJobs
        let scope = DashboardPollScope(
            connectionIdentity: StorageKey.connectionIdentity(for: serverAddress),
            agentID: agentID,
            excludeScheduled: excludeScheduled
        )
        let etag = dashboardPollScope == scope ? dashboardPollETag : nil
        isDashboardPolling = true
        defer { isDashboardPolling = false }

        do {
            let result = try await makeClient().pollJobs(
                agentID: agentID,
                limit: 100,
                excludeScheduled: excludeScheduled,
                etag: etag
            )
            guard isCurrentDashboardRequest(generation: generation, agentID: agentID) else { return }

            dashboardPollScope = scope
            switch result {
            case .notModified(let responseETag):
                dashboardPollETag = responseETag
            case .updated(let response, let responseETag):
                dashboardPollETag = responseETag
                applyPolledFirstPage(response)
                let cacheSnapshot = dashboardCacheSnapshot()
                await cacheStore.save(cacheSnapshot, generation: generation)
            }
            markSyncSucceeded()
        } catch {
            guard isCurrentDashboardRequest(generation: generation, agentID: agentID),
                  !Task.isCancelled else { return }
            handleSyncFailure(error, presentToUser: false, disconnect: false)
        }
    }

    func fetchSystemStats() async throws -> SystemStatsReport {
        if isRunningUITests {
            return SystemStatsReport(
                hostname: "Quartet Mac", sampledAt: ISO8601DateFormatter().string(from: Date()),
                cpu: SystemCPUStats(model: "Apple M4", logicalCores: 10, usagePercent: 23.7),
                memory: SystemMemoryStats(
                    totalBytes: 25_769_803_776, usedBytes: 10_737_418_240,
                    availableBytes: 15_032_385_536, usagePercent: 41.7
                ),
                disk: SystemDiskStats(
                    path: "/System/Volumes/Data", totalBytes: 1_000_000_000_000,
                    usedBytes: 627_000_000_000, availableBytes: 373_000_000_000, usagePercent: 62.7
                ),
                dataDisk: SystemDiskStats(
                    path: "/Volumes/QuartetData/Memory", totalBytes: 2_000_000_000_000,
                    usedBytes: 850_000_000_000, availableBytes: 1_150_000_000_000, usagePercent: 42.5
                ),
                errors: []
            )
        }
        return try await makeClient().systemStats()
    }

    func fetchUsageStats(
        from: String?,
        to: String?,
        allTime: Bool,
        compareWithPrevious: Bool,
        dashboard: Bool = false,
        agentId: String? = nil,
        aiProviderId: String? = nil,
        pastDay: Bool = false
    ) async throws -> UsageStatsReport {
        if isRunningUITests {
            var report = uiTestUsageStats(from: from, to: to)
            if dashboard {
                report.dashboard = uiTestUsageDashboard(report, agentId: agentId, pastDay: pastDay)
            } else {
                report = uiTestActivityStats(report, agentId: agentId, aiProviderId: aiProviderId,
                                             pastDay: pastDay, compare: compareWithPrevious)
            }
            report.aiProviders = ["codex": UsageDashboardAIProvider(displayName: "Codex", iconUrl: nil)]
            report.aiProviderIds = ["codex"]
            report.agents = agents.map { UsageDashboardAgent(id: $0.id, title: $0.displayName) }
            return report
        }
        return try await makeClient().usageStats(
            from: from,
            to: to,
            allTime: allTime,
            compareWithPrevious: compareWithPrevious,
            dashboard: dashboard,
            agentId: agentId,
            aiProviderId: aiProviderId,
            pastDay: pastDay
        )
    }

    func loadMoreJobs() async {
        guard phase == .connected,
              hasMoreJobs,
              !isRefreshing,
              !isLoadingMore,
              let nextCursor else { return }
        let generation = dashboardGeneration
        let agentID = selectedAgentID
        let excludeScheduled = hideScheduledJobs
        isLoadingMore = true
        let pageTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performLoadMoreJobs(
                generation: generation,
                agentID: agentID,
                cursor: nextCursor,
                excludeScheduled: excludeScheduled
            )
        }
        loadMoreTask = pageTask
        await withTaskCancellationHandler {
            await pageTask.value
        } onCancel: {
            pageTask.cancel()
        }
        if dashboardGeneration == generation, selectedAgentID == agentID {
            loadMoreTask = nil
            isLoadingMore = false
        }
    }

    private func performLoadMoreJobs(
        generation: UInt64,
        agentID: String?,
        cursor: String,
        excludeScheduled: Bool
    ) async {
        do {
            let response = try await makeClient().jobs(
                agentID: agentID,
                cursor: cursor,
                excludeScheduled: excludeScheduled
            )
            guard isCurrentPageRequest(
                generation: generation,
                agentID: agentID,
                cursor: cursor
            ) else { return }

            let existingIDs = Set(jobs.map(\.id))
            jobs.append(contentsOf: response.jobs.filter { !existingIDs.contains($0.id) })
            self.nextCursor = response.nextCursor
            hasMoreJobs = response.hasMore
            let cacheSnapshot = dashboardCacheSnapshot()
            await cacheStore.save(
                cacheSnapshot,
                generation: generation
            )
        } catch {
            guard isCurrentDashboardRequest(generation: generation, agentID: agentID),
                  !Task.isCancelled else { return }
            present(error)
        }
    }

    func latestConversationJob(in agentID: String, excluding unavailableJobID: String?) async throws -> JobSummary? {
        func isCandidate(_ job: JobSummary) -> Bool {
            job.agentId == agentID && job.id != unavailableJobID && job.scheduleId?.isEmpty != false
                && (job.mode ?? "interactive") == "interactive" && job.sessionCount > 0
        }
        func isNewer(_ job: JobSummary, than other: JobSummary) -> Bool {
            job.updatedAt == other.updatedAt ? job.id < other.id : job.updatedAt > other.updatedAt
        }

        if isRunningUITests {
            return uiTestJobs.filter(isCandidate).min(by: isNewer)
        }

        let client = try makeClient()
        var cursor: String?
        var cursors: Set<String> = []
        var latest: JobSummary?

        while true {
            try Task.checkCancellation()
            let page = try await client.jobs(agentID: agentID, cursor: cursor, limit: 100, excludeScheduled: true)
            for job in page.jobs where isCandidate(job) {
                if let best = latest {
                    if isNewer(job, than: best) { latest = job }
                } else {
                    latest = job
                }
                // Pinned jobs come first. The unpinned portion is already sorted by recency.
                if (job.pinnedAt ?? 0) <= 0 { return latest }
            }
            guard page.hasMore else { return latest }
            guard let next = page.nextCursor, !next.isEmpty, cursors.insert(next).inserted else {
                throw APIError(summary: "无法打开对话", detail: "GET /api/v1/job/list: invalid pagination cursor (agentId=\(agentID), cursor=\(cursor ?? ""), nextCursor=\(page.nextCursor ?? ""))")
            }
            cursor = next
        }
    }

    func jobDetail(id: String) async throws -> JobDetail {
        if isRunningUITests {
            return try uiTestJobDetail(id: id)
        }
        return try await makeClient().job(id: id)
    }

    func shareJob(id: String) async throws -> String {
#if DEBUG
        if isRunningUITests {
            return "ui-test-share-token"
        }
#endif
        return try await makeClient().shareJob(id: id).shareToken
    }

    func graphRunStatus(jobID: String) async throws -> GraphRunStatusResponse {
        if isRunningUITests {
            return uiTestGraphRunStatus(jobID: jobID)
        }
        return try await makeClient().graphRunStatus(jobID: jobID)
    }

    func updateGraphRunVersion(jobID: String, config: GraphConfig) async throws -> GraphRunActionResponse {
#if DEBUG
        if isRunningUITests {
            return GraphRunActionResponse(run: uiTestGraphRunStatus(jobID: jobID).run)
        }
#endif
        return try await makeClient().updateGraphRunVersion(jobID: jobID, config: config)
    }

    func performGraphAction(jobID: String, action: String) async throws -> GraphRunActionResponse {
        if isRunningUITests {
            return GraphRunActionResponse(run: uiTestGraphRunStatus(jobID: jobID).run)
        }
        return try await makeClient().graphRunAction(jobID: jobID, action: action)
    }

    func refreshGraphStatus(jobID: String) async {
        do {
            let response = try await makeClient().graphRunStatus(jobID: jobID)
            guard let job = jobSummary(id: jobID) else { return }
            applyGraphStatus(job: job, response: response)
        } catch {
            // Fall back to the fresh Job status instead of allowing an older
            // detailed Graph state to override it indefinitely.
            graphJobStates.removeValue(forKey: jobID)
        }
    }

    func observeGraphStatus(job: JobSummary, response: GraphRunStatusResponse) {
        applyGraphStatus(job: job, response: response)
    }

    func refreshGraphStatusIfNeeded(for job: JobSummary, force: Bool = false) async {
        guard job.mode == "graph" else { return }
        if !force,
           let current = graphJobStates[job.id],
           current.jobUpdatedAt >= job.updatedAt,
           Date().timeIntervalSince(current.updatedAt) < 10 {
            return
        }
        await refreshGraphStatus(jobID: job.id)
    }

    func jobSummary(id: String) -> JobSummary? {
        jobs.first(where: { $0.id == id })
    }

    /// Mirrors an authoritative title observed by a Job screen into the shared dashboard state.
    /// The optimistic copies must move together with the visible row; otherwise a later execution
    /// reconciliation or cache save can restore the placeholder title used when the Job was created.
    func synchronizeJobTitle(id: String, title: String, fallback: JobSummary) {
        guard !title.isEmpty else { return }

        var fallbackForVisibleList = fallback.updating(title: title)
        if let optimistic = optimisticJobExecutions[id] {
            let synchronizedDisplay = optimistic.display.updating(title: title)
            optimisticJobExecutions[id] = OptimisticJobExecution(
                baseline: optimistic.baseline.updating(title: title),
                display: synchronizedDisplay,
                startedAt: optimistic.startedAt
            )
            fallbackForVisibleList = synchronizedDisplay
        }

        if let index = jobs.firstIndex(where: { $0.id == id }) {
            guard jobs[index].title != title else { return }
            jobs[index] = jobs[index].updating(title: title)
        } else {
            upsertVisibleJob(fallbackForVisibleList)
        }
    }

    func displayedStatus(for job: JobSummary) -> String {
        if optimisticJobExecutions[job.id] != nil {
            return "running"
        }
        guard let graphState = graphJobStates[job.id],
              graphState.jobUpdatedAt >= job.updatedAt else {
            return job.status
        }
        return graphState.status
    }

    func displayedStatusLabel(for job: JobSummary) -> String {
        statusLabel(displayedStatus(for: job))
    }

    func graphState(for jobID: String) -> GraphJobState? {
        graphJobStates[jobID]
    }

    func aiProviderCatalog() async throws -> [AIProviderSummary] {
        let generation = connectionGeneration
        let catalog: [AIProviderSummary]
        if isRunningUITests {
            catalog = [
                AIProviderSummary(
                    aiProviderId: "trae",
                    type: "trae",
                    modelId: "gpt-5.6",
                    displayName: "TraeCode",
                    availability: "available",
                    available: true,
                    refreshing: false,
                    error: nil,
                    models: AIProviderModelState(
                        availableModels: [
                            AIProviderModel(modelId: "gpt-5.6", name: "GPT-5.6", description: "默认模型"),
                            AIProviderModel(modelId: "gpt-5.4", name: "GPT-5.4", description: "快速模型")
                        ],
                        currentModelId: "gpt-5.6"
                    ),
                    thoughtLevels: AIProviderThoughtLevelState(
                        availableThoughtLevels: [
                            AIProviderOption(id: "low", name: "快速", description: nil),
                            AIProviderOption(id: "medium", name: "标准", description: nil),
                            AIProviderOption(id: "high", name: "深入", description: nil)
                        ],
                        currentThoughtLevelId: "medium"
                    )
                )
            ]
        } else {
            catalog = try await makeClient().aiProviders().aiProviderList
        }
        guard generation == connectionGeneration, !Task.isCancelled else { throw CancellationError() }
        aiProviderCatalogSnapshot = catalog
        return catalog
    }

    func refreshAIProviderCatalog() async {
        let generation = connectionGeneration
        do {
            _ = try await aiProviderCatalog()
        } catch {
            guard generation == connectionGeneration, !Task.isCancelled else { return }
            present(error)
        }
    }

    func codexAccountDidChange() {
        codexAccountGeneration &+= 1
        AIProviderUsageSummaryStore.shared.invalidateCodex(namespace: serverAddress)
    }

    func managedAIProviderCatalogItems() async throws -> [AIProviderCatalogItem] {
#if DEBUG
        if isRunningUITests { return try uiTestManagedAIProviderCatalogItems() }
#endif
        let client = try makeClient()
        async let active = client.aiProviderCatalogItems()
        async let deleted = client.deletedAIProviderCatalogItems()
        let (activeResponse, deletedResponse) = try await (active, deleted)
        return (activeResponse.aiProviders ?? []) + (deletedResponse.aiProviders ?? [])
    }

    func managedAIProviderVersions(force: Bool) async throws -> AIProviderVersionCheckResponse {
#if DEBUG
        if isRunningUITests { return try uiTestManagedAIProviderVersions() }
#endif
        return try await makeClient().aiProviderVersionCheck(force: force)
    }

    func upgradeManagedAIProvider(aiProviderID: String, client: APIClient? = nil) async throws -> AIProviderInstallResponse {
#if DEBUG
        if isRunningUITests { return try uiTestManagedAIProviderUpgrade(aiProviderID: aiProviderID) }
#endif
        return try await (client ?? makeClient()).upgradeAIProvider(aiProviderID: aiProviderID)
    }

    func aiProviderPreferences() async throws -> [String: AIProviderPreferences] {
        if isRunningUITests {
            return [
                "trae": AIProviderPreferences(
                    favoriteModelIDs: ["gpt-5.6"],
                    defaultModelID: "gpt-5.4",
                    defaultMode: "default",
                    defaultThoughtLevel: "medium"
                )
            ]
        }
        let response = try await makeClient().aiProviderPreferences()
        guard response.code == 0 else {
            throw APIError(
                summary: "无法读取 AI 提供商默认设置",
                detail: "GET /api/v1/config/settings/get 返回 code=\(response.code)。"
            )
        }
        return response.settings?.aiProviderPreferences ?? [:]
    }

    func aiProviderEnvironmentSettings() async throws -> [String: [AIProviderEnvironmentItem]] {
        if isRunningUITests { return [:] }
        let response = try await makeClient().aiProviderPreferences()
        guard response.code == 0 else {
            throw APIError(
                summary: "无法读取 AI 提供商环境变量",
                detail: "GET /api/v1/config/settings/get 返回 code=\(response.code)。"
            )
        }
        return response.settings?.acpEnvVars ?? [:]
    }

    var canLoadMessagePresets: Bool {
        !isLeavingConnection && (messagePresetCacheAccount != nil || isRunningUITests)
    }

    func refreshMessagePresets(agentID: String?) {
        guard canLoadMessagePresets, let agentID, !agentID.isEmpty,
              messagePresetRequests[agentID] == nil else { return }
        let account = messagePresetCacheAccount
        let cached = messagePresetSnapshots[agentID] ?? MessagePresetSnapshot()
        guard phase == .connected || !cached.hydrated else { return }
        let now = ContinuousClock.now
        if let refreshAfter = cached.refreshAfter, now < refreshAfter { return }

        let generation = connectionGeneration
        // 关闭弹窗时让请求继续完成，重新打开可复用同一个请求或结果。
        messagePresetRequests[agentID] = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            defer {
                if !Task.isCancelled { messagePresetRequests[agentID] = nil }
            }
            var snapshot = cached
            var localErrors: [String] = []
            if let account, !snapshot.hydrated {
                var cachedGlobal: [MessagePreset]?
                do {
                    if snapshot.project == nil {
                        snapshot.project = try await messagePresetCacheStore.load(for: account, agentID: agentID)
                    }
                } catch {
                    localErrors.append(String(reflecting: error))
                }
                do {
                    if globalMessagePresetSnapshot == nil {
                        cachedGlobal = try await messagePresetCacheStore.load(for: account)
                    }
                } catch {
                    localErrors.append(String(reflecting: error))
                }
                guard generation == connectionGeneration, !Task.isCancelled else { return }
                if globalMessagePresetSnapshot == nil { globalMessagePresetSnapshot = cachedGlobal }
                snapshot.hydrated = true
                snapshot.errors = localErrors
                messagePresetSnapshots[agentID] = snapshot
            }
            guard phase == .connected, isInForeground else { return }

            do {
                let response = try await fetchEffectiveMessagePresets(agentID: agentID)
                guard generation == connectionGeneration, !Task.isCancelled else { return }
                let errors = response.errors ?? []
                let project = errors.contains { $0.scope == "project" } ? nil : response.project
                var global: [MessagePreset]?
                if !errors.contains(where: { $0.scope == "global" }),
                   globalMessagePresetsRefreshedAt.map({ now >= $0 }) ?? true {
                    global = response.global
                    globalMessagePresetsRefreshedAt = now
                }
                snapshot.project = project ?? snapshot.project
                snapshot.errors = errors.map { [$0.scope, $0.file, $0.error].filter { !$0.isEmpty }.joined(separator: "\n") }
                snapshot.unavailable = false
                snapshot.refreshAfter = errors.isEmpty ? now.advanced(by: Self.messagePresetsRefreshInterval) : nil
                if let account {
                    let updates: [(String?, [MessagePreset]?)] = [(nil, global), (agentID, project)]
                    for (id, messages) in updates {
                        guard let messages else { continue }
                        do {
                            try await messagePresetCacheStore.save(messages, for: account, agentID: id)
                        } catch {
                            localErrors.append(String(reflecting: error))
                        }
                    }
                }
                guard generation == connectionGeneration, !Task.isCancelled else { return }
                if let global, globalMessagePresetsRefreshedAt == now {
                    globalMessagePresetSnapshot = global
                }
            } catch {
                guard generation == connectionGeneration, !Task.isCancelled else { return }
                if let error = error as? APIError {
                    let details = "\(error.summary)\n\n\(error.detail)"
                    if error.httpStatusCode == 403 {
                        setMessagePresetCacheAccount(nil)
                        messagePresetSnapshots[agentID] = MessagePresetSnapshot(errors: [details], unavailable: true)
                        return
                    }
                    if let status = error.httpStatusCode, [401, 404].contains(status) {
                        snapshot.project = nil
                        snapshot.unavailable = true
                    }
                    snapshot.errors = [details]
                    if error.httpStatusCode == 404, let account {
                        do {
                            try await messagePresetCacheStore.remove(for: account, agentID: agentID)
                        } catch {
                            localErrors.append(String(reflecting: error))
                        }
                    }
                } else {
                    snapshot.errors = [String(reflecting: error)]
                }
                snapshot.refreshAfter = nil
            }
            guard generation == connectionGeneration, !Task.isCancelled else { return }
            snapshot.errors.append(contentsOf: localErrors)
            messagePresetSnapshots[agentID] = snapshot
        }
    }

    private func fetchEffectiveMessagePresets(agentID: String) async throws -> EffectiveMessagePresetsResponse {
        if isRunningUITests {
            return EffectiveMessagePresetsResponse(
                code: 0,
                agentId: agentID,
                project: uiTestMessagePresetScope(key: "agent:\(agentID)").config.messages ?? [],
                global: uiTestMessagePresetScope(key: "global").config.messages ?? [],
                errors: []
            )
        }
        return try await makeClient().effectiveMessagePresets(agentID: agentID)
    }

    private func cancelMessagePresetRequests() {
        for task in messagePresetRequests.values { task.cancel() }
        messagePresetRequests.removeAll()
    }

    private func setMessagePresetCacheAccount(_ account: MessagePresetCacheStore.Account?) {
        if messagePresetCacheAccount != account || account == nil {
            cancelMessagePresetRequests()
            messagePresetSnapshots.removeAll()
            globalMessagePresetSnapshot = nil
            globalMessagePresetsRefreshedAt = nil
        }
        messagePresetCacheAccount = account
        defaults.set(account?.userID, forKey: StorageKey.messagePresetCacheUserID)
    }

    private func invalidateMessagePresets(agentID: String? = nil, savedMessages: [MessagePreset]? = nil) async {
        guard canLoadMessagePresets else { return }
        if let agentID {
            messagePresetRequests.removeValue(forKey: agentID)?.cancel()
            var snapshot = messagePresetSnapshots[agentID] ?? MessagePresetSnapshot()
            snapshot.refreshAfter = nil
            if let savedMessages {
                snapshot.project = savedMessages
                snapshot.unavailable = false
                snapshot.errors = []
            }
            messagePresetSnapshots[agentID] = snapshot
        } else {
            cancelMessagePresetRequests()
            for id in messagePresetSnapshots.keys {
                messagePresetSnapshots[id]?.refreshAfter = nil
            }
            if let savedMessages {
                globalMessagePresetSnapshot = savedMessages
                globalMessagePresetsRefreshedAt = .now
            }
        }
        messagePresetsRevision &+= 1
        guard let savedMessages, let account = messagePresetCacheAccount else { return }
        let generation = connectionGeneration
        do {
            try await messagePresetCacheStore.save(savedMessages, for: account, agentID: agentID)
        } catch is CancellationError {
            return
        } catch {
            if generation == connectionGeneration { present(error) }
        }
    }

    func globalMessagePresets() async throws -> MessagePresetScopeResponse {
        if isRunningUITests { return uiTestMessagePresetScope(key: "global") }
        let response = try await makeClient().globalMessagePresets()
        guard response.code == 0 else {
            throw APIError(
                summary: "无法读取全部项目的预置消息",
                detail: "GET /api/v1/config/message-presets/global 返回 code=\(response.code)。"
            )
        }
        return response
    }

    func agentMessagePresets(agentID: String) async throws -> MessagePresetScopeResponse {
        if isRunningUITests { return uiTestMessagePresetScope(key: "agent:\(agentID)") }
        let response = try await makeClient().agentMessagePresets(agentID: agentID)
        guard response.code == 0 else {
            throw APIError(
                summary: "无法读取项目预置消息",
                detail: "GET /api/v1/config/message-presets/agents/\(agentID) 返回 code=\(response.code)。"
            )
        }
        return response
    }

    func orphanMessagePresets() async throws -> ListOrphanMessagePresetsResponse {
        if isRunningUITests {
            return ListOrphanMessagePresetsResponse(code: 0, configs: [], errors: [])
        }
        let response = try await makeClient().orphanMessagePresets()
        guard response.code == 0 else {
            throw APIError(
                summary: "无法读取未绑定的预置消息配置",
                detail: "GET /api/v1/config/message-presets/orphans 返回 code=\(response.code)。"
            )
        }
        return response
    }

    func saveGlobalMessagePresets(
        revision: String,
        messages: [MessagePreset]
    ) async throws -> MessagePresetScopeResponse {
        let generation = connectionGeneration
        let response: MessagePresetScopeResponse
        if isRunningUITests {
            response = uiTestSaveMessagePresets(key: "global", messages: messages)
        } else {
            response = try await makeClient().saveGlobalMessagePresets(revision: revision, messages: messages)
        }
        guard response.code == 0 else {
            throw APIError(
                summary: "无法保存全部项目的预置消息",
                detail: "PUT /api/v1/config/message-presets/global 返回 code=\(response.code)。"
            )
        }
        if generation == connectionGeneration {
            await invalidateMessagePresets(savedMessages: response.config.messages ?? [])
        }
        return response
    }

    func saveAgentMessagePresets(
        agentID: String,
        revision: String,
        messages: [MessagePreset]
    ) async throws -> MessagePresetScopeResponse {
        let generation = connectionGeneration
        let response: MessagePresetScopeResponse
        if isRunningUITests {
            response = uiTestSaveMessagePresets(key: "agent:\(agentID)", messages: messages)
        } else {
            response = try await makeClient().saveAgentMessagePresets(
                agentID: agentID,
                revision: revision,
                messages: messages
            )
        }
        guard response.code == 0 else {
            throw APIError(
                summary: "无法保存项目预置消息",
                detail: "PUT /api/v1/config/message-presets/agents/\(agentID) 返回 code=\(response.code)。"
            )
        }
        if generation == connectionGeneration {
            await invalidateMessagePresets(agentID: agentID, savedMessages: response.config.messages ?? [])
        }
        return response
    }

    func deleteOrphanMessagePresets(agentID: String, revision: String) async throws {
        if isRunningUITests { return }
        let response = try await makeClient().deleteOrphanMessagePresets(
            agentID: agentID,
            revision: revision
        )
        guard response.code == 0 else {
            throw APIError(
                summary: "无法删除未绑定的预置消息配置",
                detail: "DELETE /api/v1/config/message-presets/orphans/\(agentID) 返回 code=\(response.code)。"
            )
        }
    }

    func rebindOrphanMessagePresets(
        agentID: String,
        revision: String,
        targetAgentID: String
    ) async throws {
        if isRunningUITests { return }
        let generation = connectionGeneration
        let response = try await makeClient().rebindOrphanMessagePresets(
            agentID: agentID,
            revision: revision,
            targetAgentID: targetAgentID
        )
        guard response.code == 0 else {
            throw APIError(
                summary: "无法重新绑定未绑定的预置消息配置",
                detail: "POST /api/v1/config/message-presets/orphans/\(agentID)/rebind 返回 code=\(response.code)。"
            )
        }
        if generation == connectionGeneration { await invalidateMessagePresets(agentID: targetAgentID) }
    }

    /// UI 测试模式下第一次读取某个配置范围时补一条示例数据，之后跟随本机保存结果。
    private func uiTestMessagePresetScope(key: String) -> MessagePresetScopeResponse {
        let isGlobal = key == "global"
        if uiTestMessagePresets[key] == nil {
            if isGlobal {
                uiTestMessagePresets[key] = (
                    revision: "ui-test-global-1",
                    messages: [
                        MessagePreset(
                            id: "ios-ui-test-global-preset",
                            name: "总结进展",
                            content: "请总结当前进展、遗留问题和下一步建议。"
                        )
                    ]
                )
            } else {
                uiTestMessagePresets[key] = (
                    revision: "ui-test-agent-1",
                    messages: [
                        MessagePreset(
                            id: "ios-ui-test-project-preset",
                            name: "检查当前改动",
                            content: "请检查当前Agent的改动并给出风险清单。"
                        )
                    ]
                )
            }
        }
        let stored = uiTestMessagePresets[key]
        return MessagePresetScopeResponse(
            code: 0,
            revision: stored?.revision ?? "missing",
            config: MessagePresetConfig(
                schemaVersion: 1,
                agentId: isGlobal ? nil : String(key.dropFirst("agent:".count)),
                agentTitle: nil,
                agentWorkdir: nil,
                messages: stored?.messages ?? []
            )
        )
    }

    private func uiTestSaveMessagePresets(
        key: String,
        messages: [MessagePreset]
    ) -> MessagePresetScopeResponse {
        let revision = "ui-test-\(UUID().uuidString)"
        uiTestMessagePresets[key] = (revision: revision, messages: messages)
        return uiTestMessagePresetScope(key: key)
    }

    // MARK: - 技能列表

    func skills(global: Bool, agentID: String) async throws -> SkillListResponse {
        if isRunningUITests {
            return SkillListResponse(
                code: 0,
                skills: uiTestSkillList(global: global, agentID: agentID),
                ready: true,
                error: nil
            )
        }
        let response = try await makeClient().skills(global: global, agentID: agentID)
        guard response.code == 0 else {
            throw APIError(
                summary: "无法读取技能列表",
                detail: "GET /api/v1/skills/list 返回 code=\(response.code)。"
            )
        }
        return response
    }

    func addSkill(
        package: String,
        global: Bool,
        agentID: String,
        aiProviders: [String]
    ) async throws -> String {
        if isRunningUITests {
            let key = uiTestSkillKey(global: global, agentID: agentID)
            var list = uiTestSkillList(global: global, agentID: agentID)
            let name = package.split(separator: "@").last.map(String.init) ?? package
            list.append(SkillInfo(
                name: name,
                path: "/ui-test/skills/\(name)",
                scope: global ? "global" : "project",
                aiProviders: aiProviders,
                source: package,
                sourceUrl: nil,
                sourceType: "github"
            ))
            uiTestSkills[key] = list
            return "ui test: installed \(package)"
        }
        let response = try await makeClient().addSkill(
            package: package,
            global: global,
            agentID: agentID,
            aiProviders: aiProviders
        )
        return try skillCommandOutput(response, operation: "POST /api/v1/skills/add")
    }

    func removeSkill(name: String, global: Bool, agentID: String) async throws -> String {
        if isRunningUITests {
            let key = uiTestSkillKey(global: global, agentID: agentID)
            uiTestSkills[key] = uiTestSkillList(global: global, agentID: agentID)
                .filter { $0.name != name }
            return "ui test: removed \(name)"
        }
        let response = try await makeClient().removeSkill(
            name: name,
            global: global,
            agentID: agentID
        )
        return try skillCommandOutput(response, operation: "POST /api/v1/skills/remove")
    }

    func updateSkills(global: Bool, agentID: String) async throws -> String {
        if isRunningUITests { return "ui test: updated 0 skill(s)" }
        let response = try await makeClient().updateSkills(global: global, agentID: agentID)
        return try skillCommandOutput(response, operation: "POST /api/v1/skills/update")
    }

    func findSkills(query: String) async throws -> [SkillFindResult] {
        if isRunningUITests {
            return [SkillFindResult(name: "vercel-labs/ai-provider-skills@pptx", installs: "209.3K", url: "")]
        }
        let response = try await makeClient().findSkills(query: query)
        guard response.code == 0 else {
            throw APIError(
                summary: "无法搜索技能",
                detail: "GET /api/v1/skills/find 返回 code=\(response.code)。"
            )
        }
        return response.results ?? []
    }

    func installProjectTools() async throws -> String {
        if isRunningUITests { return "ui test: quartet-cli and project skills installed" }
        let response = try await makeClient().installProjectTools()
        guard response.code == 0, let result = response.result else {
            throw APIError(
                summary: "无法安装 quartet-cli 和项目技能",
                detail: "POST /api/v1/skills/install-project-tools 返回 code=\(response.code)。"
            )
        }
        return result.output
    }

    /// 后端在失败时会把完整命令输出放进 `msg` 和 `output`，两者都要保留给用户。
    private func skillCommandOutput(_ response: SkillCommandResponse, operation: String) throws -> String {
        guard response.code == 0 else {
            let parts = [response.msg, response.output].compactMap { $0 }.filter { !$0.isEmpty }
            throw APIError(
                summary: "技能命令执行失败",
                detail: parts.isEmpty
                    ? "\(operation) 返回 code=\(response.code)。"
                    : "\(operation) 返回 code=\(response.code)。\n\n" + parts.joined(separator: "\n\n")
            )
        }
        return response.output ?? ""
    }

    private func uiTestSkillKey(global: Bool, agentID: String) -> String {
        global ? "global" : "agent:\(agentID)"
    }

    private func uiTestSkillList(global: Bool, agentID: String) -> [SkillInfo] {
        let key = uiTestSkillKey(global: global, agentID: agentID)
        if let stored = uiTestSkills[key] { return stored }
        let seeded: [SkillInfo] = global
            ? [SkillInfo(
                name: "quartet-workflow",
                path: "/ui-test/.agents/skills/quartet-workflow",
                scope: "global",
                aiProviders: ["Claude Code", "Codex"],
                source: "quartet/skill",
                sourceUrl: nil,
                sourceType: "local"
            )]
            : []
        uiTestSkills[key] = seeded
        return seeded
    }

    func userConfig() async throws -> UserConfig {
        if isRunningUITests { return uiTestUserConfigSnapshot() }
        let response = try await makeClient().settingsSnapshot()
        guard response.code == 0 else {
            let serverMessage = response.msg.map { "\n\n服务端消息：\n\($0)" } ?? ""
            throw APIError(
                summary: "无法读取用户配置",
                detail: "GET /api/v1/config/settings/get 返回 code=\(response.code)。\(serverMessage)"
            )
        }
        return UserConfig(snapshot: response.settings ?? [:])
    }

    /// 保存前重新读取整份 settings，只把本页负责的字段覆盖到最新快照上。这样用户
    /// 在页面停留期间，Web 端或其它设置页写入的配置不会被旧快照带回去覆盖。
    /// 返回本次实际提交的快照，供页面在不覆盖保存期间新编辑的前提下更新基线。
    func saveUserConfig(_ config: UserConfig) async throws -> UserConfig {
        if isRunningUITests {
            let saved = UserConfig(snapshot: config.mergedSnapshot)
            uiTestUserConfig = saved
            return saved
        }

        var latest = try await userConfig()
        latest.avatarURL = config.avatarURL
        latest.endHookScript = config.endHookScript
        latest.endHookSkipWhenWatched = config.endHookSkipWhenWatched
        let submitted = UserConfig(snapshot: latest.mergedSnapshot)
        let response = try await makeClient().saveSettingsSnapshot(submitted.snapshot)
        guard response.code == 0 else {
            let serverMessage = response.msg.map { "\n\n服务端消息：\n\($0)" } ?? ""
            throw APIError(
                summary: "无法保存用户配置",
                detail: "POST /api/v1/config/settings/save 返回 code=\(response.code)。\(serverMessage)"
            )
        }
        return submitted
    }

    /// UI 测试模式下第一次读取时补一份示例配置，之后跟随本机保存结果。快照里多留两个
    /// 不属于本页的键，用来验证保存时确实原样回传、没有被清空。
    private func uiTestUserConfigSnapshot() -> UserConfig {
        if let uiTestUserConfig { return uiTestUserConfig }
        let config = UserConfig(
            avatarURL: "https://example.com/avatar.png",
            endHookScript: "echo \"$QUARTET_JOB_TITLE 已完成\"",
            snapshot: [
                "username": .string("User"),
                "im_agent_id": .string("agent-studio"),
            ]
        )
        uiTestUserConfig = config
        return config
    }

    func relinkACPThoughtLevels(aiProviderType: String, modelID: String) async throws -> AIProviderThoughtLevelState {
        if isRunningUITests {
            return AIProviderThoughtLevelState(
                availableThoughtLevels: [AIProviderOption(id: "medium", name: "标准", description: nil)],
                currentThoughtLevelId: "medium"
            )
        }
        let response = try await makeClient().setACPConfig(SetACPConfigRequest(
            target: .model,
            aiProviderType: aiProviderType,
            model: modelID
        ))
        guard response.code == 0 else {
            throw APIError(
                summary: "无法刷新思考等级",
                detail: "POST /api/v1/ai-provider/config 返回 code=\(response.code)。"
            )
        }
        return response.thoughtLevels ?? AIProviderThoughtLevelState(
            availableThoughtLevels: [],
            currentThoughtLevelId: ""
        )
    }

    func setACPConfig(_ request: SetACPConfigRequest) async throws -> SetACPConfigResponse {
        if isRunningUITests {
            let models = AIProviderModelState(
                availableModels: [
                    AIProviderModel(modelId: "gpt-5.6", name: "GPT-5.6", description: "默认模型"),
                    AIProviderModel(modelId: "gpt-5.4", name: "GPT-5.4", description: "快速模型")
                ],
                currentModelId: request.model ?? "gpt-5.6"
            )
            let thoughtLevels = AIProviderThoughtLevelState(
                availableThoughtLevels: [
                    AIProviderOption(id: "low", name: "快速", description: nil),
                    AIProviderOption(id: "medium", name: "标准", description: nil),
                    AIProviderOption(id: "high", name: "深入", description: nil)
                ],
                currentThoughtLevelId: request.thoughtLevel ?? "medium"
            )
            return SetACPConfigResponse(
                code: 0,
                models: request.target == .model ? models : nil,
                thoughtLevels: thoughtLevels
            )
        }
        let response = try await makeClient().setACPConfig(request)
        guard response.code == 0 else {
            throw APIError(
                summary: "无法切换 AI 提供商配置",
                detail: "POST /api/v1/ai-provider/config 返回 code=\(response.code)。"
            )
        }
        return response
    }

    func createJob(request: CreateJobRequest) async throws -> String {
        if isRunningUITests {
            if uiTestScenario == "--ui-testing-delayed-create" {
                try await Task.sleep(for: .seconds(6))
            }
            hasPendingSync = true
            return "job-e2e-created"
        }
        let response = try await makeClient().createJob(request)
        hasPendingSync = true
        return response.jobId
    }

    var conversationHomeAccount: ConversationHomeAccount? {
        guard let userID = signedInUserID, let server = resolvedServerAddress else { return nil }
        return ConversationHomeAccount(serverAddress: server, userID: userID)
    }

    var lastHomeFileDirectory: String? {
        guard let account = conversationHomeAccount,
              let path = defaults.string(forKey: StorageKey.homeFileDirectory(for: account)),
              path.hasPrefix("/") else { return nil }
        return path
    }

    func rememberHomeFileDirectory(_ path: String) {
        guard let account = conversationHomeAccount else { return }
        defaults.set(path, forKey: StorageKey.homeFileDirectory(for: account))
    }

    var importedChatAttachments: [PendingUpload] {
        guard let account = conversationHomeAccount else { return [] }
        return importedChatDrafts.compactMap { $0.account == account ? $0.upload : nil }
    }

    func claimImportedChatAttachments() {
        guard let account = conversationHomeAccount,
              importedChatDrafts.contains(where: { $0.account == nil }) else { return }
        importedChatDrafts = importedChatDrafts.map { draft in
            draft.account == nil ? ImportedChatAttachment(account: account, upload: draft.upload) : draft
        }
        chatFileImportRevision &+= 1
    }

    func replaceImportedChatAttachment(id: UUID, with replacement: PendingUpload?) -> Bool {
        guard let account = conversationHomeAccount,
              let index = importedChatDrafts.firstIndex(where: { $0.account == account && $0.upload.id == id }) else { return false }
        if let replacement {
            importedChatDrafts[index].upload = replacement
        } else {
            importedChatDrafts.remove(at: index)
        }
        return true
    }

    func consumeImportedChatAttachments(_ attachments: [PendingUpload]) {
        guard let account = conversationHomeAccount, !attachments.isEmpty else { return }
        let submittedIDs = Set(attachments.map(\.id))
        importedChatDrafts.removeAll { $0.account == account && submittedIDs.contains($0.upload.id) }
    }

    func importChatFile(at url: URL) async {
        guard url.isFileURL else { return }
        let account = conversationHomeAccount
        chatFileImportCount += 1
        defer { chatFileImportCount -= 1 }
        do {
            let upload = try await ChatAttachmentProcessor.readDocumentUpload(url)
            addImportedChatAttachments([upload], account: account)
        } catch {
            present(APIError(summary: "无法导入附件", detail: chatFileImportError(error, filename: url.lastPathComponent)))
        }
    }

    func importSharedChatFiles() async {
        guard !isReadingSharedChatFiles else {
            shouldRescanSharedChatFiles = true
            return
        }
        isReadingSharedChatFiles = true
        defer {
            isReadingSharedChatFiles = false
            if shouldRescanSharedChatFiles {
                shouldRescanSharedChatFiles = false
                Task { await importSharedChatFiles() }
            }
        }
        let account = conversationHomeAccount
        do {
            let batches = try await Task.detached { try IncomingChatFiles.readyBatches() }.value
            guard !batches.isEmpty else { return }
            chatFileImportCount += 1
            defer { chatFileImportCount -= 1 }
            var failures: [String] = []
            for batch in batches {
                do {
                    let files = try await Task.detached { try IncomingChatFiles.files(in: batch) }.value
                    var uploads: [PendingUpload] = []
                    for file in files {
                        do {
                            uploads.append(try await ChatAttachmentProcessor.readDocumentUpload(file, isLocalCopy: true))
                        } catch {
                            failures.append(chatFileImportError(error, filename: file.lastPathComponent))
                        }
                    }
                    try FileManager.default.removeItem(at: batch)
                    addImportedChatAttachments(uploads, account: account)
                } catch {
                    failures.append(String(reflecting: error))
                }
            }
            if !failures.isEmpty {
                present(APIError(summary: "无法导入附件", detail: failures.joined(separator: "\n\n")))
            }
        } catch {
            present(APIError(summary: "无法导入附件", detail: String(reflecting: error)))
        }
    }

    private func addImportedChatAttachments(_ uploads: [PendingUpload], account: ConversationHomeAccount?) {
        guard !uploads.isEmpty else { return }
        let owner = account ?? conversationHomeAccount
        importedChatDrafts.append(contentsOf: uploads.map { ImportedChatAttachment(account: owner, upload: $0) })
        if owner == conversationHomeAccount { chatFileImportRevision &+= 1 }
    }

    private func chatFileImportError(_ error: Error, filename: String) -> String {
        let details: String
        if let error = error as? APIError {
            details = "\(error.summary)\n\(error.detail)"
        } else {
            details = IncomingChatFiles.errorDetail(error)
        }
        return "\(filename)\n\(details)"
    }

    var lastConversationHomeAgentID: String? {
        guard let account = conversationHomeAccount else { return nil }
        return defaults.string(forKey: StorageKey.conversationHome(for: account))
    }

    func rememberConversationHomeAgent(_ agentID: String) {
        guard let account = conversationHomeAccount else { return }
        defaults.set(agentID, forKey: StorageKey.conversationHome(for: account))
    }

    func lastConversationHomeJobID(in agentID: String) -> String? {
        guard let account = conversationHomeAccount else { return nil }
        return defaults.string(forKey: StorageKey.conversationHome(for: account, agentID: agentID))
    }

    func rememberConversationHomeJob(_ jobID: String, in agentID: String) {
        guard let account = conversationHomeAccount else { return }
        defaults.set(jobID, forKey: StorageKey.conversationHome(for: account, agentID: agentID))
    }

    func forgetConversationHomeJob(_ jobID: String, in agentID: String) {
        guard let account = conversationHomeAccount, lastConversationHomeJobID(in: agentID) == jobID else { return }
        defaults.removeObject(forKey: StorageKey.conversationHome(for: account, agentID: agentID))
    }

    func beginOptimisticJobExecution(id: String, fallback: JobSummary? = nil) {
        guard let current = jobs.first(where: { $0.id == id }) ?? fallback else { return }
        let now = Int64(Date().timeIntervalSince1970 * 1_000)
        let baseline = optimisticJobExecutions[id]?.baseline ?? current
        let display = current.updating(status: "running", updatedAt: max(current.updatedAt, now))
        optimisticJobExecutions[id] = OptimisticJobExecution(
            baseline: baseline,
            display: display,
            startedAt: Date()
        )
        upsertVisibleJob(display)
        hasPendingSync = true
    }

    func cancelOptimisticJobExecution(id: String) {
        guard let optimistic = optimisticJobExecutions.removeValue(forKey: id) else { return }
        if shouldDisplayJob(optimistic.baseline) {
            upsertVisibleJob(optimistic.baseline)
        } else {
            jobs.removeAll { $0.id == id }
        }
        hasPendingSync = isDataStale || !optimisticJobExecutions.isEmpty
    }

    func sentMessageHistory(agentID: String?) throws -> [SentMessageHistoryItem] {
        let scope = sentMessageHistoryScope(agentID: agentID)
        do {
            return try sentMessageHistoryStore.items(scope: scope)
        } catch {
            throw APIError(
                summary: "无法读取发送历史",
                detail: "读取本地发送历史失败。\n服务：\(serverAddress)\nAgent：\(agentID ?? "default")\n\n\(String(reflecting: error))"
            )
        }
    }

    var lastSentMessageAgentID: String? {
        defaults.string(forKey: StorageKey.lastSentMessageAgentID(for: serverAddress))
    }

    var lastNewConversationConfiguration: NewConversationConfiguration? {
        guard let values = defaults.dictionary(
            forKey: StorageKey.lastNewConversationConfiguration(for: serverAddress, username: username)
        ),
        let aiProviderID = values["aiProviderID"] as? String,
        let modelID = values["modelID"] as? String,
        let thoughtLevelID = values["thoughtLevelID"] as? String else {
            return nil
        }
        return NewConversationConfiguration(
            aiProviderID: aiProviderID,
            modelID: modelID,
            thoughtLevelID: thoughtLevelID
        )
    }

    func recordNewConversationConfiguration(_ configuration: NewConversationConfiguration) {
        defaults.set(
            [
                "aiProviderID": configuration.aiProviderID,
                "modelID": configuration.modelID,
                "thoughtLevelID": configuration.thoughtLevelID,
            ],
            forKey: StorageKey.lastNewConversationConfiguration(for: serverAddress, username: username)
        )
    }

    func restoreNewConversationDraft(in agentID: String) -> String {
        let key = StorageKey.newConversationDraft(for: serverAddress, username: username, agentID: agentID)
        if let content = defaults.string(forKey: key) { return content }
        let legacyKey = StorageKey.newConversationDraft(for: serverAddress, username: username)
        guard let content = defaults.string(forKey: legacyKey) else { return "" }
        defaults.set(content, forKey: key)
        defaults.removeObject(forKey: legacyKey)
        return content
    }

    func saveNewConversationDraft(_ content: String, in agentID: String) {
        let key = StorageKey.newConversationDraft(for: serverAddress, username: username, agentID: agentID)
        if content.isEmpty {
            defaults.removeObject(forKey: key)
        } else {
            defaults.set(content, forKey: key)
        }
    }

    func jobConversationDraft(jobID: String) -> String {
        defaults.string(
            forKey: StorageKey.jobConversationDraft(
                for: serverAddress,
                username: username,
                jobID: jobID
            )
        ) ?? ""
    }

    func saveJobConversationDraft(_ content: String, jobID: String) {
        let key = StorageKey.jobConversationDraft(
            for: serverAddress,
            username: username,
            jobID: jobID
        )
        if content.isEmpty {
            defaults.removeObject(forKey: key)
        } else {
            defaults.set(content, forKey: key)
        }
    }

    func clearJobConversationDraft(jobID: String) {
        defaults.removeObject(
            forKey: StorageKey.jobConversationDraft(
                for: serverAddress,
                username: username,
                jobID: jobID
            )
        )
    }

    @discardableResult
    func recordSentMessage(
        _ content: String,
        attachments: [PendingUpload] = [],
        agentID: String?
    ) throws -> [SentMessageHistoryItem] {
        let scope = sentMessageHistoryScope(agentID: agentID)
        do {
            let history = try sentMessageHistoryStore.append(
                content: content,
                attachments: attachments,
                scope: scope
            )
            if let agentID, !agentID.isEmpty {
                defaults.set(
                    agentID,
                    forKey: StorageKey.lastSentMessageAgentID(for: serverAddress)
                )
            }
            return history
        } catch {
            throw APIError(
                summary: "无法保存发送历史",
                detail: "保存本地发送历史失败。\n服务：\(serverAddress)\nAgent：\(agentID ?? "default")\n\n\(String(reflecting: error))"
            )
        }
    }

    func sentMessageHistoryAttachments(for item: SentMessageHistoryItem) throws -> [PendingUpload] {
        do {
            return try sentMessageHistoryStore.attachments(for: item)
        } catch {
            throw APIError(
                summary: "无法读取历史消息附件".localizedForApp,
                detail: AppLanguage.localizedFormat(
                    "读取本地发送历史的附件失败。\n服务：%@\n消息：%@\n\n%@",
                    serverAddress,
                    item.id,
                    String(reflecting: error)
                )
            )
        }
    }

    func apiClient() throws -> APIClient {
        try makeClient()
    }

    func groupChat(before: String? = nil, revision: String? = nil) async throws -> GroupChatPage {
#if DEBUG
        if seedsGroupChatUITestTimeline {
            let short = uiTestScenario == "--ui-testing-group-chat-short-history"
            let pageRevision = before == nil ? "recent" : "earlier"
            if revision == pageRevision {
                return GroupChatPage(messages: [], nextCursor: "earlier", revision: pageRevision,
                                     unchanged: true, runningSessions: nil, serverTime: nil)
            }
            if before != nil { try await Task.sleep(for: .milliseconds(1200)) }
            let indices = before == nil ? (short ? 30...30 : 11...30) : 1...10
            let messages = indices.map { index -> [String: Any] in
                [
                    "id": "message-\(index)", "jobId": "job-\(index)", "sessionId": "session-\(index)",
                    "agentId": "agent-main", "agent": ["id": "agent-main", "name": "Test Agent"],
                    "workdir": "", "title": "Timeline test", "role": "user",
                    "timestamp": 1_700_000_000_000 + index * 1_000, "content": "Group timeline message \(index)"
                ]
            }
            let data = try JSONSerialization.data(withJSONObject: messages)
            return GroupChatPage(messages: try JSONDecoder().decode([GroupChatMessage].self, from: data),
                                 nextCursor: before == nil ? "earlier" : "", revision: pageRevision,
                                 unchanged: nil, runningSessions: nil, serverTime: nil)
        }
#endif
        return try await makeClient().groupChat(before: before, revision: revision)
    }

    var currentConnectionGeneration: UInt64 { connectionGeneration }

    func aiProviderProxyBinding(aiProviderID: String) async throws -> AIProviderProxyBindingStatus {
        if isRunningUITests {
            return AIProviderProxyBindingStatus(
                status: .uninstalled, address: nil, nodeName: nil, error: nil, bound: false, bypassAll: false
            )
        }
        return try await makeClient().aiProviderProxyBinding(aiProviderID: aiProviderID)
    }

    func apnsDeviceSettings() async throws -> APNSDeviceSettings {
        guard isRunningUITests else { return try await makeClient().apnsDeviceSettings() }
        return APNSDeviceSettings(devices: [], configurationError: nil)
    }

    private func configurePushArchive(_ account: PushArchiveAccount?, client: APIClient? = nil) {
        if pushArchive.account != account { presentedPushArchive = nil }
        hasPushArchiveAccess = account != nil
        pushArchive.useAccount(account, client: client)
    }

    private func restorePushArchiveAccount() {
        guard let data = defaults.data(forKey: StorageKey.pushArchiveAccount) else { return }
        do {
            let account = try JSONDecoder().decode(PushArchiveAccount.self, from: data)
            if account.serverAddress == StorageKey.connectionIdentity(for: serverAddress) {
                configurePushArchive(account)
            }
        } catch {
            present(error)
        }
    }

    private func startNetworkMonitor() {
        networkMonitor.pathUpdateHandler = { [weak self] path in
            let available = path.status == .satisfied
            Task { await self?.handleNetworkChange(available) }
        }
        networkMonitor.start(queue: DispatchQueue(label: "quartet.network-monitor"))
    }

    private func handleNetworkChange(_ available: Bool) async {
        let previous = networkAvailable
        networkAvailable = available
        pushArchive.setNetworkAvailable(available)
        guard available, previous != true,
              phase == .disconnected || (phase == .connected && previous == false) else { return }
        await restoreConnection()
    }

    private var hasTaskPushForCurrentServer: Bool {
        guard let destination = taskPushDestination else { return false }
        return destination.serverAddress == StorageKey.connectionIdentity(for: serverAddress)
    }

    private var hasValidatedConnection: Bool {
        guard defaults.bool(forKey: StorageKey.connectionValidated),
              let savedAddress = defaults.string(forKey: StorageKey.serverAddress),
              let savedIdentity = StorageKey.connectionIdentity(for: savedAddress) else { return false }
        return savedIdentity == StorageKey.connectionIdentity(for: serverAddress)
    }

    private var shouldRestoreConnection: Bool {
        !isRunningUITests && !isLeavingConnection && password.isEmpty
            && (hasValidatedConnection || hasTaskPushForCurrentServer)
    }

    private func restoreConnection() async {
        guard isInForeground, shouldRestoreConnection,
              phase == .disconnected || phase == .connected else { return }
        guard networkAvailable != false else {
            scheduleReconnect()
            return
        }
        // Resolve cached redirects again so the saved entry can point to a new backend address.
        await connect(refreshEntryAddress: true)
    }

    private func scheduleReconnect() {
        guard isInForeground, shouldRestoreConnection else { return }
        isWaitingForReconnect = true
        guard reconnectTask == nil, networkAvailable != false else { return }
        let delay = reconnectDelay
        reconnectDelay = min(delay * 2, 30)
        reconnectTask = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard !Task.isCancelled, let self else { return }
            self.reconnectTask = nil
            await self.restoreConnection()
        }
    }

    private func cancelScheduledReconnect(resetDelay: Bool = false) {
        reconnectTask?.cancel()
        reconnectTask = nil
        isWaitingForReconnect = false
        if resetDelay { reconnectDelay = 1 }
    }

    func storageOverview(refresh: Bool = false) async throws -> StorageOverview {
        guard isRunningUITests else { return try await makeClient().storageOverview(refresh: refresh) }
        let root = "/srv/quartet"
        let cache = StorageItem(
            id: "cache", kind: "quartet", name: nil, path: root + "/var/quartet/cache", resolvedPath: nil,
            bytes: uiTestStorageCacheBytes, cleanupBytes: uiTestStorageCacheBytes, missing: nil,
            pathOnly: nil, cachedAt: nil, error: nil
        )
        let history = [
            (StorageHistoryTarget.tasks, "/quartet/data/agents"),
            (.uploads, "/quartet/data/uploads"),
            (.pushMessages, "/var/quartet/state/apns/messages")
        ].map { target, directory in
            StorageItem(
                id: target.id, kind: "quartet", name: nil, path: root + directory,
                resolvedPath: nil, bytes: uiTestStorageHistoryBytes[target], cleanupBytes: nil, missing: nil,
                pathOnly: nil, cachedAt: nil, error: nil
            )
        }
        return StorageOverview(
            code: 0, root: root, items: [cache] + history,
            agents: agents.map { StorageCleanupAgent(id: $0.id, title: $0.displayName) },
            scannedAt: ISO8601DateFormatter().string(from: Date()), refreshing: false, error: nil
        )
    }

    func cleanStorage(ids: [String]) async throws -> StorageCleanupResponse {
        guard isRunningUITests else { return try await makeClient().cleanStorage(ids: ids) }
        let removed = uiTestStorageCacheBytes
        uiTestStorageCacheBytes = 0
        return StorageCleanupResponse(
            code: 0,
            results: [StorageCleanupResult(id: "cache", removedBytes: removed, removedFiles: removed > 0 ? 1 : 0, error: nil)]
        )
    }

    func previewStorageHistory(_ request: StorageHistoryRequest) async throws -> StorageHistoryPreview {
        guard isRunningUITests else { return try await makeClient().previewStorageHistory(request) }
        let bytes = uiTestStorageHistoryBytes[request.target] ?? 0
        return StorageHistoryPreview(code: 0, count: bytes > 0 ? 1 : 0, bytes: bytes, skippedCount: 0, snapshot: request.beforeDate)
    }

    func cleanStorageHistory(_ request: StorageHistoryRequest) async throws -> StorageHistoryCleanupResult {
        if isRunningUITests {
            let bytes = uiTestStorageHistoryBytes[request.target] ?? 0
            uiTestStorageHistoryBytes[request.target] = 0
            return StorageHistoryCleanupResult(code: 0, removedCount: bytes > 0 ? 1 : 0, removedBytes: bytes, skippedCount: 0, error: nil)
        }
        let generation = connectionGeneration
        let result = try await makeClient().cleanStorageHistory(request)
        if generation == connectionGeneration, !Task.isCancelled {
            if request.target == .tasks {
                hasPendingSync = true
                await reloadJobs()
            } else if request.target == .pushMessages {
                pushArchive.refresh(afterCurrent: true)
            }
        }
        return result
    }

    func can(_ permission: String) -> Bool {
        isRunningUITests || permissions.contains(permission)
    }

    func applyAgentSnapshot(_ snapshot: [AgentSummary]) {
        agents = snapshot
        if let selectedAgentID, !snapshot.contains(where: { $0.id == selectedAgentID }) {
            self.selectedAgentID = nil
            defaults.removeObject(forKey: StorageKey.selectedAgentID)
            jobs = []
            nextCursor = nil
            hasMoreJobs = false
        }
        let cacheSnapshot = dashboardCacheSnapshot()
        let generation = dashboardGeneration
        Task { [cacheStore, cacheSnapshot, generation] in
            await cacheStore.save(cacheSnapshot, generation: generation)
        }
    }

    func saveAgentDefaults(agentID: String, aiProvider: String, model: String) async throws {
        if isRunningUITests { return }
        guard let index = agents.firstIndex(where: { $0.id == agentID }) else {
            throw APIError(summary: "Agent不存在", detail: "未找到Agent \(agentID)")
        }
        let available = try await makeClient().aiProviders().aiProviderList.first { candidate in
            candidate.available && (candidate.aiProviderId == aiProvider || candidate.type == aiProvider)
        }
        guard let available else {
            throw APIError(summary: "AI 提供商不可用", detail: "AI 提供商 \(aiProvider) 不存在或当前不可用。")
        }
        let canonicalAIProvider = available.aiProviderId
        let validModel = available.models?.availableModels.contains(where: { $0.modelId == model }) == true
            ? model
            : ""
        let saved = try await makeClient().updateAgentDefaults(
            agents[index],
            defaultAIProvider: canonicalAIProvider,
            defaultModel: validModel
        )
        agents[index] = saved
    }

    func stopJob(id: String) async throws {
        try await makeClient().stopJob(id: id)
        hasPendingSync = true
        await reloadJobs()
    }

    func renameJob(id: String, title: String) async throws {
        try await makeClient().renameJob(id: id, title: title)
        hasPendingSync = true
        await reloadJobs()
    }

    func setJobPinned(id: String, pinned: Bool) async throws {
        try await makeClient().setJobPinned(id: id, pinned: pinned)
        hasPendingSync = true
        await reloadJobs()
    }

    func deleteJob(id: String) async throws {
        try await makeClient().deleteJob(id: id)
        hasPendingSync = true
        await reloadJobs()
    }

    func restartWeb() async throws {
        guard !isRestartingWeb else { return }
        isRestartingWeb = true
        defer { isRestartingWeb = false }

        let client = try makeClient()
        let previousHealth: HealthResponse?
        do {
            previousHealth = try await client.restartHealthProbe()
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            previousHealth = nil
        }
        let response = try await client.restartWeb()
        guard response.code == 0 else {
            throw APIError(
                summary: "重启 Web 失败",
                detail: "POST \(client.baseURL.appendingPathComponent("api/v1/system/restart-web").absoluteString)\nHTTP 200\n\ncode: \(response.code)\nmsg: \(response.msg ?? "<empty>")\nlog_path: \(response.logPath ?? "<empty>")"
            )
        }

        let deadline = Date().addingTimeInterval(180)
        var sawUnavailable = false
        var lastProbeError: Error?
        while Date() < deadline {
            try await Task.sleep(for: .milliseconds(500))
            do {
                let currentHealth = try await client.restartHealthProbe()
                let previousInstanceID = previousHealth?.instanceId ?? ""
                let currentInstanceID = currentHealth.instanceId ?? ""
                let instanceChanged = !previousInstanceID.isEmpty
                    && !currentInstanceID.isEmpty
                    && currentInstanceID != previousInstanceID
                let instanceAdded = previousHealth != nil
                    && previousInstanceID.isEmpty
                    && !currentInstanceID.isEmpty
                if instanceChanged || instanceAdded || sawUnavailable {
                    health = currentHealth
                    await refreshDashboard(
                        userInitiated: false,
                        presentFailure: false,
                        disconnectOnFailure: false
                    )
                    return
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                sawUnavailable = true
                lastProbeError = error
            }
        }

        let probeDetail: String
        if let apiError = lastProbeError as? APIError {
            probeDetail = "\n\n最后一次健康探测：\n\(apiError.summary)\n\n\(apiError.detail)"
        } else if let lastProbeError {
            probeDetail = "\n\n最后一次健康探测：\n\(String(describing: lastProbeError))"
        } else {
            probeDetail = ""
        }
        throw APIError(
            summary: "重启 Web 超时",
            detail: "等待重启后的 Web 服务就绪超时。\n\n完整重启日志：\(response.logPath ?? "/tmp/quartet-web-restart.log")\(probeDetail)"
        )
    }

    func handleScenePhaseChange(_ phase: ScenePhase) async {
        guard !isRunningUITests else { return }
        switch phase {
        case .active:
            let resumedFromBackground = !isInForeground
            isInForeground = true
            pushArchive.setForeground(true)
            taskPush.retryOtherRevocations()
            if resumedFromBackground { await restoreConnection() }
        case .background:
            isInForeground = false
            pushArchive.setForeground(false)
            cancelScheduledReconnect()
            hasPendingSync = hasPendingSync || (self.phase == .connected && (isDataStale || activeJobCount > 0))
        default:
            break
        }
    }

    func logout() {
        Task { await leaveConnection() }
    }

    private func leaveConnection(
        revokeServerSession: Bool = true,
        clearingSessionCookies: Bool = true,
        keepingTaskPushDestination: Bool = false
    ) async {
        guard !isLeavingConnection else { return }
        isLeavingConnection = true
        defer { isLeavingConnection = false }
        connectionGeneration &+= 1
        setMessagePresetCacheAccount(nil)
        defaults.set(false, forKey: StorageKey.connectionValidated)
        defaults.removeObject(forKey: StorageKey.pushArchiveAccount)
        configurePushArchive(nil)
        cancelScheduledReconnect(resetDelay: true)
        let pushError: APIError?
        if clearingSessionCookies, let signedInUserID, !isRunningUITests {
            pushError = await taskPush.leaveAccount(serverAddress: serverAddress, userID: signedInUserID)
        } else {
            taskPush.disconnect()
            pushError = nil
        }
        var logoutError: Error?
        if revokeServerSession, phase == .connected, !isRunningUITests {
            do {
                try await makeClient(notifyUnauthorized: false).logout()
            } catch {
                logoutError = error
            }
        }
        let generation = invalidateDashboardRequests()
        // 切换服务器时保留当前服务器的 Cookie：切回来时若会话仍有效就不必再输密码。
        if clearingSessionCookies {
            clearSessionCookies(for: serverAddress)
            if let resolvedServerAddress {
                clearSessionCookies(for: resolvedServerAddress)
            }
        }
        resolvedServerAddress = StorageKey.connectionIdentity(for: serverAddress)
        hasResolvedServerAddress = false
        defaults.removeObject(forKey: StorageKey.resolvedServerAddress)
        defaults.removeObject(forKey: StorageKey.resolvedServerAddressEntryIdentity)
        defaults.removeObject(forKey: StorageKey.selectedAgentID)
        defaults.removeObject(forKey: StorageKey.lastSuccessfulSyncAt)
        health = nil
        agents = []
        jobs = []
        graphJobStates = [:]
        optimisticJobExecutions = [:]
        selectedAgentID = nil
        nextCursor = nil
        hasMoreJobs = false
        isDataStale = false
        hasPendingSync = false
        lastSuccessfulSyncAt = nil
        lastSyncFailureMessage = nil
        phase = .disconnected
        password = ""
        csrfToken = ""
        signedInUserID = nil
        if !keepingTaskPushDestination { taskPushDestination = nil }
        presentedPushArchive = nil
        permissions = []
        rotateCredentialCacheNamespace()
        Task { await cacheStore.advanceGeneration(to: generation, clearingExistingCache: true) }
        if let logoutError, let pushError {
            let detail = (logoutError as? APIError)?.detail ?? String(reflecting: logoutError)
            present(APIError(summary: pushError.summary, detail: "\(pushError.detail)\n\n\(detail)"))
        } else if let logoutError {
            present(logoutError)
        } else if let pushError {
            present(pushError)
        }
    }

    // MARK: - 服务器切换

    /// 当前地址对应的清单条目；清单里还没有时即时构造一条。
    /// 地址为空或无法归一化时返回 nil——那不是一台可切换的服务器，界面不能把它当条目展示。
    var currentServerBookmark: ServerBookmark? {
        guard let identity = StorageKey.connectionIdentity(for: serverAddress) else { return nil }
        if let existing = serverBookmarks.first(where: { $0.id == identity }) {
            return existing
        }
        return ServerBookmark(id: identity, username: username)
    }

    /// 切到清单里的另一台后端。不撤销当前服务器的服务端会话、也不清它的 Cookie，
    /// 切回来时会话若仍有效就能免密直连。
    func switchServer(to bookmark: ServerBookmark, keepingTaskPushDestination: Bool = false) async {
        let currentIdentity = StorageKey.connectionIdentity(for: serverAddress)
        guard !isLeavingConnection else { return }
        guard bookmark.id != currentIdentity || phase != .connected else { return }
        guard !isRunningUITests else {
            // 预置数据模式不做网络：只换地址和用户名，界面保持在固定数据上。
            serverAddress = bookmark.id
            username = bookmark.username
            phase = .connected
            return
        }
        await leaveConnection(
            revokeServerSession: false, clearingSessionCookies: false,
            keepingTaskPushDestination: keepingTaskPushDestination
        )
        // 先改地址：`serverAddress` 的 didSet 会推进世代并清空用户名，之后才能回填上次登录的用户名。
        serverAddress = bookmark.id
        username = bookmark.username
        defaults.set(serverAddress, forKey: StorageKey.serverAddress)
        defaults.set(username, forKey: StorageKey.username)
        await connect()
    }

    /// 新增或重命名一条服务器记录。地址由 `APIClient` 归一化并校验，地址重复时视为改备注名。
    func saveServerBookmark(address: String, name: String) throws {
        let client = try APIClient(serverAddress: address)
        let identity = client.baseURL.absoluteString
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        var bookmarks = serverBookmarks
        if let index = bookmarks.firstIndex(where: { $0.id == identity }) {
            bookmarks[index].name = trimmedName
        } else {
            // 插到最前而不是追加：清单满了时截断丢的是末尾，追加会让刚加的这条当场消失。
            bookmarks.insert(ServerBookmark(id: identity, name: trimmedName), at: 0)
        }
        try persistServerBookmarks(bookmarks)
    }

    func renameServerBookmark(id: String, name: String) throws {
        var bookmarks = serverBookmarks
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if let index = bookmarks.firstIndex(where: { $0.id == id }) {
            bookmarks[index].name = trimmedName
        } else {
            // 当前地址还没落进清单（连过别的服务器后手工改了地址）时也能重命名，等于顺手把它存下来。
            let isCurrent = id == StorageKey.connectionIdentity(for: serverAddress)
            bookmarks.insert(
                ServerBookmark(id: id, name: trimmedName, username: isCurrent ? username : ""),
                at: 0
            )
        }
        try persistServerBookmarks(bookmarks)
    }

    /// 删除一条记录，并清掉该服务器在本机的登录 Cookie。当前正在使用的服务器不允许删除。
    func removeServerBookmark(id: String) async throws {
        guard id != StorageKey.connectionIdentity(for: serverAddress) else { return }
        clearSessionCookies(for: id)
        try persistServerBookmarks(serverBookmarks.filter { $0.id != id })
        if !isRunningUITests, let error = await taskPush.removeServer(id) {
            present(error)
        }
    }

    /// 连接成功后把当前地址与登录用户名写回清单，并把它排到最前。
    private func recordCurrentServerBookmark() {
        guard let identity = StorageKey.connectionIdentity(for: serverAddress) else { return }
        var bookmarks = serverBookmarks
        var bookmark = bookmarks.first(where: { $0.id == identity }) ?? ServerBookmark(id: identity)
        bookmark.username = username
        bookmark.lastConnectedAt = Date()
        bookmarks.removeAll { $0.id == identity }
        bookmarks.insert(bookmark, at: 0)
        do {
            try persistServerBookmarks(bookmarks)
        } catch {
            present(error)
        }
    }

    private func persistServerBookmarks(_ bookmarks: [ServerBookmark]) throws {
        serverBookmarks = try serverBookmarkStore.save(bookmarks)
    }

    func present(_ error: Error) {
        if let apiError = error as? APIError {
            presentedError = PresentedError(title: apiError.summary, detail: apiError.detail)
            return
        }
        presentedError = PresentedError(
            title: "操作失败",
            detail: String(describing: error)
        )
    }

    private func makeClient(
        serverAddress clientServerAddress: String? = nil,
        notifyUnauthorized: Bool = true
    ) throws -> APIClient {
        let effectiveServerAddress = clientServerAddress ?? resolvedServerAddress ?? serverAddress
        let requestGeneration = connectionGeneration
        let requestConnectionIdentity = StorageKey.connectionIdentity(for: serverAddress)
        let unauthorizedHandler: (@MainActor @Sendable (APIError) async -> Void)?
        if notifyUnauthorized {
            unauthorizedHandler = { [weak self] error in
                guard let self else { return }
                await self.handleUnauthorized(
                    error,
                    requestGeneration: requestGeneration,
                    requestConnectionIdentity: requestConnectionIdentity
                )
            }
        } else {
            unauthorizedHandler = nil
        }
        return try APIClient(
            serverAddress: effectiveServerAddress,
            csrfToken: csrfToken,
            onUnauthorized: unauthorizedHandler
        )
    }

    private func handleUnauthorized(
        _ error: APIError,
        requestGeneration: UInt64,
        requestConnectionIdentity: String?
    ) async {
        guard !isLeavingConnection, requestGeneration == connectionGeneration,
              requestConnectionIdentity == StorageKey.connectionIdentity(for: serverAddress) else {
            return
        }
        await leaveConnection(revokeServerSession: false)
        present(error)
    }

    private func seedUITestDashboard() {
        let now = Int64(Date().timeIntervalSince1970 * 1_000)
        serverAddress = "https://quartet.example.test/"
        resolvedServerAddress = serverAddress
        hasResolvedServerAddress = true
        username = "admin"
        signedInUserID = "ui-test-user"
        password = ""
        serverBookmarks = [
            // ID 必须是 APIClient 归一化后的 base URL（无末尾斜杠），否则匹配不上 `currentServerBookmark`。
            ServerBookmark(
                id: "https://quartet.example.test",
                name: "本地工作台",
                username: "admin",
                lastConnectedAt: Date()
            ),
            ServerBookmark(
                id: "https://quartet.backup.test",
                name: "备用工作台",
                username: "admin",
                lastConnectedAt: Date(timeIntervalSinceNow: -86_400)
            )
        ]
        health = HealthResponse(
            status: "ok",
            time: nil,
            buildTime: "UI Test",
            instanceId: "ios-e2e",
            authState: "ready",
            authError: nil
        )
        agents = [
            AgentSummary(
                id: "agent-studio", version: 1, title: "Quartet Studio",
                description: "主Agent", workdir: "/agent/quartet",
                defaultAIProvider: "trae", defaultModel: "gpt-5.6", color: "18B8A7",
                favorite: true, sortOrder: 0, createdAt: now - 86_400_000, updatedAt: now, isMain: true
            ),
            AgentSummary(
                id: "agent-lab", version: 1, title: "实验室",
                description: "实验任务", workdir: "/agent/lab",
                defaultAIProvider: "trae", defaultModel: "gpt-5.4", color: "F2A83B",
                favorite: false, sortOrder: 1, createdAt: now - 43_200_000, updatedAt: now
            )
        ]
        uiTestJobs = [
            JobSummary(
                id: "job-chat-running", title: "优化 iOS 交互体验", modelId: "gpt-5.6",
                status: "running", mode: "interactive", agentId: "agent-studio",
                workdir: "/agent/quartet", createdAt: now - 900_000, updatedAt: now - 15_000,
                pinnedAt: now - 800_000, sessionCount: 2, scheduleId: nil, shareToken: nil,
                aiProviderId: "trae", acpMode: "default", acpThoughtLevel: "medium"
            ),
            JobSummary(
                id: "job-graph-waiting", title: "发布前检查流水线", modelId: nil,
                status: "awaitingInput", mode: "graph", agentId: "agent-studio",
                workdir: "/agent/quartet", createdAt: now - 3_600_000, updatedAt: now - 120_000,
                pinnedAt: nil, sessionCount: 3, scheduleId: nil, shareToken: nil
            ),
            JobSummary(
                id: "job-lab-complete", title: "组件回归检查", modelId: "gpt-5.4",
                status: "completed", mode: "interactive", agentId: "agent-lab",
                workdir: "/agent/lab", createdAt: now - 7_200_000, updatedAt: now - 1_800_000,
                pinnedAt: nil, sessionCount: 1, scheduleId: "nightly-ui", shareToken: nil,
                aiProviderId: "trae", acpMode: "default", acpThoughtLevel: "medium"
            )
        ]
        if uiTestScenario == "--ui-testing-long-task-list" {
            uiTestJobs.append(contentsOf: (1...14).map { index in
                JobSummary(
                    id: "job-task-list-\(index)",
                    title: String(format: "任务列表滚动验证 %02d", index),
                    modelId: "gpt-5.6",
                    status: "completed",
                    mode: "interactive",
                    agentId: "agent-studio",
                    workdir: "/agent/quartet",
                    createdAt: now - Int64(index) * 60_000,
                    updatedAt: now - Int64(index) * 60_000,
                    pinnedAt: nil,
                    sessionCount: 1,
                    scheduleId: nil,
                    shareToken: nil,
                    aiProviderId: "trae",
                    acpMode: "default",
                    acpThoughtLevel: "medium"
                )
            })
        }
        jobs = filteredUITestJobs(agentID: nil)
        selectedAgentID = nil
        lastSuccessfulSyncAt = Date()
        lastSyncFailureMessage = nil
        isDataStale = false
        hasPendingSync = false
        if let waitingGraphJob = uiTestJobs.first(where: { $0.id == "job-graph-waiting" }) {
            graphJobStates[waitingGraphJob.id] = GraphJobState(
                status: "awaitingInput",
                lastError: nil,
                jobUpdatedAt: waitingGraphJob.updatedAt,
                updatedAt: Date()
            )
        }
        phase = .connected
    }

#if DEBUG
    private func uiTestManagedAIProviderCatalogItems() throws -> [AIProviderCatalogItem] {
        var items: [AIProviderCatalogItem] = [
            try AIProviderCatalogItem.uiTest(aiProviderId: "trae", displayName: "TraeCode"),
            try AIProviderCatalogItem.uiTest(aiProviderId: "codex", displayName: "Codex"),
            try AIProviderCatalogItem.uiTest(aiProviderId: "manual-ai-provider", displayName: "Manual AI Provider"),
        ]
        if uiTestScenario == "--ui-testing-ai-provider-upgrade-failures" {
            items.insert(try AIProviderCatalogItem.uiTest(aiProviderId: "after-conflict", displayName: "After Conflict"), at: 2)
        }
        return items
    }

    private func uiTestManagedAIProviderVersions() throws -> AIProviderVersionCheckResponse {
        var aiProviders: [AIProviderVersionInfo] = [
            try AIProviderVersionInfo.uiTest(
                aiProviderId: "trae",
                updateAvailable: !uiTestUpgradedAIProviderIDs.contains("trae"),
                upgradeSupported: true
            ),
            try AIProviderVersionInfo.uiTest(
                aiProviderId: "codex",
                updateAvailable: !uiTestUpgradedAIProviderIDs.contains("codex"),
                upgradeSupported: true
            ),
        ]
        if uiTestScenario == "--ui-testing-ai-provider-upgrade-failures" {
            aiProviders.append(try .uiTest(aiProviderId: "after-conflict", updateAvailable: true, upgradeSupported: true))
        }
        aiProviders.append(try .uiTest(aiProviderId: "manual-ai-provider", updateAvailable: true, upgradeSupported: false))
        return AIProviderVersionCheckResponse(
            code: 0,
            checkedAt: Int64(Date().timeIntervalSince1970 * 1_000),
            aiProviders: aiProviders
        )
    }

    private func uiTestManagedAIProviderUpgrade(aiProviderID: String) throws -> AIProviderInstallResponse {
        if uiTestScenario == "--ui-testing-ai-provider-upgrade-failures" {
            if aiProviderID == "codex" {
                throw APIError(
                    summary: "升级 AI 提供商失败",
                    detail: "模拟网络错误：保留完整错误并继续后续 AI 提供商。"
                )
            }
            if aiProviderID == "trae" {
                throw APIError(
                    summary: "Quartet 请求失败",
                    detail: "POST /api/v1/ai-provider/trae/upgrade\nHTTP 409\n\n{\"code\":-1,\"msg\":\"another AI Provider install is already in progress\"}",
                    requestWasRejected: true,
                    httpStatusCode: 409
                )
            }
        }
        uiTestUpgradedAIProviderIDs.insert(aiProviderID)
        let object: [String: Any] = [
            "code": 0,
            "result": [
                "ai_provider_id": aiProviderID,
                "steps": [[
                    "display": "npm update -g \(aiProviderID)",
                    "stdout": "updated \(aiProviderID)",
                    "stderr": "",
                    "exit_code": 0,
                    "timed_out": false,
                    "duration_ms": 120,
                ]],
                "installed": true,
                "validation": ["ok": true],
            ],
        ]
        return try JSONDecoder().decode(
            AIProviderInstallResponse.self,
            from: JSONSerialization.data(withJSONObject: object)
        )
    }
#endif

    private func uiTestUsageStats(from: String?, to: String?) -> UsageStatsReport {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .current
        formatter.dateFormat = "yyyy-MM-dd"
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        let dateKey: (Int) -> String = { offset in
            formatter.string(from: calendar.date(byAdding: .day, value: offset, to: today) ?? today)
        }
        let tokens = UsageStatsTokenTotals(
            total: 14_800, reported: 12_300, input: 9_100, output: 3_200, cachedRead: 2_400,
            cachedWrite: 800, reasoning: 1_100, imageEstimate: 640, estimated: 2_500,
            reportedTurns: 15, estimatedTurns: 3, assistant: 5_300, thought: 4_100, toolCall: 2_200
        )
        let modelA = UsageStatsSectionTotals(
            totalMs: 2_160_000, turnCount: 18, assistantCount: 18, thoughtCount: 13,
            toolCallCount: 34, tokens: tokens
        )
        let modelB = UsageStatsSectionTotals(
            totalMs: 960_000, turnCount: 8, assistantCount: 8, thoughtCount: 6,
            toolCallCount: 12,
            tokens: UsageStatsTokenTotals(
                total: 6_200, reported: 4_700, input: 3_400, output: 1_300, cachedRead: 900,
                reasoning: 450, imageEstimate: 224, estimated: 1_500, reportedTurns: 6,
                estimatedTurns: 2, assistant: 2_400, thought: 1_700, toolCall: 900
            )
        )
        let daily = [
            UsageStatsDailyRow(
                date: dateKey(-3), totalMs: 540_000, turnCount: 5, assistantCount: 5, thoughtCount: 4, toolCallCount: 8,
                tokens: UsageStatsTokenTotals(
                    total: 4_100, reported: 3_300, input: 2_500, output: 800, cachedRead: 600,
                    reasoning: 300, imageEstimate: 196, estimated: 800, reportedTurns: 4,
                    estimatedTurns: 1, assistant: 1_400, thought: 1_200, toolCall: 600
                ),
                models: ["gpt-5.6": UsageStatsSectionTotals(
                    totalMs: 540_000, turnCount: 5, assistantCount: 5, thoughtCount: 4, toolCallCount: 8,
                    tokens: UsageStatsTokenTotals(
                        total: 4_100, reported: 3_300, input: 2_500, output: 800, cachedRead: 600,
                        reasoning: 300, imageEstimate: 196, estimated: 800, reportedTurns: 4,
                        estimatedTurns: 1, assistant: 1_400, thought: 1_200, toolCall: 600
                    )
                )], modelNames: ["gpt-5.6": "gpt-5.6"]
            ),
            UsageStatsDailyRow(
                date: dateKey(-2), totalMs: 1_020_000, turnCount: 9, assistantCount: 9, thoughtCount: 7, toolCallCount: 14,
                tokens: UsageStatsTokenTotals(
                    total: 7_000, reported: 5_600, input: 4_100, output: 1_500, cachedRead: 1_000,
                    cachedWrite: 300, reasoning: 500, imageEstimate: 224, estimated: 1_400,
                    reportedTurns: 7, estimatedTurns: 2, assistant: 2_600, thought: 1_900, toolCall: 1_100
                ),
                models: [
                    "gpt-5.6": UsageStatsSectionTotals(
                        totalMs: 660_000, turnCount: 6, assistantCount: 6, thoughtCount: 5, toolCallCount: 9,
                        tokens: UsageStatsTokenTotals(total: 4_500, reported: 4_000, input: 2_900, output: 1_100, estimated: 500, reportedTurns: 5, estimatedTurns: 1, assistant: 1_700, thought: 1_200, toolCall: 700)
                    ),
                    "gpt-5.4": UsageStatsSectionTotals(
                        totalMs: 360_000, turnCount: 3, assistantCount: 3, thoughtCount: 2, toolCallCount: 5,
                        tokens: UsageStatsTokenTotals(total: 2_500, reported: 1_600, input: 1_200, output: 400, estimated: 900, reportedTurns: 2, estimatedTurns: 1, assistant: 900, thought: 700, toolCall: 400)
                    )
                ],
                modelNames: ["gpt-5.6": "gpt-5.6", "gpt-5.4": "gpt-5.4"]
            ),
            UsageStatsDailyRow(
                date: dateKey(-1), totalMs: 780_000, turnCount: 6, assistantCount: 6, thoughtCount: 5, toolCallCount: 11,
                tokens: UsageStatsTokenTotals(total: 5_200, reported: 4_500, input: 3_200, output: 1_300, imageEstimate: 196, estimated: 700, reportedTurns: 5, estimatedTurns: 1, assistant: 2_100, thought: 1_400, toolCall: 700),
                models: ["gpt-5.4": UsageStatsSectionTotals(
                    totalMs: 780_000, turnCount: 6, assistantCount: 6, thoughtCount: 5, toolCallCount: 11,
                    tokens: UsageStatsTokenTotals(total: 5_200, reported: 4_500, input: 3_200, output: 1_300, imageEstimate: 196, estimated: 700, reportedTurns: 5, estimatedTurns: 1, assistant: 2_100, thought: 1_400, toolCall: 700)
                )], modelNames: ["gpt-5.4": "gpt-5.4"]
            ),
            UsageStatsDailyRow(
                date: dateKey(0), totalMs: 780_000, turnCount: 6, assistantCount: 6, thoughtCount: 3, toolCallCount: 13,
                tokens: UsageStatsTokenTotals(total: 4_700, reported: 3_600, input: 2_700, output: 900, cachedRead: 700, imageEstimate: 224, estimated: 1_100, reportedTurns: 4, estimatedTurns: 2, assistant: 1_600, thought: 1_300, toolCall: 700),
                models: ["gpt-5.6": UsageStatsSectionTotals(
                    totalMs: 780_000, turnCount: 6, assistantCount: 6, thoughtCount: 3, toolCallCount: 13,
                    tokens: UsageStatsTokenTotals(total: 4_700, reported: 3_600, input: 2_700, output: 900, cachedRead: 700, imageEstimate: 224, estimated: 1_100, reportedTurns: 4, estimatedTurns: 2, assistant: 1_600, thought: 1_300, toolCall: 700)
                )], modelNames: ["gpt-5.6": "gpt-5.6"]
            )
        ]
        return UsageStatsReport(
            range: UsageStatsRange(from: from ?? dateKey(-29), to: to ?? dateKey(0)),
            byAgent: [
                UsageStatsAgentRow(
                    agentId: "agent-studio", agentName: "Quartet Studio", deleted: false,
                    totalMs: 2_160_000, turnCount: 18, assistantCount: 18, thoughtCount: 13, toolCallCount: 34, tokens: tokens
                ),
                UsageStatsAgentRow(
                    agentId: "agent-lab", agentName: "实验室", deleted: false,
                    totalMs: 960_000, turnCount: 8, assistantCount: 8, thoughtCount: 6, toolCallCount: 12, tokens: modelB.tokens
                )
            ],
            byModel: [
                UsageStatsModelRow(
                    modelId: "gpt-5.6", modelName: "gpt-5.6", totalMs: modelA.totalMs, turnCount: modelA.turnCount,
                    assistantCount: modelA.assistantCount, thoughtCount: modelA.thoughtCount, toolCallCount: modelA.toolCallCount, tokens: modelA.tokens
                ),
                UsageStatsModelRow(
                    modelId: "gpt-5.4", modelName: "gpt-5.4", totalMs: modelB.totalMs, turnCount: modelB.turnCount,
                    assistantCount: modelB.assistantCount, thoughtCount: modelB.thoughtCount, toolCallCount: modelB.toolCallCount, tokens: modelB.tokens
                )
            ],
            byTool: [
                UsageStatsToolRow(toolKey: "exec_command", count: 21, totalMs: 780_000),
                UsageStatsToolRow(toolKey: "apply_patch", count: 15, totalMs: 480_000),
                UsageStatsToolRow(toolKey: "view_image", count: 10, totalMs: 240_000)
            ],
            daily: daily,
            previous: UsageStatsPreviousTotals(
                totalMs: 2_640_000, turnCount: 22, toolCallCount: 38, tokensTotal: 17_400, cacheHitRate: 0.21, agentCount: 2
            ),
            note: "stats.tokensLocalEstimateNote", failed: false, error: nil
        )
    }

    private func uiTestActivityStats(
        _ report: UsageStatsReport, agentId: String?, aiProviderId: String?, pastDay: Bool, compare: Bool
    ) -> UsageStatsReport {
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        let hour = calendar.dateInterval(of: .hour, for: Date())?.start ?? today
        let start = pastDay ? hour.addingTimeInterval(-24 * 3_600) : StatsFormat.date(report.range.from) ?? today
        let end = pastDay ? hour : StatsFormat.date(report.range.to) ?? today
        let unit: Calendar.Component = pastDay ? .hour : .day
        let steps = min(100, max(-1, calendar.dateComponents([unit], from: start, to: end).value(for: unit) ?? 0))
        let scopedAgents = report.byAgent.filter { row in
            (agentId?.isEmpty != false || agentId == row.agentId) && (aiProviderId?.isEmpty != false || aiProviderId == "codex")
        }
        let agentIdForModel = ["gpt-5.6": "agent-studio", "gpt-5.4": "agent-lab"]
        let allowed = Set(scopedAgents.map(\.agentId))
        let tools = scopedAgents.isEmpty ? [] : report.byTool
        let empty = UsageStatsSectionTotals(
            totalMs: 0, turnCount: 0, assistantCount: 0, thoughtCount: 0, toolCallCount: 0,
            tokens: UsageStatsTokenTotals(total: 0)
        )
        func agentRow(_ agent: UsageStatsAgentRow, totals: UsageStatsSectionTotals) -> UsageStatsAgentRow {
            UsageStatsAgentRow(
                agentId: agent.agentId, agentName: agent.agentName, deleted: agent.deleted,
                totalMs: totals.totalMs, turnCount: totals.turnCount, assistantCount: totals.assistantCount,
                thoughtCount: totals.thoughtCount, toolCallCount: totals.toolCallCount, tokens: totals.tokens
            )
        }
        let periods = (0..<max(0, steps + 1)).compactMap { index -> UsageActivityPeriod? in
            guard let date = calendar.date(byAdding: unit, value: index, to: start) else { return nil }
            let key = StatsFormat.dateKey(date)
            let day = (!pastDay || date == hour) ? report.daily.first { $0.date == key } : nil
            let models = (day?.models ?? [:]).filter { allowed.contains(agentIdForModel[$0.key] ?? "") }
            let totals = models.values.reduce(empty, mergeUITestActivity)
            let agents = scopedAgents.compactMap { agent -> UsageStatsAgentRow? in
                let sections = models.filter { agentIdForModel[$0.key] == agent.agentId }.values
                guard !sections.isEmpty else { return nil }
                return agentRow(agent, totals: sections.reduce(empty, mergeUITestActivity))
            }
            return UsageActivityPeriod(
                startAt: Int64(date.timeIntervalSince1970 * 1_000), date: key,
                totals: totals, models: models, aiProviderTokens: ["codex": totals.tokens.total],
                agents: agents, tools: agents.isEmpty ? [] : tools, detailedTurns: totals.turnCount
            )
        }
        let totals = periods.map(\.totals).reduce(empty, mergeUITestActivity)
        let agentPeriods = Dictionary(grouping: periods.flatMap { $0.agents ?? [] }, by: \.agentId)
        let active = scopedAgents.compactMap { agent -> UsageStatsAgentRow? in
            guard let rows = agentPeriods[agent.agentId] else { return nil }
            let totals = rows.reduce(empty) { mergeUITestActivity($0, $1) }
            return agentRow(agent, totals: totals)
        }
        let tracking = UsageActivityReport(
            hourly: pastDay, totals: totals, periods: periods, aiProviderTokens: ["codex": totals.tokens.total],
            sessions: totals.turnCount > 0 ? active.count : nil, detailedTurns: totals.turnCount
        )
        return UsageStatsReport(
            range: report.range, byAgent: active,
            byModel: report.byModel.filter { row in periods.contains { $0.models?[row.modelId] != nil } },
            byTool: active.isEmpty ? [] : tools, daily: [], previous: compare ? report.previous : nil,
            note: report.note, failed: false, error: nil, activity: tracking
        )
    }

    private func mergeUITestActivity(_ lhs: UsageStatsSectionTotals, _ rhs: some UsageStatsTotals) -> UsageStatsSectionTotals {
        let a = lhs.tokens
        let b = rhs.tokens
        return UsageStatsSectionTotals(
            totalMs: lhs.totalMs + rhs.totalMs, turnCount: lhs.turnCount + rhs.turnCount,
            assistantCount: lhs.assistantCount + rhs.assistantCount, thoughtCount: lhs.thoughtCount + rhs.thoughtCount,
            toolCallCount: lhs.toolCallCount + rhs.toolCallCount,
            tokens: UsageStatsTokenTotals(
                total: a.total + b.total, reported: a.reported + b.reported,
                input: a.input + b.input, output: a.output + b.output,
                cachedRead: a.cachedRead + b.cachedRead, cachedWrite: a.cachedWrite + b.cachedWrite,
                reasoning: a.reasoning + b.reasoning, imageEstimate: a.imageEstimate + b.imageEstimate,
                estimated: a.estimated + b.estimated, reportedTurns: a.reportedTurns + b.reportedTurns,
                estimatedTurns: a.estimatedTurns + b.estimatedTurns
            )
        )
    }

    private func uiTestUsageDashboard(
        _ report: UsageStatsReport, agentId: String?, pastDay: Bool
    ) -> UsageDashboardReport {
        let calendar = Calendar.current
        let now = Date()
        let end = pastDay
            ? (calendar.dateInterval(of: .hour, for: now)?.start ?? now)
            : (StatsFormat.date(report.range.to) ?? calendar.startOfDay(for: now))
        let start = pastDay
            ? end.addingTimeInterval(-24 * 3_600)
            : (StatsFormat.date(report.range.from) ?? end)
        let unit: Calendar.Component = pastDay ? .hour : .day
        let count = min(100, calendar.dateComponents([unit], from: start, to: end).value(for: unit) ?? 0)
        let selected = agentId == nil || agentId == "" || agentId == "agent-studio"
        let usage = { (tokens: Int, sessions: Int) in
            let breakdown = UsageDashboardBreakdown(
                input: tokens / 10, cacheRead: tokens * 8 / 10, cacheWrite: 0, output: tokens / 10
            )
            let input = Double(breakdown.input) * 0.000_002
            let cache = Double(breakdown.cacheRead) * 0.000_000_2
            let output = Double(breakdown.output) * 0.000_012
            return UsageDashboardTotals(tokens: tokens, sessions: sessions, breakdown: breakdown, cost: UsageDashboardCost(
                total: input + cache + output, input: input, cacheRead: cache, cacheWrite: 0, output: output,
                cacheSavings: Double(breakdown.cacheRead) * 0.000_001_8, pricedTokens: tokens
            ))
        }
        let periods = (0...max(0, count)).compactMap { index -> UsageDashboardPeriod? in
            guard let date = calendar.date(byAdding: unit, value: index, to: start) else { return nil }
            let tokens = report.daily.first { $0.date == StatsFormat.dateKey(date) }?.tokens.reported ?? 0
            let hasUsage = selected && tokens > 0 && (!pastDay || index % 6 == 0)
            let totals = hasUsage ? usage(tokens * 100, 1) : .empty
            return UsageDashboardPeriod(
                startAt: Int64(date.timeIntervalSince1970 * 1_000),
                date: StatsFormat.dateKey(date), aiProviders: hasUsage ? ["codex": totals] : nil, totals: totals
            )
        }
        let tokens = periods.reduce(0) { $0 + $1.totals.tokens }
        guard tokens > 0 else {
            return UsageDashboardReport(hourly: pastDay, totals: .empty, aiProviders: [:], models: [], periods: periods, pricingError: nil)
        }
        let totals = usage(tokens, periods.filter { $0.totals.tokens > 0 }.count)
        return UsageDashboardReport(
            hourly: pastDay, totals: totals, aiProviders: ["codex": totals],
            models: [UsageDashboardModel(aiProviderId: "codex", modelId: "gpt-5.6", totals: totals)],
            periods: periods, pricingError: nil
        )
    }

    private func uiTestJobDetail(id: String) throws -> JobDetail {
        let summary = uiTestJobs.first(where: { $0.id == id }) ?? uiTestJobs[0]
        let json = """
        {
          "id": "\(summary.id)",
          "title": "\(summary.displayTitle)",
          "status": "\(displayedStatus(for: summary))",
          "mode": "\(summary.mode ?? "interactive")",
          "agentId": "\(summary.agentId ?? "agent-studio")",
          "workdir": "\(summary.workdir ?? "/agent/quartet")",
          "createdAt": "2026-08-22T10:00:00Z",
          "updatedAt": "2026-08-22T12:00:00Z",
          "sessionIds": ["session-1"],
          "graphSessionIds": [],
          "firstModelId": "\(summary.modelId ?? "gpt-5.6")",
          "initialAIProviderId": "trae",
          "lastEventSeq": 42
        }
        """
        return try JSONDecoder().decode(JobDetail.self, from: Data(json.utf8))
    }

    private func filteredUITestJobs(agentID: String?) -> [JobSummary] {
        uiTestJobs.filter { job in
            let matchesAgent = agentID == nil || job.agentId == agentID
            let isScheduled = job.scheduleId?.isEmpty == false
            return matchesAgent && (!hideScheduledJobs || !isScheduled)
        }
    }

    private func uiTestGraphRunStatus(jobID: String) -> GraphRunStatusResponse {
        let progress = GraphProgressSummary(
            totalCount: 4, completedCount: 2, failedCount: 0, skippedCount: 0,
            interruptedCount: 0, runningCount: 0, lastError: nil
        )
        return GraphRunStatusResponse(
            run: GraphRunSummary(
                id: "run-e2e", workflowId: "release-check", jobId: jobID,
                agentId: "agent-studio", status: "awaitingInput",
                baseSnapshot: GraphRunSnapshot(
                    workflowId: "release-check", workflowName: "发布检查",
                    config: GraphConfig(nodes: [], edges: []), capturedAt: 0
                ),
                versions: nil, archivedInstances: nil, currentVersion: 3,
                startedAt: Int64(Date().timeIntervalSince1970 * 1_000) - 180_000,
                finishedAt: nil, lastError: nil, progress: progress
            ),
            progress: progress,
            instances: [
                GraphInstanceSummary(
                    key: GraphInstanceKeySummary(nodeId: "review", iterations: nil),
                    nodeId: "review", nodeTitle: "人工确认发布", nodeType: "clarify",
                    status: "awaitingInput", version: 3, sessionId: "session-review",
                    displaySessionId: "session-review", startedAt: nil, finishedAt: nil,
                    durationMs: nil, error: nil, blockedReason: "等待确认发布范围"
                )
            ]
        )
    }

    private func isCurrentConnectionRequest(
        generation: UInt64,
        requestedServerAddress: String,
        requestedUsername: String
    ) -> Bool {
        !Task.isCancelled && generation == connectionGeneration
            && StorageKey.connectionIdentity(for: serverAddress)
                == StorageKey.connectionIdentity(for: requestedServerAddress)
            && username.trimmingCharacters(in: .whitespacesAndNewlines) == requestedUsername
    }

    private func finishSupersededConnectionIfNeeded(generation: UInt64) {
        if generation == connectionGeneration, phase == .connecting {
            phase = .disconnected
            hasPendingSync = false
        }
    }

    private func applyFirstPage(_ response: JobsPage) {
        pruneExpiredOptimisticJobExecutions()
        var merged = response.jobs.map(reconcileOptimisticJobExecution)
        appendMissingOptimisticJobs(to: &merged)
        merged.sort(by: jobComesBefore)
        notifyAboutFinishedJobs(from: jobs, to: merged)
        jobs = merged
        nextCursor = response.nextCursor
        hasMoreJobs = response.hasMore
    }

    private func applyPolledFirstPage(_ response: JobsPage) {
        pruneExpiredOptimisticJobExecutions()
        let previousJobs = jobs
        let previousByID = Dictionary(uniqueKeysWithValues: previousJobs.map { ($0.id, $0) })
        let fetchedIDs = Set(response.jobs.map(\.id))
        var merged = response.jobs.map { fresh in
            let fresh = reconcileOptimisticJobExecution(fresh)
            guard let existing = previousByID[fresh.id] else { return fresh }
            return existing == fresh ? existing : fresh
        }

        if response.hasMore, let cutoff = response.jobs.last {
            for existing in previousJobs where !fetchedIDs.contains(existing.id) {
                if !jobComesBefore(existing, cutoff) {
                    merged.append(existing)
                }
            }
        }
        appendMissingOptimisticJobs(to: &merged)
        merged.sort(by: jobComesBefore)
        notifyAboutFinishedJobs(from: previousJobs, to: merged)
        jobs = merged

        let hadLoadedAdditionalPages = previousJobs.count > 100
        if !hadLoadedAdditionalPages || !response.hasMore {
            nextCursor = response.nextCursor
            hasMoreJobs = response.hasMore
        }
    }

    private func jobComesBefore(_ lhs: JobSummary, _ rhs: JobSummary) -> Bool {
        let lhsPinnedAt = lhs.pinnedAt ?? 0
        let rhsPinnedAt = rhs.pinnedAt ?? 0
        let lhsPinned = lhsPinnedAt > 0
        let rhsPinned = rhsPinnedAt > 0
        if lhsPinned != rhsPinned { return lhsPinned }
        if lhsPinnedAt != rhsPinnedAt { return lhsPinnedAt > rhsPinnedAt }
        if lhs.updatedAt != rhs.updatedAt { return lhs.updatedAt > rhs.updatedAt }
        return lhs.id < rhs.id
    }

    func openTaskPush(_ route: TaskPushRoute) {
        guard !isRunningUITests else { return }
        switch route.destination {
        case .message:
            pendingTaskPush = route
            Task { await openPendingTaskPush() }
        case .job(let jobID, let sessionID, let graphRunID):
            pendingTaskPush = nil
            guard let source = taskPush.source(for: route.bindingID) else {
                present(APIError(summary: "任务提醒已失效", detail: "这条提醒的设备绑定已失效。".localizedForApp))
                return
            }
            guard source.serverAddress == StorageKey.connectionIdentity(for: serverAddress)
                    || serverBookmarks.contains(where: { $0.id == source.serverAddress }) else {
                present(APIError(summary: "任务提醒已失效", detail: "此提醒来自已删除的服务器。".localizedForApp))
                return
            }
            let destination = TaskPushDestination(
                bindingID: route.bindingID, serverAddress: source.serverAddress, userID: source.userID,
                jobID: jobID, sessionID: sessionID, graphRunID: graphRunID
            )
            presentedPushArchive = nil
            taskPushDestination = destination
            if phase != .booting {
                Task { await prepareTaskPushConnection(destination) }
            }
        }
    }

    func receiveTaskPush(_ route: TaskPushRoute) {
        if case .message = route.destination {
            if let source = taskPush.source(for: route.bindingID),
               pushArchive.account == PushArchiveAccount(serverAddress: source.serverAddress, userID: source.userID) {
                pushArchive.refresh(afterCurrent: true)
            }
            return
        }
        guard phase == .connected, !isRefreshing, let source = taskPush.source(for: route.bindingID),
              source.serverAddress == serverAddress, source.userID == signedInUserID else { return }
        Task { await refreshDashboard(userInitiated: false, disconnectOnFailure: false) }
    }

    func dismissTaskPushDestination(_ destination: TaskPushDestination) {
        guard taskPushDestination?.id == destination.id else { return }
        taskPushDestination = nil
        if !shouldRestoreConnection { cancelScheduledReconnect(resetDelay: true) }
    }

    func prepareTaskPushConnection(_ destination: TaskPushDestination) async {
        guard taskPushDestination?.id == destination.id, !isLeavingConnection else { return }
        if destination.serverAddress != StorageKey.connectionIdentity(for: serverAddress) {
            guard let bookmark = serverBookmarks.first(where: { $0.id == destination.serverAddress }) else {
                dismissTaskPushDestination(destination)
                present(APIError(summary: "任务提醒已失效", detail: "此提醒来自已删除的服务器。".localizedForApp))
                return
            }
            await switchServer(to: bookmark, keepingTaskPushDestination: true)
        } else if phase == .disconnected {
            await connect(refreshEntryAddress: true)
        }
    }

    func isTaskPushAccountCurrent(_ destination: TaskPushDestination) -> Bool {
        destination.serverAddress == StorageKey.connectionIdentity(for: serverAddress)
            && destination.userID == signedInUserID && permissions.contains("job.read")
    }

    func cachedTaskPushJobTitle(_ destination: TaskPushDestination) -> String? {
        guard destination.serverAddress == StorageKey.connectionIdentity(for: serverAddress),
              isTaskPushAccountCurrent(destination)
                || (signedInUserID == nil && destination.userID == pushArchive.account?.userID) else { return nil }
        return jobSummary(id: destination.jobID)?.displayTitle
    }

    func loadTaskPushJob(_ destination: TaskPushDestination) async throws -> (route: ChatRoute, detail: JobDetail) {
        let generation = connectionGeneration
        guard phase == .connected, taskPushDestination?.id == destination.id,
              destination.serverAddress == StorageKey.connectionIdentity(for: serverAddress) else { throw CancellationError() }
        guard signedInUserID == destination.userID else {
            throw APIError(summary: "账号与任务提醒不匹配", detail: "请登录接收这条提醒的账号后重新打开。".localizedForApp)
        }
        guard permissions.contains("job.read") else {
            throw APIError(summary: "权限不足", detail: "当前账号没有读取任务的权限。".localizedForApp)
        }
        guard taskPush.source(for: destination.bindingID) != nil else {
            throw APIError(summary: "任务提醒已失效", detail: "这条提醒的设备绑定已失效。".localizedForApp)
        }
        let detail = try await jobDetail(id: destination.jobID)
        guard generation == connectionGeneration, taskPushDestination?.id == destination.id,
              isTaskPushAccountCurrent(destination), taskPush.source(for: destination.bindingID) != nil,
              !Task.isCancelled else { throw CancellationError() }
        if let runID = destination.graphRunID, runID != detail.graphRunId {
            throw APIError(summary: "工作流运行已不可用", detail: "此任务当前关联的工作流运行已变更。".localizedForApp)
        }
        if let sessionID = destination.sessionID,
           !(detail.sessionIds ?? []).contains(sessionID), !(detail.graphSessionIds ?? []).contains(sessionID) {
            throw APIError(summary: "任务会话已不可用", detail: "此提醒对应的会话已无法打开。".localizedForApp)
        }
        let summary = detail.summary
        return (ChatRoute(
            summary: summary, aiProviderType: summary.aiProviderId, modelID: summary.modelId,
            thoughtLevelID: summary.acpThoughtLevel, targetSessionID: destination.sessionID
        ), detail)
    }

    private func openPendingTaskPush() async {
        guard !isOpeningTaskPush, phase != .booting, let route = pendingTaskPush,
              case .message(let id) = route.destination else { return }
        guard let source = taskPush.source(for: route.bindingID) else {
            pendingTaskPush = nil
            present(APIError(summary: "任务提醒已失效", detail: "这条提醒的设备绑定已失效。".localizedForApp))
            return
        }
        if pushArchive.account == PushArchiveAccount(serverAddress: source.serverAddress, userID: source.userID) {
            pendingTaskPush = nil
            presentedPushArchive = PushArchivePresentation(messageID: id)
            pushArchive.refresh(afterCurrent: true)
            return
        }
        guard phase != .connecting else { return }
        isOpeningTaskPush = true
        let openingGeneration = connectionGeneration
        defer {
            isOpeningTaskPush = false
            if let next = pendingTaskPush,
               next != route || (phase == .connected && openingGeneration != connectionGeneration) {
                Task { await openPendingTaskPush() }
            }
        }
        if StorageKey.connectionIdentity(for: serverAddress) != source.serverAddress {
            guard let bookmark = serverBookmarks.first(where: { $0.id == source.serverAddress }) else {
                pendingTaskPush = nil
                present(APIError(summary: "任务提醒已失效", detail: "此提醒来自已删除的服务器。".localizedForApp))
                return
            }
            await switchServer(to: bookmark)
        }
        guard pendingTaskPush == route, phase == .connected,
              StorageKey.connectionIdentity(for: serverAddress) == source.serverAddress else { return }
        guard signedInUserID == source.userID else {
            pendingTaskPush = nil
            present(APIError(summary: "账号与任务提醒不匹配", detail: "请登录接收这条提醒的账号后重新打开。".localizedForApp))
            return
        }

        pendingTaskPush = nil
        guard hasPushArchiveAccess else {
            present(APIError(summary: "权限不足", detail: "当前账号没有读取推送消息的权限。".localizedForApp))
            return
        }
        guard taskPush.source(for: route.bindingID) != nil else {
            present(APIError(summary: "任务提醒已失效", detail: "这条提醒的设备绑定已失效。".localizedForApp))
            return
        }
        presentedPushArchive = PushArchivePresentation(messageID: id)
    }

    private func notifyAboutFinishedJobs(from previousJobs: [JobSummary], to currentJobs: [JobSummary]) {
        guard let bindingID = taskPush.localNotificationSource else { return }
        let previousByID = Dictionary(uniqueKeysWithValues: previousJobs.map { ($0.id, $0) })
        let terminalStatuses: Set<String> = ["completed", "failed", "stopped"]

        for job in currentJobs {
            guard terminalStatuses.contains(job.status),
                  let previous = previousByID[job.id],
                  !terminalStatuses.contains(previous.status) else { continue }
            scheduleJobCompletionNotification(for: job, bindingID: bindingID)
        }
    }

    private func scheduleJobCompletionNotification(for job: JobSummary, bindingID: String) {
        guard UIApplication.shared.applicationState == .background else { return }

        let content = UNMutableNotificationContent()
        content.title = "Job 执行结束".localizedForApp
        content.body = "\(job.displayTitle) · \(job.statusLabel)"
        content.sound = .default
        content.userInfo = ["jobId": job.id, "bindingId": bindingID]

        let request = UNNotificationRequest(
            identifier: "job-finished-\(job.id)-\(job.updatedAt)-\(job.status)",
            content: content,
            trigger: nil
        )
        Task { @MainActor [weak self] in
            do {
                try await UNUserNotificationCenter.current().add(request)
            } catch {
                self?.present(APIError(
                    summary: "无法发送 Job 完成通知",
                    detail: "Job：\(job.displayTitle)\nJob ID：\(job.id)\n状态：\(job.status)\n\n\(String(reflecting: error))"
                ))
            }
        }
    }

    private func reconcileOptimisticJobExecution(_ fresh: JobSummary) -> JobSummary {
        guard let optimistic = optimisticJobExecutions[fresh.id] else { return fresh }
        let hasStarted = fresh.status == "running" || fresh.status == "stepStopping" || fresh.status == "sessionStopping"
        let hasNewerTerminalState = fresh.status != "pending"
            && fresh.updatedAt > optimistic.baseline.updatedAt
        if hasStarted || hasNewerTerminalState {
            optimisticJobExecutions.removeValue(forKey: fresh.id)
            return fresh
        }
        return fresh.updating(
            status: "running",
            updatedAt: max(fresh.updatedAt, optimistic.display.updatedAt)
        )
    }

    private func appendMissingOptimisticJobs(to merged: inout [JobSummary]) {
        let existingIDs = Set(merged.map(\.id))
        for (id, optimistic) in optimisticJobExecutions
        where !existingIDs.contains(id) && shouldDisplayJob(optimistic.display) {
            merged.append(optimistic.display)
        }
    }

    /// Bounds how long an optimistic "running" overlay may outlive the sync that should have replaced
    /// it. `reconcileOptimisticJobExecution` needs the server to report either `running` or a state
    /// newer than the baseline, and neither arrives when a run starts and finishes inside a single poll
    /// interval, or when the baseline was stamped from a device clock running ahead of the server's.
    /// Without an expiry that row would show a spinning "running" for the rest of the session, keeping
    /// the pending-sync notice up and the dashboard pinned to the 5 second poll interval with it.
    private func pruneExpiredOptimisticJobExecutions() {
        guard !optimisticJobExecutions.isEmpty else { return }
        let now = Date()
        optimisticJobExecutions = optimisticJobExecutions.filter { _, optimistic in
            now.timeIntervalSince(optimistic.startedAt) <= Self.optimisticJobExecutionLifetime
        }
    }

    private static let optimisticJobExecutionLifetime: TimeInterval = 120

    private func upsertVisibleJob(_ job: JobSummary) {
        guard shouldDisplayJob(job) else { return }
        if let index = jobs.firstIndex(where: { $0.id == job.id }) {
            jobs[index] = job
        } else {
            jobs.append(job)
        }
        jobs.sort(by: jobComesBefore)
    }

    private func shouldDisplayJob(_ job: JobSummary) -> Bool {
        if let selectedAgentID, job.agentId != selectedAgentID { return false }
        if hideScheduledJobs, job.scheduleId?.isEmpty == false { return false }
        return true
    }

    private func beginDashboardRequest() -> UInt64 {
        dashboardGeneration &+= 1
        dashboardRefreshTask?.cancel()
        loadMoreTask?.cancel()
        dashboardRefreshTask = nil
        loadMoreTask = nil
        isLoadingMore = false
        return dashboardGeneration
    }

    @discardableResult
    private func invalidateDashboardRequests() -> UInt64 {
        let generation = beginDashboardRequest()
        isRefreshing = false
        return generation
    }

    private func isCurrentDashboardGeneration(_ generation: UInt64) -> Bool {
        generation == dashboardGeneration && !Task.isCancelled
    }

    private func isCurrentDashboardRequest(generation: UInt64, agentID: String?) -> Bool {
        isCurrentDashboardGeneration(generation) && selectedAgentID == agentID
    }

    private func isCurrentPageRequest(
        generation: UInt64,
        agentID: String?,
        cursor: String
    ) -> Bool {
        isCurrentDashboardRequest(generation: generation, agentID: agentID)
            && nextCursor == cursor
    }

    private func dashboardCacheSnapshot() -> DashboardCacheSnapshot {
        DashboardCacheSnapshot(
            agents: agents,
            jobs: jobs.map { job in
                CachedJobSummary(optimisticJobExecutions[job.id]?.baseline ?? job)
            },
            selectedAgentID: selectedAgentID,
            serverAddress: serverAddress,
            credentialNamespace: credentialCacheNamespace,
            savedAt: lastSuccessfulSyncAt ?? Date()
        )
    }

    private func loadCachedDashboardIfNeeded() async {
        guard !hasLoadedCachedDashboard else { return }
        hasLoadedCachedDashboard = true
        guard let snapshot = await cacheStore.load() else { return }
        guard StorageKey.connectionIdentity(for: snapshot.serverAddress) == StorageKey.connectionIdentity(for: serverAddress) else {
            await cacheStore.clear()
            return
        }
        guard snapshot.credentialNamespace == credentialCacheNamespace else {
            await cacheStore.clear()
            return
        }
        guard snapshot.selectedAgentID == selectedAgentID else {
            await cacheStore.clear()
            return
        }
        agents = snapshot.agents
        let cachedJobs = snapshot.jobs.map(\.jobSummary)
        jobs = hideScheduledJobs
            ? cachedJobs.filter { $0.scheduleId?.isEmpty != false }
            : cachedJobs
        isDataStale = true
        hasPendingSync = true
        if lastSuccessfulSyncAt == nil {
            lastSuccessfulSyncAt = snapshot.savedAt
        }
    }

    private func markSyncSucceeded() {
        phase = .connected
        cancelScheduledReconnect(resetDelay: true)
        let now = Date()
        lastSuccessfulSyncAt = now
        defaults.set(now.timeIntervalSince1970, forKey: StorageKey.lastSuccessfulSyncAt)
        isDataStale = false
        hasPendingSync = !optimisticJobExecutions.isEmpty
    }

    private func handleSyncFailure(
        _ error: Error,
        presentToUser: Bool,
        disconnect: Bool
    ) {
        if disconnect {
            phase = .disconnected
        } else {
            phase = .connected
        }
        if hasDashboardContent {
            isDataStale = true
            hasPendingSync = true
        }
        recordSyncFailure(error)
        if (error as? APIError)?.isRetryableConnectionFailure == true, shouldRestoreConnection {
            scheduleReconnect()
            return
        }
        if presentToUser {
            present(error)
        }
    }

    private func recordSyncFailure(_ error: Error) {
        let failureMessage: String
        if let apiError = error as? APIError {
            failureMessage = "\(apiError.summary)\n\n\(apiError.detail)"
        } else {
            failureMessage = String(describing: error)
        }
        lastSyncFailureMessage = failureMessage
    }

    private func applyGraphStatus(
        job: JobSummary,
        response: GraphRunStatusResponse,
        graphStates: inout [String: GraphJobState]
    ) {
        guard let run = response.run else { return }
        let jobID = job.id
        // The response was just fetched from the server, so it is at least as fresh as every Job record
        // already in hand: stamp it with the newest known revision so an older route snapshot (a pushed
        // GraphRunView holds a frozen `JobSummary`) cannot make the entry look outdated right away.
        let observedJobUpdatedAt = max(job.updatedAt, jobSummary(id: jobID)?.updatedAt ?? 0)
        let state = GraphJobState(
            status: run.status,
            lastError: run.lastError?.fullDetail ?? response.progress?.lastError,
            jobUpdatedAt: observedJobUpdatedAt,
            updatedAt: Date()
        )
        graphStates[jobID] = state
    }

    private func applyGraphStatus(job: JobSummary, response: GraphRunStatusResponse) {
        var updatedGraphStates = graphJobStates
        applyGraphStatus(job: job, response: response, graphStates: &updatedGraphStates)
        if graphJobStates != updatedGraphStates {
            graphJobStates = updatedGraphStates
        }
    }

    private func statusLabel(_ status: String) -> String {
        switch status {
        case "pending": "等待中".localizedForApp
        case "running": "运行中".localizedForApp
        case "awaitingInput": "等待人工".localizedForApp
        case "stepStopping": "步骤后停止中".localizedForApp
        case "stepStopped": "已在步骤后停止".localizedForApp
        case "sessionStopping": "当前 Session 后停止中".localizedForApp
        case "sessionStopped": "已在 Session 后停止".localizedForApp
        case "completed": "已完成".localizedForApp
        case "failed": "失败".localizedForApp
        case "timedOut": "已超时".localizedForApp
        case "stopped": "已停止".localizedForApp
        default: status
        }
    }

    private func clearSessionCookies(for serverAddress: String) {
        guard let url = URL(string: serverAddress),
              let cookies = HTTPCookieStorage.shared.cookies(for: url) else { return }
        for cookie in cookies where cookie.name == "quartet_session" {
            HTTPCookieStorage.shared.deleteCookie(cookie)
        }
    }

    private func rotateCredentialCacheNamespace() {
        credentialCacheNamespace = UUID().uuidString
        defaults.set(credentialCacheNamespace, forKey: StorageKey.credentialCacheNamespace)
    }

    private var hasDashboardContent: Bool {
        !agents.isEmpty || !jobs.isEmpty
    }

    private func sentMessageHistoryScope(agentID: String?) -> String {
        let server = StorageKey.connectionIdentity(for: serverAddress) ?? serverAddress
        return "\(server)|\(agentID ?? "default")"
    }

    private enum StorageKey {
        static let serverAddress = "quartet.serverAddress"
        static let resolvedServerAddress = "quartet.resolvedServerAddress"
        static let resolvedServerAddressEntryIdentity = "quartet.resolvedServerAddressEntryIdentity"
        static let username = "quartet.username"
        static let connectionValidated = "quartet.connectionValidated"
        static let pushArchiveAccount = "quartet.pushArchive.account"
        static let selectedAgentID = "quartet.selectedAgentID"
        static let hideScheduledJobs = "quartet.hideScheduledJobs"
        static let appLanguage = "quartet.appLanguage"
        static let lastSuccessfulSyncAt = "quartet.lastSuccessfulSyncAt"
        static let credentialCacheNamespace = "quartet.credentialCacheNamespace"
        static let messagePresetCacheUserID = "quartet.messagePresetCache.userID"
        static let legacyTokenAccount = "ai-provider-auth-token"

        static func migrateAgentPreferences(in defaults: UserDefaults) {
            let marker = "quartet.agentMigrationV1"
            guard !defaults.bool(forKey: marker) else { return }
            let saved = defaults.dictionaryRepresentation()
            for (key, value) in saved {
                var newKey = key
                var newValue = value
                if key == "quartet.selectedWorkspaceID" || key.hasPrefix("quartet.lastSentMessageWorkspaceID.") {
                    newKey = key.replacingOccurrences(of: "WorkspaceID", with: "AgentID")
                    if let id = value as? String { newValue = agentID(forLegacyID: id) }
                } else if key.hasPrefix("quartet.conversationHome.") || key.hasPrefix("quartet.newConversationDraft.") {
                    guard let separator = key.lastIndex(of: "."),
                          let bytes = Data(base64Encoded: String(key[key.index(after: separator)...])),
                          let id = String(data: bytes, encoding: .utf8) else { continue }
                    if id.hasPrefix("ws-") {
                        let encoded = Data(agentID(forLegacyID: id).utf8).base64EncodedString()
                        newKey = "\(key[...separator])\(encoded)"
                    } else if key.hasPrefix("quartet.conversationHome."), let current = value as? String, current.hasPrefix("ws-") {
                        defaults.set(agentID(forLegacyID: current), forKey: key)
                    }
                } else if key.hasPrefix("quartet.sentMessageHistory."),
                          let bytes = Data(base64Encoded: String(key.dropFirst("quartet.sentMessageHistory.".count))),
                          let scope = String(data: bytes, encoding: .utf8), let separator = scope.lastIndex(of: "|") {
                    let id = String(scope[scope.index(after: separator)...])
                    guard id.hasPrefix("ws-") else { continue }
                    let encoded = Data("\(scope[...separator])\(agentID(forLegacyID: id))".utf8).base64EncodedString()
                    newKey = "quartet.sentMessageHistory.\(encoded)"
                }
                if newKey != key, defaults.object(forKey: newKey) == nil {
                    defaults.set(newValue, forKey: newKey)
                }
            }
            defaults.set(true, forKey: marker)
        }

        private static func agentID(forLegacyID id: String) -> String {
            id.hasPrefix("ws-") ? "agent-\(id.dropFirst(3))" : id
        }

        static func conversationHome(for account: ConversationHomeAccount, agentID: String? = nil) -> String {
            let scope = "\(account.serverAddress)|\(account.userID)"
            let key = "quartet.conversationHome.\(Data(scope.utf8).base64EncodedString())"
            guard let agentID else { return key }
            return "\(key).\(Data(agentID.utf8).base64EncodedString())"
        }

        static func homeFileDirectory(for account: ConversationHomeAccount) -> String {
            let scope = "\(account.serverAddress)|\(account.userID)"
            return "quartet.lastHomeFileDirectory.\(Data(scope.utf8).base64EncodedString())"
        }

        static func lastSentMessageAgentID(for serverAddress: String) -> String {
            let server = connectionIdentity(for: serverAddress) ?? serverAddress
            let encodedServer = Data(server.utf8).base64EncodedString()
            return "quartet.lastSentMessageAgentID.\(encodedServer)"
        }

        static func newConversationDraft(for serverAddress: String, username: String, agentID: String? = nil) -> String {
            let server = connectionIdentity(for: serverAddress) ?? serverAddress
            let scope = "\(server)|\(username)"
            let encodedScope = Data(scope.utf8).base64EncodedString()
            let key = "quartet.newConversationDraft.\(encodedScope)"
            guard let agentID else { return key }
            return "\(key).\(Data(agentID.utf8).base64EncodedString())"
        }

        static func lastNewConversationConfiguration(for serverAddress: String, username: String) -> String {
            let server = connectionIdentity(for: serverAddress) ?? serverAddress
            let scope = "\(server)|\(username)"
            let encodedScope = Data(scope.utf8).base64EncodedString()
            return "quartet.lastNewConversationConfiguration.\(encodedScope)"
        }

        static func jobConversationDraft(for serverAddress: String, username: String, jobID: String) -> String {
            let server = connectionIdentity(for: serverAddress) ?? serverAddress
            let scope = "\(server)|\(username)|\(jobID)"
            let encodedScope = Data(scope.utf8).base64EncodedString()
            return "quartet.jobConversationDraft.\(encodedScope)"
        }

        static func legacyTokenAccount(for serverAddress: String) -> String {
            "ai-provider-auth-token|\(connectionIdentity(for: serverAddress) ?? "invalid-server")"
        }

        static func connectionIdentity(for serverAddress: String) -> String? {
            guard let client = try? APIClient(serverAddress: serverAddress) else {
                return nil
            }
            return client.baseURL.absoluteString
        }

    }

    private struct DashboardPollScope: Equatable {
        let connectionIdentity: String?
        let agentID: String?
        let excludeScheduled: Bool
    }
}
