import SwiftUI
import WebKit

private struct PushArticleRoute: Hashable {
    let id: String
}

struct PushMessagesView: View {
    @ObservedObject var archive: PushArchive
    @Environment(\.locale) private var locale
    @Environment(\.mainTabBarInset) private var mainTabBarInset
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var presentedError: PresentedError?

    var body: some View {
        Group {
            if let snapshot = archive.snapshot {
                messageList(snapshot)
            } else if let failure = archive.syncError {
                AgentSettingsLoadFailure(detail: failure.detail) { archive.refresh() }
            } else if archive.account != nil {
                AgentSettingsLoadingView(title: "正在加载推送消息…")
            } else {
                messageList(PushArchiveSnapshot())
            }
        }
        .background(QuartetTheme.canvas)
        .navigationDestination(for: PushArticleRoute.self) { route in
            PushMessageDetailView(archive: archive, id: route.id)
                .quartetNavigationTitle("推送正文")
                .quartetPlainNavigationBackButton()
        }
        .toolbar {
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
        let messages = snapshot.messages.values.sorted { ($0.createdAt, $0.id) > ($1.createdAt, $1.id) }

        return ScrollView {
            VStack(alignment: .leading, spacing: 6) {
                syncStatus(snapshot)
                    .padding(.horizontal, 4)
                if messages.isEmpty {
                    if !archive.isSyncing {
                        Text("暂无推送消息")
                            .font(.quartet(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 16)
                    }
                } else {
                    LazyVStack(spacing: 0) {
                        ForEach(messages) { message in
                            NavigationLink(value: PushArticleRoute(id: message.id)) {
                                messageRow(message, snapshot: snapshot)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("push-message-\(message.id)")
                            if message.id != messages.last?.id {
                                Divider().overlay(QuartetTheme.divider)
                            }
                        }
                    }
                    .quartetRecordListStyle()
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
        let metadataLayout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(spacing: 8))
        return HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text(message.title)
                    .font(.quartet(.control, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                metadataLayout {
                    Text(message.date.formatted(.dateTime.month().day().hour().minute().locale(locale)))
                        .font(.quartet(.compact).monospacedDigit())
                        .foregroundStyle(QuartetTheme.secondaryText)
                    if !snapshot.isRead(message) {
                        QuartetRecordStatus(title: "未读".localizedForApp, tint: QuartetTheme.accentDeep)
                    }
                }
                if snapshot.bodies[message.id] == nil {
                    Text("正文尚未下载")
                        .font(.quartet(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "chevron.right")
                .font(.quartet(.compact, weight: .semibold))
                .foregroundStyle(QuartetTheme.secondaryText)
                .accessibilityHidden(true)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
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
    let id: String
    @State private var result: (request: Request, value: Result<PushMessage, Error>)?
    @State private var revision = 0
    @State private var isMarkingRead = false
    @State private var presentedError: PresentedError?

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
                VStack(spacing: 0) {
                    readStatus(for: message, account: account)
                    PushMessageArticle(message: message)
                }
            } else if let result, result.request == request, case .failure(let error) = result.value {
                AgentSettingsLoadFailure(detail: (error as? APIError)?.detail ?? String(reflecting: error)) { revision += 1 }
            } else if request.account == nil {
                Text("正文尚未下载")
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            } else {
                AgentSettingsLoadingView(title: "正在加载推送消息…")
            }
        }
        .background(QuartetTheme.canvas)
        .sheet(item: $presentedError) { ErrorDetailView(error: $0) }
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

    private func readStatus(for message: PushMessage, account: PushArchiveAccount) -> some View {
        let summary = archive.snapshot?.messages[id] ?? message.summary
        return HStack {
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
                            presentedError = PresentedError(title: "无法标记已读", detail: String(reflecting: error))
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
            Spacer()
        }
        .frame(minHeight: 44)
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
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { dismiss() }
                            .accessibilityIdentifier("push-archive-close")
                    }
                }
        }
    }
}

private struct PushMessageArticle: View {
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .body) private var readingSize = QuartetFontSize.regular.pointSize
    @ScaledMetric(relativeTo: .title3) private var titleSize = QuartetFontSize.headline.pointSize
    let message: PushMessage

    var body: some View {
        PushMessageWebContent(
            title: message.title,
            date: message.date.formatted(.dateTime.year().month().day().hour().minute().locale(locale)),
            html: message.content,
            outline: message.outline ?? [],
            outlineLabel: "目录".localized(in: locale),
            readingSize: readingSize,
            titleSize: titleSize
        )
        .background(QuartetTheme.canvas)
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

    final class Coordinator: NSObject, WKNavigationDelegate {
        var document: String?

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                _ = await UIApplication.shared.open(url)
            }
            return url.absoluteString == "about:blank" || url.absoluteString.hasPrefix("about:blank#") ? .allow : .cancel
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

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
        :root { color-scheme: light dark; --divider: color-mix(in srgb, CanvasText 18%, transparent); }
        body { margin: 8px auto 24px; padding: 0 16px; max-width: 740px; color: CanvasText;
          font-family: -apple-system, "PingFang SC", sans-serif; font-size: \(readingSize)px;
          line-height: 1.65; overflow-wrap: anywhere; }
        header { border-bottom: 1px solid var(--divider); padding-block-end: .55em; }
        header h1 { font-size: \(titleSize)px; margin: 0; }
        time { font-size: .8em; color: GrayText; }
        details { margin: .7em 0; border: 1px solid var(--divider); border-radius: 8px; padding-inline: .65em; }
        details ul { list-style: none; padding: 0; margin: 0; }
        details li { margin-inline-start: calc(var(--depth) * .8em); }
        details summary, details a { box-sizing: border-box; min-height: 44px; padding: 10px 0; }
        details a { display: block; }
        article { margin-block-start: .7em; }
        article > * { margin-block: .55em; }
        article :is(ul, ol) { padding-inline-start: 1.5em; }
        h1, h2, h3, h4, h5, h6 { line-height: 1.35; }
        h1 { font-size: 1.2em; } h2 { font-size: 1.1em; } h3, h4, h5, h6 { font-size: 1em; }
        pre, table { display: block; overflow-x: auto; }
        pre, td, th { border: 1px solid var(--divider); padding: .45em; }
        table { border-collapse: collapse; }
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
