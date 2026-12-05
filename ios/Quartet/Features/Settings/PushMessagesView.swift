import SwiftUI
import WebKit

private struct PushArticleRoute: Hashable {
    let id: String
}

struct PushMessagesView: View {
    @ObservedObject var archive: PushArchive
    @Environment(\.locale) private var locale
    @Environment(\.calendar) private var calendar
    @Environment(\.mainTabBarInset) private var mainTabBarInset
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var showsOnlyUnread = false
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
        .background(QuartetTheme.canvas)
        .navigationDestination(item: $selectedMessageID) { id in
            PushMessageDetailView(archive: archive, id: id)
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { showsOnlyUnread.toggle() } label: {
                    Image(systemName: showsOnlyUnread
                          ? "line.3.horizontal.decrease.circle.fill"
                          : "line.3.horizontal.decrease.circle")
                        .font(.quartet(.control, weight: .semibold))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(QuartetTheme.accent)
                .accessibilityLabel("只看未读")
                .accessibilityValue(LocalizedStringKey(showsOnlyUnread ? "筛选已开启" : "筛选未开启"))
                .accessibilityAddTraits(showsOnlyUnread ? .isSelected : [])
                .accessibilityIdentifier("push-messages-unread-filter")
            }
            .sharedBackgroundVisibility(.hidden)
            ToolbarItem(placement: .topBarTrailing) {
                Button { archive.refresh() } label: {
                    Image(systemName: "arrow.down.circle")
                        .font(.quartet(.control, weight: .semibold))
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(QuartetTheme.accent)
                .disabled(!archive.canSync || archive.isSyncing)
                .accessibilityLabel("下载推送消息")
                .accessibilityIdentifier("push-messages-download")
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .accessibilityIdentifier("push-message-library")
        .task { archive.refresh() }
        .sheet(item: $presentedError) { ErrorDetailView(error: $0) }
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
                                .font(.quartet(.headline))
                                .foregroundStyle(QuartetTheme.accentDeep)
                                .frame(width: 40, height: 40)
                                .background(QuartetTheme.accent.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
                                .accessibilityHidden(true)
                            Text(LocalizedStringKey(showsOnlyUnread ? "暂无未读推送消息" : "暂无推送消息"))
                                .font(.quartet(.detail))
                                .foregroundStyle(QuartetTheme.secondaryText)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 28)
                        .quartetRecordListStyle()
                    }
                } else {
                    ForEach(days, id: \.key) { day, messages in
                        LazyVStack(alignment: .leading, spacing: 0) {
                            Text(day.formatted(.dateTime.year().month().day().locale(locale)))
                                .font(.quartet(.compact, weight: .semibold).monospacedDigit())
                                .foregroundStyle(QuartetTheme.secondaryText)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(QuartetTheme.elevated.opacity(0.48))
                                .accessibilityAddTraits(.isHeader)
                            Divider().overlay(QuartetTheme.divider)

                            ForEach(messages) { message in
                                Button {
                                    selectedMessageID = message.id
                                } label: {
                                    messageRow(message, snapshot: snapshot)
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("push-message-\(message.id)")
                                if message.id != messages.last?.id {
                                    Divider().overlay(QuartetTheme.divider)
                                        .padding(.leading, 12)
                                }
                            }
                        }
                        .quartetRecordListStyle()
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 12)
        }
        .mainTabBarBottomInset(mainTabBarInset)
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
                    .font(.quartet(.control, weight: unread ? .semibold : .medium))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                Text(message.date.formatted(.dateTime.hour().minute().locale(locale)))
                    .font(.quartet(.compact).monospacedDigit())
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .accessibilityLabel(Text(message.date.formatted(.dateTime.month().day().hour().minute().locale(locale))))
                if snapshot.bodies[message.id] == nil {
                    Text("正文尚未下载")
                        .font(.quartet(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 8) {
                if unread {
                    QuartetRecordStatus(title: "未读".localizedForApp, tint: QuartetTheme.accentDeep)
                }
                Image(systemName: "chevron.right")
                    .font(.quartet(.compact, weight: .semibold))
                    .foregroundStyle(QuartetTheme.secondaryText)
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
                .foregroundStyle(QuartetTheme.failed)
                .accessibilityIdentifier("push-archive-sync-error")
            }
        }
        .font(.quartet(.detail))
        .foregroundStyle(QuartetTheme.secondaryText)
        .accessibilityIdentifier("push-archive-sync-status")
    }
}

private struct PushMessageDetailView: View {
    @ObservedObject var archive: PushArchive
    @Environment(\.mainTabBarInset) private var mainTabBarInset
    let id: String
    @State private var result: (request: Request, value: Result<PushMessage, Error>)?
    @State private var revision = 0
    @State private var isMarkingRead = false
    @State private var presentedError: PresentedError?
    @State private var fullScreenError: PresentedError?
    @State private var readingPosition = PushMessageReadingPosition()
    @State private var fullScreenPosition: PushMessageReadingPosition?

    private struct Request: Equatable {
        let account: PushArchiveAccount?
        let createdAt: Int64?
        let body: PushArchiveSnapshot.Body?
        let canSync: Bool
        let revision: Int
    }

    var body: some View {
        let request = Request(account: archive.account, createdAt: archive.snapshot?.messages[id]?.createdAt,
                              body: archive.snapshot?.bodies[id], canSync: archive.canSync, revision: revision)
        Group {
            if let account = request.account, let result, result.request.account == account,
               case .success(let message) = result.value, message.createdAt == request.createdAt {
                reader(message, account: account, position: readingPosition)
                    .mainTabBarBottomInset(mainTabBarInset)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button {
                                fullScreenPosition = PushMessageReadingPosition(offset: readingPosition.currentOffset)
                            } label: {
                                Image(systemName: "arrow.up.left.and.arrow.down.right")
                                    .font(.quartet(.control, weight: .semibold))
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(QuartetTheme.accent)
                            .accessibilityLabel("全屏阅读")
                            .accessibilityIdentifier("push-message-full-screen")
                        }
                        .sharedBackgroundVisibility(.hidden)
                    }
                    .fullScreenCover(item: $fullScreenPosition) { position in
                        NavigationStack {
                            reader(message, account: account, position: position)
                                .quartetNavigationTitle("推送正文")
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
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            } else {
                AIProviderSettingsLoadingView(title: "正在加载推送消息…")
            }
        }
        .background(QuartetTheme.canvas)
        .quartetNavigationTitle("推送正文")
        .quartetPlainNavigationBackButton()
        .sheet(item: $presentedError) { ErrorDetailView(error: $0) }
        .onChange(of: request) { previous, current in
            if previous.account != current.account || previous.createdAt != current.createdAt {
                fullScreenPosition = nil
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
    }

    private func reader(_ message: PushMessage, account: PushArchiveAccount, position: PushMessageReadingPosition) -> some View {
        VStack(spacing: 0) {
            PushMessageArticle(message: message, position: position)
            Divider().overlay(QuartetTheme.divider)
            readStatus(for: message, account: account)
        }
        .background(QuartetTheme.surface)
    }

    private func readStatus(for message: PushMessage, account: PushArchiveAccount) -> some View {
        let summary = archive.snapshot?.messages[id] ?? message.summary
        return Group {
            if archive.snapshot?.isRead(summary) == true {
                let pending = archive.snapshot?.pendingReads[id]?.createdAt == summary.createdAt
                Label(LocalizedStringKey(pending ? "已读状态等待同步" : "已读"), systemImage: "checkmark.circle.fill")
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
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
                        .font(.quartet(.detail, weight: .semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(QuartetTheme.accent.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(QuartetTheme.accentDeep)
                .disabled(isMarkingRead)
                .accessibilityIdentifier("push-message-mark-read")
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .trailing)
        .padding(.horizontal, 16)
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
            PushMessagesView(archive: archive)
                .quartetNavigationTitle("推送消息")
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
private final class PushMessageReadingPosition: Identifiable {
    private weak var scrollView: UIScrollView?
    private var pendingOffset: CGFloat?
    private var contentSizeObservation: NSKeyValueObservation?

    init(offset: CGFloat = 0) { pendingOffset = offset > 0 ? offset : nil }

    var currentOffset: CGFloat {
        if let pendingOffset { return pendingOffset }
        guard let scrollView else { return 0 }
        return max(0, scrollView.contentOffset.y + scrollView.adjustedContentInset.top)
    }

    func attach(_ scrollView: UIScrollView) {
        guard self.scrollView !== scrollView else { return }
        self.scrollView = scrollView
        applyPendingOffset()
        if pendingOffset != nil {
            // WebKit can finish navigation before its scroll view receives the document size.
            contentSizeObservation = scrollView.observe(\.contentSize, options: [.initial, .new]) { [weak self] _, _ in
                Task { @MainActor in self?.applyPendingOffset() }
            }
        }
    }

    func restore(_ offset: CGFloat) {
        pendingOffset = offset
        applyPendingOffset()
    }

    private func applyPendingOffset() {
        guard let pendingOffset, let scrollView, scrollView.bounds.height > 0 else { return }
        let inset = scrollView.adjustedContentInset
        let bottom = max(-inset.top, scrollView.contentSize.height - scrollView.bounds.height + inset.bottom)
        guard pendingOffset == 0 || bottom > -inset.top else { return }
        let point = CGPoint(x: scrollView.contentOffset.x, y: min(pendingOffset - inset.top, bottom))
        scrollView.setContentOffset(point, animated: false)
        self.pendingOffset = nil
        contentSizeObservation = nil
    }
}

private struct PushMessageArticle: View {
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .body) private var readingSize = QuartetFontSize.regular.pointSize
    @ScaledMetric(relativeTo: .title3) private var titleSize = QuartetFontSize.headline.pointSize
    let message: PushMessage
    let position: PushMessageReadingPosition

    var body: some View {
        PushMessageWebContent(
            title: message.title,
            date: message.date.formatted(.dateTime.year().month().day().hour().minute().locale(locale)),
            html: message.content,
            outline: message.outline ?? [],
            outlineLabel: "目录".localized(in: locale),
            readingSize: readingSize,
            titleSize: titleSize,
            position: position
        )
        .accessibilityIdentifier("push-message-content")
    }
}

private struct PushMessageWebContent: UIViewRepresentable {
    let title: String
    let date: String
    let html: String
    let outline: [PushMessageHeading]
    let outlineLabel: String
    let readingSize: CGFloat
    let titleSize: CGFloat
    let position: PushMessageReadingPosition

    final class Coordinator: NSObject, WKNavigationDelegate {
        let position: PushMessageReadingPosition
        var document: String?

        init(position: PushMessageReadingPosition) { self.position = position }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            position.attach(webView.scrollView)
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
        let document = """
        <!doctype html><html><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https: http: data:">
        <style>
        :root { color-scheme: light dark; --divider: color-mix(in srgb, CanvasText 18%, transparent);
          --inset: color-mix(in srgb, CanvasText 4%, transparent); }
        body { margin: 0 auto; padding: 18px 20px 24px; max-width: 740px; color: CanvasText;
          font-family: -apple-system, "PingFang SC", sans-serif; font-size: \(readingSize)px;
          line-height: 1.7; overflow-wrap: anywhere; }
        header { border-bottom: 1px solid var(--divider); padding-block-end: .8em; }
        header h1 { font-size: \(titleSize)px; margin: 0 0 .15em; }
        time { font-size: .8em; color: GrayText; }
        details { margin: .8em 0; border: 1px solid var(--divider); border-radius: 10px;
          padding-inline: .7em; background: var(--inset); }
        details ul { list-style: none; padding: .2em 0; margin: 0; border-block-start: 1px solid var(--divider); }
        details li { margin-inline-start: calc(var(--depth) * .8em); }
        details summary, details a { box-sizing: border-box; min-height: 44px; padding: 10px 0; }
        details a { display: block; }
        article { margin-block-start: 1em; }
        article > * { margin-block: .7em; }
        article :is(ul, ol) { padding-inline-start: 1.5em; }
        h1, h2, h3, h4, h5, h6 { line-height: 1.35; }
        article > * + :is(h1, h2, h3, h4, h5, h6) { margin-block-start: 1.35em; }
        h1 { font-size: 1.2em; } h2 { font-size: 1.1em; } h3, h4, h5, h6 { font-size: 1em; }
        pre, table { display: block; overflow-x: auto; }
        pre, td, th { border: 1px solid var(--divider); padding: .45em; }
        pre { border-radius: 8px; background: var(--inset); }
        :not(pre) > code { padding-inline: .25em; border-radius: 4px; background: var(--inset); }
        table { border-collapse: collapse; }
        th { background: var(--inset); }
        img { max-width: 100%; height: auto; }
        blockquote { margin-inline: 0; border-inline-start: .2em solid var(--divider); padding-inline-start: .8em; }
        </style></head><body><header><h1>\(escaped(title))</h1><time>\(escaped(date))</time></header>
        \(outlineHTML)<article>\(html)</article></body></html>
        """
        guard context.coordinator.document != document else { return }
        context.coordinator.document = document
        view.loadHTMLString(document, baseURL: nil)
    }

    private var outlineHTML: String {
        guard let firstLevel = outline.map(\.level).min() else { return "" }
        let links = outline.map { heading in
            let depth = max(0, min(4, heading.level - firstLevel))
            return "<li style=\"--depth:\(depth)\"><a href=\"#\(escaped(heading.id))\">\(escaped(heading.title))</a></li>"
        }.joined()
        return "<details><summary>\(escaped(outlineLabel))</summary><ul>\(links)</ul></details>"
    }

    private func escaped(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }
}
