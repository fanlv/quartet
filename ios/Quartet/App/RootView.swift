import SwiftUI
import UIKit

struct RootView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var presentsTaskList = false
    @State private var groupChatSession: GroupChatSessionPage?

    var body: some View {
        ZStack {
            QuartetTheme.canvas.ignoresSafeArea()

            switch model.canPresentDashboard ? .connected : model.phase {
            case .booting:
                LaunchView()
            case .disconnected, .connecting:
                ConnectionView()
            case .connected:
                MainView(
                    presentsTaskList: $presentsTaskList,
                    groupChatSession: $groupChatSession,
                    taskPushDestination: model.taskPushDestination
                )
            }
        }
        .tint(QuartetTheme.accent)
        .background(QuartetKeyboardDismissInstaller())
        .task {
            await model.bootstrap()
        }
        .onOpenURL { url in
            Task { await model.importChatFile(at: url) }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            Task { await model.handleScenePhaseChange(phase) }
            if phase == .active {
                Task { await model.importSharedChatFiles() }
            }
        }
        .onChange(of: model.conversationHomeAccount, initial: true) { _, _ in
            model.claimImportedChatAttachments()
        }
        .onChange(of: model.canPresentDashboard) { _, canPresentDashboard in
            if !canPresentDashboard { presentsTaskList = false }
        }
        .onChange(of: model.currentConnectionGeneration) { _, _ in
            groupChatSession = nil
        }
        .onChange(of: model.taskPushDestination?.id) { _, id in
            if id != nil { groupChatSession = nil }
        }
        .fullScreenCover(item: $groupChatSession) { session in
            NavigationStack {
                JobChatView(route: session.route, initialDetail: session.detail, onClose: { groupChatSession = nil })
                    .toolbarBackground(QuartetTheme.canvas, for: .navigationBar)
                    .toolbarBackground(.visible, for: .navigationBar)
            }
            .quartetSheetStyle()
            .sheet(item: $model.presentedError) { error in
                ErrorDetailView(error: error)
            }
        }
        .sheet(item: Binding(
            get: { groupChatSession != nil || (presentsTaskList && model.canPresentDashboard) ? nil : model.presentedError },
            set: { model.presentedError = $0 }
        )) { error in
            ErrorDetailView(error: error)
        }
        .sheet(item: $model.presentedPushArchive) { archive in
            PushArchiveSheet(messageID: archive.messageID, archive: model.pushArchive)
                .id(archive.id)
                .quartetSheetStyle()
        }
    }
}

/// Installs one non-blocking tap recognizer on the app window so every current and
/// future text input follows the same keyboard-dismissal behavior. Taps inside a
/// text field or text view are left alone, including their internal UIKit subviews.
private struct QuartetKeyboardDismissInstaller: UIViewRepresentable {
    func makeUIView(context: Context) -> ResolverView {
        ResolverView()
    }

    func updateUIView(_ uiView: ResolverView, context: Context) {
        uiView.installGestureRecognizerIfPossible()
    }

    static func dismantleUIView(_ uiView: ResolverView, coordinator: Void) {
        uiView.removeGestureRecognizer()
    }

    final class ResolverView: UIView, UIGestureRecognizerDelegate {
        private weak var gestureContainer: UIWindow?
        private lazy var gestureRecognizer: UITapGestureRecognizer = {
            let recognizer = UITapGestureRecognizer(target: self, action: #selector(dismissKeyboard))
            recognizer.cancelsTouchesInView = false
            recognizer.delegate = self
            return recognizer
        }()

        override func didMoveToWindow() {
            super.didMoveToWindow()
            installGestureRecognizerIfPossible()
        }

        fileprivate func installGestureRecognizerIfPossible() {
            guard gestureContainer !== window else { return }
            removeGestureRecognizer()
            window?.addGestureRecognizer(gestureRecognizer)
            gestureContainer = window
        }

        fileprivate func removeGestureRecognizer() {
            gestureContainer?.removeGestureRecognizer(gestureRecognizer)
            gestureContainer = nil
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            var touchedView = touch.view
            while let view = touchedView {
                if view is UITextField || view is UITextView || view is TerminalInputWebView {
                    return false
                }
                touchedView = view.superview
            }
            return true
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            true
        }

        @objc private func dismissKeyboard() {
            gestureContainer?.endEditing(true)
        }
    }
}

struct ConversationAgentPickerRequest: Identifiable {
    let id = UUID()
    let selectedAgentID: String?
}

extension EnvironmentValues {
    @Entry var conversationAgentPickerRequest: Binding<ConversationAgentPickerRequest?>? = nil
}

private struct MainView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Binding var presentsTaskList: Bool
    @Binding var groupChatSession: GroupChatSessionPage?
    let taskPushDestination: TaskPushDestination?
    @State private var jobsPath: [JobsView.Destination]
    @State private var homeSelection: JobsView.HomeSelection?
    @State private var homeAgentOverride: JobsView.HomeScope?
    @State private var homeRestoreAttempt: UInt = 0
    @State private var agentPickerRequest: ConversationAgentPickerRequest?
    @State private var returningDirectlyHome = false
    @State private var taskListSelection: (job: JobSummary, connectionRevision: UInt64)?
    @State private var taskListChatID: String?
    @State private var showsOnlyActiveJobs = false

    init(presentsTaskList: Binding<Bool>, groupChatSession: Binding<GroupChatSessionPage?>, taskPushDestination: TaskPushDestination?) {
        _presentsTaskList = presentsTaskList
        _groupChatSession = groupChatSession
        self.taskPushDestination = taskPushDestination
        _jobsPath = State(initialValue: taskPushDestination.map { [.taskPush($0)] } ?? [])
    }

    var body: some View {
        JobsView(
            path: $jobsPath,
            homeSelection: $homeSelection,
            presentsTaskList: $presentsTaskList,
            returningDirectlyHome: $returningDirectlyHome,
            homeAgentOverride: $homeAgentOverride,
            homeRestoreAttempt: $homeRestoreAttempt,
            groupChatSession: $groupChatSession,
            onOpenStatsAgent: openStatsAgent
        )
        .environment(\.taskListChatID, $taskListChatID)
        .environment(\.conversationAgentPickerRequest, canChooseConversationAgent ? $agentPickerRequest : nil)
        .onChange(of: taskListChatID) { _, jobID in
            if jobID != nil { presentsTaskList = true }
        }
        .sheet(item: $agentPickerRequest) { request in
            AgentLaunchPicker(
                agents: model.agents,
                selectedAgentID: request.selectedAgentID,
                accessibilityIdentifierPrefix: "home-agent-"
            ) { agentID in
                guard agentPickerRequest?.id == request.id, canChooseConversationAgent, let agentID,
                      agentID != request.selectedAgentID else { return }
                openAgentHome(agentID)
            }
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
        .sheet(isPresented: $presentsTaskList, onDismiss: taskListDismissed) {
            TaskListSheet(
                showsOnlyActiveJobs: $showsOnlyActiveJobs,
                onSelectJob: { job in
                    if job.id == taskListChatID, job.mode != "graph" {
                        presentsTaskList = false
                    } else {
                        selectFromTaskList(job)
                    }
                },
                onJobDeleted: taskListJobDeleted
            )
        }
        .task(id: dashboardPollingConfiguration) {
            guard dashboardPollingConfiguration.isActive, !model.isRunningUITests else { return }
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
        .onChange(of: taskPushDestination, initial: true) { _, destination in
            if let destination {
                taskListSelection = nil
                presentsTaskList = false
                agentPickerRequest = nil
                jobsPath = [.taskPush(destination)]
            } else if case .taskPush = jobsPath.first {
                jobsPath = []
            }
        }
        .onChange(of: model.connectionRevision) { _, _ in
            agentPickerRequest = nil
        }
        .onChange(of: model.chatFileImportRevision, initial: true) { _, _ in
            guard !model.importedChatAttachments.isEmpty else { return }
            taskListSelection = nil
            presentsTaskList = false
            guard model.visibleChatComposers.isEmpty else { return }
            openJobsPath([])
        }
    }

    private var dashboardPollingConfiguration: DashboardPollingConfiguration {
        let showsJobs = switch jobsPath.first {
        case .scheduledTasks, .stats, .settings: false
        default: true
        }
        return DashboardPollingConfiguration(
            isActive: scenePhase == .active && (showsJobs || presentsTaskList),
            agentID: model.selectedAgentID,
            hidesScheduledJobs: model.hideScheduledJobs
        )
    }

    private var canChooseConversationAgent: Bool {
        guard let account = model.conversationHomeAccount,
              model.can("agent.read"), !model.agents.isEmpty else { return false }
        return homeSelection?.scope.account != account || homeSelection?.isCreating != true
    }

    private func openAgentHome(_ agentID: String) {
        guard let account = model.conversationHomeAccount,
              model.agents.contains(where: { $0.id == agentID }) else { return }
        let scope = JobsView.HomeScope(account: account, agentID: agentID)
        model.rememberConversationHomeAgent(agentID)
        homeAgentOverride = scope
        if homeSelection?.scope != scope { homeSelection = nil }
        openJobsPath([])
    }

    private func selectFromTaskList(_ job: JobSummary) {
        // Open the new destination after the sheet has dismissed.
        taskListSelection = (job, model.connectionRevision)
        presentsTaskList = false
    }

    private func taskListDismissed() {
        let selection = taskListSelection
        taskListSelection = nil
        taskListChatID = nil
        guard let selection else {
            Task { await model.reloadJobs() }
            return
        }
        guard selection.connectionRevision == model.connectionRevision else { return }
        let job = selection.job
        let route = JobsView.chatRoute(for: job)
        if (job.mode == "interactive" || job.mode == nil),
           let agentID = job.agentId, model.agents.contains(where: { $0.id == agentID }),
           let account = model.conversationHomeAccount {
            let scope = JobsView.HomeScope(account: account, agentID: agentID)
            if homeSelection?.scope != scope || homeSelection?.jobID != job.id {
                model.rememberConversationHomeAgent(agentID)
                homeAgentOverride = scope
                homeSelection = JobsView.homeChatSelection(route, in: scope, model: model)
            }
            openJobsPath([])
            Task { await model.reloadJobs() }
        } else {
            openJobsPath([.job(route, returnsToTaskList: true)])
        }
    }

    private func openJobsPath(_ path: [JobsView.Destination]) {
        let previous = jobsPath.first
        returningDirectlyHome = !jobsPath.isEmpty && path.isEmpty
        jobsPath = path
        if case .taskPush(let destination) = previous { model.dismissTaskPushDestination(destination) }
    }

    private func openStatsAgent(_ agentID: String) {
        openJobsPath([])
        presentsTaskList = true
        Task { await model.selectAgent(agentID) }
    }

    private func taskListJobDeleted(_ job: JobSummary) {
        if let agentID = job.agentId {
            model.forgetConversationHomeJob(job.id, in: agentID)
            if homeSelection?.scope.agentID == agentID, homeSelection?.jobID == job.id {
                homeSelection = nil
                homeRestoreAttempt &+= 1
            }
        }
        guard taskListChatID == job.id else { return }
        taskListChatID = nil
        if jobsPath.first == .scheduledTasks, jobsPath.count > 1 {
            jobsPath.removeLast()
        } else {
            openJobsPath([])
        }
    }
}

private struct DashboardPollingConfiguration: Equatable {
    let isActive: Bool
    let agentID: String?
    let hidesScheduledJobs: Bool
}

private struct LaunchView: View {
    var body: some View {
        ZStack {
            QuartetTheme.canvas.ignoresSafeArea()
            VStack(spacing: 16) {
                PulseMark()
                Text("QUARTET")
                    .font(.quartet(.control, weight: .semibold, design: .monospaced))
                    .tracking(4)
                    .foregroundStyle(QuartetTheme.secondaryText)
                ProgressView()
                    .tint(QuartetTheme.accent)
            }
        }
    }
}

struct ErrorDetailView: View {
    @Environment(\.dismiss) private var dismiss
    let error: PresentedError

    var body: some View {
        NavigationStack {
            ScrollView {
                Text(error.detail)
                    .font(.quartet(.detail, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
            }
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle(error.title.localizedForApp)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("复制") { UIPasteboard.general.string = error.detail }
                }
                .sharedBackgroundVisibility(.hidden)
                ToolbarItem(placement: .confirmationAction) {
                    Button("关闭") { dismiss() }
                }
                .sharedBackgroundVisibility(.hidden)
            }
        }
        .presentationDetents([.medium, .large])
        .quartetSheetStyle()
    }
}

struct PresentedError: Identifiable {
    let id = UUID()
    let title: String
    let detail: String
}
