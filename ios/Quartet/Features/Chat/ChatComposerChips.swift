import SwiftUI
import UIKit

struct ChatComposerCard<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(spacing: 0) { content }
            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(QuartetTheme.divider, lineWidth: 1)
                    .allowsHitTesting(false)
            }
            .shadow(color: Color.black.opacity(0.05), radius: 16, y: 7)
    }
}

extension View {
    func chatComposerDock() -> some View {
        padding(.horizontal, 12)
            .padding(.top, 10)
            .padding(.bottom, 20)
            .background(.thinMaterial)
    }

    func chatComposerTapTarget() -> some View {
        contentShape(.interaction, Rectangle().inset(by: -7))
    }
}

struct ChatComposerInput: View {
    @EnvironmentObject private var appModel: AppModel
    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .body) private var scaledSuggestionHeight: CGFloat = 44
    let placeholder: String
    @Binding var text: String
    @Binding var focus: Bool
    var identifier = "chat-composer"
    var workdir: String?
    var agents: [AgentSummary]?
    var agentMentionRequest = 0
    @State private var selection: NSRange?
    @State private var results: [ChatFileMatch] = []
    @State private var resolvedSearch: FileSearch?
    @State private var searchError: Error?

    private var suggestionHeight: CGFloat { max(44, scaledSuggestionHeight) }

    private struct MentionQuery: Equatable {
        let range: NSRange
        let keyword: String
    }

    private struct FileSearch: Equatable {
        let source: String
        let workdir: String
        let query: MentionQuery
        let generation: UInt64
    }

    private func query(for trigger: Character, in projection: ChatComposerReferences) -> MentionQuery? {
        let visible = projection.display as NSString
        let caret = selection?.location ?? visible.length
        guard (selection?.length ?? 0) == 0, caret > 0, caret <= visible.length else { return nil }
        let before = visible.substring(to: caret)
        guard let token = before.split(whereSeparator: \.isWhitespace).last,
              before.last?.isWhitespace == false, token.first == trigger,
              !token.dropFirst().contains(trigger) else { return nil }
        let start = caret - token.utf16.count
        guard !projection.references.contains(where: { NSLocationInRange(start, $0.range) }) else { return nil }
        return MentionQuery(range: NSRange(location: start, length: token.utf16.count), keyword: String(token.dropFirst()))
    }

    private func fileSearch(in projection: ChatComposerReferences) -> FileSearch? {
        guard focus, appModel.can("file.read"), let workdir, !workdir.isEmpty,
              let query = query(for: "#", in: projection) else { return nil }
        return FileSearch(source: text, workdir: workdir, query: query, generation: appModel.currentConnectionGeneration)
    }

    var body: some View {
        let projection = ChatComposerReferences(text, includeAgents: agents != nil)
        let search = fileSearch(in: projection)
        VStack(spacing: 0) {
            if focus, let agents, let query = query(for: "@", in: projection) {
                let mentioned = Set(projection.agentIDs)
                let matches = agents.filter { agent in
                    !mentioned.contains(agent.id) && (query.keyword.isEmpty || agent.displayName.localizedCaseInsensitiveContains(query.keyword))
                }
                suggestions("提及 Agent", symbol: "@", count: matches.count) {
                    if matches.isEmpty {
                        Text("没有匹配的 Agent")
                            .font(.chat(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                    }
                    ForEach(matches) { agent in
                        suggestion(name: agent.displayName, detail: agent.workdir) {
                            AgentAvatarView(name: agent.displayName, url: agent.avatarUrl, tint: QuartetTheme.agentTint(agent), size: 26)
                        } action: {
                            insert(ChatComposerReferences.agentLink(agent), at: query.range, in: projection)
                        }
                        .accessibilityIdentifier("\(identifier)-agent-\(agent.id)")
                    }
                }
            }
            if let search, resolvedSearch == search {
                if let searchError {
                    Button("查看完整错误") { appModel.present(searchError) }
                        .accessibilityIdentifier("\(identifier)-files-error")
                } else {
                    suggestions("引用文件", symbol: "#", count: results.count) {
                        if results.isEmpty {
                            Text("没有匹配的文件")
                                .font(.chat(.detail))
                                .foregroundStyle(QuartetTheme.secondaryText)
                        }
                        ForEach(results) { file in
                            suggestion(name: file.name, detail: file.dir) {
                                Image(systemName: "doc")
                                    .foregroundStyle(QuartetTheme.accentDeep)
                                    .frame(width: 26)
                                    .accessibilityHidden(true)
                            } action: {
                                insert(ChatComposerReferences.fileLink(file), at: search.query.range, in: projection)
                            }
                            .accessibilityIdentifier("\(identifier)-file-\(file.path)")
                        }
                    }
                }
            }
            ChatComposerEditor(source: $text, focus: $focus, selection: $selection,
                               projection: projection, placeholder: placeholder.localized(in: locale), identifier: identifier)
        }
        .onChange(of: agentMentionRequest) { _, _ in
            guard agents != nil else { return }
            let projection = ChatComposerReferences(text, includeAgents: agents != nil)
            if query(for: "@", in: projection) == nil {
                var range = projection.clamp(selection)
                if range.length == 0,
                   let reference = projection.references.first(where: { range.location > $0.range.location && NSLocationInRange(range.location, $0.range) }) {
                    range.location = NSMaxRange(reference.range)
                }
                let prefix = (projection.display as NSString).substring(to: range.location)
                let separator = prefix.last?.isWhitespace == false ? " " : ""
                replace(range, with: separator + "@", in: projection)
            }
            focus = true
        }
        .task(id: search) {
            guard let search else { return }
            do {
                try await Task.sleep(for: .milliseconds(200))
                let files = try await appModel.apiClient().searchChatFiles(keyword: search.query.keyword, workdir: search.workdir)
                guard !Task.isCancelled, fileSearch(in: ChatComposerReferences(text, includeAgents: agents != nil)) == search else { return }
                results = files
                searchError = nil
                resolvedSearch = search
            } catch {
                guard !Task.isCancelled, fileSearch(in: ChatComposerReferences(text, includeAgents: agents != nil)) == search else { return }
                searchError = error
                resolvedSearch = search
            }
        }
    }

    private func replace(_ range: NSRange, with replacement: String, in projection: ChatComposerReferences) {
        let prefix = projection.slice(0..<range.location) + replacement
        text = prefix + projection.slice(NSMaxRange(range)..<projection.display.utf16.count)
        selection = NSRange(location: ChatComposerReferences(prefix, includeAgents: projection.includesAgents).display.utf16.count, length: 0)
    }

    private func insert(_ reference: String, at range: NSRange, in projection: ChatComposerReferences) {
        guard projection.source == text, selection == NSRange(location: NSMaxRange(range), length: 0) else { return }
        replace(range, with: reference + " ", in: projection)
        focus = true
    }

    private func suggestions<Content: View>(_ title: LocalizedStringKey, symbol: String, count: Int,
                                            @ViewBuilder rows: () -> Content) -> some View {
        let visibleRows = CGFloat(min(3, count))
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(symbol)
                    .foregroundStyle(QuartetTheme.accentDeep)
                    .accessibilityHidden(true)
                Text(title).foregroundStyle(QuartetTheme.secondaryText)
            }
            .font(.chat(.detail, weight: .semibold))
            .padding(.horizontal, 8)
            .padding(.top, 7)
            Divider()
            if visibleRows == 0 {
                rows()
                    .padding(.horizontal, 8)
                    .padding(.bottom, 4)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 2, content: rows)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(height: visibleRows * suggestionHeight + (visibleRows - 1) * 2)
                .scrollBounceBehavior(.basedOnSize)
            }
        }
        .padding(5)
        .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12))
        .padding(.horizontal, 8)
        .padding(.top, 8)
    }

    private func suggestion<Icon: View>(name: String, detail: String,
                                        @ViewBuilder icon: () -> Icon, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                icon()
                VStack(alignment: .leading, spacing: 2) {
                    Text(name).font(.chat(.reading, weight: .semibold))
                    if !detail.isEmpty {
                        Text(detail)
                            .font(.chat(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
            }
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, minHeight: suggestionHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct ChatComposerEditor: UIViewRepresentable {
    @Environment(\.isEnabled) private var isEnabled
    @Binding var source: String
    @Binding var focus: Bool
    @Binding var selection: NSRange?
    let projection: ChatComposerReferences
    let placeholder: String
    let identifier: String

    final class EditorView: UITextView {
        let prompt = UILabel()

        override func layoutSubviews() {
            super.layoutSubviews()
            let inset = textContainerInset
            prompt.frame = CGRect(x: inset.left, y: inset.top, width: bounds.width - inset.left - inset.right,
                                  height: font?.lineHeight ?? 0)
        }
    }

    func makeUIView(context: Context) -> EditorView {
        let view = EditorView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.tintColor = UIColor(QuartetTheme.accent)
        view.textContainerInset = UIEdgeInsets(top: 14, left: 15, bottom: 14, right: 15)
        view.textContainer.lineFragmentPadding = 0
        view.showsVerticalScrollIndicator = false
        view.accessibilityIdentifier = identifier
        view.prompt.textColor = UIColor(QuartetTheme.secondaryText)
        view.prompt.isAccessibilityElement = false
        view.addSubview(view.prompt)
        return view
    }

    func updateUIView(_ view: EditorView, context: Context) {
        let coordinator = context.coordinator
        coordinator.editor = self
        coordinator.isUpdating = true
        defer { coordinator.isUpdating = false }
        view.isEditable = isEnabled
        view.accessibilityLabel = placeholder
        view.prompt.text = placeholder
        if view.markedTextRange == nil {
            let font = QuartetTypeface.uiFont(.reading, scale: .chat)
            if view.font != font {
                view.font = font
                view.prompt.font = font
            }
            if view.text != projection.display { view.text = projection.display }
            let range = projection.clamp(selection)
            if view.selectedRange != range { view.selectedRange = range }
            coordinator.highlight(view, font: font)
        }
        view.prompt.isHidden = !view.text.isEmpty
        if view.isFirstResponder != (focus && isEnabled) {
            Task { @MainActor [weak coordinator, weak view] in
                guard let coordinator, let view, view.window != nil else { return }
                if coordinator.editor.focus && coordinator.editor.isEnabled {
                    view.becomeFirstResponder()
                } else {
                    view.resignFirstResponder()
                }
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: EditorView, context: Context) -> CGSize? {
        guard let width = proposal.width else { return nil }
        let font = QuartetTypeface.uiFont(.reading, scale: .chat)
        let naturalSize = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let maxHeight = font.lineHeight * 6 + uiView.textContainerInset.top + uiView.textContainerInset.bottom
        return CGSize(width: width, height: max(54, min(maxHeight, ceil(naturalSize.height))))
    }

    func makeCoordinator() -> Coordinator { Coordinator(editor: self) }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var editor: ChatComposerEditor
        var isUpdating = false
        private var painted: ChatComposerReferences?
        private var paintedFont: UIFont?

        init(editor: ChatComposerEditor) { self.editor = editor }

        func highlight(_ view: EditorView, font: UIFont) {
            let projection = editor.projection
            guard painted != projection || paintedFont != font else { return }
            painted = projection
            paintedFont = font
            let normal: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor(QuartetTheme.primaryText)]
            view.textStorage.beginEditing()
            view.textStorage.setAttributes(normal, range: NSRange(location: 0, length: view.textStorage.length))
            for reference in projection.references {
                let color: Color = switch reference.target {
                case .file: QuartetTheme.accentDeep
                case .agent: QuartetTheme.chartBlue
                }
                view.textStorage.addAttributes([
                    .foregroundColor: UIColor(color),
                    .backgroundColor: UIColor(color.opacity(0.13))
                ], range: reference.range)
            }
            view.textStorage.endEditing()
            view.typingAttributes = normal
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            if !isUpdating, !editor.focus { editor.focus = true }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            if !isUpdating, editor.focus { editor.focus = false }
        }

        func textViewDidChange(_ textView: UITextView) {
            (textView as? EditorView)?.prompt.isHidden = !textView.text.isEmpty
            guard !isUpdating, textView.markedTextRange == nil else { return }
            let projection = ChatComposerReferences(editor.source, includeAgents: editor.projection.includesAgents)
            editor.source = projection.edit(textView.text, caret: textView.selectedRange.location)
            editor.selection = textView.selectedRange
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard !isUpdating, textView.isFirstResponder, textView.markedTextRange == nil,
                  textView.text == ChatComposerReferences(editor.source, includeAgents: editor.projection.includesAgents).display,
                  editor.selection != textView.selectedRange else { return }
            editor.selection = textView.selectedRange
        }
    }
}

@MainActor
struct ChatComposerReferences: Equatable {
    enum Target: Equatable {
        case file(String)
        case agent(String)
    }

    struct Reference: Equatable {
        let target: Target
        let range: NSRange
        let sourceRange: NSRange
    }

    private static let pattern = /\[([#@](?:\\.|[^\[\]\\\n])*)\]\((file:\/\/\/[^\s()]+|quartet-agent:[^\s()]+)\)/
    let source: String
    let display: String
    let references: [Reference]
    let includesAgents: Bool

    init(_ source: String, includeAgents: Bool = false) {
        self.source = source
        includesAgents = includeAgents
        var display = ""
        var references: [Reference] = []
        var end = source.startIndex
        for match in source.matches(of: Self.pattern) {
            let label = match.1.dropFirst().replacingOccurrences(of: #"\\(.)"#, with: "$1", options: .regularExpression)
            let target: Target
            let trigger: String
            if match.2.hasPrefix("file://") {
                let rawPath = String(match.2.dropFirst("file://".count))
                let path = rawPath.removingPercentEncoding ?? rawPath
                guard !path.hasPrefix("//") else { continue }
                target = .file(path)
                trigger = "#"
            } else {
                guard includesAgents, match.1.first == "@", !label.isEmpty else { continue }
                let rawID = String(match.2.dropFirst("quartet-agent:".count))
                target = .agent(rawID.removingPercentEncoding ?? rawID)
                trigger = "@"
            }
            display += source[end..<match.range.lowerBound]
            references.append(Reference(target: target, range: NSRange(location: display.utf16.count, length: (trigger + label).utf16.count),
                                        sourceRange: NSRange(match.range, in: source)))
            display += trigger + label
            end = match.range.upperBound
        }
        self.display = display + source[end...]
        self.references = references
    }

    private static func escapeLabel(_ raw: String) -> String {
        raw.replacingOccurrences(of: #"[\r\n\t]"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"([\\`*_[\]<>~&])"#, with: #"\\$1"#, options: .regularExpression)
    }

    static func fileLink(_ file: ChatFileMatch) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "%()#?")
        let path = file.path.addingPercentEncoding(withAllowedCharacters: allowed) ?? file.path
        return "[#\(escapeLabel(file.name))](file://\(path))"
    }

    static func agentLink(_ agent: AgentSummary) -> String {
        let id = agent.id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? agent.id
        return "[@\(escapeLabel(agent.displayName))](quartet-agent:\(id))"
    }

    var paths: [String] {
        references.compactMap { if case .file(let path) = $0.target { path } else { nil } }
    }

    var agentIDs: [String] {
        var seen: Set<String> = []
        return references.compactMap {
            guard case .agent(let id) = $0.target, seen.insert(id).inserted else { return nil }
            return id
        }
    }

    var withoutAgents: String {
        let original = source as NSString
        var output = ""
        var offset = 0
        for reference in references {
            guard case .agent = reference.target else { continue }
            output += original.substring(with: NSRange(location: offset, length: reference.sourceRange.location - offset))
            offset = NSMaxRange(reference.sourceRange)
            if output.last?.isWhitespace != false, offset < original.length, original.character(at: offset) == 32 {
                offset += 1
            }
        }
        return output + original.substring(from: offset)
    }

    func clamp(_ range: NSRange?) -> NSRange {
        let length = display.utf16.count
        let location = min(range?.location ?? length, length)
        return NSRange(location: location, length: min(range?.length ?? 0, length - location))
    }

    func slice(_ range: Range<Int>) -> String {
        let visible = display as NSString
        let original = source as NSString
        var output = ""
        var offset = range.lowerBound
        for reference in references where reference.range.location >= range.lowerBound && NSMaxRange(reference.range) <= range.upperBound {
            output += visible.substring(with: NSRange(location: offset, length: reference.range.location - offset))
            output += original.substring(with: reference.sourceRange)
            offset = NSMaxRange(reference.range)
        }
        return output + visible.substring(with: NSRange(location: offset, length: range.upperBound - offset))
    }

    func edit(_ next: String, caret: Int) -> String {
        guard !references.isEmpty else { return next }
        guard next != display else { return source }
        var previousEnd = display.endIndex
        var nextEnd = next.endIndex
        let caret = String.Index(utf16Offset: min(caret, next.utf16.count), in: next)
        while nextEnd > caret, previousEnd > display.startIndex {
            let previous = display.index(before: previousEnd)
            let current = next.index(before: nextEnd)
            guard display[previous] == next[current] else { break }
            nextEnd = current
            previousEnd = previous
        }
        var start = display.startIndex
        var nextStart = next.startIndex
        while start < previousEnd, nextStart < nextEnd, display[start] == next[nextStart] {
            display.formIndex(after: &start)
            next.formIndex(after: &nextStart)
        }
        return slice(0..<start.utf16Offset(in: display)) + next[nextStart..<nextEnd]
            + slice(previousEnd.utf16Offset(in: display)..<display.utf16.count)
    }
}

struct ChatComposerToolbar<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        VStack(spacing: 0) {
            Divider()
                .overlay(QuartetTheme.divider.opacity(0.7))

            WrappingHStack(spacing: 7, rowAlignment: .center) {
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
        }
    }
}

struct ChatComposerActionIcon: View {
    let icon: String
    var foreground = QuartetTheme.secondaryText
    var background = QuartetTheme.elevated
    var weight: UIFont.Weight = .semibold

    var body: some View {
        Image(systemName: icon)
            .font(.chat(.compact, weight: weight))
            .foregroundStyle(foreground)
            .frame(width: 30, height: 30)
            .background(background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .chatComposerTapTarget()
    }
}

struct ChatComposerSendControls<Send: View>: View {
    @Binding var draft: String
    let dismissKeyboard: () -> Void
    @ViewBuilder let send: Send

    var body: some View {
        HStack(spacing: 7) {
            ChatVoiceInputButton(draft: $draft, dismissKeyboard: dismissKeyboard)
            send
        }
    }
}

struct ChatComposerHistoryButton: View {
    var identifier = "chat-message-history"
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ChatComposerActionIcon(icon: "clock.arrow.circlepath")
        }
        .buttonStyle(.plain)
        .accessibilityLabel("预置消息与历史")
        .accessibilityHint("打开后可从分组列表中选择")
        .accessibilityIdentifier(identifier)
    }
}

enum ChatLaunchConfigurationPicker: String, Identifiable {
    case aiProvider
    case model
    case thoughtLevel

    var id: String { rawValue }

    var title: String {
        switch self {
        case .aiProvider: "选择 AI 提供商"
        case .model: "选择模型"
        case .thoughtLevel: "选择思考等级"
        }
    }
}

struct ChatComposerAgentFooter: View {
    @Environment(\.conversationAgentPickerRequest) private var agentPickerRequest

    let agentID: String?
    let name: String?
    let workdir: String?
    var avatarUrl: String?
    var color: String? = nil
    var gitBranch = ""
    let dismissKeyboard: () -> Void

    @State private var showsPath = false

    private var path: String? {
        guard let workdir = workdir?.trimmingCharacters(in: .whitespacesAndNewlines), !workdir.isEmpty else {
            return nil
        }
        return workdir
    }

    var body: some View {
        VStack(spacing: 0) {
            Divider()
                .overlay(QuartetTheme.divider.opacity(0.7))
            agentButton
        }
    }

    private var abbreviatedPath: String {
        guard let path else { return "未设置本机目录".localizedForApp }
        let components = path.split(separator: "/", omittingEmptySubsequences: true)
        guard components.count > 2, let first = components.first, let last = components.last else {
            return path
        }
        let leadingSlash = path.hasPrefix("/") ? "/" : ""
        return "\(leadingSlash)\(first)/.../\(last)"
    }

    private var agentButton: some View {
        Button {
            dismissKeyboard()
            if let agentPickerRequest {
                agentPickerRequest.wrappedValue = ConversationAgentPickerRequest(selectedAgentID: agentID)
            } else {
                showsPath = true
            }
        } label: {
            ViewThatFits(in: .horizontal) {
                agentFooterLine(path: path ?? "未设置本机目录".localizedForApp)
                    .fixedSize(horizontal: true, vertical: false)
                agentFooterLine(path: abbreviatedPath)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(agentPickerRequest == nil && path == nil)
        .accessibilityLabel(AppLanguage.localizedFormat("Agent，当前为%@", name ?? "—"))
        .accessibilityValue([path ?? "", gitBranch].filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityHint(
            (agentPickerRequest == nil ? "轻点查看完整路径" : "点按选择其他 Agent").localizedForApp
        )
        .accessibilityIdentifier("agent-footer")
        .popover(
            isPresented: $showsPath,
            attachmentAnchor: .rect(.bounds),
            arrowEdge: .bottom
        ) {
            VStack(alignment: .leading, spacing: 6) {
                Text("完整路径".localizedForApp)
                    .font(.chat(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                Text(path ?? "—")
                    .font(.chat(.compact, design: .monospaced))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("agent-full-path")
            }
            .padding(12)
            .frame(width: 300, alignment: .leading)
            .background(QuartetTheme.surface)
            .presentationCompactAdaptation(.popover)
            .presentationBackground(QuartetTheme.surface)
        }
    }

    private func agentFooterLine(path: String) -> some View {
        HStack(spacing: 6) {
            AgentAvatarView(name: name ?? "", url: avatarUrl, tint: QuartetTheme.agentTint(agentID ?? "", color: color), size: 20)
            Text(name ?? "—")
                .font(.chat(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
                .lineLimit(1)
            Text(path)
                .font(.chat(.detail, weight: .medium, design: .monospaced))
                .foregroundStyle(QuartetTheme.secondaryText)
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 0)
            if !gitBranch.isEmpty {
                Label(gitBranch, systemImage: "point.3.connected.trianglepath.dotted")
                    .font(.chat(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.accent)
                    .lineLimit(1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 2)
                    .frame(minHeight: 22)
                    .background(QuartetTheme.accent.opacity(0.1), in: Capsule())
            }
            if agentPickerRequest != nil {
                Image(systemName: "chevron.down")
                    .font(.chat(.compact, weight: .bold))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .accessibilityHidden(true)
            }
        }
    }
}

struct ComposerMetadataChip: View {
    let icon: String?
    let aiProviderIconUrl: String?
    let text: String
    let accessibilityLabel: String

    init(icon: String, text: String, accessibilityLabel: String) {
        self.icon = icon
        aiProviderIconUrl = nil
        self.text = text
        self.accessibilityLabel = accessibilityLabel
    }

    init(aiProviderIconUrl: String?, text: String, accessibilityLabel: String) {
        icon = nil
        self.aiProviderIconUrl = aiProviderIconUrl
        self.text = text
        self.accessibilityLabel = accessibilityLabel
    }

    private var resolvedSystemIcon: String? {
        guard let icon else { return nil }
        return UIImage(systemName: icon) == nil ? "questionmark.square.dashed" : icon
    }

    var body: some View {
        HStack(spacing: 5) {
            if let icon = resolvedSystemIcon {
                Image(systemName: icon)
                    .id(icon)
                    .font(.chat(.detail, weight: .semibold))
            } else {
                AIProviderIdentityIcon(iconUrl: aiProviderIconUrl)
                    .id(aiProviderIconUrl)
            }
            Text(text)
                .font(.chat(.detail, weight: .medium))
                .lineLimit(1)
        }
        .foregroundStyle(QuartetTheme.secondaryText)
        .padding(.horizontal, 9)
        .frame(minHeight: 30)
        .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel)
    }
}

struct ChatComposerDurationChip: View {
    let label: String

    var body: some View {
        ComposerMetadataChip(icon: "clock", text: label, accessibilityLabel: "耗时，\(label)")
    }
}

struct ChatComposerTokenChip: View {
    let totalTokens: Int
    let tokenUsageEstimated: Bool

    var body: some View {
        ComposerMetadataChip(icon: tokenCountSourceIcon, text: tokenCountLabel, accessibilityLabel: tokenCountAccessibilityLabel)
    }

    private var tokenCountLabel: String {
        AppLanguage.localizedFormat("Tokens: %@", AIProviderUsageFormat.compactTokenCount(totalTokens))
    }
    private var tokenCountSourceIcon: String { tokenUsageEstimated ? "desktopcomputer" : "cloud" }
    private var tokenCountAccessibilityLabel: String {
        String(
            format: "Token 数量 %lld，%@".localizedForApp,
            locale: AppLanguage.currentLocale,
            Int64(totalTokens),
            (tokenUsageEstimated ? "本地估算" : "厂商上报").localizedForApp
        )
    }
}

enum AIProviderUsageProvider: String {
    case codex
    case claude
    case antigravity
    case kimi
    case qoder
    case cursor
    case codebuddy

    /// Only stable built-in IDs and declared historical commands participate.
    /// A custom display name such as "Claude Reviewer" must not expose the
    /// machine owner's Claude account quota on that custom AI Provider's row.
    static func resolve(command: String, displayName _: String) -> Self? {
        let normalized = command
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
            .lowercased()
        switch normalized {
        case "antigravity", "agy", "antigravity-acp": return .antigravity
        case "codex", "codex-acp",
             "npx @agentclientprotocol/codex-acp",
             "npx @zed-industries/codex-acp": return .codex
        case "claude", "claude-agent-acp",
             "npx @agentclientprotocol/claude-agent-acp": return .claude
        case "qoderclicn", "qoderclicn --acp", "qwen", "qwen --acp": return .qoder
        case "kimi", "kimi acp": return .kimi
        case "cursor-agent", "cursor-agent acp": return .cursor
        case "codebuddy", "codebuddy --acp": return .codebuddy
        default: return nil
        }
    }
}

extension AIProviderUsageResponse {
    /// 快照里自带的 CLI 版本号。
    func version(for provider: AIProviderUsageProvider) -> String? {
        let raw: String?
        switch provider {
        case .codex: raw = codex?.version
        case .claude: raw = claude?.version
        case .antigravity: raw = antigravity?.version
        case .kimi: raw = kimi?.version
        case .qoder: raw = qoder?.version
        case .cursor: raw = cursor?.version
        case .codebuddy: raw = codebuddy?.version
        }
        return AIProviderUsageFormat.trimmed(raw)
    }
}

enum AIProviderUsageCache {
    static func invalidateCodex(namespace: String) {
        UserDefaults.standard.removeObject(forKey: key("aiProviderUsage_codex", namespace: namespace))
    }
    static func usage(provider: AIProviderUsageProvider, namespace: String) -> AIProviderUsageResponse? {
        guard let data = UserDefaults.standard.data(forKey: key("aiProviderUsage_\(provider.rawValue)", namespace: namespace)) else { return nil }
        return try? JSONDecoder().decode(AIProviderUsageResponse.self, from: data)
    }

    static func setUsage(_ usage: AIProviderUsageResponse, provider: AIProviderUsageProvider, namespace: String) {
        guard let data = try? JSONEncoder().encode(usage) else { return }
        UserDefaults.standard.set(data, forKey: key("aiProviderUsage_\(provider.rawValue)", namespace: namespace))
    }

    static func version(command: String, namespace: String) -> String {
        UserDefaults.standard.string(forKey: key("aiProviderVersion_\(command)", namespace: namespace)) ?? ""
    }

    static func setVersion(_ version: String, command: String, namespace: String) {
        let key = key("aiProviderVersion_\(command)", namespace: namespace)
        if version.isEmpty {
            UserDefaults.standard.removeObject(forKey: key)
        } else {
            UserDefaults.standard.set(version, forKey: key)
        }
    }

    private static func key(_ value: String, namespace: String) -> String {
        "\(namespace)|\(value)"
    }
}

/// “选择 AI 提供商”弹窗里一行的用量摘要：`text` 是单行文本（有数据时是版本号，
/// 没有数据时是“正在读取 / 读取失败”），`badges` 是额度类信息，单独占一行并自动折行。
/// `isFailure` 时 `text` 按警示色渲染。
struct AIProviderUsageSummaryLine: Equatable, Sendable {
    let text: String?
    let badges: [QuartetUsageBadge]
    let isFailure: Bool
    /// 失败时的完整错误原文（请求方法、URL、状态码、响应正文），供行内错误入口原样展示并复制。
    let detail: String?

    init(text: String?, badges: [QuartetUsageBadge] = [], isFailure: Bool = false, detail: String? = nil) {
        self.text = text
        self.badges = badges
        self.isFailure = isFailure
        self.detail = detail
    }
}

/// 一个待探测的 AI 提供商。`command` 就是 ACP 启动命令（`AIProviderSummary.type`），也是缓存键。
struct AIProviderUsageProbeTarget: Sendable, Hashable {
    let command: String
    let displayName: String

    init(command: String, displayName: String) {
        self.command = command
        self.displayName = displayName.isEmpty ? command : displayName
    }

    /// 只探测可用的 AI 提供商：不可用的行本身已经写着不可用原因，再探测一次只会白等超时。
    static func targets(_ aiProviders: [AIProviderSummary]) -> [AIProviderUsageProbeTarget] {
        var seen: Set<String> = []
        var targets: [AIProviderUsageProbeTarget] = []
        for aiProvider in aiProviders where aiProvider.available && !aiProvider.type.isEmpty {
            guard seen.insert(aiProvider.type).inserted else { continue }
            targets.append(AIProviderUsageProbeTarget(command: aiProvider.type, displayName: aiProvider.displayName))
        }
        return targets
    }
}

/// “选择 AI 提供商”弹窗副标题（版本号 + Usage）的数据源。
///
/// 弹窗一次要显示所有 AI 提供商，而版本号要 exec 一次 CLI、用量还可能在宿主机上拉起进程，
/// 所以策略是：先用聊天页用量条留下的本地缓存立即出字，再按 provider 去重、限并发刷新，
/// 同一个命令在 `refreshInterval` 内不重复探测。换服务地址时内存态整体作废。
@MainActor
final class AIProviderUsageSummaryStore: ObservableObject {
    /// 节流与内存缓存要跨弹窗多次打开复用，所以是全局单例。
    static let shared = AIProviderUsageSummaryStore()

    /// 单个 AI 提供商命令的探测结果。有 provider 的 AI 提供商版本号来自用量响应，
    /// 其余 AI 提供商只读版本接口。
    struct Entry: Sendable {
        var usage: AIProviderUsageResponse?
        var version = ""
        var loading = false
        var failure: APIError?
    }

    /// 一次探测：要么按 provider 拉用量（映射到同一 provider 的命令共用一次请求），
    /// 要么按命令读 CLI 版本。
    private struct ProbeJob: Sendable {
        let provider: AIProviderUsageProvider?
        let commands: [String]

        var versionCommand: String { commands[0] }
    }

    private struct ProbeResult: Sendable {
        let job: ProbeJob
        let usage: AIProviderUsageResponse?
        let version: String?
        let failure: APIError?
    }

    private static let refreshInterval: TimeInterval = 60
    /// 探测都落在宿主机上，放开并发会同时 fork 出一堆 CLI 进程。
    private static let maxConcurrentProbes = 3

    @Published private(set) var entries: [String: Entry] = [:]

    private var lastProbedAt: [String: Date] = [:]
    private var inFlight: Set<String> = []
    private var namespace = ""
    private var generation: UInt64 = 0

    func invalidateCodex(namespace: String) {
        AIProviderUsageCache.invalidateCodex(namespace: namespace)
        guard self.namespace == namespace else { return }
        generation &+= 1
        entries = [:]
        lastProbedAt = [:]
        inFlight = []
    }

    /// 弹窗打开时调用：先把本地缓存补进内存，再刷新过期的命令。
    /// 请求失败不占用节流窗口，所以“重试”就是再调一次本方法。
    func load(aiProviders: [AIProviderSummary], model: AppModel, force: Bool = false) async {
        await load(targets: AIProviderUsageProbeTarget.targets(aiProviders), model: model, force: force)
    }

    func load(targets: [AIProviderUsageProbeTarget], model: AppModel, force: Bool = false) async {
        let requestNamespace = model.serverAddress
        if requestNamespace != namespace {
            namespace = requestNamespace
            generation &+= 1
            entries = [:]
            lastProbedAt = [:]
            inFlight = []
        }
        guard !targets.isEmpty else { return }
        let requestGeneration = generation
        if model.isRunningUITests {
            applyUITestStub(targets: targets)
            return
        }
        restoreCache(targets)
        let client: APIClient
        do {
            client = try model.apiClient()
        } catch {
            guard requestGeneration == generation, requestNamespace == namespace else { return }
            // 服务地址本身不可用：错误直接落到对应行上，用户能看到全文也能点重试。
            recordFailure(targets: targets, error: error)
            return
        }
        await refresh(
            targets: targets,
            namespace: requestNamespace,
            generation: requestGeneration,
            client: client,
            force: force
        )
    }

    private func refresh(
        targets: [AIProviderUsageProbeTarget],
        namespace: String,
        generation: UInt64,
        client: APIClient,
        force: Bool
    ) async {
        guard generation == self.generation, namespace == self.namespace else { return }

        let jobs = plannedJobs(targets, force: force)
        guard !jobs.isEmpty else { return }
        beginProbing(jobs)
        defer { endProbing(jobs, generation: generation, namespace: namespace) }
        await runProbes(jobs, client: client, generation: generation, namespace: namespace)
    }

    private func recordFailure(targets: [AIProviderUsageProbeTarget], error: Error) {
        let failure = (error as? APIError)
            ?? APIError(summary: "AI 提供商用量加载失败", detail: String(describing: error))
        for target in targets {
            var entry = entries[target.command] ?? Entry()
            entry.loading = false
            entry.failure = failure
            entries[target.command] = entry
            lastProbedAt[target.command] = nil
        }
    }

    /// UI 测试不打真实后端：为套餐型 AI 提供商塞入完整用量，其余 AI 提供商提供占位版本号。
    private func applyUITestStub(targets: [AIProviderUsageProbeTarget]) {
        for target in targets {
            guard let provider = AIProviderUsageProvider.resolve(
                command: target.command,
                displayName: target.displayName
            ) else {
                entries[target.command] = Entry(version: "v1.0.0")
                continue
            }
            let now = Int64(Date().timeIntervalSince1970)
            let fiveHours = AIProviderUsageWindow(
                usedPercent: 36, limitWindowSeconds: 18_000,
                resetAfterSeconds: 5_400, resetAt: now + 5_400
            )
            let sevenDays = AIProviderUsageWindow(
                usedPercent: 62, limitWindowSeconds: 604_800,
                resetAfterSeconds: 172_800, resetAt: now + 172_800
            )
            let response = Self.uiTestUsage(
                provider: provider,
                now: now,
                fiveHours: fiveHours,
                sevenDays: sevenDays
            )
            entries[target.command] = Entry(usage: response)
        }
    }

    private static func uiTestUsage(
        provider: AIProviderUsageProvider,
        now: Int64,
        fiveHours: AIProviderUsageWindow,
        sevenDays: AIProviderUsageWindow
    ) -> AIProviderUsageResponse {
        switch provider {
        case .codex:
            AIProviderUsageResponse(
                code: 0, type: provider.rawValue,
                codex: CodexAIProviderUsage(
                    email: "developer@example.com", planType: "plus", version: "v0.144.0",
                    primaryWindow: fiveHours, secondaryWindow: sevenDays, spendLimit: nil, resetCredits: 2,
                    resetCreditExpiries: [now + 259_200, now + 604_800]
                )
            )
        case .claude:
            AIProviderUsageResponse(
                code: 0, type: provider.rawValue,
                claude: ClaudeAIProviderUsage(
                    planType: "max", rateLimitTier: "tier-1", version: "v2.1.202",
                    fiveHour: fiveHours, sevenDay: sevenDays, sevenDayOpus: nil,
                    weeklyScoped: nil, extraUsage: nil
                )
            )
        case .antigravity:
            AIProviderUsageResponse(
                code: 0, type: provider.rawValue,
                antigravity: AntigravityAIProviderUsage(
                    version: "v1.1.1", claudeWeekly: sevenDays, claude5h: fiveHours,
                    geminiWeekly: sevenDays, gemini5h: fiveHours
                )
            )
        case .kimi:
            AIProviderUsageResponse(
                code: 0, type: provider.rawValue,
                kimi: KimiAIProviderUsage(
                    version: "v0.1.0", parallelLimit: 4, weekly: sevenDays,
                    fiveHour: fiveHours,
                    total: AIProviderUsageWindow(
                        usedPercent: 41, limitWindowSeconds: 0,
                        resetAfterSeconds: 0, resetAt: 0
                    )
                )
            )
        case .qoder:
            AIProviderUsageResponse(
                code: 0, type: provider.rawValue,
                qoder: QoderAIProviderUsage(
                    version: "v1.0.48", planType: "personal_professional_trial",
                    unit: "credits", total: 1_000, used: 325, remaining: 675,
                    usedPercent: 32.5, expiresAt: now + 1_209_600, quotaExceeded: false
                )
            )
        case .cursor:
            AIProviderUsageResponse(
                code: 0, type: provider.rawValue,
                cursor: CursorAIProviderUsage(
                    version: "v2026.09.08", membershipType: "pro",
                    primaryWindow: sevenDays, secondaryWindow: fiveHours,
                    tertiaryWindow: nil, grokBotWindow: nil
                )
            )
        case .codebuddy:
            AIProviderUsageResponse(
                code: 0, type: provider.rawValue,
                codebuddy: CodeBuddyAIProviderUsage(
                    version: "v2.6.0", username: "developer", quotaText: "1400",
                    costText: "625.7965", quota: 1_400, cost: 625.7965,
                    remaining: 774.2035, usedPercent: 44.7
                )
            )
        }
    }

    /// 行内摘要：AI 提供商行直接传 `AIProviderSummary`，命令与显示名的取法全局一致。
    func summary(aiProvider: AIProviderSummary) -> AIProviderUsageSummaryLine? {
        summary(command: aiProvider.type, displayName: aiProvider.displayName.isEmpty ? aiProvider.type : aiProvider.displayName)
    }

    /// 副标题内容。没有任何可显示内容（既没缓存也没在读）时返回 nil，行内不占位。
    func summary(command: String, displayName: String) -> AIProviderUsageSummaryLine? {
        guard let entry = entries[command] else { return nil }

        var version: String?
        var badges: [QuartetUsageBadge] = []
        if let provider = AIProviderUsageProvider.resolve(command: command, displayName: displayName),
           let usage = entry.usage {
            version = usage.version(for: provider)
            badges = Self.usageBadges(provider: provider, usage: usage)
        }
        // provider 没给版本号（未开启额度看板、或本身不带版本）时退回版本探测的结果。
        if version == nil { version = AIProviderUsageFormat.trimmed(entry.version) }

        if version == nil, badges.isEmpty {
            if entry.loading {
                return AIProviderUsageSummaryLine(text: "正在读取版本与用量…".localizedForApp)
            }
            if let failure = entry.failure {
                return AIProviderUsageSummaryLine(
                    text: String(
                        format: "版本与用量读取失败：%@".localizedForApp,
                        failure.summary
                    ),
                    isFailure: true,
                    detail: Self.failureDetail(command: command, failure: failure)
                )
            }
            return nil
        }

        // 有旧数据时刷新失败不清空：行尾已经有警示按钮和重试按钮，这里照常显示读到过的内容。
        return AIProviderUsageSummaryLine(
            text: version,
            badges: badges,
            detail: entry.failure.map { Self.failureDetail(command: command, failure: $0) }
        )
    }

    /// 行内只放一句摘要，完整错误原文交给错误详情弹窗，一个字都不裁。
    private static func failureDetail(command: String, failure: APIError) -> String {
        [command, failure.summary, "", failure.detail].joined(separator: "\n")
    }

    private func restoreCache(_ targets: [AIProviderUsageProbeTarget]) {
        for target in targets where entries[target.command] == nil {
            var entry = Entry()
            if let provider = AIProviderUsageProvider.resolve(command: target.command, displayName: target.displayName) {
                entry.usage = AIProviderUsageCache.usage(provider: provider, namespace: namespace)
            } else {
                entry.version = AIProviderUsageCache.version(command: target.command, namespace: namespace)
            }
            entries[target.command] = entry
        }
    }

    /// 按 provider（没有 provider 时按命令）分组，只保留还需要刷新的那几组。
    private func plannedJobs(_ targets: [AIProviderUsageProbeTarget], force: Bool) -> [ProbeJob] {
        var keys: [String] = []
        var providers: [String: AIProviderUsageProvider?] = [:]
        var commands: [String: [String]] = [:]

        for target in targets {
            let provider = AIProviderUsageProvider.resolve(command: target.command, displayName: target.displayName)
            let key = provider.map { "usage:\($0.rawValue)" } ?? "version:\(target.command)"
            if commands[key] == nil {
                keys.append(key)
                providers[key] = provider
                commands[key] = []
            }
            if !(commands[key] ?? []).contains(target.command) {
                commands[key]?.append(target.command)
            }
        }

        return keys.compactMap { key in
            guard let list = commands[key], !list.isEmpty else { return nil }
            guard !list.contains(where: inFlight.contains) else { return nil }
            guard force || list.contains(where: isDue) else { return nil }
            return ProbeJob(provider: providers[key] ?? nil, commands: list)
        }
    }

    private func isDue(_ command: String) -> Bool {
        guard let stamp = lastProbedAt[command] else { return true }
        return Date().timeIntervalSince(stamp) >= Self.refreshInterval
    }

    private func beginProbing(_ jobs: [ProbeJob]) {
        for command in jobs.flatMap(\.commands) {
            inFlight.insert(command)
            var entry = entries[command] ?? Entry()
            entry.loading = true
            // 重试期间先撤掉上一次的失败，行内立刻变成“正在读取”，避免重试看起来没反应。
            entry.failure = nil
            entries[command] = entry
        }
    }

    private func endProbing(_ jobs: [ProbeJob], generation: UInt64, namespace: String) {
        guard generation == self.generation, namespace == self.namespace else { return }
        for command in jobs.flatMap(\.commands) {
            inFlight.remove(command)
            guard var entry = entries[command] else { continue }
            entry.loading = false
            entries[command] = entry
        }
    }

    private func runProbes(
        _ jobs: [ProbeJob],
        client: APIClient,
        generation: UInt64,
        namespace: String
    ) async {
        var next = 0
        await withTaskGroup(of: ProbeResult.self) { group in
            while next < jobs.count, next < Self.maxConcurrentProbes {
                let job = jobs[next]
                group.addTask { await Self.probe(job: job, client: client) }
                next += 1
            }
            while let result = await group.next() {
                guard generation == self.generation, namespace == self.namespace else {
                    group.cancelAll()
                    return
                }
                apply(result, namespace: namespace)
                guard !Task.isCancelled, next < jobs.count else { continue }
                let job = jobs[next]
                group.addTask { await Self.probe(job: job, client: client) }
                next += 1
            }
        }
    }

    private nonisolated static func probe(job: ProbeJob, client: APIClient) async -> ProbeResult {
        do {
            if let provider = job.provider {
                do {
                    let response = try await client.aiProviderUsage(provider: provider.rawValue)
                    guard response.version(for: provider) != nil else {
                        // 用量快照可能缺少版本号，单独尝试读取 CLI 版本。
                        let probe = try? await client.aiProviderVersion(command: job.versionCommand)
                        return ProbeResult(
                            job: job,
                            usage: response,
                            version: probe.map { AIProviderUsageFormat.trimmed($0.version) ?? "" },
                            failure: nil
                        )
                    }
                    return ProbeResult(job: job, usage: response, version: nil, failure: nil)
                } catch {
                    // Quota access can fail independently (expired OAuth, provider
                    // outage). Still ask the lightweight version endpoint so the
                    // AI Provider row keeps its useful local-version information.
                    let version = try? await client.aiProviderVersion(command: job.versionCommand).version
                    let failure = (error as? APIError)
                        ?? APIError(summary: "AI 提供商用量加载失败", detail: String(describing: error))
                    return ProbeResult(job: job, usage: nil, version: version, failure: failure)
                }
            }
            let response = try await client.aiProviderVersion(command: job.versionCommand)
            return ProbeResult(
                job: job,
                usage: nil,
                version: response.version?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "",
                failure: nil
            )
        } catch let error as APIError {
            return ProbeResult(job: job, usage: nil, version: nil, failure: error)
        } catch {
            return ProbeResult(
                job: job,
                usage: nil,
                version: nil,
                failure: APIError(summary: "AI 提供商用量加载失败", detail: String(describing: error))
            )
        }
    }

    private func apply(_ result: ProbeResult, namespace: String) {
        for command in result.job.commands {
            var entry = entries[command] ?? Entry()
            entry.loading = false
            entry.failure = result.failure
            if let usage = result.usage { entry.usage = usage }
            if let version = result.version { entry.version = version }
            entries[command] = entry
            // 失败不占用节流窗口：下次打开弹窗仍然重试，成功了才开始计时。
            lastProbedAt[command] = result.failure == nil ? Date() : nil
        }

        // 成功结果写回和聊天页用量条共用的本地缓存。
        if let provider = result.job.provider, let usage = result.usage {
            AIProviderUsageCache.setUsage(usage, provider: provider, namespace: namespace)
        }
        if let version = result.version {
            AIProviderUsageCache.setVersion(version, command: result.job.versionCommand, namespace: namespace)
        }
    }

    /// 每个 provider 的额度角标：先套餐、后额度，顺序与聊天页用量条一致。
    /// 版本号不在这里 —— 它跟着命令走在副标题那一行（“先版本号、再套餐 / 额度”的展示约定）。
    private static func usageBadges(provider: AIProviderUsageProvider, usage: AIProviderUsageResponse) -> [QuartetUsageBadge] {
        switch provider {
        case .codex:
            guard let value = usage.codex else { return [] }
            var badges: [QuartetUsageBadge] = []
            if let plan = AIProviderUsageFormat.codexPlan(value.planType) {
                badges.append(QuartetUsageBadge(id: "codex.plan", text: plan))
            }
            if let spend = value.spendLimit {
                badges.append(CodexSpendDisplay(spend, locale: AppLanguage.currentLocale).badge)
            }
            if let window = value.primaryWindow { badges.append(windowBadge(id: "codex.primary", window: window)) }
            if let window = value.secondaryWindow { badges.append(windowBadge(id: "codex.secondary", window: window)) }
            if !value.hasQuotaDetails {
                badges.append(QuartetUsageBadge(id: "codex.unavailable", text: "暂未提供用量".localizedForApp))
            }
            if value.resetCredits > 0 {
                badges.append(QuartetUsageBadge(
                    id: "codex.reset",
                    label: "重置".localizedForApp,
                    text: String(value.resetCredits)
                ))
            }
            return badges
        case .claude:
            guard let value = usage.claude else { return [] }
            var badges: [QuartetUsageBadge] = []
            if let plan = AIProviderUsageFormat.plan(value.planType) {
                badges.append(QuartetUsageBadge(id: "claude.plan", text: plan))
            }
            if let window = value.fiveHour { badges.append(windowBadge(id: "claude.5h", label: "5h", window: window)) }
            if let window = value.sevenDay { badges.append(windowBadge(id: "claude.7d", label: "7d", window: window)) }
            if let window = value.sevenDayOpus {
                badges.append(windowBadge(id: "claude.opus", label: "Opus", window: window))
            }
            for (index, window) in (value.weeklyScoped ?? []).enumerated() {
                badges.append(windowBadge(id: "claude.scoped.\(index)", label: window.label, window: window.window))
            }
            if let extra = value.extraUsage, extra.enabled {
                let currency = AIProviderUsageFormat.trimmed(extra.currency) ?? "USD"
                let used = extra.usedCredits.map(AIProviderUsageFormat.credits) ?? "—"
                let text = extra.monthlyLimit
                    .map { "\(used) / \(AIProviderUsageFormat.credits($0)) \(currency)" }
                    ?? "\(used) \(currency)"
                badges.append(QuartetUsageBadge(
                    id: "claude.extra",
                    label: "额外用量".localizedForApp,
                    text: text
                ))
            }
            return badges
        case .antigravity:
            guard let value = usage.antigravity else { return [] }
            // agy 的窗口不带 limit_window_seconds，5h / 7d 由 bucket 本身的语义写死。
            // 只有一组额度时归属 Gemini，即使数据放在 Claude 字段里。
            return [
                groupBadge(
                    id: "agy.claude",
                    name: value.gemini5h != nil || value.geminiWeekly != nil ? "Claude" : "Gemini",
                    windows: [("5h", value.claude5h), ("7d", value.claudeWeekly)]
                ),
                groupBadge(id: "agy.gemini", name: "Gemini", windows: [("5h", value.gemini5h), ("7d", value.geminiWeekly)])
            ].compactMap { $0 }
        case .kimi:
            guard let value = usage.kimi else { return [] }
            var badges: [QuartetUsageBadge] = []
            if let window = value.fiveHour { badges.append(windowBadge(id: "kimi.5h", window: window)) }
            if let window = value.weekly { badges.append(windowBadge(id: "kimi.weekly", window: window)) }
            if let window = value.total {
                badges.append(windowBadge(id: "kimi.total", label: "Σ", window: window))
            }
            return badges
        case .qoder:
            guard let value = usage.qoder else { return [] }
            var badges = [QuartetUsageBadge(
                id: "qoder.credits",
                label: value.unit?.lowercased() == "credits" ? "Credits" : "额度".localizedForApp,
                text: "\(AIProviderUsageFormat.credits(value.used)) / \(AIProviderUsageFormat.credits(value.total))",
                percent: value.usedPercent
            )]
            if value.quotaExceeded {
                badges.append(QuartetUsageBadge(id: "qoder.exceeded", text: "额度已用尽".localizedForApp, percent: 100))
            }
            return badges
        case .cursor:
            guard let value = usage.cursor else { return [] }
            var badges: [QuartetUsageBadge] = []
            if let plan = AIProviderUsageFormat.plan(value.membershipType) {
                badges.append(QuartetUsageBadge(id: "cursor.plan", text: plan))
            }
            let lanes: [(String, String, AIProviderUsageWindow?)] = [
                ("cursor.total", "总量".localizedForApp, value.primaryWindow),
                ("cursor.auto", "Auto", value.secondaryWindow),
                ("cursor.api", "API", value.tertiaryWindow),
                ("cursor.grok", "Grok", value.grokBotWindow)
            ]
            for (id, label, window) in lanes {
                guard let window else { continue }
                badges.append(windowBadge(id: id, label: label, window: window))
            }
            return badges
        case .codebuddy:
            guard let value = usage.codebuddy else { return [] }
            let cost = value.cost.map(AIProviderUsageFormat.cny) ?? AIProviderUsageFormat.trimmed(value.costText)
            let quota = value.quota.map(AIProviderUsageFormat.cny) ?? AIProviderUsageFormat.trimmed(value.quotaText)
            guard let cost else { return [] }
            // 额度是 “-” 这类特殊状态时只报已用金额，不拿它做百分比。
            return [QuartetUsageBadge(
                id: "codebuddy.month",
                label: "本月".localizedForApp,
                text: quota.map { "\(cost) / \($0)" } ?? cost,
                percent: value.usedPercent
            )]
        }
    }

    private static func windowBadge(id: String, label: String? = nil, window: AIProviderUsageWindow) -> QuartetUsageBadge {
        let resolved = label ?? (window.durationLabel.isEmpty ? "额度".localizedForApp : window.durationLabel)
        return QuartetUsageBadge(id: id, label: resolved, text: window.percentLabel, percent: window.usedPercent)
    }

    /// 同一个模型组的多个窗口合成一枚角标：组名只写一次，每个百分比各自着色。
    private static func groupBadge(
        id: String,
        name: String,
        windows: [(String, AIProviderUsageWindow?)]
    ) -> QuartetUsageBadge? {
        let items = windows.compactMap { label, window -> QuartetUsageBadge.Item? in
            guard let window else { return nil }
            return QuartetUsageBadge.Item("\(label) \(window.percentLabel)", percent: window.usedPercent)
        }
        return items.isEmpty ? nil : QuartetUsageBadge(id: id, label: name, items: items)
    }
}

extension QuartetChoice {
    static func composerModel(_ model: AIProviderModel) -> QuartetChoice {
        let name = model.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return QuartetChoice(id: model.modelId, title: name.isEmpty ? model.modelId : name, detail: model.description)
    }

    /// 所有 AI 提供商选择器共用的一行：
    /// 副标题只补充标题里没有的信息（命令、不可用原因）加上 CLI 版本号，额度类信息另起一行，
    /// 读取失败时行尾出现错误详情和重试入口。
    static func aiProvider(
        id: String,
        title: String,
        command: String? = nil,
        note: String? = nil,
        disabled: Bool = false,
        usage: AIProviderUsageSummaryLine?,
        retry: @escaping () -> Void
    ) -> QuartetChoice {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let details = [command, note]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && $0 != trimmedTitle }
        return QuartetChoice(
            id: id,
            title: title,
            detail: details.isEmpty ? nil : details.joined(separator: " · "),
            footnote: usage?.text,
            footnoteIsFailure: usage?.isFailure ?? false,
            badges: usage?.badges ?? [],
            footnoteDetail: usage?.detail,
            // 只有读失败的行才需要重试，正常行不摆多余按钮。
            footnoteRetry: usage?.detail == nil ? nil : retry,
            disabled: disabled
        )
    }
}

struct AIProviderUsageDetail: Identifiable {
    let id = UUID()
    let title: String
    let lines: [String]
}

private extension CodexSpendDisplay {
    var badge: QuartetUsageBadge {
        var items = [QuartetUsageBadge.Item(summary)]
        if let percentLabel {
            items.append(QuartetUsageBadge.Item(percentLabel, percent: usedPercent))
        }
        return QuartetUsageBadge(id: "codex.spend", items: items)
    }
}

struct AIProviderUsageStrip: View {
    @EnvironmentObject private var appModel: AppModel
    @Environment(\.locale) private var locale

    let command: String
    let displayName: String
    var showsPercentages = false
    var refreshKey: Int64? = nil
    var allowsCodexAccountSwitch = false

    @State private var usage: AIProviderUsageResponse?
    @State private var version = ""
    @State private var loading = false
    @State private var requestError: APIError?
    @State private var detail: AIProviderUsageDetail?
    @State private var showsCodexAccountSwitcher = false

    private var provider: AIProviderUsageProvider? {
        AIProviderUsageProvider.resolve(command: command, displayName: displayName)
    }

    private var identity: String {
        "\(appModel.serverAddress):\(provider?.rawValue ?? "version"):\(command):\(provider == .codex ? appModel.codexAccountGeneration : 0):\(refreshKey ?? 0)"
    }

    var body: some View {
        let layout = provider == .codex || showsPercentages
            ? AnyLayout(WrappingHStack(spacing: 5, rowAlignment: .center))
            : AnyLayout(HStackLayout(spacing: 5))
        layout {
            usageContent

            if loading {
                ProgressView()
                    .controlSize(.mini)
                    .tint(QuartetTheme.secondaryText)
                    .accessibilityLabel("正在获取 AI 提供商用量")
            } else {
                Button {
                    Task { await refresh() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.chat(.detail, weight: .semibold))
                        .foregroundStyle(QuartetTheme.secondaryText.opacity(0.72))
                        .frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("刷新 AI 提供商用量")
            }

            if let requestError {
                Button {
                    appModel.present(requestError)
                } label: {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.chat(.detail, weight: .semibold))
                        .foregroundStyle(QuartetTheme.failed)
                        .frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("查看 AI 提供商用量错误")
            }
        }
        .padding(.leading, 4)
        .accessibilityElement(children: .contain)
        .task(id: identity) {
            restoreCache()
            if appModel.isRunningUITests {
                version = "v1.0.0"
                return
            }
            await refresh()
        }
        .sheet(isPresented: $showsCodexAccountSwitcher) {
            CodexAccountSwitchSheet()
                .presentationDetents([.medium, .large])
                .quartetSheetStyle()
        }
        .popover(item: $detail, attachmentAnchor: .rect(.bounds), arrowEdge: .bottom) { value in
            VStack(alignment: .leading, spacing: 6) {
                Text(value.title)
                    .font(.chat(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                ForEach(Array(value.lines.enumerated()), id: \.offset) { _, line in
                    Text(line)
                        .font(.chat(.compact, design: .monospaced))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
            }
            .padding(12)
            .background(QuartetTheme.surface)
            .presentationCompactAdaptation(.popover)
            .presentationBackground(QuartetTheme.surface)
        }
    }

    @ViewBuilder
    private var usageContent: some View {
        if let provider, let usage {
            if usage.version(for: provider) == nil, !version.isEmpty {
                versionLabel(version)
            }
            switch provider {
            case .codex:
                codexContent(usage.codex)
            case .claude:
                if let value = usage.claude { claudeContent(value) }
            case .antigravity:
                if let value = usage.antigravity { antigravityContent(value) }
            case .kimi:
                if let value = usage.kimi { kimiContent(value) }
            case .qoder:
                if let value = usage.qoder { qoderContent(value) }
            case .cursor:
                if let value = usage.cursor { cursorContent(value) }
            case .codebuddy:
                if let value = usage.codebuddy { codebuddyContent(value) }
            }
        } else {
            if !version.isEmpty { versionLabel(version) }
            if provider == .codex { codexPlan(nil) }
        }
    }

    private func codexContent(_ value: CodexAIProviderUsage?) -> some View {
        Group {
            if let version = displayValue(value?.version) { versionLabel(version) }
            codexPlan(value?.planType)
            if let value {
                if !value.hasQuotaDetails {
                    Text("暂未提供用量".localized(in: locale))
                        .font(.chat(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
                CodexUsageIndicators(usage: value, identifierPrefix: "chat-codex", spendIdentifier: "chat-codex-spend-limit", showsPercentages: showsPercentages)
            }
        }
    }

    @ViewBuilder
    private func codexPlan(_ planType: String?) -> some View {
        let plan = AIProviderUsageFormat.codexPlan(planType, locale: locale)
        if allowsCodexAccountSwitch, appModel.can("ai-provider.manage") {
            Button {
                showsCodexAccountSwitcher = true
            } label: {
                planLabel(plan ?? "Codex 账号".localized(in: locale), showsChevron: true)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("切换 Codex 账号")
            .accessibilityValue(plan ?? "")
            .accessibilityIdentifier("composer-codex-account-switcher")
        } else if let plan {
            planLabel(plan)
        }
    }

    private func claudeContent(_ value: ClaudeAIProviderUsage) -> some View {
        Group {
            if let version = displayValue(value.version) { versionLabel(version) }
            if let window = value.fiveHour { usageRing(label: "5h", window: window) }
            if let window = value.sevenDay { usageRing(label: "7d", window: window) }
            if let window = value.sevenDayOpus { usageRing(label: "Opus", window: window) }
            ForEach(Array((value.weeklyScoped ?? []).enumerated()), id: \.offset) { _, window in
                usageRing(label: window.label, window: window.window)
            }
        }
    }

    private func antigravityContent(_ value: AntigravityAIProviderUsage) -> some View {
        HStack(spacing: 5) {
            if let version = displayValue(value.version) { versionLabel(version) }
            HStack(spacing: 3) {
                if value.claude5h != nil || value.claudeWeekly != nil {
                    antigravityQuotaGroup(
                        name: value.gemini5h != nil || value.geminiWeekly != nil ? "Claude" : "Gemini",
                        windows: [("5h", value.claude5h), ("7d", value.claudeWeekly)]
                    )
                }
                if value.gemini5h != nil || value.geminiWeekly != nil {
                    antigravityQuotaGroup(
                        name: "Gemini",
                        windows: [("5h", value.gemini5h), ("7d", value.geminiWeekly)]
                    )
                }
            }
        }
        .fixedSize(horizontal: true, vertical: true)
    }

    private func kimiContent(_ value: KimiAIProviderUsage) -> some View {
        Group {
            if let version = displayValue(value.version) { versionLabel(version) }
            if let window = value.weekly { usageRing(label: windowLabel(window), window: window) }
            if let window = value.fiveHour { usageRing(label: windowLabel(window), window: window) }
            if let window = value.total {
                usageRing(
                    label: "Σ",
                    percent: window.usedPercent,
                    color: usageColor(window.usedPercent),
                    detail: AIProviderUsageDetail(
                        title: "累计额度 \(window.percentLabel)",
                        lines: value.parallelLimit.map { ["并发上限 \($0)"] } ?? []
                    )
                )
            }
        }
    }

    private func qoderContent(_ value: QoderAIProviderUsage) -> some View {
        Group {
            if let version = displayValue(value.version) { versionLabel(version) }
            Button {
                var lines: [String] = []
                if let plan = displayValue(value.planType) {
                    lines.append(plan.split(separator: "_").map { $0.capitalized }.joined(separator: " "))
                }
                if let expiresAt = value.expiresAt, expiresAt > 0 {
                    lines.append(AppLanguage.localizedFormat("%@ 到期", AIProviderUsageFormat.quotaDate(expiresAt, includesDate: true)))
                }
                if value.quotaExceeded { lines.append("额度已用尽") }
                detail = AIProviderUsageDetail(
                    title: "已用 \(credits(value.used)) / \(credits(value.total))",
                    lines: lines
                )
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "dollarsign.circle")
                        .font(.chat(.detail, weight: .medium))
                    Text(credits(value.used))
                        .font(.chat(.detail, weight: .bold))
                        .foregroundStyle(usageColor(value.usedPercent))
                    Text("/ \(credits(value.total))")
                        .foregroundStyle(QuartetTheme.secondaryText.opacity(0.75))
                    GeometryReader { proxy in
                        ZStack(alignment: .leading) {
                            Capsule().fill(QuartetTheme.divider)
                            Capsule()
                                .fill(usageColor(value.usedPercent))
                                .frame(width: proxy.size.width * min(max(value.usedPercent, 0), 100) / 100)
                        }
                    }
                    .frame(width: 38, height: 4)
                }
                .font(.chat(.detail))
                .foregroundStyle(QuartetTheme.secondaryText)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Qoder 已用 \(credits(value.used))，总额度 \(credits(value.total))")
        }
    }

    /// Cursor 的一条通道。窗口为空（账号没有该通道）时整条不出现。
    private struct UsageLane: Identifiable {
        let id: String
        let label: String
        let window: AIProviderUsageWindow

        init?(id: String, label: String, window: AIProviderUsageWindow?) {
            guard let window else { return nil }
            self.id = id
            self.label = label
            self.window = window
        }
    }

    /// Cursor 的通道用词（总量 / Auto / API / Grok）塞不进 22pt 的圆环，改成横向胶囊：
    /// 名字和百分比都直接读得到，重置时间仍在点开的浮层里。
    private func cursorContent(_ value: CursorAIProviderUsage) -> some View {
        let lanes = [
            UsageLane(id: "total", label: "总量".localizedForApp, window: value.primaryWindow),
            UsageLane(id: "auto", label: "Auto", window: value.secondaryWindow),
            UsageLane(id: "api", label: "API", window: value.tertiaryWindow),
            UsageLane(id: "grok", label: "Grok", window: value.grokBotWindow)
        ].compactMap { $0 }
        return WrappingHStack(spacing: 4, rowAlignment: .center) {
            if let version = displayValue(value.version) { versionLabel(version) }
            if let plan = AIProviderUsageFormat.plan(value.membershipType) { planLabel(plan) }
            ForEach(lanes) { lane in
                lanePill(label: lane.label, window: lane.window)
            }
        }
    }

    private func codebuddyContent(_ value: CodeBuddyAIProviderUsage) -> some View {
        let cost = value.cost.map(AIProviderUsageFormat.cny) ?? displayValue(value.costText)
        let quota = value.quota.map(AIProviderUsageFormat.cny) ?? displayValue(value.quotaText)
        let color = value.usedPercent.map { usageColor($0) } ?? QuartetTheme.primaryText
        return Group {
            if let version = displayValue(value.version) { versionLabel(version) }
            if let cost {
                Button {
                    var lines: [String] = []
                    if let quota {
                        lines.append("\("本月已用".localizedForApp) \(cost) / \(quota)")
                    }
                    // 额度为 “-” 之类的特殊状态：说明清楚为什么只有已用金额、没有百分比。
                    if value.quota == nil {
                        lines.append("额度处于特殊状态，仅显示已用金额".localizedForApp)
                    }
                    if let username = displayValue(value.username) { lines.append(username) }
                    detail = AIProviderUsageDetail(title: "CodeBuddy · \("本月".localizedForApp)", lines: lines)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "creditcard")
                            .font(.chat(.detail, weight: .medium))
                        Text(cost)
                            .font(.chat(.detail, weight: .bold))
                            .monospacedDigit()
                            .foregroundStyle(color)
                        if let quota {
                            Text("/ \(quota)")
                                .monospacedDigit()
                                .foregroundStyle(QuartetTheme.secondaryText.opacity(0.75))
                        }
                        if let percent = value.usedPercent {
                            ZStack(alignment: .leading) {
                                Capsule().fill(QuartetTheme.divider)
                                Capsule()
                                    .fill(color)
                                    .frame(width: max(2, 38 * min(max(percent, 0), 100) / 100))
                            }
                            .frame(width: 38, height: 4)
                        }
                    }
                    .font(.chat(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(
                    "CodeBuddy \("本月已用".localizedForApp) \(cost)" + (quota.map { " / \($0)" } ?? "")
                )
            }
        }
    }

    private func planLabel(_ value: String, showsChevron: Bool = false) -> some View {
        HStack(spacing: 4) {
            Text(value).lineLimit(1)
            if showsChevron {
                Image(systemName: "chevron.down")
                    .font(.chat(.micro, weight: .semibold))
                    .accessibilityHidden(true)
            }
        }
        .font(.chat(.compact, weight: .semibold))
        .foregroundStyle(QuartetTheme.secondaryText)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(QuartetTheme.elevated, in: Capsule())
        .accessibilityLabel("\("套餐".localizedForApp) \(value)")
    }

    private func lanePill(label: String, window: AIProviderUsageWindow) -> some View {
        let color = usageColor(window.usedPercent)
        return Button {
            detail = AIProviderUsageDetail(title: "\(label) \(window.percentLabel)", lines: resetLines(window))
        } label: {
            HStack(spacing: 4) {
                Text(label)
                    .font(.chat(.compact, weight: .medium))
                    .foregroundStyle(QuartetTheme.secondaryText)
                Text(window.percentLabel)
                    .font(.chat(.compact, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(color)
            }
            .lineLimit(1)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(QuartetTheme.elevated, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(label)，\("已用".localizedForApp) \(window.percentLabel)")
    }

    private func versionLabel(_ value: String) -> some View {
        Text(value)
            .font(.chat(.detail, weight: .medium, design: .monospaced))
            .foregroundStyle(QuartetTheme.secondaryText.opacity(0.74))
            .lineLimit(1)
            .accessibilityLabel("AI 提供商版本 \(value)")
    }

    private func antigravityQuotaGroup(
        name: String,
        windows: [(String, AIProviderUsageWindow?)]
    ) -> some View {
        let visibleWindows = windows.compactMap { label, window in
            window.map { (label, $0) }
        }
        let usedLabel = "已用".localizedForApp
        let detailLines = visibleWindows.map { label, window in
            "\(label)  \(window.percentLabel) · \(formatReset(window)) \("重置".localizedForApp)"
        }
        let accessibilityValue = visibleWindows
            .map { "\($0.0) \($0.1.percentLabel)" }
            .joined(separator: "，")

        return Button {
            detail = AIProviderUsageDetail(
                title: "\(name) · \(usedLabel)",
                lines: detailLines
            )
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Text(name)
                        .font(.chat(.compact, weight: .semibold))
                        .foregroundStyle(QuartetTheme.primaryText)
                    Spacer(minLength: 2)
                    Text(usedLabel)
                        .font(.chat(.compact, weight: .medium))
                        .foregroundStyle(QuartetTheme.secondaryText.opacity(0.72))
                }

                ForEach(Array(visibleWindows.enumerated()), id: \.offset) { _, item in
                    antigravityWindowRow(label: item.0, window: item.1)
                }
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 4)
            .frame(width: 90, alignment: .leading)
            .background(QuartetTheme.elevated.opacity(0.72), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(QuartetTheme.divider, lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .frame(width: 90)
        .frame(minHeight: 44)
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name)，\(usedLabel)，\(accessibilityValue)")
        .accessibilityHint("查看重置时间".localizedForApp)
    }

    private func antigravityWindowRow(label: String, window: AIProviderUsageWindow) -> some View {
        let color = usageColor(window.usedPercent)
        return HStack(spacing: 4) {
            Text(label)
                .font(.chat(.compact, weight: .medium, design: .monospaced))
                .foregroundStyle(QuartetTheme.secondaryText.opacity(0.78))
                .frame(width: 17, alignment: .leading)
            Text(window.percentLabel)
                .font(.chat(.detail, weight: .semibold, design: .monospaced))
                .foregroundStyle(color)
                .frame(width: 27, alignment: .trailing)
            ZStack(alignment: .leading) {
                Capsule().fill(QuartetTheme.divider)
                Capsule()
                    .fill(color)
                    .frame(
                        width: max(2, 23 * min(max(window.usedPercent, 0), 100) / 100)
                    )
            }
            .frame(width: 23, height: 3)
        }
    }

    private func usageRing(label: String, window: AIProviderUsageWindow) -> some View {
        usageRing(
            label: label,
            percent: window.usedPercent,
            color: usageColor(window.usedPercent),
            detail: AIProviderUsageDetail(
                title: "\(label) · \(AIProviderUsageFormat.usedLabel(window.percentLabel, locale: locale))",
                lines: resetLines(window)
            )
        )
    }

    private func usageRing(label: String, percent: Double, color: Color, detail value: AIProviderUsageDetail) -> some View {
        Button { detail = value } label: {
            HStack(spacing: 4) {
                UsageRing(percent: percent, color: color, diameter: 22) {
                    Text(label)
                        .font(.chat(.compact, weight: .semibold, design: .monospaced))
                        .foregroundStyle(color)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                }
                if showsPercentages {
                    Text(AIProviderUsageFormat.percent(percent, locale: locale))
                        .font(.chat(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .monospacedDigit()
                }
            }
            .frame(minWidth: showsPercentages ? 44 : nil, minHeight: showsPercentages ? 44 : nil)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(value.title)，\(value.lines.joined(separator: "，"))")
    }

    private func restoreCache() {
        requestError = nil
        usage = provider.flatMap {
            AIProviderUsageCache.usage(provider: $0, namespace: appModel.serverAddress)
        }
        version = AIProviderUsageCache.version(command: command, namespace: appModel.serverAddress)
    }

    private func refresh() async {
        let requestIdentity = identity
        loading = true
        requestError = nil
        defer { if requestIdentity == identity { loading = false } }

        do {
            if let provider {
                let response = try await appModel.apiClient().aiProviderUsage(provider: provider.rawValue)
                try Task.checkCancellation()
                guard requestIdentity == identity else { return }
                usage = response
                AIProviderUsageCache.setUsage(response, provider: provider, namespace: appModel.serverAddress)
                // 用量快照可能缺少版本号，单独尝试读取 CLI 版本。
                if response.version(for: provider) == nil {
                    try? await refreshVersionOnly()
                }
            } else {
                let response = try await appModel.apiClient().aiProviderVersion(command: command)
                try Task.checkCancellation()
                guard requestIdentity == identity else { return }
                version = response.version?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                AIProviderUsageCache.setVersion(version, command: command, namespace: appModel.serverAddress)
            }
        } catch is CancellationError {
            return
        } catch let error as APIError {
            guard requestIdentity == identity else { return }
            if provider != nil {
                do {
                    try await refreshVersionOnly()
                } catch is CancellationError {
                    return
                } catch {
                    // The quota error remains the primary failure shown to the
                    // user; the best-effort version fallback is supplementary.
                }
            }
            guard requestIdentity == identity else { return }
            requestError = error
        } catch {
            guard requestIdentity == identity else { return }
            if provider != nil {
                do {
                    try await refreshVersionOnly()
                } catch is CancellationError {
                    return
                } catch {
                    // Keep the original quota error below.
                }
            }
            guard requestIdentity == identity else { return }
            requestError = APIError(summary: "AI 提供商用量加载失败", detail: String(describing: error))
        }
    }

    private func refreshVersionOnly() async throws {
        let requestIdentity = identity
        let response = try await appModel.apiClient().aiProviderVersion(command: command)
        try Task.checkCancellation()
        guard requestIdentity == identity else { return }
        version = response.version?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        AIProviderUsageCache.setVersion(version, command: command, namespace: appModel.serverAddress)
    }

    private func usageColor(_ percent: Double) -> Color {
        if percent >= 80 { return QuartetTheme.failed }
        if percent >= 50 { return QuartetTheme.warning }
        return QuartetTheme.success
    }

    private func windowLabel(_ window: AIProviderUsageWindow) -> String {
        let label = window.durationLabel
        return label.isEmpty ? "\(max(0, window.limitWindowSeconds))s" : label
    }

    private func formatReset(_ window: AIProviderUsageWindow) -> String {
        let seconds = window.resetTimestamp ?? Int64(Date().timeIntervalSince1970)
        return AIProviderUsageFormat.quotaDate(seconds, includesDate: window.limitWindowSeconds >= 86_400)
    }

    /// 浮层里的重置时间。窗口本身没有重置语义（累计额度池）时没有这一行。
    private func resetLines(_ window: AIProviderUsageWindow) -> [String] {
        guard window.resetAt > 0 || window.resetAfterSeconds > 0 else { return [] }
        return ["\(formatReset(window)) \("重置".localizedForApp)"]
    }

    private func credits(_ value: Double) -> String { AIProviderUsageFormat.credits(value) }

    private func displayValue(_ value: String?) -> String? { AIProviderUsageFormat.trimmed(value) }
}
