import SwiftUI
import WebKit

struct PushMessagesView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.locale) private var locale
    @Environment(\.mainTabBarInset) private var mainTabBarInset
    @State private var messages: [PushMessageSummary] = []
    @State private var nextCursor: String?
    @State private var loadedConnection: UInt64?
    @State private var requestID = UUID()
    @State private var loading = false
    @State private var failure: String?

    var body: some View {
        Group {
            if let failure {
                AgentSettingsLoadFailure(detail: failure) { Task { await load() } }
            } else if loadedConnection != model.connectionRevision {
                AgentSettingsLoadingView(title: "正在加载推送消息…")
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        if messages.isEmpty {
                            Text("暂无推送消息")
                                .font(.quartet(.regular))
                                .foregroundStyle(QuartetTheme.secondaryText)
                        }
                        ForEach(messages) { message in
                            NavigationLink {
                                PushMessageDetailView(id: message.id)
                                    .quartetNavigationTitle("推送正文")
                                    .quartetPlainNavigationBackButton()
                            } label: {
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
                            Button("加载更多") { Task { await load(cursor: nextCursor) } }
                                .font(.quartet(.control, weight: .semibold))
                                .frame(minHeight: 44)
                                .disabled(loading)
                                .accessibilityIdentifier("push-messages-load-more")
                        }
                    }
                    .padding(20)
                }
                .mainTabBarBottomInset(mainTabBarInset)
                .refreshable { await load() }
            }
        }
        .background(QuartetTheme.canvas)
        .task(id: model.connectionRevision) { await load() }
    }

    private func load(cursor: String? = nil) async {
        let id = UUID()
        let connection = model.connectionRevision
        requestID = id
        loading = true
        failure = nil
        defer { if requestID == id { loading = false } }
        do {
            let page = try await model.pushMessages(cursor: cursor)
            guard requestID == id, connection == model.connectionRevision, !Task.isCancelled else { return }
            messages = (cursor == nil ? [] : messages) + page.messages
            nextCursor = page.nextCursor
            loadedConnection = connection
        } catch is CancellationError {
            return
        } catch {
            guard requestID == id, connection == model.connectionRevision, !Task.isCancelled else { return }
            failure = (error as? APIError)?.detail ?? String(reflecting: error)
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
        let revision: Int
    }

    var body: some View {
        let request = Request(connection: model.connectionRevision, revision: revision)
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

struct PushMessageSheet: View {
    @Environment(\.dismiss) private var dismiss
    let message: PushMessage

    var body: some View {
        NavigationStack {
            PushMessageArticle(message: message)
                .quartetNavigationTitle("推送正文")
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("关闭") { dismiss() }
                            .accessibilityIdentifier("push-message-close")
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
    let readingSize: CGFloat

    final class Coordinator: NSObject, WKNavigationDelegate {
        var document: String?

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if action.navigationType == .linkActivated, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                _ = await UIApplication.shared.open(url)
            }
            return url.absoluteString == "about:blank" ? .allow : .cancel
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
        h1, h2, h3, h4, h5, h6 { line-height: 1.35; }
        h1 { font-size: 1.25em; } h2 { font-size: 1.14em; } h3, h4, h5, h6 { font-size: 1em; }
        pre, table { display: block; overflow-x: auto; }
        pre, td, th { border: 1px solid GrayText; padding: .45em; }
        table { border-collapse: collapse; }
        img { max-width: 100%; height: auto; }
        blockquote { margin-inline: 0; border-inline-start: .2em solid GrayText; padding-inline-start: .8em; }
        </style></head><body><header><h1>\(escaped(title))</h1><time>\(escaped(date))</time></header>
        <article>\(html)</article></body></html>
        """
        guard context.coordinator.document != document else { return }
        context.coordinator.document = document
        view.loadHTMLString(document, baseURL: nil)
    }

    private func escaped(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }
}
