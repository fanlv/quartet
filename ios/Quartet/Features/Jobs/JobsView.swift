import SwiftUI
import UIKit

struct JobsView: View {
    enum Destination: Hashable {
        case scheduledTasks
        case timerExecution(TimerExecution, timeZone: String?)
        case stats
        case settings
        case graphLaunch
        case job(ChatRoute, returnsToTaskList: Bool = false)
        case jobDetail(JobSummary)
        case taskPush(TaskPushDestination)
    }

    struct HomeScope: Equatable {
        let account: AppModel.ConversationHomeAccount
        let workspaceID: String
    }

    fileprivate struct HomeChat {
        let route: ChatRoute
        var initialDetail: JobDetail?
        let viewModel: ChatViewModel
    }

    struct HomeSelection {
        let scope: HomeScope
        fileprivate let id = UUID()
        fileprivate var chat: HomeChat?
        fileprivate(set) var isCreating = false
        fileprivate var createIntent: CreateJobIntent?

        var jobID: String? { chat?.route.summary.id }
    }

    private struct HomeRestoreRequest: Equatable {
        let scope: HomeScope
        let connectionRevision: UInt64
        let attempt: UInt
    }

    private struct TimerJobRequest: Equatable {
        let id = UUID()
        let jobID: String
        let originPath: [Destination]
        let originTab: ScheduledTasksTab
        let connectionRevision: UInt64
    }

    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Binding var path: [Destination]
    @Binding var homeSelection: HomeSelection?
    @Binding var presentsTaskList: Bool
    @Binding var returningDirectlyHome: Bool
    @Binding var homeWorkspaceOverride: HomeScope?
    @Binding var homeRestoreAttempt: UInt
    let onOpenStatsWorkspace: (String) -> Void

    @State private var homeRestoreFailure: (request: HomeRestoreRequest, error: Error)?
    @State private var presentsConnectionStatus = false
    @State private var directoryWorkspace: WorkspaceSummary?
    @State private var terminalWorkspace: WorkspaceSummary?
    @State private var scheduledTasksSelection = ScheduledTasksView.Selection()
    @State private var timerJobRequest: TimerJobRequest?

    var body: some View {
        NavigationStack(path: $path) {
            homePage
                .navigationDestination(for: Destination.self) { destination in
                    switch destination {
                    case .scheduledTasks:
                        ScheduledTasksView(
                            selection: $scheduledTasksSelection,
                            openingJobID: timerJobRequest?.jobID,
                            openExecution: { execution, timeZone in
                                path.append(.timerExecution(execution, timeZone: timeZone))
                            },
                            openJob: requestTimerJob
                        )
                    case .timerExecution(let execution, let timeZone):
                        TimerExecutionDetailView(
                            execution: execution,
                            timeZone: timeZone,
                            openJob: requestTimerJob,
                            filterTimer: scheduledTasksSelection.executionFilters.scheduleID == execution.scheduleId ? nil : {
                                scheduledTasksSelection.showHistory(scheduleID: execution.scheduleId)
                                path.removeLast()
                            }
                        )
                    case .stats:
                        StatsView(onOpenWorkspace: onOpenStatsWorkspace)
                    case .settings:
                        SettingsView()
                    case .graphLaunch:
                        GraphWorkflowLaunchView { route in
                            guard path.last == .graphLaunch else { return }
                            path = [.job(route)]
                        }
                        .quartetNavigationTitle("创建 Graph Workflow 任务")
                        .quartetPlainNavigationBackButton()
                    case .job(let route, _):
                        if route.summary.mode == "graph", route.targetSessionID == nil {
                            GraphRunView(summary: route.summary)
                        } else {
                            JobChatView(route: route)
                        }
                    case .jobDetail(let summary):
                        JobDetailView(summary: summary)
                    case .taskPush(let destination):
                        TaskPushJobView(destination: destination)
                            .id(destination.id)
                    }
                }
        }
        .toolbarBackground(QuartetTheme.canvas, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .sheet(isPresented: $presentsConnectionStatus) {
            DashboardConnectionView()
                .environmentObject(model)
        }
        .onChange(of: model.taskPushDestination?.id) { _, destinationID in
            guard destinationID != nil else { return }
            presentsConnectionStatus = false
        }
        .task(id: timerJobRequest) {
            if let request = timerJobRequest { await openTimerJob(request) }
        }
        .onChange(of: scheduledTasksSelection.tab) { _, _ in
            timerJobRequest = nil
        }
        .onChange(of: path) { previous, current in
            timerJobRequest = nil
            let shouldRestoreTaskList = !returningDirectlyHome
            returningDirectlyHome = false
            guard previous.count > current.count else { return }
            switch previous.first {
            case .taskPush(let destination):
                model.dismissTaskPushDestination(destination)
            case .job(_, returnsToTaskList: true):
                if shouldRestoreTaskList, current.isEmpty { presentsTaskList = true }
            default:
                break
            }
            Task { await model.reloadJobs() }
        }
    }

    private var homePage: some View {
        let request = homeRestoreRequest
        return homeContent
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if activeHomeSelection == nil, let workspace = homeWorkspace {
                    ChatComposerCard {
                        ChatComposerWorkspaceFooter(
                            workspaceID: workspace.id,
                            name: workspace.displayName,
                            workdir: workspace.workdir,
                            dismissKeyboard: quartetDismissKeyboard
                        )
                    }
                    .chatComposerDock()
                }
            }
            .ignoresSafeArea(.container, edges: .bottom)
            .background(QuartetTheme.canvas)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    connectionStatusButton
                }
                .sharedBackgroundVisibility(.hidden)
                ToolbarItem(placement: .topBarTrailing) {
                    toolbarButton("新建对话", icon: "plus", identifier: "new-conversation-button") {
                        guard let scope = homeScope else { return }
                        quartetDismissKeyboard()
                        homeSelection = HomeSelection(scope: scope)
                    }
                    .disabled(homeScope == nil || activeHomeSelection?.isCreating == true)
                }
                .sharedBackgroundVisibility(.hidden)
            }
            .sheet(item: $directoryWorkspace) { workspace in
                WorkspaceDirectoryBrowserView(
                    workspaceTitle: workspace.displayName,
                    workspaceRoot: workspace.workdir
                )
                .quartetSheetStyle()
            }
            .fullScreenCover(item: $terminalWorkspace) { workspace in
                TerminalView(target: .workspace(id: workspace.id))
                    .quartetSheetStyle()
            }
            .onChange(of: activeHomeSelection?.id) { _, _ in
                directoryWorkspace = nil
                terminalWorkspace = nil
            }
            .task(id: request) {
                guard let request else { return }
                await restoreHomeConversation(request)
            }
    }

    @ViewBuilder
    private var homeContent: some View {
        if let selection = activeHomeSelection, let chat = selection.chat {
            JobChatView(
                route: chat.route,
                initialDetail: chat.initialDetail,
                chat: chat.viewModel,
                openHomeJobDetails: { path.append(.jobDetail($0)) },
                onJobUnavailable: { error in
                    forgetHomeChat(jobID: chat.route.summary.id, in: selection.scope)
                    model.present(error)
                }
            ) {
                homeActions
            }
            .id(selection.id)
            .onAppear {
                if homeSelection?.id == selection.id {
                    homeSelection?.chat?.initialDetail = nil
                }
            }
        } else {
            homeWithoutConversation
                .safeAreaInset(edge: .top, spacing: 0) {
                    homeActions
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 16)
                }
                .quartetNavigationTitle("对话")
        }
    }

    @ViewBuilder
    private var homeWithoutConversation: some View {
        if let selection = activeHomeSelection {
            NewConversationView(
                workspaceID: selection.scope.workspaceID,
                creating: homeSelectionBinding(for: selection, at: \.isCreating),
                createIntent: homeSelectionBinding(for: selection, at: \.createIntent),
                onCreated: { route in
                    guard homeSelection?.id == selection.id,
                          model.conversationHomeAccount == selection.scope.account else { return }
                    homeSelection = Self.homeChatSelection(route, in: selection.scope, model: model)
                }
            )
            .id(selection.id)
        } else if let failure = homeRestoreFailure, failure.request == homeRestoreRequest {
            ContentUnavailableView {
                Label("无法打开对话", systemImage: "bubble.left")
            } actions: {
                Button("重试") { homeRestoreAttempt &+= 1 }
                    .accessibilityIdentifier("home-conversation-retry")
                Button("详情") { model.present(failure.error) }
                    .accessibilityIdentifier("home-conversation-error")
            }
        } else if homeWorkspace == nil, model.connectionState.isConnected, !model.isRefreshing {
            ContentUnavailableView("暂无工作空间", systemImage: "square.stack.3d.up")
        } else {
            ProgressView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func homeSelectionBinding<Value>(for selection: HomeSelection, at keyPath: WritableKeyPath<HomeSelection, Value>) -> Binding<Value> {
        Binding {
            guard let homeSelection, homeSelection.id == selection.id else { return selection[keyPath: keyPath] }
            return homeSelection[keyPath: keyPath]
        } set: { value in
            guard homeSelection?.id == selection.id else { return }
            homeSelection?[keyPath: keyPath] = value
        }
    }

    private var homeWorkspace: WorkspaceSummary? {
        let account = model.conversationHomeAccount
        let preferred = homeWorkspaceOverride?.account == account ? homeWorkspaceOverride?.workspaceID : nil
        let candidates = [preferred, model.lastConversationHomeWorkspaceID, model.selectedWorkspaceID, model.lastSentMessageWorkspaceID]
        for id in candidates.compactMap({ $0 }) {
            if let workspace = model.workspaces.first(where: { $0.id == id }) { return workspace }
        }
        return model.workspaces.first
    }

    private var homeScope: HomeScope? {
        guard let account = model.conversationHomeAccount, let workspaceID = homeWorkspace?.id else { return nil }
        return HomeScope(account: account, workspaceID: workspaceID)
    }

    private var activeHomeSelection: HomeSelection? {
        guard let homeSelection, homeSelection.scope == homeScope else { return nil }
        return homeSelection
    }

    private var homeRestoreRequest: HomeRestoreRequest? {
        guard path.isEmpty, scenePhase == .active, model.connectionState.isConnected,
              let scope = homeScope else { return nil }
        return HomeRestoreRequest(scope: scope, connectionRevision: model.connectionRevision, attempt: homeRestoreAttempt)
    }

    private func restoreHomeConversation(_ request: HomeRestoreRequest) async {
        guard request == homeRestoreRequest, activeHomeSelection == nil else { return }
        homeRestoreFailure = nil
        let scope = request.scope
        model.rememberConversationHomeWorkspace(scope.workspaceID)
        guard model.can("job.read") else {
            homeSelection = HomeSelection(scope: scope)
            return
        }

        func isCurrentRequest() -> Bool {
            !Task.isCancelled && request == homeRestoreRequest && activeHomeSelection == nil
        }
        func matchesConversation(_ detail: JobDetail, jobID: String) -> Bool {
            detail.id == jobID && detail.workspaceId == scope.workspaceID
                && detail.mode == "interactive" && detail.scheduleId?.isEmpty != false
        }

        let rememberedID = model.lastConversationHomeJobID(in: scope.workspaceID)
        do {
            if let rememberedID {
                do {
                    let detail = try await model.jobDetail(id: rememberedID)
                    guard isCurrentRequest() else { return }
                    if matchesConversation(detail, jobID: rememberedID) {
                        let summary = model.jobSummary(id: rememberedID) ?? detail.summary
                        homeSelection = Self.homeChatSelection(Self.chatRoute(for: summary), in: scope, model: model, initialDetail: detail)
                        return
                    }
                } catch let error as APIError where error.httpStatusCode == 404 {
                    guard isCurrentRequest() else { return }
                    model.present(error)
                }
                model.forgetConversationHomeJob(rememberedID, in: scope.workspaceID)
            }

            let latest = try await model.latestConversationJob(in: scope.workspaceID, excluding: rememberedID)
            guard isCurrentRequest() else { return }
            guard let latest else {
                homeSelection = HomeSelection(scope: scope)
                return
            }
            let detail = try await model.jobDetail(id: latest.id)
            guard isCurrentRequest() else { return }
            if matchesConversation(detail, jobID: latest.id), detail.sessionIds?.isEmpty == false {
                homeSelection = Self.homeChatSelection(Self.chatRoute(for: latest), in: scope, model: model, initialDetail: detail)
            } else {
                homeSelection = HomeSelection(scope: scope)
            }
        } catch {
            guard isCurrentRequest() else { return }
            homeRestoreFailure = (request, error)
        }
    }

    static func homeChatSelection(
        _ route: ChatRoute,
        in scope: HomeScope,
        model: AppModel,
        initialDetail: JobDetail? = nil
    ) -> HomeSelection {
        if route.summary.scheduleId?.isEmpty != false {
            model.rememberConversationHomeJob(route.summary.id, in: scope.workspaceID)
        }
        let chat = HomeChat(route: route, initialDetail: initialDetail, viewModel: ChatViewModel())
        return HomeSelection(scope: scope, chat: chat)
    }

    private func forgetHomeChat(jobID: String, in scope: HomeScope) {
        guard scope.account == model.conversationHomeAccount else { return }
        model.forgetConversationHomeJob(jobID, in: scope.workspaceID)
        guard scope == homeScope, activeHomeSelection?.chat?.route.summary.id == jobID else { return }
        homeSelection = nil
        homeRestoreAttempt &+= 1
    }

    static func chatRoute(for job: JobSummary) -> ChatRoute {
        ChatRoute(
            summary: job,
            aiProviderType: job.aiProviderId,
            modelID: job.modelId,
            thoughtLevelID: job.acpThoughtLevel
        )
    }

    private var connectionStatusButton: some View {
        let status = DashboardConnectionStatus(state: model.connectionState, isRefreshing: model.isRefreshing)
        return Button {
            quartetDismissKeyboard()
            presentsConnectionStatus = true
        } label: {
            ConnectionStatusIcon(status: status.connection)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("连接状态")
        .accessibilityValue(status.accessibilityValue)
        .accessibilityIdentifier("connection-status-button")
    }

    private var homeActions: some View {
        HStack(spacing: 0) {
            Group {
                TaskListToolbarButton { presentsTaskList = true }

                toolbarButton("创建 Graph Workflow 任务", icon: "point.3.connected.trianglepath.dotted", identifier: "new-graph-workflow-button") {
                    quartetDismissKeyboard()
                    path.append(.graphLaunch)
                }
            }
            .disabled(activeHomeSelection?.isCreating == true)

            homeMenu
        }
    }

    private var homeMenu: some View {
        let canBrowseDirectory = model.can("file.read")
        let canOpenTerminal = model.can("terminal.open")
        return Menu {
            if let selection = activeHomeSelection, selection.chat == nil, let workspace = homeWorkspace,
               canBrowseDirectory || canOpenTerminal {
                Section {
                    if canBrowseDirectory {
                        Button {
                            quartetDismissKeyboard()
                            directoryWorkspace = workspace
                        } label: {
                            Label("查看目录".localizedForApp, systemImage: "folder")
                        }
                        .accessibilityIdentifier("new-task-workspace-files")
                    }

                    if canOpenTerminal {
                        Button {
                            quartetDismissKeyboard()
                            terminalWorkspace = workspace
                        } label: {
                            Label("打开终端", systemImage: "terminal")
                        }
                        .accessibilityIdentifier("new-task-terminal")
                    }
                }
                .disabled(selection.isCreating)
            }

            Button {
                scheduledTasksSelection = ScheduledTasksView.Selection()
                path.append(.scheduledTasks)
            } label: {
                Label("定时任务", systemImage: "calendar.badge.clock")
            }
            .accessibilityIdentifier("home-menu-scheduled-tasks")

            Button { path.append(.stats) } label: {
                Label("使用统计", systemImage: "chart.xyaxis.line")
            }
            .accessibilityIdentifier("home-menu-stats")

            Button { path.append(.settings) } label: {
                Label("设置", systemImage: "slider.horizontal.3")
            }
            .accessibilityIdentifier("home-menu-settings")
        } label: {
            toolbarIcon("ellipsis")
        }
        .buttonStyle(.plain)
        .menuOrder(.fixed)
        .accessibilityLabel("更多操作")
        .accessibilityIdentifier("home-more-menu")
    }

    private func requestTimerJob(_ jobID: String) {
        guard timerJobRequest == nil else { return }
        timerJobRequest = TimerJobRequest(
            jobID: jobID,
            originPath: path,
            originTab: scheduledTasksSelection.tab,
            connectionRevision: model.connectionRevision
        )
    }

    private func openTimerJob(_ request: TimerJobRequest) async {
        defer {
            if timerJobRequest == request { timerJobRequest = nil }
        }
        func isCurrent() -> Bool {
            !Task.isCancelled && timerJobRequest == request && path == request.originPath
                && scheduledTasksSelection.tab == request.originTab && model.connectionRevision == request.connectionRevision
        }

        do {
            let summary: JobSummary
            if let cached = model.jobSummary(id: request.jobID) {
                summary = cached
            } else {
                summary = try await model.jobDetail(id: request.jobID).summary
            }
            guard isCurrent() else { return }
            path.append(.job(Self.chatRoute(for: summary)))
        } catch {
            guard isCurrent() else { return }
            model.present(error as? APIError ?? APIError(summary: "最近执行 Job 加载失败", detail: String(describing: error)))
        }
    }
}

extension EnvironmentValues {
    @Entry var taskListChatID: Binding<String?>? = nil
}

struct TaskListToolbarButton: View {
    let action: () -> Void

    var body: some View {
        toolbarButton("任务列表", icon: "list.bullet", identifier: "task-list-button") {
            quartetDismissKeyboard()
            action()
        }
    }
}

@MainActor
private func toolbarButton(
    _ title: LocalizedStringKey,
    icon: String,
    identifier: String,
    action: @escaping () -> Void
) -> some View {
    Button(action: action) {
        toolbarIcon(icon)
    }
    .buttonStyle(.plain)
    .accessibilityLabel(Text(title))
    .accessibilityIdentifier(identifier)
}

private func toolbarIcon(_ name: String) -> some View {
    Image(systemName: name)
        .font(.quartet(.regular, weight: .semibold))
        .foregroundStyle(QuartetTheme.accent)
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
}

@MainActor
private func workspaceSelector(title: String, identifier: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
        HStack(spacing: 6) {
            Text(title)
                .font(.quartet(.regular, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
                .lineLimit(1)
            Image(systemName: "chevron.down")
                .font(.quartet(.compact, weight: .bold))
                .foregroundStyle(QuartetTheme.secondaryText)
        }
        .frame(minHeight: 44)
        .frame(maxWidth: 190)
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("工作空间，当前为\(title)")
    .accessibilityHint("点按选择其他工作空间")
    .accessibilityIdentifier(identifier)
}

struct TaskListSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Binding var showsOnlyActiveJobs: Bool
    let onSelectJob: (JobSummary) -> Void
    let onJobDeleted: (JobSummary) -> Void

    @State private var actionPresentation: JobActionPresentation?
    @State private var presentsListWorkspaceSelector = false

    var body: some View {
        NavigationStack {
            taskListPage
        }
        .toolbarBackground(QuartetTheme.canvas, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .presentationDetents([.medium, .large])
        .quartetSheetStyle()
        .sheet(item: $model.presentedError) { error in
            ErrorDetailView(error: error)
        }
        .sheet(isPresented: $presentsListWorkspaceSelector) {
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
                    let revision = model.connectionRevision
                    Task {
                        do {
                            try await model.deleteJob(id: job.id)
                            guard revision == model.connectionRevision else { return }
                            onJobDeleted(job)
                        } catch { model.present(error) }
                    }
                }
            )
            .presentationDetents([.medium])
            .quartetSheetStyle()
        }
    }

    private var taskListPage: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                sectionHeader
                jobList
            }
            .padding(.bottom, 12)
        }
        .accessibilityIdentifier("task-list-scroll")
        .accessibilityAction(.escape) { dismiss() }
        .background(QuartetTheme.canvas)
        .quartetNavigationTitle("任务列表")
        .refreshable { await model.refreshDashboard() }
        .task(id: model.connectionState.isConnected) {
            guard model.connectionState.isConnected else { return }
            await model.refreshAIProviderCatalog()
        }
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
                        aiProviderName: aiProviderName(for: job.aiProviderId),
                        modelName: AIProviderConfigurationDisplay.modelName(
                            job.modelId,
                            aiProviderReference: job.aiProviderId,
                            aiProviders: model.aiProviderCatalogSnapshot
                        ),
                        onOpen: { onSelectJob(job) },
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
                listWorkspaceSelector
                scheduledJobsToggle
                Spacer(minLength: 0)
                activeJobsFilter
            }

            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 10) {
                    listWorkspaceSelector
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

    private var listWorkspaceSelector: some View {
        workspaceSelector(title: selectedWorkspaceTitle, identifier: "workspace-selector") {
            presentsListWorkspaceSelector = true
        }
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

    private func aiProviderName(for reference: String?) -> String? {
        guard let reference = displayValue(reference) else { return nil }
        if let aiProvider = model.aiProviderCatalogSnapshot.first(where: { $0.aiProviderId == reference || $0.type == reference }) {
            return displayValue(aiProvider.displayName) ?? displayValue(aiProvider.type) ?? aiProvider.aiProviderId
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
    let aiProviderName: String?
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
                    aiProviderMetadata(showSeparator: false)
                    metadataBottomLine
                }
            } else {
                HStack(spacing: 6) {
                    workspaceMetadata
                    aiProviderMetadata(showSeparator: true)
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
    private func aiProviderMetadata(showSeparator: Bool) -> some View {
        if let aiProviderDisplayName {
            if showSeparator { metadataSeparator }
            JobMetadataLabel(
                text: aiProviderDisplayName,
                systemImage: "command",
                color: QuartetTheme.secondaryText,
                accessibilityLabel: "AIProvider，\(aiProviderDisplayName)"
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
        if let aiProviderID = job.aiProviderId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !aiProviderID.isEmpty {
            return aiProviderID
        }
        return job.mode == "graph" ? "按节点配置" : "未记录模型"
    }

    private var aiProviderDisplayName: String? {
        if let aiProviderName = aiProviderName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !aiProviderName.isEmpty {
            return aiProviderName
        }
        if let aiProviderID = job.aiProviderId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !aiProviderID.isEmpty {
            return aiProviderID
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

private struct DashboardConnectionStatus {
    let state: AppModel.ConnectionState
    let isRefreshing: Bool

    private var usesCache: Bool { state.isStale || state.hasPendingSync }
    var connection: ConnectionStatus { ConnectionStatus(state) }

    var cacheLabel: String {
        if isRefreshing { return "正在同步".localizedForApp }
        if usesCache { return "数据待同步".localizedForApp }
        return (state.lastSuccessfulSyncAt == nil ? "尚未完成首次同步" : "数据已同步").localizedForApp
    }

    var accessibilityValue: String {
        usesCache ? "\(connection.label) · \(cacheLabel)" : connection.label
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
                                    .frame(minWidth: 44, minHeight: 44)
                                    .accessibilityLabel("复制完整错误")
                                    .accessibilityIdentifier("connection-copy-error")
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
            .quartetNavigationTitle("连接状态".localizedForApp)
        }
        .presentationDetents([.medium, .large])
        .quartetSheetStyle()
    }

    private var statusCard: some View {
        let state = model.connectionState
        let status = DashboardConnectionStatus(state: state, isRefreshing: model.isRefreshing)
        return HStack(spacing: 14) {
            ConnectionStatusIcon(status: status.connection, size: 40)

            VStack(alignment: .leading, spacing: 4) {
                Text(status.connection.label)
                    .font(.quartet(.regular, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                Text(status.cacheLabel)
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                if let date = state.lastSuccessfulSyncAt {
                    Text("\("最后成功同步".localizedForApp) · \(date.formatted(date: .abbreviated, time: .shortened))")
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.divider))
    }
}
