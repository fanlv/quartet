import SwiftUI
import UIKit

struct RootView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var presentsTaskList = false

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
        .sheet(item: Binding(
            get: { presentsTaskList && model.canPresentDashboard ? nil : model.presentedError },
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

struct ConversationWorkspacePickerRequest: Identifiable {
    let id = UUID()
    let selectedWorkspaceID: String?
}

extension EnvironmentValues {
    @Entry var conversationWorkspacePickerRequest: Binding<ConversationWorkspacePickerRequest?>? = nil
}

private struct MainView: View {
    private enum TaskListSelection {
        case job(JobSummary)
        case graphLaunch
    }

    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Binding var presentsTaskList: Bool
    let taskPushDestination: TaskPushDestination?
    @State private var jobsPath: [JobsView.Destination]
    @State private var homeSelection: JobsView.HomeSelection?
    @State private var homeWorkspaceOverride: JobsView.HomeScope?
    @State private var homeRestoreAttempt: UInt = 0
    @State private var workspacePickerRequest: ConversationWorkspacePickerRequest?
    @State private var returningDirectlyHome = false
    @State private var taskListSelection: (selection: TaskListSelection, connectionRevision: UInt64)?
    @State private var taskListChatID: String?
    @State private var showsOnlyActiveJobs = false

    init(presentsTaskList: Binding<Bool>, taskPushDestination: TaskPushDestination?) {
        _presentsTaskList = presentsTaskList
        self.taskPushDestination = taskPushDestination
        _jobsPath = State(initialValue: taskPushDestination.map { [.taskPush($0)] } ?? [])
    }

    var body: some View {
        JobsView(
            path: $jobsPath,
            homeSelection: $homeSelection,
            presentsTaskList: $presentsTaskList,
            returningDirectlyHome: $returningDirectlyHome,
            homeWorkspaceOverride: $homeWorkspaceOverride,
            homeRestoreAttempt: $homeRestoreAttempt,
            onOpenStatsWorkspace: openStatsWorkspace
        )
        .environment(\.taskListChatID, $taskListChatID)
        .environment(\.conversationWorkspacePickerRequest, canChooseConversationWorkspace ? $workspacePickerRequest : nil)
        .onChange(of: taskListChatID) { _, jobID in
            if jobID != nil { presentsTaskList = true }
        }
        .sheet(item: $workspacePickerRequest) { request in
            WorkspaceLaunchPicker(
                workspaces: model.workspaces,
                selectedWorkspaceID: request.selectedWorkspaceID,
                accessibilityIdentifierPrefix: "home-workspace-"
            ) { workspaceID in
                guard workspacePickerRequest?.id == request.id, canChooseConversationWorkspace, let workspaceID,
                      workspaceID != request.selectedWorkspaceID else { return }
                openWorkspaceHome(workspaceID)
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
                        selectFromTaskList(.job(job))
                    }
                },
                onStartGraph: { selectFromTaskList(.graphLaunch) },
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
                workspacePickerRequest = nil
                jobsPath = [.taskPush(destination)]
            } else if case .taskPush = jobsPath.first {
                jobsPath = []
            }
        }
        .onChange(of: model.connectionRevision) { _, _ in
            workspacePickerRequest = nil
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
            workspaceID: model.selectedWorkspaceID,
            hidesScheduledJobs: model.hideScheduledJobs
        )
    }

    private var canChooseConversationWorkspace: Bool {
        guard let account = model.conversationHomeAccount,
              model.can("workspace.read"), !model.workspaces.isEmpty else { return false }
        return homeSelection?.scope.account != account || homeSelection?.isCreating != true
    }

    private func openWorkspaceHome(_ workspaceID: String) {
        guard let account = model.conversationHomeAccount,
              model.workspaces.contains(where: { $0.id == workspaceID }) else { return }
        let scope = JobsView.HomeScope(account: account, workspaceID: workspaceID)
        model.rememberConversationHomeWorkspace(workspaceID)
        homeWorkspaceOverride = scope
        if homeSelection?.scope != scope { homeSelection = nil }
        openJobsPath([])
    }

    private func selectFromTaskList(_ selection: TaskListSelection) {
        // Open the new destination after the sheet has dismissed.
        taskListSelection = (selection, model.connectionRevision)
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
        switch selection.selection {
        case .graphLaunch:
            openJobsPath([.graphLaunch])
        case .job(let job):
            let route = JobsView.chatRoute(for: job)
            if (job.mode == "interactive" || job.mode == nil),
               let workspaceID = job.workspaceId, model.workspaces.contains(where: { $0.id == workspaceID }),
               let account = model.conversationHomeAccount {
                let scope = JobsView.HomeScope(account: account, workspaceID: workspaceID)
                if homeSelection?.scope != scope || homeSelection?.jobID != job.id {
                    model.rememberConversationHomeWorkspace(workspaceID)
                    homeWorkspaceOverride = scope
                    homeSelection = JobsView.homeChatSelection(route, in: scope, model: model)
                }
                openJobsPath([])
                Task { await model.reloadJobs() }
            } else {
                openJobsPath([.job(route)])
            }
        }
    }

    private func openJobsPath(_ path: [JobsView.Destination]) {
        let previous = jobsPath.first
        returningDirectlyHome = !jobsPath.isEmpty && path.isEmpty
        jobsPath = path
        if case .taskPush(let destination) = previous { model.dismissTaskPushDestination(destination) }
    }

    private func openStatsWorkspace(_ workspaceID: String) {
        openJobsPath([])
        presentsTaskList = true
        Task { await model.selectWorkspace(workspaceID) }
    }

    private func taskListJobDeleted(_ job: JobSummary) {
        if let workspaceID = job.workspaceId {
            model.forgetConversationHomeJob(job.id, in: workspaceID)
            if homeSelection?.scope.workspaceID == workspaceID, homeSelection?.jobID == job.id {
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
    let workspaceID: String?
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
