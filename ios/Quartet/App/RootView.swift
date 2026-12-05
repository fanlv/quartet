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

extension EnvironmentValues {
    /// Height the docked main tab bar covers above the existing bottom safe area, or 0 while hidden.
    /// The tab bar is drawn as an overlay, so scrollable tab content has to reserve this itself.
    var mainTabBarInset: CGFloat {
        get { self[MainTabBarInsetKey.self] }
        set { self[MainTabBarInsetKey.self] = newValue }
    }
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
    @EnvironmentObject private var model: AppModel
    @Binding var selectedTab: Int
    @Binding var presentsTaskList: Bool
    let taskPushDestination: TaskPushDestination?
    @State private var jobsPath: [JobsView.Destination]
    @State private var homeSelection: JobsView.HomeSelection?
    @State private var returningHomeForAttachment = false
    @State private var scheduledTasksPath = NavigationPath()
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
                            returningHomeForAttachment: $returningHomeForAttachment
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
        .onChange(of: taskPushDestination, initial: true) { _, destination in
            if let destination {
                presentsTaskList = false
                jobsPath = [.taskPush(destination)]
                selectedTab = 0
            } else if case .taskPush = jobsPath.first {
                jobsPath = []
            }
        }
        .onChange(of: model.chatFileImportRevision, initial: true) { _, _ in
            guard !model.importedChatAttachments.isEmpty else { return }
            presentsTaskList = false
            guard model.visibleChatComposers.isEmpty else { return }
            if selectedTab == 0, !jobsPath.isEmpty { returningHomeForAttachment = true }
            if case .taskPush(let destination) = jobsPath.first { model.dismissTaskPushDestination(destination) }
            jobsPath = []
            selectedTab = 0
        }
        .onChange(of: selectedTab) { previous, _ in
            if previous == 1 { scheduledTasksPath = NavigationPath() }
            if previous == 0 { presentsTaskList = false }
        }
    }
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
