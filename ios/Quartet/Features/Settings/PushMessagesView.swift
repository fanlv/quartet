import SwiftUI
import WebKit

private struct PushArticleRoute: Hashable {
    let id: String
}

struct PushMessagesView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.locale) private var locale
    @Environment(\.mainTabBarInset) private var mainTabBarInset
    @State private var messages: [PushMessageSummary] = []
    @State private var nextCursor: String?
    @State private var search = ""
    @State private var loadedScope: Scope?
    @State private var requestID = UUID()
    @State private var loading = false
    @State private var failure: (scope: Scope, detail: String)?

    private struct Scope: Equatable {
        let connection: UInt64
        let archive: UInt64
        let query: String
    }

    private var scope: Scope {
        Scope(
            connection: model.connectionRevision,
            archive: model.pushArchiveRevision,
            query: search.trimmingCharacters(in: .whitespacesAndNewlines)
        )
    }

    var body: some View {
        Group {
            if let failure, failure.scope == scope {
                AgentSettingsLoadFailure(detail: failure.detail) { Task { await load(for: scope) } }
            } else if loadedScope != scope {
                AgentSettingsLoadingView(title: "正在加载推送消息…")
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        if messages.isEmpty {
                            Text(LocalizedStringKey(scope.query.isEmpty ? "暂无推送消息" : "没有符合条件的推送消息。"))
                                .font(.quartet(.regular))
                                .foregroundStyle(QuartetTheme.secondaryText)
                        }
                        ForEach(messages) { message in
                            NavigationLink(value: PushArticleRoute(id: message.id)) {
                                HStack {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(message.title)
                                            .font(.quartet(.regular, weight: .semibold))
                                            .foregroundStyle(QuartetTheme.primaryText)
                                            .lineLimit(2)
                                        Text(message.date.formatted(.dateTime.month().day().hour().minute().locale(locale)))
                                            .font(.quartet(.detail))
                                            .foregroundStyle(QuartetTheme.secondaryText)
                                    }
                                    Spacer(minLength: 8)
                                    Image(systemName: "chevron.right")
                                        .foregroundStyle(QuartetTheme.secondaryText)
                                        .accessibilityHidden(true)
                                }
                                .padding(12)
                                .frame(minHeight: 44)
                                .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("push-message-\(message.id)")
                        }
                        if let nextCursor {
                            Button("加载更多") { Task { await load(for: scope, cursor: nextCursor) } }
                                .font(.quartet(.control, weight: .semibold))
                                .frame(minHeight: 44)
                                .disabled(loading)
                                .accessibilityIdentifier("push-messages-load-more")
                        }
                    }
                    .padding(20)
                }
                .mainTabBarBottomInset(mainTabBarInset)
                .refreshable { await load(for: scope) }
            }
        }
        .background(QuartetTheme.canvas)
        .navigationDestination(for: PushArticleRoute.self) { route in
            PushMessageDetailView(id: route.id)
                .quartetNavigationTitle("推送正文")
                .quartetPlainNavigationBackButton()
        }
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "搜索标题或日期")
        .accessibilityIdentifier("push-message-library")
        .task(id: scope) { [scope = scope] in
            if !scope.query.isEmpty { try? await Task.sleep(for: .milliseconds(180)) }
            guard !Task.isCancelled else { return }
            await load(for: scope)
        }
    }

    private func load(for requestedScope: Scope, cursor: String? = nil) async {
        let id = UUID()
        requestID = id
        loading = true
        failure = nil
        defer { if requestID == id { loading = false } }
        do {
            let page = try await model.pushMessages(search: requestedScope.query, cursor: cursor)
            guard requestID == id, scope == requestedScope, !Task.isCancelled else { return }
            messages = (cursor == nil ? [] : messages) + page.messages
            nextCursor = page.nextCursor
            loadedScope = requestedScope
        } catch is CancellationError {
            return
        } catch {
            guard requestID == id, scope == requestedScope, !Task.isCancelled else { return }
            failure = (requestedScope, (error as? APIError)?.detail ?? String(reflecting: error))
        }
    }
}

private struct PushMessageDetailView: View {
    @EnvironmentObject private var model: AppModel
    let id: String
    @State private var result: (request: Request, value: Result<PushMessage, Error>)?
    @State private var revision = 0

    private struct Request: Equatable {
        let connection: UInt64
        let archive: UInt64
        let revision: Int
    }

    var body: some View {
        let request = Request(connection: model.connectionRevision, archive: model.pushArchiveRevision, revision: revision)
        Group {
            if let result, result.request == request {
                switch result.value {
                case .success(let message):
                    PushMessageArticle(message: message)
                case .failure(let error):
                    AgentSettingsLoadFailure(detail: (error as? APIError)?.detail ?? String(reflecting: error)) { revision += 1 }
                }
            } else {
                AgentSettingsLoadingView(title: "正在加载推送消息…")
            }
        }
        .task(id: request) {
            do {
                let value = try await model.pushMessage(id: id)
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
}

struct PushArchiveSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var path: [PushArticleRoute]

    init(messageID: String?) {
        _path = State(initialValue: messageID.map { [PushArticleRoute(id: $0)] } ?? [])
    }

    var body: some View {
        NavigationStack(path: $path) {
            PushMessagesView()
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
    @ScaledMetric(relativeTo: .body) private var readingSize = 16.5
    let message: PushMessage

    var body: some View {
        PushMessageWebContent(
            title: message.title,
            date: message.date.formatted(.dateTime.year().month().day().hour().minute().locale(locale)),
            html: message.content,
            outline: message.outline ?? [],
            outlineLabel: "目录".localized(in: locale),
            readingSize: readingSize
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
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https: http:">
        <style>
        :root { color-scheme: light dark; }
        body { margin: 20px auto; padding: 0 20px; max-width: 740px; color: CanvasText;
          font-family: -apple-system, "PingFang SC", sans-serif; font-size: \(readingSize)px;
          line-height: 1.65; overflow-wrap: anywhere; }
        header { border-bottom: 1px solid GrayText; padding-bottom: .75em; }
        header h1 { font-size: 1.25em; margin: 0; }
        time { font-size: .8em; color: GrayText; }
        details { margin: 1em 0; border: 1px solid GrayText; border-radius: .45em; padding: .45em .75em; }
        details ul { list-style: none; padding: 0; margin: 0; }
        details li { margin-inline-start: calc(var(--depth) * .8em); }
        details a { display: block; padding: .4em 0; }
        h1, h2, h3, h4, h5, h6 { line-height: 1.35; }
        h1 { font-size: 1.25em; } h2 { font-size: 1.14em; } h3, h4, h5, h6 { font-size: 1em; }
        pre, table { display: block; overflow-x: auto; }
        pre, td, th { border: 1px solid GrayText; padding: .45em; }
        table { border-collapse: collapse; }
        img { max-width: 100%; height: auto; }
        blockquote { margin-inline: 0; border-inline-start: .2em solid GrayText; padding-inline-start: .8em; }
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
