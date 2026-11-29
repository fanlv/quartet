import SwiftUI
import UIKit

struct JobsView: View {
    private enum Destination: Hashable {
        case job(ChatRoute)
        case taskPush(TaskPushDestination)
    }

    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.mainTabBarInset) private var mainTabBarInset
    @Binding private var showsMainTabBar: Bool
    @State private var path: [Destination]
    @State private var presentsNewConversation = false
    /// Route the new-conversation sheet asked to open, parked until the sheet has actually gone away.
    /// Dismissing and pushing in the same state update is the classic way to lose the push.
    @State private var pendingRoute: ChatRoute?
    @State private var actionPresentation: JobActionPresentation?
    @State private var presentsConnectionStatus = false
    @State private var presentsWorkspaceSelector = false
    @State private var showsOnlyActiveJobs = false

    init(showsMainTabBar: Binding<Bool>, taskPushDestination: TaskPushDestination?) {
        _showsMainTabBar = showsMainTabBar
        _path = State(initialValue: taskPushDestination.map { [.taskPush($0)] } ?? [])
    }

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    connectionNotice
                    sectionHeader
                    jobList
                }
            }
            .background(QuartetTheme.canvas)
            .mainTabBarBottomInset(mainTabBarInset)
            .navigationTitle("运行台")
            .navigationBarTitleDisplayMode(.inline)
            .refreshable { await model.refreshDashboard() }
            // Keyed on connectivity rather than a bare `.task`: launching offline with cached jobs used
            // to raise a modal error sheet for a secondary concern on top of the non-modal connection
            // notice, and it never retried afterwards, so agent/model names stayed as raw ids for the
            // rest of the session. The unreachable-server error itself stays visible in that notice.
            .task(id: model.connectionState.isConnected) {
                guard model.connectionState.isConnected else { return }
                await model.refreshAgentCatalog()
            }
            .navigationDestination(for: Destination.self) { destination in
                switch destination {
                case .job(let route):
                    if route.summary.mode == "graph", route.targetSessionID == nil {
                        GraphRunView(summary: route.summary)
                    } else {
                        JobChatView(route: route)
                    }
                case .taskPush(let destination):
                    TaskPushJobView(destination: destination)
                        .id(destination.id)
                }
            }
            .toolbar {
                ToolbarItem(placement: .principal) {
                    workspaceSelector
                }
                ToolbarItem(placement: .topBarLeading) {
                    Button { presentsConnectionStatus = true } label: {
                        ConnectionBadge(
                            state: model.connectionState,
                            isRefreshing: model.isRefreshing
                        )
                    }
                    .accessibilityLabel(connectionStatusAccessibilityLabel)
                    .accessibilityIdentifier("connection-status-button")
                }
                .sharedBackgroundVisibility(.hidden)
                ToolbarItem(placement: .topBarTrailing) {
                    Button { presentsNewConversation = true } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("新建任务")
                    .accessibilityIdentifier("new-conversation-button")
                }
                .sharedBackgroundVisibility(.hidden)
            }
            .sheet(isPresented: $presentsNewConversation, onDismiss: {
                guard let route = pendingRoute else { return }
                pendingRoute = nil
                path.append(.job(route))
            }) {
                NewConversationView { route in
                    pendingRoute = route
                    // Hidden here rather than in `onDismiss`: the bar is still covered by the sheet at
                    // this point, whereas hiding it after dismissal completes flashes it for a frame
                    // before the push begins.
                    setMainTabBarVisible(false)
                    presentsNewConversation = false
                }
                .quartetSheetStyle()
            }
            .sheet(isPresented: $presentsConnectionStatus) {
                DashboardConnectionView()
                    .environmentObject(model)
            }
            .sheet(isPresented: $presentsWorkspaceSelector) {
                WorkspaceLaunchPicker(
                    workspaces: model.workspaces,
                    selectedWorkspaceID: model.selectedWorkspaceID,
                    includesAllOption: true,
                    accessibilityIdentifierPrefix: "workspace-filter-",
                    onSelect: { workspaceID in
                        Task { await model.selectWorkspace(workspaceID) }
                    }
                )
                .presentationDetents([.medium, .large])
                .quartetSheetStyle()
            }
            .sheet(item: $actionPresentation) { presentation in
                let job = presentation.job
                JobActionsSheet(
                    job: job,
                    initialContent: presentation.initialContent,
                    onTogglePinned: {
                        actionPresentation = nil
                        togglePinned(job)
                    },
                    onRename: { title in
                        actionPresentation = nil
                        Task {
                            do { try await model.renameJob(id: job.id, title: title) }
                            catch { model.present(error) }
                        }
                    },
                    onDelete: {
                        actionPresentation = nil
                        Task {
                            do { try await model.deleteJob(id: job.id) }
                            catch { model.present(error) }
                        }
                    }
                )
                .presentationDetents([.medium])
                .quartetSheetStyle()
            }
        }
        .toolbarBackground(QuartetTheme.canvas, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        // Keep the dashboard task on the navigation container: the root ScrollView disappears while
        // a destination is pushed, but the container stays alive and must keep its shared list fresh.
        .task(id: dashboardPollingConfiguration) {
            let configuration = dashboardPollingConfiguration
            guard configuration.isActive, !model.isRunningUITests else { return }
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(5))
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                await model.pollDashboard()
            }
        }
        .onAppear { setMainTabBarVisible(path.isEmpty) }
        .onChange(of: model.taskPushDestination) { _, destination in
            if let destination {
                pendingRoute = nil
                presentsNewConversation = false
                presentsConnectionStatus = false
                presentsWorkspaceSelector = false
                actionPresentation = nil
                path = [.taskPush(destination)]
            } else if case .taskPush = path.first {
                path = []
            }
        }
        .onChange(of: path) { previous, current in
            setMainTabBarVisible(current.isEmpty)
            guard !previous.isEmpty, current.isEmpty else { return }
            if case .taskPush(let destination) = previous.first {
                model.dismissTaskPushDestination(destination)
            }
            // Web remounts the home list and immediately fetches it after leaving a chat. This
            // NavigationStack keeps its root alive, so explicitly refresh when a destination is
            // popped to avoid showing the pre-chat terminal snapshot.
            Task { await model.reloadJobs() }
        }
    }

    @ViewBuilder
    private var connectionNotice: some View {
        let state = model.connectionState
        if !state.isConnected || state.isStale || state.hasPendingSync {
            Button { presentsConnectionStatus = true } label: {
                HStack(spacing: 12) {
                    Image(systemName: connectionNoticeIcon(state))
                        .font(.quartet(.control, weight: .semibold))
                        .foregroundStyle(connectionNoticeColor(state))
                        .frame(width: 34, height: 34)
                        .background(connectionNoticeColor(state).opacity(0.12), in: Circle())

                    VStack(alignment: .leading, spacing: 2) {
                        Text(connectionHeadline(state))
                            .font(.quartet(.control, weight: .semibold))
                            .foregroundStyle(QuartetTheme.primaryText)
                        Text(connectionNoticeDetail(state))
                            .font(.quartet(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right")
                        .font(.quartet(.detail, weight: .bold))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 54)
                .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 16))
                .overlay(RoundedRectangle(cornerRadius: 16).stroke(connectionNoticeColor(state).opacity(0.24)))
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 20)
            .padding(.top, 6)
            .accessibilityIdentifier("connection-notice")
        }
    }

    private var workspaceSelector: some View {
        Button { presentsWorkspaceSelector = true } label: {
            HStack(spacing: 6) {
                Text(selectedWorkspaceTitle)
                    .font(.quartet(.regular, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.quartet(.compact, weight: .bold))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            .frame(maxWidth: 190)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("工作空间，当前为\(selectedWorkspaceTitle)")
        .accessibilityHint("点按选择其他工作空间")
        .accessibilityIdentifier("workspace-selector")
    }

    @ViewBuilder
    private var jobList: some View {
        if model.jobs.isEmpty && model.isRefreshing {
            HStack { Spacer(); ProgressView(); Spacer() }
                .padding(.top, 80)
        } else if visibleJobs.isEmpty {
            ContentUnavailableView {
                Label(
                    LocalizedStringKey(showsOnlyActiveJobs ? "暂无进行中的 Job" : "暂无 Job"),
                    systemImage: showsOnlyActiveJobs ? "line.3.horizontal.decrease.circle" : "waveform.path"
                )
            } description: {
                Text((showsOnlyActiveJobs
                    ? "当前没有进行中的任务。"
                    : model.selectedWorkspace == nil
                        ? "当前筛选下还没有任务。"
                        : "这个工作空间在当前筛选下还没有任务。").localizedForApp)
            } actions: {
                if showsOnlyActiveJobs {
                    Button("查看全部任务") {
                        withAnimation(.snappy(duration: 0.24)) {
                            showsOnlyActiveJobs = false
                        }
                    }
                } else {
                    if model.selectedWorkspace != nil {
                        Button("查看全部工作空间") {
                            Task { await model.selectWorkspace(nil) }
                        }
                    }
                    if model.hideScheduledJobs {
                        Button("显示定时任务") {
                            Task { await model.setHideScheduledJobs(false) }
                        }
                    }
                }
            }
            // The enclosing LazyVStack is leading-aligned, so without this the empty state hugs the
            // left edge instead of centering the way `ContentUnavailableView` is meant to.
            .frame(maxWidth: .infinity)
            .padding(.top, 54)
        } else {
            jobRecords
        }
    }

    private var jobRecords: some View {
        let jobs = visibleJobs
        return LazyVStack(spacing: 0) {
            ForEach(jobs) { job in
                VStack(spacing: 0) {
                    JobRow(
                        job: job,
                        workspace: workspace(for: job),
                        displayedStatus: model.displayedStatus(for: job),
                        statusLabel: model.displayedStatusLabel(for: job),
                        agentName: agentName(for: job.agentId),
                        modelName: AgentConfigurationDisplay.modelName(
                            job.modelId,
                            agentReference: job.agentId,
                            agents: model.agentCatalogSnapshot
                        ),
                        onOpen: { openJob(job) },
                        onShowActions: { presentActions(for: job) }
                    )
                    .accessibilityAction(named: (job.pinnedAt ?? 0) > 0 ? "取消置顶" : "置顶") {
                        togglePinned(job)
                    }
                    .accessibilityAction(named: "重命名") {
                        presentActions(for: job, initialContent: .rename)
                    }
                    .accessibilityAction(named: "删除任务") {
                        presentActions(for: job, initialContent: .deleteConfirmation)
                    }

                    if job.id != jobs.last?.id || showsLoadMoreJobs {
                        Rectangle()
                            .fill(QuartetTheme.divider)
                            .frame(height: 1)
                    }
                }
                .task(id: GraphStatusRefreshKey(job: job)) {
                    await model.refreshGraphStatusIfNeeded(for: job)
                }
                .onAppear {
                    guard job.id == jobs.last?.id, showsLoadMoreJobs else { return }
                    Task { await model.loadMoreJobs() }
                }
            }
            if model.isLoadingMore && !showsOnlyActiveJobs {
                ProgressView()
                    .frame(maxWidth: .infinity, minHeight: 60)
                    .accessibilityLabel("加载更多")
            }
        }
        .quartetRecordListStyle()
        .padding(.horizontal, 16)
    }

    private var sectionHeader: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                sectionTitle
                scheduledJobsToggle
                Spacer(minLength: 0)
                activeJobsFilter
            }

            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 10) {
                    sectionTitle
                    Spacer(minLength: 8)
                    activeJobsFilter
                }
                scheduledJobsToggle
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 14)
        .padding(.bottom, 10)
    }

    private var sectionTitle: some View {
        Text("最近任务")
            .font(.quartet(.regular, weight: .semibold))
            .foregroundStyle(QuartetTheme.primaryText)
            .fixedSize(horizontal: true, vertical: false)
    }

    private var scheduledJobsToggle: some View {
        Button {
            Task { await model.setHideScheduledJobs(!model.hideScheduledJobs) }
        } label: {
            Label(
                (model.hideScheduledJobs ? "显示定时任务" : "隐藏定时任务").localizedForApp,
                systemImage: model.hideScheduledJobs ? "eye" : "eye.slash"
            )
            .font(.quartet(.detail, weight: .semibold))
            .labelStyle(.titleAndIcon)
            .foregroundStyle(QuartetTheme.accent)
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(QuartetTheme.accent.opacity(0.1), in: Capsule())
            .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .frame(minHeight: 44)
        .accessibilityIdentifier("hide-scheduled-jobs-toggle")
    }

    @ViewBuilder
    private var activeJobsFilter: some View {
        if model.activeJobCount > 0 || showsOnlyActiveJobs {
            Button {
                withAnimation(.snappy(duration: 0.24)) {
                    showsOnlyActiveJobs.toggle()
                }
            } label: {
                HStack(spacing: 6) {
                    RunningBreathDot(color: QuartetTheme.chartBlue)
                    Text("\(model.activeJobCount) 个进行中")
                    if showsOnlyActiveJobs {
                        Image(systemName: "checkmark")
                            .font(.quartet(.compact, weight: .bold))
                    }
                }
                .font(.quartet(.detail, weight: .medium))
                .foregroundStyle(showsOnlyActiveJobs ? QuartetTheme.chartBlue : QuartetTheme.secondaryText)
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(
                    showsOnlyActiveJobs ? QuartetTheme.chartBlue.opacity(0.1) : Color.clear,
                    in: Capsule()
                )
                .contentShape(Capsule())
                .fixedSize(horizontal: true, vertical: false)
            }
            .buttonStyle(.plain)
            .frame(minHeight: 44)
            .accessibilityLabel(Text("\(model.activeJobCount) 个进行中"))
            .accessibilityValue(Text((showsOnlyActiveJobs ? "筛选已开启" : "筛选未开启").localizedForApp))
            .accessibilityHint(Text((showsOnlyActiveJobs ? "点按查看全部任务" : "点按只看进行中的任务").localizedForApp))
            .accessibilityAddTraits(showsOnlyActiveJobs ? .isSelected : [])
            .accessibilityIdentifier("active-jobs-filter")
        }
    }

    private var selectedWorkspaceTitle: String {
        model.selectedWorkspace?.displayName ?? "ALL"
    }

    private var visibleJobs: [JobSummary] {
        showsOnlyActiveJobs ? model.activeJobs : model.jobs
    }

    /// The server cursor describes the unfiltered Job list. Reusing it while the local active-only
    /// filter is selected suggests there are more active rows even when only older terminal Jobs remain.
    private var showsLoadMoreJobs: Bool {
        model.hasMoreJobs && !showsOnlyActiveJobs
    }

    private func workspace(for job: JobSummary) -> WorkspaceSummary? {
        model.workspaces.first { $0.id == job.workspaceId }
    }

    private func openJob(_ job: JobSummary) {
        setMainTabBarVisible(false)
        path.append(.job(ChatRoute(
            summary: job,
            agentType: job.agentId,
            modelID: job.modelId,
            modeID: job.acpMode,
            thoughtLevelID: job.acpThoughtLevel
        )))
    }

    private func setMainTabBarVisible(_ isVisible: Bool) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            showsMainTabBar = isVisible
        }
    }

    private func agentName(for reference: String?) -> String? {
        guard let reference = displayValue(reference) else { return nil }
        if let agent = model.agentCatalogSnapshot.first(where: { $0.agentId == reference || $0.type == reference }) {
            return displayValue(agent.displayName) ?? displayValue(agent.type) ?? agent.agentId
        }
        return reference
    }

    private func displayValue(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else { return nil }
        return trimmed
    }

    private func togglePinned(_ job: JobSummary) {
        Task {
            do { try await model.setJobPinned(id: job.id, pinned: (job.pinnedAt ?? 0) == 0) }
            catch { model.present(error) }
        }
    }

    private func presentActions(
        for job: JobSummary,
        initialContent: JobActionSheetContent = .actions
    ) {
        actionPresentation = JobActionPresentation(job: job, initialContent: initialContent)
    }

    private func connectionHeadline(_ state: AppModel.ConnectionState) -> String {
        if state.phase == .connecting {
            return "正在重新连接".localizedForApp
        }
        if state.isStale {
            return (state.isConnected ? "数据可能已过期" : "连接已中断").localizedForApp
        }
        if state.hasPendingSync {
            return "等待同步".localizedForApp
        }
        return "连接中断".localizedForApp
    }

    private func connectionNoticeDetail(_ state: AppModel.ConnectionState) -> String {
        if state.isUsingCachedData || state.isStale {
            return "正在展示本地缓存，点按查看详情".localizedForApp
        }
        return "有状态等待刷新，点按立即同步".localizedForApp
    }

    private func connectionNoticeIcon(_ state: AppModel.ConnectionState) -> String {
        if state.phase == .connecting { return "arrow.triangle.2.circlepath" }
        if !state.isConnected { return "wifi.slash" }
        return "exclamationmark.arrow.triangle.2.circlepath"
    }

    private func connectionNoticeColor(_ state: AppModel.ConnectionState) -> Color {
        state.isConnected ? QuartetTheme.warning : QuartetTheme.failed
    }

    private var dashboardPollingConfiguration: DashboardPollingConfiguration {
        DashboardPollingConfiguration(
            // Navigation must not suspend dashboard synchronization. Chat/Graph screens update some
            // fields from their own streams, while this poll keeps the shared list and cache complete.
            isActive: scenePhase == .active,
            workspaceID: model.selectedWorkspaceID,
            hidesScheduledJobs: model.hideScheduledJobs
        )
    }

    private var connectionStatusAccessibilityLabel: String {
        let state = model.connectionState
        if model.isRefreshing || state.phase == .connecting { return "正在同步".localizedForApp }
        if !state.isConnected { return "连接中断，查看连接状态".localizedForApp }
        if state.isStale || state.hasPendingSync { return "数据待同步，查看连接状态".localizedForApp }
        return "连接正常，查看连接状态".localizedForApp
    }
}

private struct TaskPushJobView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    let destination: TaskPushDestination

    @State private var job: (route: ChatRoute, detail: JobDetail)?
    @State private var loadError: Error?
    @State private var retryCount = 0

    private struct LoadRequest: Equatable {
        let connectionRevision: UInt64
        let retryCount: Int
    }

    var body: some View {
        let request = scenePhase == .active && model.phase == .connected
            ? LoadRequest(connectionRevision: model.connectionRevision, retryCount: retryCount)
            : nil
        Group {
            if let job, model.isTaskPushAccountCurrent(destination) {
                if job.route.summary.mode == "graph", job.route.targetSessionID == nil {
                    GraphRunView(summary: job.route.summary)
                } else {
                    JobChatView(route: job.route, initialDetail: job.detail)
                }
            } else {
                connectionStatus
                    .quartetNavigationTitle(model.cachedTaskPushJobTitle(destination) ?? "Job 详情".localizedForApp)
                    .quartetPlainNavigationBackButton()
            }
        }
        .task(id: request) {
            guard request != nil, job == nil || !model.isTaskPushAccountCurrent(destination) else { return }
            loadError = nil
            do {
                job = try await model.loadTaskPushJob(destination)
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                loadError = error
            }
        }
    }

    private var connectionStatus: some View {
        VStack(spacing: 12) {
            if loadError != nil || model.phase == .disconnected {
                let error = loadError ?? model.lastSyncFailureMessage.map { APIError(summary: "连接中断", detail: $0) }
                Label(
                    ((error as? APIError)?.summary ?? (model.phase == .disconnected ? "连接中断" : "操作失败")).localizedForApp,
                    systemImage: "exclamationmark.circle"
                )
                    .font(.quartet(.control, weight: .semibold))
                if let error {
                    Button("查看错误详情") { model.present(error) }
                        .frame(minHeight: 44)
                        .accessibilityIdentifier("task-push-job-error")
                }
                Button("重试") {
                    if model.phase == .connected {
                        retryCount &+= 1
                    } else {
                        Task { await model.prepareTaskPushConnection(destination) }
                    }
                }
                .frame(minHeight: 44)
                .accessibilityIdentifier("task-push-job-retry")
            } else {
                ProgressView(model.phase == .connected ? "正在加载 Job 详情…".localizedForApp : "正在重新连接".localizedForApp)
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .accessibilityIdentifier("task-push-job-loading")
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(QuartetTheme.canvas)
    }
}

private struct DashboardPollingConfiguration: Equatable {
    let isActive: Bool
    let workspaceID: String?
    let hidesScheduledJobs: Bool
}

/// Identity of a row's Graph status fetch. Keyed on the Job revision as well as the id so a row
/// refetches whenever the poll brings a newer Job record — every Graph transition rewrites the Job,
/// and a `job.id`-only key would leave the first fetch cached for the lifetime of the row.
/// Non-graph rows carry a constant revision so their (no-op) task is not restarted on every poll.
private struct GraphStatusRefreshKey: Equatable {
    let jobID: String
    let revision: Int64

    init(job: JobSummary) {
        jobID = job.id
        revision = job.mode == "graph" ? job.updatedAt : 0
    }
}

private struct JobActionPresentation: Identifiable {
    let job: JobSummary
    let initialContent: JobActionSheetContent

    var id: String {
        "\(job.id)-\(initialContent.id)"
    }
}

private enum JobActionSheetContent: Equatable {
    case actions
    case rename
    case deleteConfirmation

    var id: String {
        switch self {
        case .actions: "actions"
        case .rename: "rename"
        case .deleteConfirmation: "delete"
        }
    }
}

private struct JobActionsSheet: View {
    @FocusState private var renameFieldFocused: Bool

    let job: JobSummary
    let onTogglePinned: () -> Void
    let onRename: (String) -> Void
    let onDelete: () -> Void

    @State private var content: JobActionSheetContent
    @State private var renameDraft: String

    init(
        job: JobSummary,
        initialContent: JobActionSheetContent = .actions,
        onTogglePinned: @escaping () -> Void,
        onRename: @escaping (String) -> Void,
        onDelete: @escaping () -> Void
    ) {
        self.job = job
        self.onTogglePinned = onTogglePinned
        self.onRename = onRename
        self.onDelete = onDelete
        _content = State(initialValue: initialContent)
        _renameDraft = State(initialValue: job.displayTitle)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                Group {
                    switch content {
                    case .actions:
                        actions
                    case .rename:
                        renameForm
                    case .deleteConfirmation:
                        deleteConfirmation
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .bottom)))

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .background(QuartetTheme.canvas)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Text(job.displayTitle)
                        .font(.quartet(.regular, weight: .semibold))
                        .foregroundStyle(QuartetTheme.primaryText)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .accessibilityAddTraits(.isHeader)
                }
            }
        }
        .animation(.snappy(duration: 0.28), value: content)
    }

    private var actions: some View {
        VStack(spacing: 12) {
            VStack(spacing: 0) {
                actionRow(
                    title: isPinned ? "取消置顶" : "置顶任务",
                    detail: isPinned ? "恢复按最近更新时间排序" : "固定显示在最近任务顶部",
                    systemImage: isPinned ? "pin.slash.fill" : "pin.fill",
                    tint: QuartetTheme.accent,
                    accessibilityIdentifier: "job-action-pin",
                    showsDisclosure: false
                ) {
                    onTogglePinned()
                }

                Divider()
                    .overlay(QuartetTheme.divider)
                    .padding(.leading, 62)

                actionRow(
                    title: "重命名",
                    detail: "使用更容易识别的任务名称",
                    systemImage: "pencil",
                    tint: QuartetTheme.accentDeep,
                    accessibilityIdentifier: "job-action-rename"
                ) {
                    content = .rename
                }
            }
            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(QuartetTheme.divider.opacity(0.8), lineWidth: 1)
            }

            actionRow(
                title: "删除任务",
                detail: "同时删除与任务关联的会话",
                systemImage: "trash.fill",
                tint: QuartetTheme.failed,
                isDestructive: true,
                accessibilityIdentifier: "job-action-delete"
            ) {
                content = .deleteConfirmation
            }
            .background(QuartetTheme.failed.opacity(0.07), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(QuartetTheme.failed.opacity(0.18), lineWidth: 1)
            }
        }
    }

    private var renameForm: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 8) {
                Text("任务名称")
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.secondaryText)

                TextField("输入任务名称", text: $renameDraft)
                    .font(.quartet(.regular, weight: .medium))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .textInputAutocapitalization(.sentences)
                    .submitLabel(.done)
                    .focused($renameFieldFocused)
                    .onSubmit(saveRename)
                    .padding(.horizontal, 15)
                    .frame(minHeight: 52)
                    .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(renameFieldFocused ? QuartetTheme.accent : QuartetTheme.divider, lineWidth: 1)
                    }
                    .accessibilityIdentifier("job-rename-field")
                    .task { renameFieldFocused = true }
                    .onChange(of: renameDraft) { _, value in
                        if value.count > 200 {
                            renameDraft = String(value.prefix(200))
                        }
                    }

                Text("\(renameDraft.count) / 200")
                    .font(.quartet(.compact, design: .monospaced))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }

            HStack(spacing: 10) {
                secondaryButton("返回") {
                    renameFieldFocused = false
                    content = .actions
                }

                Button("保存名称", action: saveRename)
                    .font(.quartet(.control, weight: .semibold))
                    .foregroundStyle(QuartetTheme.onAccent)
                    .frame(maxWidth: .infinity)
                    .frame(height: 50)
                    .background(QuartetTheme.accent, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .disabled(preparedTitle.isEmpty || preparedTitle == job.displayTitle)
                    .opacity(preparedTitle.isEmpty || preparedTitle == job.displayTitle ? 0.45 : 1)
                    .accessibilityIdentifier("job-rename-save")
            }
        }
    }

    private var deleteConfirmation: some View {
        VStack(spacing: 18) {
            HStack(alignment: .top, spacing: 14) {
                Image(systemName: "trash.fill")
                    .font(.quartet(.regular, weight: .semibold))
                    .foregroundStyle(QuartetTheme.failed)
                    .frame(width: 44, height: 44)
                    .background(QuartetTheme.failed.opacity(0.12), in: Circle())

                VStack(alignment: .leading, spacing: 5) {
                    Text("确定删除这个任务？")
                        .font(.quartet(.regular, weight: .semibold))
                        .foregroundStyle(QuartetTheme.primaryText)
                    Text("运行中的任务会先停止，随后删除相关会话。此操作无法撤销。")
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(QuartetTheme.failed.opacity(0.07), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(QuartetTheme.failed.opacity(0.2), lineWidth: 1)
            }

            HStack(spacing: 10) {
                secondaryButton("保留任务") {
                    content = .actions
                }

                Button(role: .destructive) {
                    onDelete()
                } label: {
                    Text("确认删除")
                        .font(.quartet(.control, weight: .semibold))
                        .foregroundStyle(QuartetTheme.onDanger)
                        .frame(maxWidth: .infinity)
                        .frame(height: 50)
                        .background(QuartetTheme.failed, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("job-delete-confirm")
            }
        }
    }

    private func actionRow(
        title: String,
        detail: String,
        systemImage: String,
        tint: Color,
        isDestructive: Bool = false,
        accessibilityIdentifier: String,
        showsDisclosure: Bool = true,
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
                    Text(detail.localizedForApp)
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .lineLimit(1)
                }

                Spacer(minLength: 8)

                if showsDisclosure {
                    Image(systemName: "chevron.right")
                        .font(.quartet(.compact, weight: .bold))
                        .foregroundStyle(QuartetTheme.secondaryText.opacity(0.7))
                }
            }
            .padding(.horizontal, 13)
            .frame(minHeight: 64)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(accessibilityIdentifier)
    }

    private func secondaryButton(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .font(.quartet(.control, weight: .semibold))
            .foregroundStyle(QuartetTheme.primaryText)
            .frame(maxWidth: .infinity)
            .frame(height: 50)
            .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func saveRename() {
        guard !preparedTitle.isEmpty, preparedTitle != job.displayTitle else { return }
        onRename(preparedTitle)
    }

    private var preparedTitle: String {
        String(renameDraft.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
    }

    private var isPinned: Bool {
        (job.pinnedAt ?? 0) > 0
    }
}

private struct JobRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let job: JobSummary
    let workspace: WorkspaceSummary?
    let displayedStatus: String
    let statusLabel: String
    let agentName: String?
    let modelName: String?
    let onOpen: () -> Void
    let onShowActions: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Button(action: onOpen) {
                HStack(spacing: 8) {
                    HStack(alignment: .top, spacing: 11) {
                        JobModeIcon(mode: job.mode, isRunning: isRunning)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(Text(modeText))

                        VStack(alignment: .leading, spacing: 4) {
                            title
                            metadata
                            statusAndTime
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    Image(systemName: "chevron.right")
                        .font(.quartet(.compact, weight: .semibold))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .accessibilityHidden(true)
                }
                .padding(.leading, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("job-\(job.id)")

            Button(action: onShowActions) {
                Image(systemName: "ellipsis")
                    .font(.quartet(.control, weight: .semibold))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(job.displayTitle) 的任务操作")
            .accessibilityIdentifier("job-more-\(job.id)")
        }
        .padding(.trailing, 4)
    }

    private var title: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(job.displayTitle)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)

            if isPinned {
                Image(systemName: "pin.fill")
                    .font(.quartet(.compact, weight: .bold))
                    .foregroundStyle(QuartetTheme.accent)
                    .accessibilityHidden(true)
            }
        }
    }

    private var metadata: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 4) {
                    workspaceMetadata
                    agentMetadata(showSeparator: false)
                    metadataBottomLine
                }
            } else {
                HStack(spacing: 6) {
                    workspaceMetadata
                    agentMetadata(showSeparator: true)
                    metadataSeparator
                    metadataBottomLine
                }
            }
        }
        .font(.quartet(.compact))
        .foregroundStyle(QuartetTheme.secondaryText)
    }

    private var statusAndTime: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                statusBadge
                updateTime
            }
            .fixedSize(horizontal: true, vertical: false)

            VStack(alignment: .leading, spacing: 3) {
                statusBadge
                updateTime
            }
        }
    }

    private var statusBadge: some View {
        QuartetRecordStatus(
            title: statusLabel,
            tint: isRunning ? QuartetTheme.chartBlue : QuartetTheme.statusColor(displayedStatus),
            isRunning: isRunning
        )
    }

    private var updateTime: some View {
        JobUpdatedTime(timestamp: job.updatedAt)
            .foregroundStyle(QuartetTheme.secondaryText)
    }

    private var workspaceMetadata: some View {
        JobMetadataLabel(
            text: workspaceName,
            systemImage: nil,
            color: workspaceColor,
            accessibilityLabel: "工作空间，\(workspaceName)"
        )
    }

    @ViewBuilder
    private func agentMetadata(showSeparator: Bool) -> some View {
        if let agentDisplayName {
            if showSeparator { metadataSeparator }
            JobMetadataLabel(
                text: agentDisplayName,
                systemImage: "command",
                color: QuartetTheme.secondaryText,
                accessibilityLabel: "Agent，\(agentDisplayName)"
            )
        }
    }

    private var metadataBottomLine: some View {
        HStack(spacing: 6) {
            JobMetadataLabel(
                text: modelName ?? fallbackModelName,
                systemImage: "cpu",
                color: QuartetTheme.secondaryText,
                accessibilityLabel: "模型，\(modelName ?? fallbackModelName)"
            )
            .layoutPriority(1)

            if job.scheduleId != nil {
                Image(systemName: "calendar.badge.clock")
                    .font(.quartet(.compact, weight: .semibold))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .accessibilityLabel("定时任务")
            }
        }
    }

    private var metadataSeparator: some View {
        Text("·")
            .foregroundStyle(QuartetTheme.secondaryText.opacity(0.72))
            .accessibilityHidden(true)
    }

    private var modeText: LocalizedStringKey {
        job.mode == "graph" ? "图工作流" : "交互任务"
    }

    private var workspaceName: String {
        if let workspace {
            return workspace.displayName
        }
        if let workspaceID = job.workspaceId, !workspaceID.isEmpty {
            return workspaceID
        }
        if let workdir = job.workdir, !workdir.isEmpty {
            return URL(fileURLWithPath: workdir).lastPathComponent
        }
        return "未关联工作空间"
    }

    private var fallbackModelName: String {
        if let modelID = job.modelId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !modelID.isEmpty {
            return modelID
        }
        if let agentID = job.agentId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !agentID.isEmpty {
            return agentID
        }
        return job.mode == "graph" ? "按节点配置" : "未记录模型"
    }

    private var agentDisplayName: String? {
        if let agentName = agentName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !agentName.isEmpty {
            return agentName
        }
        if let agentID = job.agentId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !agentID.isEmpty {
            return agentID
        }
        return nil
    }

    private var workspaceColor: Color {
        workspace.map(QuartetTheme.workspaceTint) ?? QuartetTheme.accent
    }

    private var isRunning: Bool {
        ["running", "stepStopping", "sessionStopping"].contains(displayedStatus)
    }

    private var isPinned: Bool {
        (job.pinnedAt ?? 0) > 0
    }
}

private struct JobMetadataLabel: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .caption2) private var iconWidth: CGFloat = 12
    let text: String
    let systemImage: String?
    let color: Color
    let accessibilityLabel: String

    var body: some View {
        HStack(spacing: 4) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.quartet(.compact, weight: .semibold))
                    .foregroundStyle(color)
                    .frame(minWidth: iconWidth)
            } else {
                Circle()
                    .fill(color)
                    .frame(width: 6, height: 6)
            }
            Text(text)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                .truncationMode(.tail)
                .minimumScaleFactor(dynamicTypeSize.isAccessibilitySize ? 1 : 0.82)
        }
        .frame(minWidth: 0, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
    }
}

private struct JobModeIcon: View {
    let mode: String?
    let isRunning: Bool

    var body: some View {
        let tint = isRunning ? QuartetTheme.chartBlue : QuartetTheme.accentDeep
        let border = tint.opacity(0.28)
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)

        JobModeGlyph(mode: mode)
            .stroke(tint, style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
            .frame(width: 18, height: 18)
            .frame(width: 34, height: 34)
            .background(tint.opacity(0.11), in: shape)
            .overlay {
                if isRunning {
                    RunningBorderSweep(color: tint, track: border, cornerRadius: 8)
                } else {
                    shape.strokeBorder(border)
                }
            }
    }
}

private struct JobModeGlyph: Shape {
    let mode: String?

    func path(in rect: CGRect) -> Path {
        let scale = min(rect.width, rect.height) / 24
        let origin = CGPoint(
            x: rect.midX - 12 * scale,
            y: rect.midY - 12 * scale
        )
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: origin.x + x * scale, y: origin.y + y * scale)
        }

        var path = Path()
        if mode == "graph" {
            let radius = 2.5 * scale
            for center in [point(6, 6), point(18, 6), point(12, 18)] {
                path.addEllipse(in: CGRect(
                    x: center.x - radius,
                    y: center.y - radius,
                    width: radius * 2,
                    height: radius * 2
                ))
            }
            path.move(to: point(8.2, 7.5))
            path.addLine(to: point(11, 15.7))
            path.move(to: point(15.8, 7.5))
            path.addLine(to: point(13, 15.7))
            path.move(to: point(8.5, 6))
            path.addLine(to: point(15.5, 6))
        } else {
            path.move(to: point(21, 15))
            path.addCurve(
                to: point(19, 17),
                control1: point(21, 16.1),
                control2: point(20.1, 17)
            )
            path.addLine(to: point(7, 17))
            path.addLine(to: point(3, 21))
            path.addLine(to: point(3, 5))
            path.addCurve(
                to: point(5, 3),
                control1: point(3, 3.9),
                control2: point(3.9, 3)
            )
            path.addLine(to: point(19, 3))
            path.addCurve(
                to: point(21, 5),
                control1: point(20.1, 3),
                control2: point(21, 3.9)
            )
            path.closeSubpath()
        }
        return path
    }
}

private struct JobUpdatedTime: View {
    let timestamp: Int64

    var body: some View {
        TimelineView(.everyMinute) { context in
            let label = timeLabel(relativeTo: context.date)
            Text(label)
                .font(.quartet(.compact).monospacedDigit())
                .accessibilityLabel("更新于 \(label)")
        }
    }

    private func timeLabel(relativeTo now: Date) -> String {
        guard timestamp > 0 else { return "—" }
        let updatedAt = timestamp.quartetDate
        let calendar = Calendar.autoupdatingCurrent
        let parts = calendar.dateComponents([.month, .day, .hour, .minute], from: updatedAt)
        let clock = String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
        if calendar.isDate(updatedAt, inSameDayAs: now) { return clock }
        let date = String(format: "%02d-%02d", parts.month ?? 0, parts.day ?? 0)
        return "\(date) \(clock)"
    }
}

private struct ConnectionBadge: View {
    let state: AppModel.ConnectionState
    let isRefreshing: Bool

    var body: some View {
        ZStack {
            Circle()
                .fill(statusColor.opacity(0.12))
                .frame(width: 30, height: 30)

            if isRefreshing || state.phase == .connecting {
                ProgressView()
                    .controlSize(.mini)
                    .tint(statusColor)
            } else {
                Circle()
                    .fill(statusColor)
                    .frame(width: 9, height: 9)

                if state.isStale || state.hasPendingSync {
                    Circle()
                        .fill(QuartetTheme.canvas)
                        .frame(width: 7, height: 7)
                        .overlay(
                            Circle()
                                .fill(QuartetTheme.running)
                                .frame(width: 5, height: 5)
                        )
                        .offset(x: 7, y: -7)
                }
            }
        }
    }

    private var statusColor: Color {
        if !state.isConnected { return QuartetTheme.failed }
        if state.isStale || state.hasPendingSync { return QuartetTheme.warning }
        return QuartetTheme.accent
    }
}

private struct DashboardConnectionView: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    statusCard

                    VStack(alignment: .leading, spacing: 7) {
                        Text("服务地址")
                            .font(.quartet(.detail, weight: .semibold))
                            .foregroundStyle(QuartetTheme.secondaryText)
                        Text(model.serverAddress)
                            .font(.quartet(.detail, design: .monospaced))
                            .foregroundStyle(QuartetTheme.primaryText)
                            .textSelection(.enabled)
                    }
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 16))
                    .overlay(RoundedRectangle(cornerRadius: 16).stroke(QuartetTheme.divider))

                    if let failure = model.connectionState.lastFailureMessage, !failure.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Label("最近一次错误", systemImage: "exclamationmark.triangle.fill")
                                    .font(.quartet(.control, weight: .semibold))
                                    .foregroundStyle(QuartetTheme.failed)
                                Spacer()
                                Button("复制") { UIPasteboard.general.string = failure }
                                    .font(.quartet(.detail, weight: .semibold))
                            }
                            Text(failure)
                                .font(.quartet(.detail, design: .monospaced))
                                .foregroundStyle(QuartetTheme.primaryText)
                                .textSelection(.enabled)
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(QuartetTheme.failed.opacity(0.07), in: RoundedRectangle(cornerRadius: 16))
                        .overlay(RoundedRectangle(cornerRadius: 16).stroke(QuartetTheme.failed.opacity(0.24)))
                    }

                }
                .padding(20)
            }
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle("连接状态")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("重连") {
                        Task { await synchronize() }
                    }
                    .font(.quartet(.control, weight: .semibold))
                    .disabled(model.isRefreshing || model.connectionState.phase == .connecting)
                    .accessibilityIdentifier("connection-sync-button")
                }
                .sharedBackgroundVisibility(.hidden)
            }
        }
        .presentationDetents([.medium, .large])
        .quartetSheetStyle()
    }

    private var statusCard: some View {
        let state = model.connectionState
        return HStack(spacing: 14) {
            Image(systemName: statusIcon)
                .font(.quartet(.large, weight: .semibold))
                .foregroundStyle(statusColor)
                .frame(width: 46, height: 46)
                .background(statusColor.opacity(0.12), in: Circle())

            VStack(alignment: .leading, spacing: 4) {
                Text(statusTitle)
                    .font(.quartet(.regular, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                Text(syncDescription(state))
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.divider))
    }

    private var statusTitle: String {
        let state = model.connectionState
        if model.isRefreshing || state.phase == .connecting { return "正在同步" }
        if !state.isConnected { return "连接中断" }
        if state.isStale { return "当前数据可能已过期" }
        if state.hasPendingSync { return "有状态等待同步" }
        return "连接正常"
    }

    private var statusIcon: String {
        let state = model.connectionState
        if model.isRefreshing || state.phase == .connecting { return "arrow.triangle.2.circlepath" }
        if !state.isConnected { return "wifi.slash" }
        if state.isStale || state.hasPendingSync { return "exclamationmark.arrow.triangle.2.circlepath" }
        return "checkmark"
    }

    private var statusColor: Color {
        let state = model.connectionState
        if !state.isConnected { return QuartetTheme.failed }
        if state.isStale || state.hasPendingSync { return QuartetTheme.warning }
        return QuartetTheme.accent
    }

    private func syncDescription(_ state: AppModel.ConnectionState) -> String {
        guard let date = state.lastSuccessfulSyncAt else {
            return "尚未完成首次同步"
        }
        return "上次成功同步于 \(date.formatted(date: .abbreviated, time: .shortened))"
    }

    private func synchronize() async {
        if model.connectionState.isConnected {
            await model.refreshDashboard()
        } else {
            await model.connect()
        }
    }
}
