import SwiftUI
import WebKit

private struct PushArticleRoute: Hashable {
    let id: String
}

struct PushMessagesView: View {
    @ObservedObject var archive: PushArchive
    var opensFirstUnread = true
    @Environment(\.locale) private var locale
    @Environment(\.calendar) private var calendar
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var showsOnlyUnread = false
    @State private var initialSelectionPending = true
    @State private var selectedMessageID: String?
    @State private var presentedError: PresentedError?

    var body: some View {
        Group {
            if let snapshot = archive.snapshot {
                messageList(snapshot)
            } else if let failure = archive.syncError {
                AIProviderSettingsLoadFailure(detail: failure.detail) { archive.refresh() }
            } else if archive.account != nil {
                AIProviderSettingsLoadingView(title: "正在加载推送消息…")
            } else {
                messageList(PushArchiveSnapshot())
            }
        }
        .background(SophiaTheme.canvas)
        .navigationDestination(item: $selectedMessageID) { id in
            PushMessageDetailView(archive: archive, id: id)
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    initialSelectionPending = false
                    showsOnlyUnread.toggle()
                } label: {
                    Image(systemName: showsOnlyUnread
                          ? "line.3.horizontal.decrease.circle.fill"
                          : "line.3.horizontal.decrease.circle")
                        .font(.sophia(.control, weight: .semibold))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(SophiaTheme.accent)
                .accessibilityLabel("只看未读")
                .accessibilityValue(LocalizedStringKey(showsOnlyUnread ? "筛选已开启" : "筛选未开启"))
                .accessibilityAddTraits(showsOnlyUnread ? .isSelected : [])
                .accessibilityIdentifier("push-messages-unread-filter")
            }
            .sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .topBarTrailing) {
                SophiaRefreshButton(
                    title: "下载推送消息",
                    systemImage: "arrow.down.to.line",
                    isLoading: archive.isSyncing
                ) { archive.refresh() }
                    .disabled(!archive.canSync)
                    .accessibilityIdentifier("push-messages-download")
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .accessibilityIdentifier("push-message-library")
        .onChange(of: archive.snapshot?.revision, initial: true) { _, _ in
            selectFirstUnread()
        }
        .task {
            let sync = archive.refresh()
            guard opensFirstUnread, initialSelectionPending else { return }
            await sync?.value
            guard !Task.isCancelled else { return }
            selectFirstUnread()
            initialSelectionPending = false
        }
        .sheet(item: $presentedError) { ErrorDetailView(error: $0) }
    }

    private func selectFirstUnread() {
        guard opensFirstUnread, initialSelectionPending, let snapshot = archive.snapshot else { return }
        let firstUnread = snapshot.messages.values.lazy
            .filter { !snapshot.isRead($0) }
            .max { ($0.createdAt, $0.id) < ($1.createdAt, $1.id) }
        if let firstUnread {
            initialSelectionPending = false
            selectedMessageID = firstUnread.id
        }
    }

    private func messageList(_ snapshot: PushArchiveSnapshot) -> some View {
        let messages = snapshot.messages.values
            .filter { !showsOnlyUnread || !snapshot.isRead($0) }
            .sorted { ($0.createdAt, $0.id) > ($1.createdAt, $1.id) }
        let days = Dictionary(grouping: messages) { calendar.startOfDay(for: $0.date) }
            .sorted { $0.key > $1.key }

        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                syncStatus(snapshot)
                    .padding(.horizontal, 4)
                if days.isEmpty {
                    if !archive.isSyncing {
                        VStack(spacing: 10) {
                            Image(systemName: "bell")
                                .font(.sophia(.headline))
                                .foregroundStyle(SophiaTheme.accentDeep)
                                .frame(width: 40, height: 40)
                                .background(SophiaTheme.accent.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                                .accessibilityHidden(true)
                            Text(LocalizedStringKey(showsOnlyUnread ? "暂无未读推送消息" : "暂无推送消息"))
                                .font(.sophia(.detail))
                                .foregroundStyle(SophiaTheme.secondaryText)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 28)
                        .sophiaRecordListStyle()
                    }
                } else {
                    ForEach(days, id: \.key) { day, messages in
                        LazyVStack(alignment: .leading, spacing: 0) {
                            Text(day.formatted(.dateTime.year().month().day().locale(locale)))
                                .font(.sophia(.compact, weight: .semibold).monospacedDigit())
                                .foregroundStyle(SophiaTheme.secondaryText)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(SophiaTheme.elevated.opacity(0.48))
                                .accessibilityAddTraits(.isHeader)
                            Divider().overlay(SophiaTheme.divider)

                            ForEach(messages) { message in
                                Button {
                                    initialSelectionPending = false
                                    selectedMessageID = message.id
                                } label: {
                                    messageRow(message, snapshot: snapshot)
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("push-message-\(message.id)")
                                if message.id != messages.last?.id {
                                    Divider().overlay(SophiaTheme.divider)
                                        .padding(.leading, 12)
                                }
                            }
                        }
                        .sophiaRecordListStyle()
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 12)
        }
        .refreshable { await archive.refresh()?.value }
    }

    private func messageRow(_ message: PushMessageSummary, snapshot: PushArchiveSnapshot) -> some View {
        let unread = !snapshot.isRead(message)
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            VStack(alignment: .leading, spacing: 3) {
                Text(message.title)
                    .font(.sophia(.control, weight: unread ? .semibold : .medium))
                    .foregroundStyle(SophiaTheme.primaryText)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                Text(message.date.formatted(.dateTime.hour().minute().locale(locale)))
                    .font(.sophia(.compact).monospacedDigit())
                    .foregroundStyle(SophiaTheme.secondaryText)
                    .accessibilityLabel(Text(message.date.formatted(.dateTime.month().day().hour().minute().locale(locale))))
                if snapshot.bodies[message.id] == nil {
                    Text("正文尚未下载")
                        .font(.sophia(.compact))
                        .foregroundStyle(SophiaTheme.secondaryText)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 8) {
                if unread {
                    SophiaRecordStatus(title: "未读".localizedForApp, tint: SophiaTheme.accentDeep)
                }
                Image(systemName: "chevron.right")
                    .font(.sophia(.compact, weight: .semibold))
                    .foregroundStyle(SophiaTheme.secondaryText)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    private func syncStatus(_ snapshot: PushArchiveSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if archive.isSyncing {
                ProgressView("正在同步推送消息…")
            } else if archive.account != nil, !archive.canSync {
                Label("正在浏览本地推送归档", systemImage: "wifi.slash")
            } else if snapshot.hasFullList, !snapshot.messages.isEmpty,
                      snapshot.messages.keys.allSatisfy({ snapshot.bodies[$0] == .complete }) {
                Label("推送消息已下载", systemImage: "checkmark.circle")
            }
            if !snapshot.pendingReads.isEmpty {
                Text("已读状态等待同步")
            }
            if let failure = archive.syncError {
                Button { presentedError = failure } label: {
                    Label(failure.title.localizedForApp, systemImage: "exclamationmark.circle")
                        .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .foregroundStyle(SophiaTheme.failed)
                .accessibilityIdentifier("push-archive-sync-error")
            }
        }
        .font(.sophia(.detail))
        .foregroundStyle(SophiaTheme.secondaryText)
        .accessibilityIdentifier("push-archive-sync-status")
    }
}

private struct PushMessageDetailView: View {
    @ObservedObject var archive: PushArchive
    @EnvironmentObject private var model: AppModel
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage("quartet.pushReaderPreferences") private var preferencesData = Data()
    let id: String
    @State private var result: (request: Request, value: Result<PushMessage, Error>)?
    @State private var revision = 0
    @State private var isMarkingRead = false
    @State private var presentedError: PresentedError?
    @State private var fullScreenError: PresentedError?
    @State private var readingPosition = PushMessageReadingPosition()
    @State private var fullScreenPosition: PushMessageReadingPosition?
    @State private var showsSource = false
    @State private var shareStatus: (context: ShareContext, token: String?)?
    @State private var isSharing = false
    @State private var copiedShareLink = false

    private var preferences: Binding<PushReaderPreferences> {
        Binding {
            var saved = (try? JSONDecoder().decode(PushReaderPreferences.self, from: preferencesData)) ?? PushReaderPreferences()
            saved.size = min(26, max(13, saved.size))
            return saved
        } set: { next in
            if let encoded = try? JSONEncoder().encode(next) { preferencesData = encoded }
        }
    }

    private func fileName(_ title: String) -> Text {
        let lower = title.lowercased()
        return Text(verbatim: lower.hasSuffix(".md") || lower.hasSuffix(".markdown") ? title : "\(title).md")
    }

    private struct Request: Equatable {
        let account: PushArchiveAccount?
        let createdAt: Int64?
        let body: PushArchiveSnapshot.Body?
        let canSync: Bool
        let revision: Int
    }

    private struct ShareContext: Equatable {
        let account: PushArchiveAccount
        let createdAt: Int64
    }

    private var shareContext: ShareContext? {
        guard archive.canSync, model.can("file.share"), let account = archive.account,
              let createdAt = archive.snapshot?.messages[id]?.createdAt else { return nil }
        return ShareContext(account: account, createdAt: createdAt)
    }

    var body: some View {
        let request = Request(account: archive.account, createdAt: archive.snapshot?.messages[id]?.createdAt,
                              body: archive.snapshot?.bodies[id], canSync: archive.canSync, revision: revision)
        let shareContext = self.shareContext
        Group {
            if let account = request.account, let result, result.request.account == account,
               case .success(let message) = result.value, message.createdAt == request.createdAt {
                reader(message, account: account, position: readingPosition)
                    .fullScreenCover(item: $fullScreenPosition) { position in
                        NavigationStack {
                            reader(message, account: account, position: position, isFullscreen: true)
                                .sophiaNavigationTitle(fileName(message.title))
                                .toolbar {
                                    ToolbarItem(placement: .topBarLeading) {
                                        Button("关闭") {
                                            readingPosition.restore(position.currentOffset)
                                            fullScreenPosition = nil
                                        }
                                        .keyboardShortcut(.cancelAction)
                                        .accessibilityIdentifier("push-message-close-full-screen")
                                    }
                                    .sharedBackgroundVisibility(.hidden)
                                }
                        }
                        .sheet(item: $fullScreenError) { ErrorDetailView(error: $0) }
                    }
            } else if let result, result.request == request, case .failure(let error) = result.value {
                AIProviderSettingsLoadFailure(detail: (error as? APIError)?.detail ?? String(reflecting: error)) { revision += 1 }
            } else if request.account == nil {
                Text("正文尚未下载")
                    .font(.sophia(.detail))
                    .foregroundStyle(SophiaTheme.secondaryText)
            } else {
                let options = preferences.wrappedValue
                let appearance = options.appearance.resolved(colorScheme)
                PushMessageSkeleton(title: "正在加载推送消息…", preferences: options, palette: appearance.palette)
                    .toolbarBackground(appearance.palette.background, for: .navigationBar)
                    .toolbarBackground(.visible, for: .navigationBar)
                    .toolbarColorScheme(appearance.colorScheme, for: .navigationBar)
            }
        }
        .background(SophiaTheme.canvas)
        .sophiaNavigationTitle(archive.snapshot?.messages[id].map { fileName($0.title) } ?? Text("推送正文"))
        .sophiaPlainNavigationBackButton()
        .sheet(item: $presentedError) { ErrorDetailView(error: $0) }
        .onChange(of: request) { previous, current in
            if previous.account != current.account || previous.createdAt != current.createdAt {
                fullScreenPosition = nil
                showsSource = false
                readingPosition = PushMessageReadingPosition()
            }
        }
        .task(id: request) {
            guard let account = request.account else { return }
            do {
                let value = try await archive.article(id: id, account: account)
                guard !Task.isCancelled else { return }
                result = (request, .success(value))
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                result = (request, .failure(error))
            }
        }
        .task(id: shareContext) {
            shareStatus = nil
            copiedShareLink = false
            guard let shareContext else { return }
            do {
                let token = try await archive.messageShare(id: id, createdAt: shareContext.createdAt,
                                                           account: shareContext.account, action: .lookup)
                guard !Task.isCancelled, self.shareContext == shareContext else { return }
                shareStatus = (shareContext, token)
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, self.shareContext == shareContext else { return }
                shareStatus = (shareContext, nil)
                presentShareError(error)
            }
        }
        .task(id: copiedShareLink) {
            guard copiedShareLink else { return }
            if (try? await Task.sleep(for: .seconds(2))) != nil { copiedShareLink = false }
        }
    }

    private func reader(_ message: PushMessage, account: PushArchiveAccount, position: PushMessageReadingPosition,
                        isFullscreen: Bool = false) -> some View {
        let options = preferences.wrappedValue
        let appearance = options.appearance.resolved(colorScheme)
        let palette = appearance.palette
        return VStack(spacing: 0) {
            ZStack {
                PushMessageArticle(message: message, position: position, preferences: options, appearance: appearance,
                                   isFullscreen: isFullscreen)
                    .accessibilityHidden(showsSource)
                    .allowsHitTesting(!showsSource)
                if showsSource {
                    PushMessageOriginal(message: message, archive: archive, account: account,
                                        preferences: options, palette: palette)
                }
            }
            Divider().overlay(palette.rule)
            readStatus(for: message, account: account, palette: palette)
        }
        .background(palette.background)
        .toolbarBackground(palette.background, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbarColorScheme(appearance.colorScheme, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                HStack(spacing: 0) {
                    if let shareContext {
                        shareMenu(shareContext, palette: palette)
                    }
                    PushReaderSettingsButton(preferences: preferences, palette: palette)
                    readerAction(showsSource ? "eye" : "chevron.left.forwardslash.chevron.right",
                                 label: showsSource ? "返回阅读" : "查看原文",
                                 id: "push-message-view-source", palette: palette) {
                        showsSource.toggle()
                    }
                    if !isFullscreen {
                        readerAction("arrow.up.left.and.arrow.down.right", label: "全屏阅读",
                                     id: "push-message-full-screen", palette: palette) {
                            fullScreenPosition = PushMessageReadingPosition(offset: readingPosition.currentOffset)
                        }
                    }
                }
            }
            .sharedBackgroundVisibility(.hidden)
        }
    }

    private func shareMenu(_ context: ShareContext, palette: PushReaderPalette) -> some View {
        let token = shareStatus?.context == context ? shareStatus?.token : nil
        return Menu {
            Button {
                Task { await changeShare(in: context, action: .create, existingToken: token) }
            } label: {
                Label(LocalizedStringKey(token == nil ? "分享" : "复制分享链接"),
                      systemImage: token == nil ? "square.and.arrow.up" : "link")
            }
            .accessibilityIdentifier("push-message-copy-share-link")
            if token != nil {
                Button(role: .destructive) {
                    Task { await changeShare(in: context, action: .revoke) }
                } label: {
                    Label("取消分享", systemImage: "xmark")
                }
                .accessibilityIdentifier("push-message-stop-sharing")
            }
        } label: {
            Image(systemName: copiedShareLink ? "checkmark" : "square.and.arrow.up")
                .font(.sophia(.control, weight: .semibold))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(palette.link)
        .disabled(isSharing || shareStatus?.context != context)
        .accessibilityLabel(LocalizedStringKey(isSharing ? "正在生成分享链接" : copiedShareLink ? "分享链接已复制" : "分享"))
        .accessibilityIdentifier("push-message-share")
    }

    private func changeShare(in context: ShareContext, action: PushMessageShareAction, existingToken: String? = nil) async {
        guard shareContext == context, !isSharing else { return }
        isSharing = true
        copiedShareLink = false
        defer { isSharing = false }
        do {
            var token = existingToken
            if token == nil {
                token = try await archive.messageShare(id: id, createdAt: context.createdAt,
                                                       account: context.account, action: action)
            }
            guard shareContext == context, !Task.isCancelled else { return }
            shareStatus = (context, token)
            if let token {
                let url = try await archive.shareURL(token: token, account: context.account)
                guard shareContext == context, !Task.isCancelled else { return }
                UIPasteboard.general.url = url
                copiedShareLink = true
                UIAccessibility.post(notification: .announcement, argument: "分享链接已复制".localizedForApp)
            }
        } catch is CancellationError {
            return
        } catch {
            guard shareContext == context, !Task.isCancelled else { return }
            presentShareError(error)
        }
    }

    private func presentShareError(_ error: Error) {
        let detail = (error as? APIError)?.detail ?? String(reflecting: error)
        let failure = PresentedError(title: "分享操作失败", detail: detail)
        if fullScreenPosition == nil {
            presentedError = failure
        } else {
            fullScreenError = failure
        }
    }

    private func readerAction(_ icon: String, label: LocalizedStringKey, id: String, palette: PushReaderPalette,
                              action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.sophia(.control, weight: .semibold))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(palette.link)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    private func readStatus(for message: PushMessage, account: PushArchiveAccount, palette: PushReaderPalette) -> some View {
        let summary = archive.snapshot?.messages[id] ?? message.summary
        return Group {
            if archive.snapshot?.isRead(summary) == true {
                let pending = archive.snapshot?.pendingReads[id]?.createdAt == summary.createdAt
                Label(LocalizedStringKey(pending ? "已读状态等待同步" : "已读"), systemImage: "checkmark.circle.fill")
                    .font(.sophia(.detail))
                    .foregroundStyle(palette.secondary)
                    .accessibilityIdentifier("push-message-read-status")
            } else {
                Button {
                    isMarkingRead = true
                    Task {
                        defer { isMarkingRead = false }
                        do {
                            try await archive.markRead(message, account: account)
                        } catch {
                            guard archive.account == account else { return }
                            let failure = PresentedError(title: "无法标记已读", detail: String(reflecting: error))
                            if fullScreenPosition == nil {
                                presentedError = failure
                            } else {
                                fullScreenError = failure
                            }
                        }
                    }
                } label: {
                    Label("标记为已读", systemImage: "checkmark.circle")
                        .font(.sophia(.detail, weight: .semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(palette.link.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(palette.link)
                .disabled(isMarkingRead)
                .accessibilityIdentifier("push-message-mark-read")
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .trailing)
        .padding(.horizontal, 16)
    }
}

private struct PushMessageSkeleton: View {
    let title: LocalizedStringKey
    let preferences: PushReaderPreferences
    let palette: PushReaderPalette

    var body: some View {
        GeometryReader { geometry in
            let gutter = min(46, max(20, geometry.size.width * 0.05))
            let width = min(CGFloat(preferences.width.rawValue), max(0, geometry.size.width - 2 * gutter))
            VStack(alignment: .leading, spacing: 22) {
                VStack(alignment: .leading, spacing: 10) {
                    Capsule().frame(width: width * 0.72, height: 22)
                    Capsule().frame(width: width * 0.26, height: 8)
                }

                ForEach([0.7, 0.54, 0.8], id: \.self) { lastLine in
                    VStack(alignment: .leading, spacing: 10) {
                        Capsule().frame(width: width, height: 8)
                        Capsule().frame(width: width * 0.94, height: 8)
                        Capsule().frame(width: width * lastLine, height: 8)
                    }
                }
            }
            .foregroundStyle(palette.rule)
            .padding(.top, min(50, max(27, geometry.size.width * 0.05)))
            .frame(maxWidth: .infinity, alignment: .top)
        }
        .clipped()
        .background(palette.background)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
    }
}

private struct PushMessageOriginal: View {
    let message: PushMessage
    let archive: PushArchive
    let account: PushArchiveAccount
    let preferences: PushReaderPreferences
    let palette: PushReaderPalette
    @ScaledMetric(relativeTo: .body) private var scale = 1.0
    @State private var result: Result<String, Error>?
    @State private var revision = 0

    var body: some View {
        Group {
            switch result {
            case .success(let source):
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Markdown 原文")
                            .font(.sophia(.detail, weight: .semibold))
                            .foregroundStyle(palette.secondary)
                            .accessibilityAddTraits(.isHeader)
                        Text(verbatim: source)
                            .font(.system(size: CGFloat(preferences.size) * scale * 0.88, design: .monospaced))
                            .foregroundStyle(palette.bodyText)
                            .textSelection(.enabled)
                            .accessibilityIdentifier("push-message-source-text")
                    }
                    .frame(maxWidth: CGFloat(preferences.width.rawValue), alignment: .leading)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 24)
                    .frame(maxWidth: .infinity)
                }
            case .failure(let error):
                AIProviderSettingsLoadFailure(detail: (error as? APIError)?.detail ?? String(reflecting: error)) {
                    result = nil
                    revision += 1
                }
            case nil:
                PushMessageSkeleton(title: "正在加载原文…", preferences: preferences, palette: palette)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.background)
        .task(id: revision) {
            do {
                let original = try await archive.source(for: message, account: account)
                try Task.checkCancellation()
                result = .success(original)
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled else { return }
                result = .failure(error)
            }
        }
    }
}

struct PushArchiveSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var path: [PushArticleRoute]
    let archive: PushArchive

    init(messageID: String, archive: PushArchive) {
        self.archive = archive
        _path = State(initialValue: [PushArticleRoute(id: messageID)])
    }

    var body: some View {
        NavigationStack(path: $path) {
            PushMessagesView(archive: archive, opensFirstUnread: false)
                .sophiaNavigationTitle("推送消息")
                .navigationDestination(for: PushArticleRoute.self) { route in
                    PushMessageDetailView(archive: archive, id: route.id)
                }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { dismiss() }
                            .accessibilityIdentifier("push-archive-close")
                    }
                }
        }
    }
}

@MainActor
private final class PushMessageReadingPosition: ObservableObject, Identifiable {
    @Published private(set) var progress = 0
    @Published private(set) var currentHeadingID: String?
    private weak var webView: WKWebView?
    private var pendingOffset: CGFloat?
    private var pendingHeading: String?
    private var ready = false
    private var documentVersion = 0
    private var headingOffsets: [(id: String, offset: CGFloat)] = []
    private var contentSizeObservation: NSKeyValueObservation?
    private var contentOffsetObservation: NSKeyValueObservation?

    init(offset: CGFloat = 0) { pendingOffset = offset > 0 ? offset : nil }

    var currentOffset: CGFloat {
        if let pendingOffset { return pendingOffset }
        guard let scrollView = webView?.scrollView else { return 0 }
        return max(0, scrollView.contentOffset.y + scrollView.adjustedContentInset.top)
    }

    func beginNavigation() {
        if ready { pendingOffset = currentOffset }
        ready = false
        headingOffsets = []
        documentVersion += 1
    }

    func attach(_ webView: WKWebView) {
        if self.webView !== webView {
            self.webView = webView
            let scrollView = webView.scrollView
            contentSizeObservation = scrollView.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
                Task { @MainActor in
                    self?.updateLayout()
                    self?.measureHeadings()
                }
            }
            contentOffsetObservation = scrollView.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
                Task { @MainActor in self?.updateProgress() }
            }
        }
        ready = true
        updateLayout()
        measureHeadings()
        if let pendingHeading { jump(to: pendingHeading) }
    }

    func restore(_ offset: CGFloat) {
        pendingOffset = offset
        pendingHeading = nil
        updateLayout()
    }

    func jump(to headingID: String) {
        pendingOffset = nil
        guard ready else { pendingHeading = headingID; return }
        pendingHeading = nil
        webView?.callAsyncJavaScript(
            "document.getElementById(id)?.scrollIntoView({ block: 'start' });",
            arguments: ["id": headingID], in: nil, in: .defaultClient, completionHandler: nil
        )
    }

    private func updateLayout() {
        guard ready, let scrollView = webView?.scrollView, scrollView.bounds.height > 0 else { return }
        let inset = scrollView.adjustedContentInset
        let bottom = max(-inset.top, scrollView.contentSize.height - scrollView.bounds.height + inset.bottom)
        if let pendingOffset, pendingOffset == 0 || bottom > -inset.top {
            self.pendingOffset = nil
            let point = CGPoint(x: scrollView.contentOffset.x, y: min(pendingOffset - inset.top, bottom))
            scrollView.setContentOffset(point, animated: false)
        }
        updateProgress()
    }

    private func updateProgress() {
        guard ready, let scrollView = webView?.scrollView, scrollView.contentSize.height > 0 else { return }
        let inset = scrollView.adjustedContentInset
        let range = scrollView.contentSize.height - scrollView.bounds.height + inset.top + inset.bottom
        let offset = scrollView.contentOffset.y + inset.top
        let next = range > 0 ? Int((min(1, max(0, offset / range)) * 100).rounded()) : 100
        if progress != next { progress = next }
        let top = offset / max(1, scrollView.zoomScale) + 32
        let heading = range > 0 && offset >= range - 2 ? headingOffsets.last?.id
            : headingOffsets.last(where: { $0.offset <= top })?.id ?? headingOffsets.first?.id
        if currentHeadingID != heading { currentHeadingID = heading }
    }

    private func measureHeadings() {
        guard ready, let webView else { return }
        let version = documentVersion
        webView.callAsyncJavaScript("""
            return Array.from(document.querySelectorAll('article :is(h1,h2,h3,h4,h5,h6)[id]'), heading => ({
                id: heading.id, offset: heading.getBoundingClientRect().top + window.scrollY
            }));
            """, in: nil, in: .defaultClient) { [weak self] result in
            guard let self, documentVersion == version, ready,
                  case .success(let value) = result, let headings = value as? [[String: Any]] else { return }
            headingOffsets = headings.compactMap { heading in
                guard let id = heading["id"] as? String, let offset = heading["offset"] as? Double else { return nil }
                return (id, CGFloat(offset))
            }
            updateProgress()
        }
    }
}

private struct PushMessageArticle: View {
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .body) private var bodyScale = 1.0
    @ScaledMetric(relativeTo: .title3) private var titleScale = 1.0
    @State private var showsOutline = false
    @State private var diagramError: String?
    let message: PushMessage
    let position: PushMessageReadingPosition
    let preferences: PushReaderPreferences
    let appearance: PushReaderAppearance
    let isFullscreen: Bool

    private var outline: [PushMessageHeading] { message.outline ?? [] }
    private var palette: PushReaderPalette { appearance.palette }

    var body: some View {
        GeometryReader { geometry in
            let sidebarWidth: CGFloat = 288
            let scrollbarLane: CGFloat = 14
            let hasSidebar = !isFullscreen && geometry.size.width >= 864 && !outline.isEmpty && !dynamicTypeSize.isAccessibilitySize
            VStack(spacing: 0) {
                if !hasSidebar { compactToolbar }
                if let diagramError {
                    DisclosureGroup("Mermaid 图表渲染失败") {
                        ScrollView { Text(verbatim: diagramError).textSelection(.enabled) }
                            .frame(maxHeight: 100)
                    }
                    .font(.sophia(.detail))
                    .padding(.horizontal, 20)
                    .padding(.vertical, 6)
                }
                PushMessageWebContent(
                    title: message.title,
                    date: message.date.formatted(.dateTime.year().month().day().hour().minute().locale(locale)),
                    html: message.content,
                    readingSize: CGFloat(preferences.size) * bodyScale,
                    titleSize: (geometry.size.width < 580 ? 25 : 32) * titleScale,
                    outlineInset: hasSidebar ? sidebarWidth + scrollbarLane : 0,
                    preferences: preferences,
                    appearance: appearance,
                    position: position,
                    onDiagramError: { diagramError = $0 }
                )
                .accessibilityIdentifier("push-message-content")
                .overlay(alignment: .topTrailing) {
                    if hasSidebar {
                        VStack(alignment: .leading, spacing: 12) {
                            Label("文章大纲", systemImage: "list.bullet")
                                .font(.sophia(.detail, weight: .semibold))
                                .accessibilityAddTraits(.isHeader)
                            PushMessageOutlinePanel(outline: outline, position: position, palette: palette)
                        }
                        .padding(16)
                        .frame(width: sidebarWidth)
                        .padding(.trailing, scrollbarLane)
                        .foregroundStyle(palette.text)
                    }
                }
            }
            .onChange(of: hasSidebar) { _, visible in
                if visible { showsOutline = false }
            }
        }
        .sheet(isPresented: $showsOutline) {
            NavigationStack {
                PushMessageOutlinePanel(outline: outline, position: position, palette: palette) { showsOutline = false }
                    .padding(16)
                    .background(palette.background)
                    .sophiaNavigationTitle("文章大纲")
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("关闭") { showsOutline = false }
                                .accessibilityIdentifier("push-message-close-outline")
                        }
                    }
            }
            .sophiaSheetStyle()
        }
    }

    private var compactToolbar: some View {
        VStack(spacing: 0) {
            if !outline.isEmpty {
                HStack {
                    Button { showsOutline = true } label: {
                        Label("文章大纲", systemImage: "list.bullet")
                            .font(.sophia(.detail, weight: .semibold))
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(palette.link)
                    .accessibilityIdentifier("push-message-show-outline")
                    Spacer()
                    PushMessageProgress(position: position, palette: palette, showsLabel: false)
                        .frame(width: 76)
                }
                .padding(.horizontal, 20)
                Divider().overlay(palette.rule)
            } else {
                PushMessageProgress(position: position, palette: palette, showsLabel: false)
            }
        }
    }
}

private struct PushMessageOutlinePanel: View {
    let outline: [PushMessageHeading]
    @ObservedObject var position: PushMessageReadingPosition
    let palette: PushReaderPalette
    var onSelect: (() -> Void)?

    var body: some View {
        let firstLevel = outline.map(\.level).min() ?? 1
        return VStack(alignment: .leading, spacing: 10) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(outline, id: \.id) { heading in
                            let active = position.currentHeadingID == heading.id
                            Button {
                                position.jump(to: heading.id)
                                onSelect?()
                            } label: {
                                Text(heading.title)
                                    .font(.sophia(.detail, weight: active ? .semibold : .regular))
                                    .foregroundStyle(active ? palette.link : palette.secondary)
                                    .multilineTextAlignment(.leading)
                                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                    .padding(.leading, 12 + CGFloat(max(0, min(4, heading.level - firstLevel))) * 9)
                                    .contentShape(Rectangle())
                                    .overlay(alignment: .leading) {
                                        Capsule().fill(active ? palette.link : palette.rule)
                                            .frame(width: active ? 2 : 1)
                                            .allowsHitTesting(false)
                                    }
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(active ? .isSelected : [])
                            .accessibilityIdentifier("push-message-heading-\(heading.id)")
                        }
                    }
                }
                .scrollIndicators(.visible, axes: .vertical)
                .onChange(of: position.currentHeadingID, initial: true) { _, id in
                    if let id { proxy.scrollTo(id) }
                }
            }
            Divider().overlay(palette.rule)
            PushMessageProgress(position: position, palette: palette, showsLabel: true)
            Button {
                position.restore(0)
                onSelect?()
            } label: {
                Label("回到顶部", systemImage: "arrow.up")
                    .font(.sophia(.detail, weight: .semibold))
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(palette.link)
            .accessibilityIdentifier("push-message-back-to-top")
        }
        .foregroundStyle(palette.text)
        .accessibilityIdentifier("push-message-outline")
    }
}

private struct PushMessageProgress: View {
    @Environment(\.locale) private var locale
    @ObservedObject var position: PushMessageReadingPosition
    let palette: PushReaderPalette
    let showsLabel: Bool

    var body: some View {
        let ratio = Double(position.progress) / 100
        ProgressView(value: ratio) {
            if showsLabel { Text("阅读进度") }
        } currentValueLabel: {
            if showsLabel { Text(ratio.formatted(.percent.locale(locale))).monospacedDigit() }
        }
        .font(.sophia(.compact))
        .foregroundStyle(palette.secondary)
        .tint(palette.link)
        .accessibilityLabel("阅读进度")
        .accessibilityIdentifier("push-message-reading-progress")
    }
}

private struct PushMessageWebContent: UIViewRepresentable {
    @Environment(\.locale) private var locale
    let title: String
    let date: String
    let html: String
    let readingSize: CGFloat
    let titleSize: CGFloat
    let outlineInset: CGFloat
    let preferences: PushReaderPreferences
    let appearance: PushReaderAppearance
    let position: PushMessageReadingPosition
    let onDiagramError: (String?) -> Void

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        // The bundled Mermaid 11.17.0 distribution matches web/package-lock.json and works with cached articles.
        private static let mermaidScript = Result {
            let scripts = ["mermaid.min", "push-reader-diagrams"]
            return try scripts.map { name in
                guard let url = Bundle.main.url(forResource: name, withExtension: "js", subdirectory: "Mermaid") else {
                    throw CocoaError(.fileNoSuchFile, userInfo: [NSFilePathErrorKey: "Mermaid/\(name).js"])
                }
                return try String(contentsOf: url, encoding: .utf8)
            }.joined(separator: "\n") + "\nvoid 0;"
        }

        let position: PushMessageReadingPosition
        var document: String?
        var navigation: WKNavigation?
        var diagramOptions: (appearance: String, labels: [String: String])?
        var onDiagramError: (String?) -> Void = { _ in }

        init(position: PushMessageReadingPosition) { self.position = position }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard self.navigation === navigation else { return }
            position.attach(webView)
            onDiagramError(nil)
            guard let diagramOptions else { return }
            Task { @MainActor [weak self, weak webView] in
                guard let self, let webView, self.navigation === navigation else { return }
                do {
                    _ = try await webView.evaluateJavaScript(Self.mermaidScript.get(), in: nil, contentWorld: .defaultClient)
                    guard self.navigation === navigation else { return }
                    _ = try await webView.callAsyncJavaScript(
                        "await globalThis.renderPushReaderDiagrams(appearance, labels);",
                        arguments: ["appearance": diagramOptions.appearance, "labels": diagramOptions.labels],
                        in: nil, contentWorld: .defaultClient
                    )
                } catch {
                    guard self.navigation === navigation else { return }
                    onDiagramError(String(reflecting: error))
                }
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                _ = await UIApplication.shared.open(url)
            }
            return url.absoluteString == "about:blank" || url.absoluteString.hasPrefix("about:blank#") ? .allow : .cancel
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(position: position) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        let palette = appearance.palette
        let document = """
        <!doctype html><html><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https: http: data:">
        <style>
        :root { color-scheme: \(appearance.colorScheme == .dark ? "dark" : "light"); \(palette.css)
          --page-gutter: clamp(20px, 5vw, 46px); --mono: "SFMono-Regular", Menlo, monospace; }
        body { margin: 0; padding-inline-end: \(outlineInset)px; background: var(--surface); color: var(--prose);
          font-family: \(preferences.font.css); font-size: \(readingSize)px;
          line-height: \(preferences.spacing.css); overflow-wrap: anywhere; }
        main { box-sizing: border-box; margin: 0 auto; padding: clamp(27px, 5vw, 50px) var(--page-gutter) 64px;
          max-width: calc(\(preferences.width.rawValue)px + 2 * var(--page-gutter)); }
        header { color: var(--ink); font-family: -apple-system, "PingFang SC", sans-serif; margin-block-end: 1.45em; }
        header h1 { font-size: \(titleSize)px; line-height: 1.4; letter-spacing: -.02em; margin: 0 0 .3em; }
        time { font-size: .78em; color: var(--muted); }
        article > * { margin-block: 0; }
        article > * + * { margin-block-start: .9em; }
        article :is(ul, ol) { padding-inline-start: 1.5em; }
        article li + li { margin-block-start: .25em; }
        article :is(h1, h2, h3, h4, h5, h6) { color: var(--ink); line-height: 1.45; scroll-margin-block-start: 16px; }
        article > * + :is(h1, h2, h3, h4, h5, h6) { margin-block-start: 1.5em; }
        article > :is(h1, h2, h3, h4, h5, h6) + * { margin-block-start: .5em; }
        article h1 { font-size: 1.65em; } article h2 { font-size: 1.4em; }
        article h3 { font-size: 1.18em; } article :is(h4, h5, h6) { font-size: 1.04em; }
        pre, table { display: block; overflow-x: auto; }
        pre, table { border: 1px solid var(--divider); border-radius: 8px; }
        pre, code { font-family: var(--mono); }
        pre { padding: .55em .7em; background: var(--canvas); font-size: .88em; line-height: 1.6; }
        :not(pre) > code { padding-inline: .25em; border-radius: 4px; background: var(--canvas); color: var(--accent); font-size: .88em; }
        table { border-collapse: collapse; }
        td, th { min-width: 5.5em; padding: .35em .65em; border: 1px solid var(--divider); }
        th { background: var(--canvas); }
        a { color: var(--accent); text-underline-offset: .2em; }
        img { max-width: 100%; height: auto; border-radius: 8px; }
        hr { border: 0; border-block-start: 1px solid var(--divider); }
        blockquote { margin-inline: 0; border-inline-start: .15em solid var(--accent);
          padding: .65em .9em; border-radius: 0 8px 8px 0; background: var(--tint); }
        blockquote > :first-child { margin-block-start: 0; }
        blockquote > :last-child { margin-block-end: 0; }
        [hidden] { display: none !important; }
        .mermaid-figure { margin-inline: 0; border: 1px solid var(--divider); border-radius: 9px; overflow: hidden; }
        .mermaid-figure figcaption { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
          padding: 0 8px 0 12px; color: var(--muted); background: var(--canvas); border-block-end: 1px solid var(--divider);
          font: 600 13px/1.4 -apple-system, sans-serif; }
        .mermaid-controls { display: flex; flex-wrap: wrap; }
        .mermaid-controls button { min-width: 44px; min-height: 44px; padding: 0; border: 0; border-radius: 7px;
          color: var(--accent); background: transparent; font: 600 14px/1 -apple-system, sans-serif; }
        .mermaid-controls button[aria-pressed='true'] { background: var(--tint); }
        .mermaid-canvas { min-height: 80px; padding: 16px; overflow-x: auto; overscroll-behavior-inline: contain; }
        .mermaid-canvas svg { display: block; margin-inline: auto; }
        .mermaid-figure > pre, .mermaid-error { margin: 0; border: 0; border-radius: 0; white-space: pre-wrap; }
        </style></head><body><main><header><h1>\(escaped(title))</h1><time>\(escaped(date))</time></header>
        <article>\(html)</article></main></body></html>
        """
        let coordinator = context.coordinator
        coordinator.onDiagramError = onDiagramError
        guard coordinator.document != document else { return }
        coordinator.document = document
        if html.range(of: "<code class=\"language-mermaid\"", options: .caseInsensitive) != nil {
            coordinator.diagramOptions = (appearance.rawValue, [
                "diagram": "Mermaid 图表".localized(in: locale), "loading": "正在渲染图表…".localized(in: locale),
                "failed": "Mermaid 图表渲染失败".localized(in: locale), "zoomOut": "缩小图表".localized(in: locale),
                "zoomIn": "放大图表".localized(in: locale), "fit": "图表适应宽度".localized(in: locale),
                "viewSource": "查看图表源码".localized(in: locale), "showDiagram": "显示图表".localized(in: locale)
            ])
        } else {
            coordinator.diagramOptions = nil
        }
        position.beginNavigation()
        coordinator.navigation = view.loadHTMLString(document, baseURL: nil)
    }

    private func escaped(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }
}
