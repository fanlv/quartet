import SwiftUI
import UIKit

struct RootView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var selectedTab = 0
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
                    selectedTab: $selectedTab,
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

private struct MainTabBarInsetKey: EnvironmentKey {
    static let defaultValue: CGFloat = 0
}

struct ConversationWorkspacePickerRequest: Identifiable {
    let id = UUID()
    let selectedWorkspaceID: String?
}

extension EnvironmentValues {
    /// Height the docked main tab bar covers above the existing bottom safe area, or 0 while hidden.
    /// The tab bar is drawn as an overlay, so scrollable tab content has to reserve this itself.
    var mainTabBarInset: CGFloat {
        get { self[MainTabBarInsetKey.self] }
        set { self[MainTabBarInsetKey.self] = newValue }
    }

    @Entry var conversationWorkspacePickerRequest: Binding<ConversationWorkspacePickerRequest?>? = nil
}

extension View {
    /// Reserves the part of the docked main tab bar not already covered by the system safe area.
    func mainTabBarBottomInset(_ inset: CGFloat) -> some View {
        safeAreaInset(edge: .bottom, spacing: 0) {
            Color.clear
                .frame(height: max(inset, 0))
                .accessibilityHidden(true)
        }
    }
}

private struct MainView: View {
    private enum TaskListSelection {
        case job(JobSummary)
        case graphLaunch
    }

    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @Binding var selectedTab: Int
    @Binding var presentsTaskList: Bool
    let taskPushDestination: TaskPushDestination?
    @State private var jobsPath: [JobsView.Destination]
    @State private var homeSelection: JobsView.HomeSelection?
    @State private var homeWorkspaceOverride: JobsView.HomeScope?
    @State private var homeRestoreAttempt: UInt = 0
    @State private var workspacePickerRequest: ConversationWorkspacePickerRequest?
    @State private var returningDirectlyHome = false
    @State private var scheduledTasksPath = NavigationPath()
    @State private var taskListSelection: (selection: TaskListSelection, connectionRevision: UInt64)?
    @State private var taskListChatID: String?
    @State private var showsOnlyActiveJobs = false
    @State private var bottomWithoutKeyboard: CGFloat = 0
    @ScaledMetric(relativeTo: .caption2) private var tabBarContentHeight = MainTabBar.standardContentHeight

    init(selectedTab: Binding<Int>, presentsTaskList: Binding<Bool>, taskPushDestination: TaskPushDestination?) {
        _selectedTab = selectedTab
        _presentsTaskList = presentsTaskList
        self.taskPushDestination = taskPushDestination
        _jobsPath = State(initialValue: taskPushDestination.map { [.taskPush($0)] } ?? [])
    }

    private var isAtTabRoot: Bool {
        switch selectedTab {
        case 1: scheduledTasksPath.isEmpty
        case 3, 4: true
        default: jobsPath.isEmpty
        }
    }

    var body: some View {
        GeometryReader { proxy in
            let bottomSafeAreaHeight = max(proxy.safeAreaInsets.bottom, 0)
            let displaysTabBar = isAtTabRoot && proxy.frame(in: .global).maxY + 0.5 >= bottomWithoutKeyboard
            ZStack {
                QuartetTheme.canvas.ignoresSafeArea()

                // Keep the navigation stack full height when a destination hides the tab bar.
                Group {
                    switch selectedTab {
                    case 1:
                        ScheduledTasksView(path: $scheduledTasksPath)
                    case 3:
                        StatsView { workspaceID in
                            jobsPath = []
                            selectedTab = 0
                            presentsTaskList = true
                            Task { await model.selectWorkspace(workspaceID) }
                        }
                    case 4:
                        SettingsView()
                    default:
                        JobsView(
                            path: $jobsPath,
                            homeSelection: $homeSelection,
                            presentsTaskList: $presentsTaskList,
                            returningDirectlyHome: $returningDirectlyHome,
                            homeWorkspaceOverride: $homeWorkspaceOverride,
                            homeRestoreAttempt: $homeRestoreAttempt
                        )
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                // A `safeAreaInset` here would not reach the ScrollViews inside each tab's
                // NavigationStack, so the overlap above the system safe area is published instead
                // and each tab applies it to its own scrollable content via `mainTabBarInset`.
                .environment(
                    \.mainTabBarInset,
                    displaysTabBar ? tabBarContentHeight : 0
                )
                .overlay(alignment: .bottom) {
                    if displaysTabBar {
                        MainTabBar(
                            selection: $selectedTab,
                            contentHeight: tabBarContentHeight,
                            bottomSafeAreaHeight: bottomSafeAreaHeight
                        )
                        .transition(.identity)
                    }
                }
            }
            .ignoresSafeArea(.container, edges: .bottom)
        }
        .background {
            // Measure the container's bottom edge with only the keyboard safe area excluded.
            Color.clear
                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).maxY } action: {
                    bottomWithoutKeyboard = $0
                }
                .ignoresSafeArea(.keyboard, edges: .bottom)
        }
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
                selectedTab = 0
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
            if selectedTab == 0, !jobsPath.isEmpty { returningDirectlyHome = true }
            if case .taskPush(let destination) = jobsPath.first { model.dismissTaskPushDestination(destination) }
            jobsPath = []
            selectedTab = 0
        }
        .onChange(of: selectedTab) { previous, _ in
            if previous == 1 { scheduledTasksPath = NavigationPath() }
            if previous == 0 { presentsTaskList = false }
        }
    }

    private var dashboardPollingConfiguration: DashboardPollingConfiguration {
        DashboardPollingConfiguration(
            isActive: scenePhase == .active && (selectedTab == 0 || presentsTaskList),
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
        returningDirectlyHome = selectedTab == 0 && !jobsPath.isEmpty && path.isEmpty
        jobsPath = path
        if case .taskPush(let destination) = previous { model.dismissTaskPushDestination(destination) }
        selectedTab = 0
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
        if selectedTab == 1, !scheduledTasksPath.isEmpty {
            scheduledTasksPath.removeLast()
        } else if selectedTab == 0 {
            openJobsPath([])
        }
    }
}

private struct DashboardPollingConfiguration: Equatable {
    let isActive: Bool
    let workspaceID: String?
    let hidesScheduledJobs: Bool
}

private struct MainTabBar: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Binding var selection: Int
    let contentHeight: CGFloat
    let bottomSafeAreaHeight: CGFloat

    private let items = [
        TabItem(id: 0, title: "首页", systemImage: "bubble.left.and.bubble.right"),
        TabItem(id: 1, title: "定时任务", systemImage: "calendar.badge.clock"),
        TabItem(id: 3, title: "统计", systemImage: "chart.xyaxis.line"),
        TabItem(id: 4, title: "设置", systemImage: "slider.horizontal.3")
    ]
    static let standardContentHeight: CGFloat = 49
    private let itemContentVerticalOffset: CGFloat = 5

    var body: some View {
        VStack(spacing: 0) {
            if dynamicTypeSize.isAccessibilitySize {
                GeometryReader { proxy in
                    ScrollViewReader { scroll in
                        ScrollView(.horizontal) {
                            tabRow.frame(minWidth: proxy.size.width)
                        }
                        .onAppear { scroll.scrollTo(selection, anchor: .center) }
                    }
                }
                .frame(height: contentHeight)
            } else {
                tabRow
            }

            if bottomSafeAreaHeight > 0 {
                Color.clear
                    .frame(height: bottomSafeAreaHeight)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: contentHeight + bottomSafeAreaHeight)
        .background(QuartetTheme.surface)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(QuartetTheme.divider)
                .frame(height: 0.5)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("main-tab-bar")
    }

    private var tabRow: some View {
        HStack(spacing: 0) {
            ForEach(items) { item in
                Button {
                    selection = item.id
                } label: {
                    VStack(spacing: 1) {
                        Image(systemName: item.systemImage)
                            .font(.quartet(.large, weight: selection == item.id ? .semibold : .regular))
                            .symbolVariant(selection == item.id ? .fill : .none)
                            .frame(minHeight: 25)
                        Text(LocalizedStringKey(item.title))
                            .font(.quartet(.compact, weight: selection == item.id ? .semibold : .regular))
                            .lineLimit(1)
                            .minimumScaleFactor(dynamicTypeSize.isAccessibilitySize ? 1 : 0.86)
                            .fixedSize(horizontal: dynamicTypeSize.isAccessibilitySize, vertical: false)
                    }
                    .foregroundStyle(selection == item.id ? QuartetTheme.accentDeep : QuartetTheme.secondaryText)
                    .offset(y: itemContentVerticalOffset)
                    .padding(.horizontal, dynamicTypeSize.isAccessibilitySize ? 6 : 0)
                    .frame(minWidth: 44, maxWidth: .infinity)
                    .frame(height: contentHeight)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(LocalizedStringKey(item.title)))
                .accessibilityAddTraits(selection == item.id ? .isSelected : [])
                .accessibilityIdentifier("main-tab-\(item.id)")
            }
        }
        .padding(.horizontal, 4)
    }

    private struct TabItem: Identifiable {
        let id: Int
        let title: String
        let systemImage: String
    }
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
