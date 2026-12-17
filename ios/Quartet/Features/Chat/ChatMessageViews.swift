import SwiftUI
import UniformTypeIdentifiers
import UIKit

private let chatCollapsibleHeaderMinHeight: CGFloat = 44
private let chatStreamingPreviewCharacterLimit = 2_400
private let chatMessageTimeFontSize: QuartetFontSize = .compact

struct ChatBackToBottomButton: View {
    let hasPending: Bool
    let accessibilityID: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.down")
                    .font(.chat(.detail, weight: .bold))
                Text(hasPending ? "有新内容".localizedForApp : "回到底部".localizedForApp)
                    .font(.chat(.detail, weight: .medium))
            }
            .foregroundStyle(QuartetTheme.onAccent)
            .padding(.horizontal, 13)
            .padding(.vertical, 8)
            .background(QuartetTheme.accent, in: Capsule())
            .shadow(color: Color.black.opacity(0.18), radius: 6, y: 2)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.bottom, 6)
        .accessibilityLabel(hasPending ? "有新内容，回到底部".localizedForApp : "回到底部".localizedForApp)
        .accessibilityHint("恢复自动跟随最新内容".localizedForApp)
        .accessibilityIdentifier(accessibilityID)
    }
}

/// 工具与思考流在执行期间只展示尾部预览。复制仍使用完整原文，完成后手动展开
/// 也会渲染完整内容；这里只给频繁变化的过渡布局设上限。
private func chatStreamingTail(_ text: String) -> String {
    guard let start = text.index(
        text.endIndex,
        offsetBy: -chatStreamingPreviewCharacterLimit,
        limitedBy: text.startIndex
    ), start != text.startIndex else {
        return text
    }
    return "…\n" + String(text[start...])
}

/// 每一行消息。
///
/// 这里刻意**不**持有 `@EnvironmentObject appModel`：`JobsView` 每 5 秒
/// 轮询一次 dashboard，而本视图是它的 `navigationDestination` 子树 —— 一旦订阅 `AppModel`，
/// 每次轮询都会重建全部气泡、把整条会话的 markdown 重新解析一遍。链接拦截所需的
/// `openURL` 由 `JobChatView` 在列表层统一注入。
///
/// 显式 `Equatable` 配合 `ForEach` 里的 `.equatable()`：流式输出只改动最后一条消息，
/// 其余行比较相等后直接跳过 body 求值。
struct ChatBubble: View, Equatable {
    let message: ChatMessage
    let showThinking: Bool
    let showReplyFooter: Bool
    /// 时间线内容区的可用宽度。作为显式入参而不是环境值传入，让它进入 `Equatable` 比较：
    /// 宽度只在旋转、分屏这类容器变化时才动，动了就该重排，稳定时不影响流式输出的短路。
    let contentWidth: CGFloat

    var body: some View {
        Group {
            switch message.kind {
            case .user:
                UserMessageBubble(message: message, contentWidth: contentWidth) { EmptyView() }
            case .assistant:
                AssistantMessageCard(
                    message: message,
                    showThinking: showThinking,
                    showReplyFooter: showReplyFooter
                ) { EmptyView() }
            case .thought:
                ThoughtMessageCard(message: message)
            case .tool:
                ToolCallCard(message: message)
            case .system:
                centeredEvent
            }
        }
    }

    private var centeredEvent: some View {
        HStack(spacing: 8) {
            Image(systemName: message.isFailed ? "exclamationmark.triangle.fill" : "info.circle.fill")
            Text(message.content.isEmpty ? "系统事件".localizedForApp : message.content)
                .textSelection(.enabled)
        }
        .font(.chat(.detail))
        .foregroundStyle(message.isFailed ? QuartetTheme.failed : QuartetTheme.secondaryText)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(QuartetTheme.elevated.opacity(0.8), in: Capsule())
        .frame(maxWidth: .infinity)
    }
}

struct UserMessageBubble<FooterActions: View>: View {
    let message: ChatMessage
    let contentWidth: CGFloat
    @ViewBuilder let footerActions: () -> FooterActions

    private var displayContent: String {
        if message.content == "[image]", !message.imagePaths.isEmpty { return "" }
        if message.content == "[file]", !message.fileAttachments.isEmpty { return "" }
        return message.content
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 2) {
            VStack(alignment: .leading, spacing: 9) {
                ForEach(message.imagePaths, id: \.self) { path in
                    AuthenticatedMessageImage(path: path)
                }
                ForEach(message.fileAttachments, id: \.path) { attachment in
                    AuthenticatedFile(attachment: attachment)
                }
                if !displayContent.isEmpty {
                    MarkdownMessageView(text: displayContent, tone: .user)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: QuartetChatMetrics.userBubbleMaxWidth(contentWidth: contentWidth), alignment: .leading)
            .background(QuartetTheme.accent, in: UnevenRoundedRectangle(
                topLeadingRadius: 17, bottomLeadingRadius: 17, bottomTrailingRadius: 5, topTrailingRadius: 17, style: .continuous
            ))

            WrappingHStack(spacing: 4, rowAlignment: .center) {
                if let timestamp = message.timestamp {
                    Text(chatTimeLabel(timestamp))
                        .font(.chat(.compact))
                        .monospacedDigit()
                }
                WrappingHStack(spacing: 1, rowAlignment: .center) {
                    if !displayContent.isEmpty {
                        CopyIconButton(text: displayContent, appearance: .plain, hitTarget: 44)
                            .accessibilityIdentifier("chat-message-copy")
                    }
                    footerActions()
                }
            }
            .foregroundStyle(QuartetTheme.secondaryText)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .contain)
    }
}

private struct ChatMessageDuration: View {
    @Environment(\.chatServerClock) private var serverClock
    let startedAt: Int64?
    let endedAt: Int64?
    let live: Bool

    var body: some View {
        if let startedAt, startedAt > 0 {
            if let endedAt, endedAt >= startedAt {
                label(endedAt - startedAt)
            } else if live {
                TimelineView(.periodic(from: .now, by: 0.25)) { _ in
                    let now = serverClock?.now() ?? Int64(Date().timeIntervalSince1970 * 1_000)
                    label(max(0, now - startedAt))
                }
            }
        }
    }

    private func label(_ milliseconds: Int64) -> some View {
        Text(ChatViewModel.formatDuration(milliseconds))
            .font(.chat(chatMessageTimeFontSize))
            .monospacedDigit()
            .foregroundStyle(QuartetTheme.secondaryText)
            .fixedSize()
    }
}

extension EnvironmentValues {
    @Entry var chatServerClock: ChatServerClock? = nil
}

struct ChatReplyProvider: View {
    let identity: ChatReplyIdentity
    let aiProviders: [AIProviderSummary]
    var agent: JobAgentIdentity?
    var thoughtLevels: [AIProviderOption] = []
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: 5) {
            if let agent {
                AgentAvatarView(name: agent.name, url: agent.avatarUrl, tint: QuartetTheme.agentTint(agent.id, color: agent.color), size: 22)
            } else {
                AIProviderIdentityIcon(iconUrl: identity.iconUrl)
                    .background {
                        if colorScheme == .dark, identity.iconUrl != nil {
                            RoundedRectangle(cornerRadius: 5)
                                .fill(QuartetTheme.secondaryText.opacity(0.66))
                        }
                    }
            }
            let catalog = identity.aiProviderReference == nil ? [] : aiProviders
            let fields = [
                agent?.name,
                identity.aiProviderName ?? "未指定 AI 提供商".localizedForApp,
                AIProviderConfigurationDisplay.modelName(
                    identity.modelID, aiProviderReference: identity.aiProviderReference, aiProviders: catalog
                ),
                AIProviderConfigurationDisplay.thoughtLevelName(
                    identity.thoughtLevelID, aiProviderReference: identity.aiProviderReference, aiProviders: catalog,
                    preferredOptions: thoughtLevels
                )
            ]
            Text(fields.compactMap { $0 }.joined(separator: " · "))
                .font(.chat(.detail, weight: .semibold))
                .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(QuartetTheme.secondaryText)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct AssistantMessageCard<FooterActions: View>: View {
    let message: ChatMessage
    let showThinking: Bool
    var showReplyFooter = true
    var showsFooterWithoutBody = false
    @ViewBuilder let footerActions: () -> FooterActions

    @Environment(\.locale) private var locale
    @State private var showsTextSelection = false
    @ScaledMetric(relativeTo: .footnote) private var shellLineSpacing: CGFloat = 2.5

    private var hasBody: Bool { !message.content.isEmpty || !message.imagePaths.isEmpty }

    private var bodyStartedAt: Int64? {
        if let thoughtEnd = message.thinkingFinishedAt { return thoughtEnd }
        return message.thinkingContent?.isEmpty == false ? nil : message.timestamp
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if showThinking, let thought = message.thinkingContent, !thought.isEmpty {
                ThoughtPanel(
                    text: thought, isStreaming: false, startedAt: message.thinkingStartedAt ?? message.timestamp,
                    finishedAt: message.thinkingFinishedAt
                )
                .accessibilityIdentifier("chat-thought-\(message.id)")
            }
            if message.isShellOutput {
                if hasBody { shellReply }
            } else if hasBody {
                VStack(alignment: .leading, spacing: 6) {
                    images
                    if !message.content.isEmpty {
                        MarkdownMessageView(
                            text: message.content,
                            tone: .standard,
                            isStreaming: !message.isFinished,
                            previewImageLinks: true
                        )
                    }
                }
            }

            if showReplyFooter, hasBody || message.roundUsage != nil || showsFooterWithoutBody {
                replyFooter
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: $showsTextSelection) {
            AssistantTextSelectionSheet(text: message.content)
                .presentationDetents([.large])
                .quartetSheetStyle()
        }
    }

    private var images: some View {
        ForEach(message.imagePaths, id: \.self) { path in
            AuthenticatedMessageImage(path: path)
        }
    }

    private var replyFooter: some View {
        WrappingHStack(spacing: 4, rowAlignment: .center) {
            if !message.isFinished {
                StreamingDot(color: QuartetTheme.accent)
            }
            ChatMessageDuration(
                startedAt: message.roundUsage?.startedAt ?? message.roundStartedAt ?? (hasBody ? bodyStartedAt : nil),
                endedAt: message.roundUsage?.finishedAt ?? (message.roundStartedAt == nil ? message.finishedAt : message.roundFinishedAt),
                live: !message.isFinished || (message.roundStartedAt != nil && message.roundFinishedAt == nil)
            )
            if let timestamp = message.timestamp {
                Text(chatTimeLabel(timestamp))
                    .font(.chat(chatMessageTimeFontSize))
                    .monospacedDigit()
            }
            if let usage = message.roundUsage {
                let compactCount = AIProviderUsageFormat.compactTokenCount(usage.totalTokens)
                let count = usage.totalTokens.formatted(.number.locale(locale))
                Text(AppLanguage.localizedFormat("Tokens: %@", compactCount))
                    .font(.chat(.compact))
                    .monospacedDigit()
                    .accessibilityLabel(AppLanguage.localizedFormat("本轮 %@ Token", count))
                    .accessibilityValue((usage.estimated ? "本地估算" : "厂商上报").localizedForApp)
                    .accessibilityIdentifier("chat-message-round-tokens")
            }
            WrappingHStack(spacing: 1, rowAlignment: .center) {
                if message.isFinished, !message.content.isEmpty {
                    Button {
                        showsTextSelection = true
                    } label: {
                        ChatFooterIcon(systemName: "text.cursor")
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("选择回复文本")
                    .accessibilityIdentifier("assistant-select-text")

                    CopyIconButton(text: message.content, appearance: .plain, hitTarget: 44)
                        .accessibilityIdentifier("chat-message-copy")
                }
                footerActions()
            }
        }
        .foregroundStyle(QuartetTheme.secondaryText)
    }

    private var shellReply: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 5) {
                Text("💻").accessibilityHidden(true)
                Text("Shell").font(.chat(.detail, weight: .semibold))
            }
            .foregroundStyle(QuartetTheme.secondaryText)
            Divider().overlay(QuartetTheme.divider.opacity(0.7))
            images
            if !message.content.isEmpty {
                Text(message.content)
                    .font(.chat(.detail, design: .monospaced))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .lineSpacing(shellLineSpacing)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(QuartetTheme.divider, lineWidth: 1))
        .shadow(color: Color.black.opacity(0.035), radius: 8, y: 2)
    }
}

struct ChatFooterIcon: View {
    let systemName: String

    var body: some View {
        Image(systemName: systemName)
            .font(.chat(.detail, weight: .semibold))
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
    }
}

private struct AssistantTextSelectionSheet: View {
    @Environment(\.dismiss) private var dismiss
    let text: String

    var body: some View {
        NavigationStack {
            SelectableAssistantTextView(text: text)
                .background(QuartetTheme.canvas)
                .quartetNavigationTitle("选择文本".localizedForApp)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("关闭") { dismiss() }
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
        }
    }
}

/// Assistant Markdown 会拆成标题、段落、列表和代码块分别渲染，SwiftUI 的选区无法跨越
/// 这些 `Text`。专用只读文本视图保留完整原文，让用户能跨块选择任意片段，同时继续使用
/// 系统的复制、查询和翻译菜单。
private struct SelectableAssistantTextView: UIViewRepresentable {
    let text: String

    func makeUIView(context: Context) -> UITextView {
        let textView = UITextView()
        textView.isEditable = false
        textView.isSelectable = true
        textView.isScrollEnabled = true
        textView.alwaysBounceVertical = true
        textView.backgroundColor = .clear
        textView.adjustsFontForContentSizeCategory = true
        textView.font = QuartetTypeface.uiFont(.reading, scale: .chat)
        textView.textColor = UIColor(QuartetTheme.primaryText)
        textView.tintColor = UIColor(QuartetTheme.accent)
        textView.textContainerInset = UIEdgeInsets(top: 18, left: 16, bottom: 24, right: 16)
        textView.textContainer.lineFragmentPadding = 0
        textView.accessibilityIdentifier = "assistant-text-selection"
        return textView
    }

    func updateUIView(_ textView: UITextView, context: Context) {
        guard textView.text != text else { return }
        textView.text = text
    }
}

struct AIProviderIdentityIcon: View {
    @EnvironmentObject private var appModel: AppModel
    let iconUrl: String?
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else if let icon = textIcon {
                Text(icon)
                    .font(.chat(.control))
            } else {
                Image(systemName: "sparkles")
                    .font(.chat(.detail, weight: .semibold))
            }
        }
        .frame(width: 20, height: 20)
        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
        .accessibilityHidden(true)
        .task(id: iconUrl) {
            guard textIcon == nil, let iconUrl, !iconUrl.isEmpty else {
                image = nil
                return
            }
            guard let client = try? appModel.apiClient() else { return }
            // 多轮回复可能复用同一个 AI 提供商头像，交给共享缓存去重：
            // 命中直接同步返回，未命中时多条消息也只合并成一个请求。
            image = try? await ChatImageLoader.shared.image(
                path: iconUrl,
                namespace: appModel.serverAddress,
                maxPixelSize: 20
            ) {
                try await client.fileData(path: iconUrl)
            }
        }
    }

    private var textIcon: String? {
        guard let value = iconUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
        if value.hasPrefix("http://") || value.hasPrefix("https://")
            || value.hasPrefix("data:image/") || value.hasPrefix("/api/v1/icon") {
            return nil
        }
        return value
    }
}

struct ThoughtMessageCard: View {
    let message: ChatMessage

    var body: some View {
        ThoughtPanel(
            text: message.content,
            isStreaming: !message.isFinished,
            startedAt: message.thinkingStartedAt ?? message.timestamp,
            finishedAt: message.thinkingFinishedAt ?? message.finishedAt
        )
        .accessibilityIdentifier("chat-thought-\(message.id)")
    }
}

private struct ThoughtPanel: View {
    let text: String
    let isStreaming: Bool
    let startedAt: Int64?
    let finishedAt: Int64?
    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) { isExpanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "brain.head.profile")
                    Text(isStreaming ? "正在思考…".localizedForApp : "已思考".localizedForApp)
                    ChatMessageDuration(startedAt: startedAt, endedAt: finishedAt, live: isStreaming)
                    if isStreaming { StreamingDot(color: QuartetTheme.accent) }
                    ChatActivityChevron(isExpanded: isExpanded)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: chatCollapsibleHeaderMinHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(isExpanded ? "轻点收起思考内容" : "轻点展开思考内容")

            if isExpanded, !text.isEmpty {
                MarkdownMessageView(
                    text: isStreaming ? chatStreamingTail(text) : text,
                    tone: .thought,
                    isStreaming: isStreaming
                )
                .lineLimit(isStreaming ? 18 : nil)
                .chatActivityIndent()
            }
        }
        .font(.chat(.detail))
        .foregroundStyle(QuartetTheme.secondaryText)
    }
}

private struct ChatActivityChevron: View {
    let isExpanded: Bool

    var body: some View {
        Image(systemName: "chevron.right")
            .rotationEffect(.degrees(isExpanded ? 90 : 0))
            .font(.chat(.compact, weight: .semibold))
            .accessibilityHidden(true)
    }
}

private extension View {
    func chatActivityIndent() -> some View {
        padding(.leading, 12)
            .overlay(alignment: .leading) {
                Rectangle().fill(QuartetTheme.divider).frame(width: 1)
            }
            .padding(.leading, 8)
    }
}

private enum ChatToolKind: Hashable {
    case read, edit, search, webSearch, webFetch, command, other

    static let names: [String: Self] = [
        "read": .read, "readfile": .read, "fileread": .read,
        "edit": .edit, "editfile": .edit, "write": .edit, "writefile": .edit, "applypatch": .edit,
        "grep": .search, "glob": .search, "search": .search, "searchfiles": .search,
        "websearch": .webSearch, "searchweb": .webSearch,
        "webfetch": .webFetch, "readurlcontent": .webFetch, "browsernavigate": .webFetch,
        "bash": .command, "terminal": .command, "execcommand": .command, "runcommand": .command,
        "shell": .command, "runterminalcmd": .command,
    ]

    var icon: String {
        switch self {
        case .read: "eye"
        case .edit: "pencil"
        case .search: "magnifyingglass"
        case .webSearch, .webFetch: "globe"
        case .command: "terminal"
        case .other: "wrench"
        }
    }

    var verb: String {
        switch self {
        case .read: "读取".localizedForApp
        case .edit: "编辑".localizedForApp
        case .search: "搜索".localizedForApp
        case .webSearch: "搜索网页".localizedForApp
        case .webFetch: "访问网页".localizedForApp
        case .command: "执行命令".localizedForApp
        case .other: "工具调用".localizedForApp
        }
    }

    var targetKeys: [String] {
        switch self {
        case .read: ["file_path", "filePath", "path", "filename", "file"]
        case .edit: ["file_path", "filePath", "path", "target_file", "filename", "file"]
        case .search: ["pattern", "query", "regex", "path"]
        case .webSearch: ["query", "search_query", "q"]
        case .webFetch: ["url"]
        case .command: ["cmd", "command", "script"]
        case .other: ["title", "description", "query", "path", "url"]
        }
    }

    func summary(count: Int) -> String {
        let key: String
        switch self {
        case .read: key = "读取文件 %lld 次"
        case .edit: key = "编辑文件 %lld 次"
        case .search: key = "搜索 %lld 次"
        case .webSearch: key = "搜索网页 %lld 次"
        case .webFetch: key = "访问网页 %lld 次"
        case .command: key = "执行命令 %lld 次"
        case .other: key = "调用工具 %lld 次"
        }
        return AppLanguage.localizedFormat(key, Int64(count))
    }
}

private struct ChatToolActivity {
    let message: ChatMessage
    let name: String
    let kind: ChatToolKind

    init(_ message: ChatMessage) {
        self.message = message
        let rawName = message.toolName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        name = rawName == "undefined" || rawName == "null" ? "" : rawName
        let normalized = name.components(separatedBy: "__").last?.lowercased() ?? ""
        kind = ChatToolKind.names[normalized.filter { $0.isASCII && $0.isLetter }] ?? .other
    }

    var status: ChatMessage.ToolStatus {
        message.displayToolStatus
    }

    var target: String {
        guard let text = message.toolArguments, let input = Self.object(text) else { return "" }
        for key in kind.targetKeys {
            guard let value = input[key] as? String else { continue }
            let words = value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            if words.isEmpty { continue }
            if kind == .read || kind == .edit {
                return String((words.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last ?? Substring(words)).prefix(240))
            }
            return String(words.prefix(240))
        }
        return ""
    }

    var exitCode: Int? {
        struct Result: Decodable {
            let exitCode: Int?
            let exit_code: Int?
        }
        let text = message.content
        guard text.utf8.prefix(8_193).count <= 8_192, text.last(where: { !$0.isWhitespace }) == "}",
              let result = try? JSONDecoder().decode(Result.self, from: Data(text.utf8)) else { return nil }
        return result.exitCode ?? result.exit_code
    }

    private static func object(_ text: String) -> [String: Any]? {
        guard text.utf8.prefix(8_193).count <= 8_192, text.last(where: { !$0.isWhitespace }) == "}" else { return nil }
        return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
    }
}

private extension ChatMessage {
    var displayToolStatus: ToolStatus {
        toolStatus ?? (isFinished ? (isFailed ? .error : .success) : .processing)
    }
}

struct ChatReplyProcess {
    enum Phase {
        case thinking, tool, replying, waiting

        var title: String {
            switch self {
            case .thinking: "深度思考中".localizedForApp
            case .tool: "工具调用中".localizedForApp
            case .replying: "回复中".localizedForApp
            case .waiting: "等待模型输出".localizedForApp
            }
        }
    }

    var messageIDs: [String] = []
    var thoughts = 0
    var tools = 0
    var failures = 0
    var incomplete = 0
    var phase: Phase?
    var startedAt: Int64?
    var finishedAt: Int64?

    var title: String {
        phase?.title ?? "执行已结束".localizedForApp
    }
}

enum ChatTimelineRow: Identifiable {
    case message(ChatMessage, showThinking: Bool, showReplyFooter: Bool = true)
    case provider(messageID: String, identity: ChatReplyIdentity?)
    case tools([ChatMessage])
    case process(ChatReplyProcess, expanded: Bool)

    var id: String {
        switch self {
        case .message(let message, _, _): message.id
        case .provider(let messageID, _): "provider:\(messageID)"
        case .tools(let tools): tools[0].id
        case .process(let process, _): "process:\(process.messageIDs[0])"
        }
    }

    var isExecutionActivity: Bool {
        switch self {
        case .process, .tools:
            true
        case .message(let message, let showThinking, _):
            message.kind == .thought || (message.kind == .assistant && showThinking
                && message.thinkingContent?.isEmpty == false && message.content.isEmpty && message.imagePaths.isEmpty)
        case .provider:
            false
        }
    }

    func contains(messageID: String) -> Bool {
        switch self {
        case .message(let message, _, _): message.id == messageID
        case .provider: false
        case .tools(let tools): tools.contains { $0.id == messageID }
        case .process(let process, let expanded): !expanded && process.messageIDs.contains(messageID)
        }
    }

    static func startOfTurn(_ messages: [ChatMessage], at index: Int, lowerBound: Int) -> Int {
        guard messages.indices.contains(index) else { return index }
        var start = index
        let sessionID = messages[start].sourceSessionID
        while start > lowerBound, messages[start].kind != .user {
            let earlier = messages[start - 1]
            if earlier.kind != .system, earlier.sourceSessionID != sessionID { break }
            start -= 1
        }
        return start
    }

    static func project(
        _ messages: [ChatMessage],
        openProcesses: Set<String>,
        hasUnloadedEarlier: Bool,
        isRunning: Bool,
        activeRoundStartedAt: Int64?
    ) -> (rows: [Self], phase: ChatReplyProcess.Phase?, hasLiveProcess: Bool) {
        var rows: [Self] = []
        var turn: [ChatMessage] = []
        var turnSessionID: String?
        var mayStartMidTurn = hasUnloadedEarlier
        for message in messages {
            let changesSession = message.kind != .system && turnSessionID != message.sourceSessionID
            if message.kind == .user || changesSession {
                _ = appendTurn(turn, to: &rows, openProcesses: openProcesses, mayStartMidTurn: mayStartMidTurn)
                if !message.isRoundHeadPinned, message.kind == .user || !turn.isEmpty { mayStartMidTurn = false }
                turn = []
            }
            if message.kind == .user {
                rows.append(.message(message, showThinking: false))
            } else {
                turn.append(message)
            }
            if message.kind != .system {
                turnSessionID = message.sourceSessionID
            }
        }
        let process = appendTurn(
            turn, to: &rows, openProcesses: openProcesses,
            mayStartMidTurn: mayStartMidTurn, isRunning: isRunning, activeRoundStartedAt: activeRoundStartedAt
        )
        return (rows, process.phase, process.phase != nil && !process.messageIDs.isEmpty)
    }

    private static func appendTurn(
        _ turn: [ChatMessage],
        to rows: inout [Self],
        openProcesses: Set<String>,
        mayStartMidTurn: Bool,
        isRunning: Bool = false,
        activeRoundStartedAt: Int64? = nil
    ) -> ChatReplyProcess {
        var process = ChatReplyProcess()
        var firstReply: ChatMessage?
        var lastReplyID: String?
        var summary: ChatMessage?
        var replyIdentity: ChatReplyIdentity?
        var firstReplyHasStart = false
        var lastActivityHasEnd = false
        var startedAt = Int64.max
        var finishedAt: Int64 = 0
        for message in turn {
            if message.roundUsage != nil, message.content.isEmpty, message.imagePaths.isEmpty {
                summary = message
                continue
            }
            let activityStart: Int64?
            let activityEnd: Int64?
            switch message.kind {
            case .tool:
                process.messageIDs.append(message.id)
                process.tools += 1
                switch message.displayToolStatus {
                case .processing: process.phase = .tool
                case .error: process.failures += 1
                case .placeholder: process.incomplete += 1
                case .success: break
                }
                activityStart = message.toolStartedAt
                activityEnd = message.finishedAt
            case .thought:
                process.messageIDs.append(message.id)
                process.thoughts += 1
                if !message.isFinished { process.phase = .thinking }
                activityStart = message.thinkingStartedAt ?? message.timestamp
                activityEnd = message.finishedAt ?? message.thinkingFinishedAt
            case .assistant:
                guard !message.isShellOutput else { continue }
                let hasBody = message.content.contains { !$0.isWhitespace } || !message.imagePaths.isEmpty
                if hasBody { lastReplyID = message.id }
                let hasThought = message.thinkingContent?.isEmpty == false
                if hasThought {
                    process.messageIDs.append(message.id)
                    process.thoughts += 1
                }
                if !message.isFinished { process.phase = .replying }
                guard hasBody || hasThought || !message.isFinished else { continue }
                activityStart = message.timestamp ?? message.thinkingStartedAt
                activityEnd = message.finishedAt ?? (hasBody ? nil : message.thinkingFinishedAt)
            case .user, .system:
                continue
            }

            if firstReply == nil {
                firstReply = message
                firstReplyHasStart = (activityStart ?? 0) > 0
            }
            replyIdentity = replyIdentity ?? message.replyIdentity
            if let activityStart, activityStart > 0 {
                startedAt = min(startedAt, activityStart)
            }
            lastActivityHasEnd = (activityEnd ?? 0) > 0
            if let activityEnd {
                finishedAt = max(finishedAt, activityEnd)
            }
        }

        let belongsToActiveRound = startedAt != .max && activeRoundStartedAt.map { startedAt >= $0 } == true
        let live = isRunning && (process.phase != nil || belongsToActiveRound)
        process.phase = live ? process.phase ?? .waiting : nil

        // A single span counts overlapping tools once. Wait for the round
        // head before showing a total for a partially loaded conversation.
        if !mayStartMidTurn, firstReplyHasStart, live || (lastActivityHasEnd && finishedAt >= startedAt) {
            process.startedAt = startedAt
            process.finishedAt = live ? nil : finishedAt
        }
        let firstActivity = process.messageIDs.first
        let expanded = process.messageIDs.contains(where: openProcesses.contains)
        var tools: [ChatMessage] = []
        for var message in turn {
            if message.id == summary?.id, lastReplyID != nil { continue }
            if message.id == firstReply?.id {
                rows.append(.provider(messageID: message.id, identity: replyIdentity))
            }
            if message.id == firstActivity { rows.append(.process(process, expanded: expanded)) }
            if message.kind == .tool {
                if expanded { tools.append(message) }
                continue
            }
            if message.kind == .thought && !expanded { continue }
            let isLastReply = message.id == lastReplyID
            if isLastReply {
                message.roundUsage = summary?.roundUsage ?? message.roundUsage
                message.roundStartedAt = live ? activeRoundStartedAt ?? process.startedAt : process.startedAt
                message.roundFinishedAt = process.finishedAt
            }
            if message.kind == .assistant, message.content.isEmpty, message.imagePaths.isEmpty,
               message.roundUsage == nil, !expanded || message.thinkingContent?.isEmpty != false { continue }
            if !tools.isEmpty {
                rows.append(.tools(tools))
                tools = []
            }
            let showReplyFooter = lastReplyID == nil || isLastReply || message.isShellOutput
            rows.append(.message(message, showThinking: expanded, showReplyFooter: showReplyFooter))
        }
        if !tools.isEmpty { rows.append(.tools(tools)) }
        return process
    }
}

struct ReplyProcessDisclosure: View {
    let process: ChatReplyProcess
    let expanded: Bool
    let onToggle: () -> Void

    private var counts: String {
        var parts: [String] = []
        if process.thoughts > 0 {
            parts.append(AppLanguage.localizedFormat("思考 %lld 段", Int64(process.thoughts)))
        }
        if process.tools > 0 {
            parts.append(AppLanguage.localizedFormat("工具调用 %lld 次", Int64(process.tools)))
        }
        if process.failures > 0 {
            parts.append(AppLanguage.localizedFormat("%lld 次失败", Int64(process.failures)))
        }
        if process.incomplete > 0 {
            parts.append(AppLanguage.localizedFormat("%lld 次未完成", Int64(process.incomplete)))
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        let active = process.phase != nil
        let countSummary = counts
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)

        Button(action: onToggle) {
            HStack(spacing: 10) {
                WrappingHStack(spacing: 8, rowAlignment: .center) {
                    HStack(spacing: 6) {
                        if active {
                            RunningBreathDot(color: QuartetTheme.accentDeep)
                        } else {
                            Image(systemName: "wrench").accessibilityHidden(true)
                        }
                        Text(process.title)
                            .font(.chat(.control, weight: .semibold))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .foregroundStyle(active ? QuartetTheme.accentDeep : QuartetTheme.primaryText)

                    if let startedAt = process.startedAt {
                        HStack(spacing: 4) {
                            Text("总耗时".localizedForApp)
                            ChatMessageDuration(startedAt: startedAt, endedAt: process.finishedAt, live: process.finishedAt == nil)
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                    }
                    if !countSummary.isEmpty {
                        Text(countSummary).fixedSize(horizontal: false, vertical: true)
                    }
                }
                ChatActivityChevron(isExpanded: expanded)
            }
            .font(.chat(.control))
            .foregroundStyle(QuartetTheme.secondaryText)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .frame(minHeight: chatCollapsibleHeaderMinHeight)
            .background(active ? QuartetTheme.accent.opacity(0.10) : QuartetTheme.surface, in: shape)
            .overlay(shape.strokeBorder(active ? QuartetTheme.accent.opacity(0.4) : QuartetTheme.divider))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityHint(expanded ? "收起思考内容和工具调用".localizedForApp : "展开思考内容和工具调用".localizedForApp)
        .accessibilityIdentifier("chat-reply-process-\(process.messageIDs[0])")
    }
}

struct ToolActivityGroup: View {
    let messages: [ChatMessage]
    @Binding var openGroups: Set<String>
    @Binding var openCalls: Set<String>

    private var isExpanded: Bool { messages.contains { openGroups.contains($0.id) } }

    var body: some View {
        if messages.count == 1, let message = messages.first {
            toolRow(message)
        } else if let first = messages.first {
            VStack(alignment: .leading, spacing: 0) {
                summaryButton(id: first.id)
                if isExpanded {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(messages) { message in toolRow(message) }
                    }
                    .chatActivityIndent()
                }
            }
        }
    }

    private func summaryButton(id: String) -> some View {
        let activity = messages.map(ChatToolActivity.init)
        let running = activity.last { $0.status == .processing }
        let failed = activity.count(where: { $0.status == .error })
        let incomplete = activity.count(where: { $0.status == .placeholder })
        let summary = summary(for: activity, running: running)

        return Button {
            withAnimation(.easeInOut(duration: 0.18)) {
                if isExpanded {
                    openGroups.subtract(messages.map(\.id))
                } else {
                    openGroups.insert(id)
                }
            }
        } label: {
            HStack(spacing: 6) {
                if running != nil {
                    ProgressView().controlSize(.mini).tint(QuartetTheme.secondaryText)
                } else {
                    Image(systemName: "wrench")
                }
                Text(summary).lineLimit(1)
                if failed > 0 {
                    Text(AppLanguage.localizedFormat("%lld 次失败", Int64(failed)))
                }
                if incomplete > 0 {
                    Text(AppLanguage.localizedFormat("%lld 次未完成", Int64(incomplete)))
                }
                if running == nil && failed == 0 && incomplete == 0 {
                    Image(systemName: "checkmark").accessibilityHidden(true)
                }
                ChatActivityChevron(isExpanded: isExpanded)
                Spacer(minLength: 0)
            }
            .font(.chat(.control))
            .foregroundStyle(QuartetTheme.secondaryText)
            .frame(minHeight: chatCollapsibleHeaderMinHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("chat-tool-group-\(id)")
    }

    private func summary(for activity: [ChatToolActivity], running: ChatToolActivity?) -> String {
        if let running {
            let name = running.name.isEmpty ? running.kind.verb : running.name
            return AppLanguage.localizedFormat("正在运行 %@ %@", name, running.target)
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        var kinds: [ChatToolKind] = []
        var counts: [ChatToolKind: Int] = [:]
        for call in activity where call.status == .success {
            if counts[call.kind] == nil { kinds.append(call.kind) }
            counts[call.kind, default: 0] += 1
        }
        return kinds.isEmpty
            ? ChatToolKind.other.summary(count: messages.count)
            : kinds.map { $0.summary(count: counts[$0, default: 0]) }.joined(separator: " · ")
    }

    private func toolRow(_ message: ChatMessage) -> some View {
        ToolCallCard(message: message, disclosure: Binding(
            get: { openCalls.contains(message.id) },
            set: { open in
                if open {
                    openCalls.insert(message.id)
                    if messages.count == 1 { openGroups.insert(message.id) }
                } else {
                    openCalls.remove(message.id)
                    if messages.count == 1 { openGroups.remove(message.id) }
                }
            }
        ))
        .accessibilityIdentifier("chat-message-\(message.id)")
    }
}

struct ToolCallCard: View {
    let message: ChatMessage
    var disclosure: Binding<Bool>?
    @State private var localExpanded = false

    var body: some View {
        let activity = ChatToolActivity(message)
        let status = activity.status
        let hasDetails = status == .processing || !message.content.isEmpty
            || message.toolArguments?.isEmpty == false || message.placeholderReason?.isEmpty == false
            || !message.imagePaths.isEmpty
        let isExpanded = hasDetails && (disclosure?.wrappedValue ?? localExpanded)
        let name = activity.kind == .other && !activity.name.isEmpty ? activity.name : activity.kind.verb
        let target = activity.target

        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    if let disclosure { disclosure.wrappedValue.toggle() }
                    else { localExpanded.toggle() }
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: activity.kind.icon)
                    Text(name).lineLimit(1)
                    if !target.isEmpty {
                        Text(target).lineLimit(1).foregroundStyle(QuartetTheme.primaryText)
                    }
                    Spacer(minLength: 0)
                    if let exitCode = activity.exitCode {
                        Text(AppLanguage.localizedFormat("退出码 %lld", Int64(exitCode)))
                            .font(.chat(.compact))
                            .fixedSize()
                    }
                    ChatMessageDuration(
                        startedAt: message.toolStartedAt,
                        endedAt: message.finishedAt,
                        live: status == .processing
                    )
                    statusIcon(status)
                    if hasDetails { ChatActivityChevron(isExpanded: isExpanded) }
                }
                .font(.chat(.control))
                .foregroundStyle(QuartetTheme.secondaryText)
                .frame(minHeight: chatCollapsibleHeaderMinHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!hasDetails)
            .accessibilityLabel([name, target, statusLabel(status)].filter { !$0.isEmpty }.joined(separator: "，"))
            .accessibilityHint(isExpanded ? "轻点收起详情" : "轻点展开参数和结果")
            .accessibilityIdentifier("chat-tool-\(message.id)")

            if isExpanded {
                details(status: status).chatActivityIndent()
            }
        }
    }

    private func details(status: ChatMessage.ToolStatus) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if status == .placeholder, let reason = message.placeholderReason, !reason.isEmpty {
                Text(AppLanguage.localizedFormat("未完成：%@", reason))
                    .font(.chat(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .textSelection(.enabled)
            }
            if let arguments = message.toolArguments, !arguments.isEmpty {
                ToolPayloadSection(title: "参数".localizedForApp, text: arguments, isStreaming: status == .processing)
            }
            if !message.content.isEmpty {
                ToolPayloadSection(title: "结果".localizedForApp, text: message.content, isStreaming: status == .processing)
            } else if status == .processing {
                Text("工具正在执行，结果会实时显示在这里…".localizedForApp)
                    .font(.chat(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            ForEach(message.imagePaths, id: \.self) { path in
                AuthenticatedMessageImage(path: path)
            }
        }
        .padding(.bottom, 6)
    }

    @ViewBuilder private func statusIcon(_ status: ChatMessage.ToolStatus) -> some View {
        switch status {
        case .processing:
            ProgressView().controlSize(.mini).tint(QuartetTheme.secondaryText)
        case .success:
            Image(systemName: "checkmark")
        case .error:
            Image(systemName: "xmark")
        case .placeholder:
            Image(systemName: "minus")
        }
    }

    private func statusLabel(_ status: ChatMessage.ToolStatus) -> String {
        switch status {
        case .processing: "运行中".localizedForApp
        case .success: "已完成".localizedForApp
        case .error: "执行失败".localizedForApp
        case .placeholder: "未完成".localizedForApp
        }
    }
}

struct ToolPayloadSection: View {
    let title: String
    let text: String
    var isStreaming = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Text(title)
                    .font(.chat(.compact, weight: .bold, design: .monospaced))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .tracking(0.5)
                Spacer()
                CopyIconButton(text: text)
            }
            // 流式阶段禁止 JSON/Markdown 全量解析；完成后再走缓存并只计算一次。
            if isStreaming {
                MarkdownMessageView(
                    text: chatStreamingTail(text),
                    tone: .tool,
                    isStreaming: true
                )
                    .lineLimit(18)
                    .padding(12)
                    .background(QuartetTheme.canvas, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(QuartetTheme.divider.opacity(0.8)))
            } else if let formatted = ChatTextCache.prettyPrintedJSON(from: text) {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(formatted)
                        .font(.chat(.detail, design: .monospaced))
                        .foregroundStyle(QuartetTheme.primaryText)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(12)
                .background(QuartetTheme.canvas, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(QuartetTheme.divider.opacity(0.8)))
            } else {
                MarkdownMessageView(text: text, tone: .tool)
                    .padding(12)
                    .background(QuartetTheme.canvas, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(QuartetTheme.divider.opacity(0.8)))
            }
        }
    }
}

struct CopyIconButton: View {
    enum Appearance {
        case plain
        case filled
    }

    let text: String
    var appearance: Appearance = .filled
    var hitTarget: CGFloat = 26
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = text
            copied = true
            Task {
                try? await Task.sleep(for: .seconds(1.2))
                copied = false
            }
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.chat(.detail, weight: .semibold))
                .foregroundStyle(copied ? QuartetTheme.accent : QuartetTheme.secondaryText)
                .frame(width: hitTarget, height: hitTarget)
                .contentShape(Rectangle())
                .background {
                    if appearance == .filled {
                        RoundedRectangle(cornerRadius: 6)
                            .fill(QuartetTheme.elevated.opacity(0.75))
                    }
                }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? "已复制" : "复制内容")
    }
}

struct StreamingDot: View {
    let color: Color
    @State private var active = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 6, height: 6)
            .scaleEffect(active ? 1.35 : 0.8)
            .opacity(active ? 0.45 : 1)
            .animation(.easeInOut(duration: 0.8).repeatForever(autoreverses: true), value: active)
            .onAppear { active = true }
            .accessibilityHidden(true)
    }
}

/// 复用同一个 formatter：`Date.formatted(date:time:)` 每次调用都要走一遍格式解析，
/// 而这个标签会出现在每条消息上。`DateFormatter` 非 Sendable，靠 `@MainActor` 隔离
/// —— 三处调用点都在视图 body 里。
@MainActor
private let chatTimeFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = .autoupdatingCurrent
    formatter.timeStyle = .short
    formatter.dateStyle = .none
    return formatter
}()

@MainActor
func chatTimeLabel(_ timestamp: Int64) -> String {
    chatTimeFormatter.string(from: timestamp.quartetDate)
}

func prettyPrintedJSON(_ text: String) -> String? {
    guard let data = text.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data),
          JSONSerialization.isValidJSONObject(object),
          let formatted = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]) else {
        return nil
    }
    return String(data: formatted, encoding: .utf8)
}

struct OutboxBubble: View {
    let item: LocalOutboxItem
    let contentWidth: CGFloat

    var body: some View {
        VStack(alignment: .trailing, spacing: 8) {
            HStack(spacing: 7) {
                Text("YOU")
                Text(item.statusTitle)
            }
            .font(.chat(.compact, weight: .bold, design: .monospaced))
            .foregroundStyle(QuartetTheme.onAccent)

            MarkdownMessageView(text: item.displayText, tone: .user)

            ForEach(Array(item.attachments.enumerated()), id: \.offset) { _, attachment in
                ChatAttachmentPreview(upload: attachment)
            }

            if let detail = item.failureDetail {
                Text(detail)
                    .font(.chat(.detail, design: .monospaced))
                    .foregroundStyle(QuartetTheme.failed)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 8))
            }
        }
        .padding(14)
        .frame(maxWidth: QuartetChatMetrics.userBubbleMaxWidth(contentWidth: contentWidth), alignment: .leading)
        .background(QuartetTheme.accent, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(item.isFailed ? QuartetTheme.failed.opacity(0.6) : QuartetTheme.onAccent.opacity(0.16), lineWidth: 1))
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

struct OutboxRow: View {
    let item: LocalOutboxItem
    let providerName: String?
    let retryDisabled: Bool
    let onCancel: () -> Void
    let onRetry: () -> Void
    let onRestore: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(item.summaryLine)
                    .font(.chat(.detail, weight: .semibold))
                    .foregroundStyle(item.isFailed ? QuartetTheme.failed : QuartetTheme.primaryText)
                    .lineLimit(1)
                if let providerName {
                    Text(providerName)
                        .font(.chat(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .lineLimit(1)
                }
                Spacer()
                Text(item.statusTitle)
                    .font(.chat(.compact, weight: .bold, design: .monospaced))
                    .foregroundStyle(item.isFailed ? QuartetTheme.failed : QuartetTheme.secondaryText)
            }

            if let detail = item.failureDetail {
                Text(detail)
                    .font(.chat(.compact, design: .monospaced))
                    .foregroundStyle(QuartetTheme.failed)
                    .lineLimit(3)
            }

            HStack {
                if item.isCancelable {
                    Button("取消待发送", action: onCancel)
                        .foregroundStyle(QuartetTheme.failed)
                }
                if item.isFailed {
                    Button("恢复到输入框", action: onRestore)
                    Button("重试发送", action: onRetry)
                        .disabled(retryDisabled)
                }
                Spacer()
            }
            .font(.chat(.detail))
        }
        .padding(12)
        .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(item.isFailed ? QuartetTheme.failed.opacity(0.4) : QuartetTheme.divider, lineWidth: 1))
    }
}

struct ServerQueueRow: View {
    let index: Int
    let item: QueuedJobMessage
    let providerName: String?
    let showsDivider: Bool
    let deleting: Bool
    let onShowError: () -> Void
    let onDelete: () -> Void

    var body: some View {
        HStack(spacing: 9) {
            Text("\(index)")
                .font(.chat(.compact, design: .monospaced))
                .foregroundStyle(QuartetTheme.secondaryText)
            Text(item.summaryLine)
                .font(.chat(.detail))
                .foregroundStyle(item.state == "blocked" ? QuartetTheme.failed : QuartetTheme.primaryText)
                .lineLimit(1)
            Spacer(minLength: 6)
            if let providerName {
                Text(providerName)
                    .font(.chat(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .lineLimit(1)
            }
            if !item.imagePaths.isEmpty {
                Image(systemName: "photo")
                    .font(.chat(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            if !item.fileAttachments.isEmpty {
                Image(systemName: "paperclip")
                    .font(.chat(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            if item.error?.isEmpty == false {
                Button(action: onShowError) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(QuartetTheme.failed)
                        .frame(width: 30, height: 30)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("查看排队错误")
            }
            Button(role: .destructive, action: onDelete) {
                Group {
                    if deleting { ProgressView() }
                    else { Image(systemName: "xmark").font(.chat(.compact, weight: .bold)) }
                }.frame(width: 30, height: 30)
            }
            .buttonStyle(.plain)
            .disabled(deleting)
            .accessibilityLabel("删除排队消息")
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 7)
        .overlay(alignment: .bottom) {
            if showsDivider { Divider().overlay(QuartetTheme.divider) }
        }
        .accessibilityHint(item.error ?? "等待发送")
    }
}

struct AuthenticatedFile: View {
    @EnvironmentObject private var appModel: AppModel
    let attachment: FileAttachment
    @State private var downloading = false
    @State private var previewDocument: PreviewDocument?

    private struct PreviewDocument: Identifiable {
        let id = UUID()
        let url: URL
    }

    private var fileExtension: String {
        (attachment.name as NSString).pathExtension
    }

    private var fileIcon: (symbol: String, color: Color) {
        let type = UTType(filenameExtension: fileExtension) ?? attachment.mimeType.flatMap { UTType(mimeType: $0) }
        if type?.conforms(to: .image) == true { return ("photo", QuartetTheme.chartRose) }
        if type?.conforms(to: .spreadsheet) == true || type?.conforms(to: .json) == true {
            return ("tablecells", QuartetTheme.chartCyan)
        }
        if type?.conforms(to: .sourceCode) == true { return ("chevron.left.forwardslash.chevron.right", QuartetTheme.chartBlue) }
        if type?.conforms(to: .text) == true || type?.conforms(to: .pdf) == true {
            return ("doc.text", QuartetTheme.chartViolet)
        }
        return ("doc", QuartetTheme.secondaryText)
    }

    var body: some View {
        let icon = fileIcon
        Button { Task { await openFile() } } label: {
            HStack(spacing: 10) {
                Image(systemName: icon.symbol)
                    .font(.chat(.control, weight: .semibold))
                    .foregroundStyle(icon.color)
                    .frame(width: 34, height: 34)
                    .background(icon.color.opacity(0.12), in: RoundedRectangle(cornerRadius: 9))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(attachment.name).font(.chat(.control, weight: .semibold)).lineLimit(1)
                    Text(fileMeta).font(.chat(.compact)).foregroundStyle(QuartetTheme.secondaryText)
                }
                Spacer(minLength: 6)
                Group {
                    if downloading { ProgressView().controlSize(.small).tint(QuartetTheme.accentDeep) }
                    else { Image(systemName: "arrow.down.to.line").font(.chat(.detail, weight: .semibold)) }
                }
                .foregroundStyle(QuartetTheme.secondaryText)
                .accessibilityHidden(true)
            }
            .foregroundStyle(QuartetTheme.primaryText)
            .padding(8)
            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 11))
            .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(QuartetTheme.divider))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(AppLanguage.localizedFormat("打开文件 %@", attachment.name))
        .disabled(downloading)
        .sheet(item: $previewDocument) { document in
            LocalFilePreview(url: document.url)
                .quartetSheetStyle()
        }
    }

    private var fileMeta: String {
        let size = attachment.size.map { ByteCountFormatter.string(fromByteCount: $0, countStyle: .file) }
        let kind = fileExtension.isEmpty || fileExtension.count > 8 ? "文件".localizedForApp : fileExtension.uppercased()
        return [kind, size].compactMap { $0 }.joined(separator: " · ")
    }

    @MainActor private func openFile() async {
        downloading = true
        defer { downloading = false }
        do {
            let data = try await appModel.apiClient().fileData(path: attachment.path, downloadName: attachment.name)
            let safeName = attachment.name.replacingOccurrences(of: "/", with: "-")
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(safeName.isEmpty ? UUID().uuidString : safeName)
            try data.write(to: url, options: .atomic)
            previewDocument = PreviewDocument(url: url)
        } catch {
            appModel.present(error)
        }
    }
}
