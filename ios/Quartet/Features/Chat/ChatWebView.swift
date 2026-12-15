import Foundation
import SwiftUI
import UIKit

struct ChatWebDestination: Identifiable {
    enum CopyTarget {
        case filePath(String)
        case webLink(URL)

        var value: String {
            switch self {
            case let .filePath(path):
                path
            case let .webLink(url):
                url.absoluteString
            }
        }

        var buttonTitle: String {
            switch self {
            case .filePath:
                "复制路径"
            case .webLink:
                "复制链接"
            }
        }

        var copiedAnnouncement: String {
            switch self {
            case .filePath:
                "文件路径已复制"
            case .webLink:
                "Web 链接已复制"
            }
        }
    }

    let id = UUID()
    let url: URL
    let title: String
    let copyTarget: CopyTarget
}

/// 与 Web `MessageItem` 保持一致的聊天链接判定和文件路径转换。
enum ChatLinkTarget {
    static let fileScheme = "quartet-file"

    private static let fileLocationSuffix = #"(?:#L(\d+)(?:-L?(\d+))?(?:C\d+)?|:(\d+)(?:-(\d+))?(?::\d+)?)$"#
    private static let fileLocationExpression = try! NSRegularExpression(pattern: fileLocationSuffix)
    private static let localPathExpression = try! NSRegularExpression(
        pattern: #"(?<![\p{L}\p{M}\p{N}_./%+-])[\p{L}\p{M}\p{N}_./%+-]*\.[a-zA-Z][a-zA-Z0-9_-]*(?::\d+(?:-\d+)?(?::\d+)?|#L\d+(?:-L?\d+)?(?:C\d+)?)?(?![\p{L}\p{M}\p{N}_/%+-]|\.[\p{L}\p{M}\p{N}_/%+-])"#
    )

    static func fileLinkURL(for target: String) -> URL? {
        var components = URLComponents()
        components.scheme = fileScheme
        components.host = "open"
        components.queryItems = [URLQueryItem(name: "target", value: target)]
        return components.url
    }

    static func fileTarget(from url: URL) -> String? {
        if url.isFileURL {
            let host = url.host?.lowercased() ?? ""
            guard host.isEmpty || host == "localhost",
                  let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath,
                  path.hasPrefix("/") else { return nil }
            if let fragment = url.fragment, matches(#"^L\d+(?:-L?\d+)?(?:C\d+)?$"#, in: fragment) {
                return path + "#" + fragment
            }
            return path
        }

        guard url.scheme?.lowercased() == fileScheme,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        return components.queryItems?.first(where: { $0.name == "target" })?.value
    }

    static func isLocalFileTarget(_ rawTarget: String) -> Bool {
        let target = rawTarget.replacingOccurrences(of: #"\/"#, with: "/")
        let clean = target.replacingOccurrences(of: fileLocationSuffix, with: "", options: .regularExpression)
        guard !clean.hasPrefix("//"), !matches(#"^[a-zA-Z][a-zA-Z0-9+.-]*:"#, in: clean) else { return false }
        let basename = clean.split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? ""
        let isDotfile = matches(#"^\.[a-zA-Z][\w.-]*$"#, in: basename)
        let hasFileExtension = matches(#"^.+\.[a-zA-Z]\w*$"#, in: basename)
        guard hasFileExtension || isDotfile else { return false }

        if clean.hasPrefix("/") || clean.hasPrefix("./") || clean.hasPrefix("../") { return true }
        if isDotfile { return true }
        return matches(#"^[\p{L}\p{M}\p{N}_%][\p{L}\p{M}\p{N}_./%+-]*\.[a-zA-Z]"#, in: clean)
    }

    static func normalizeFileTarget(_ rawTarget: String) -> String {
        let path = rawTarget
            .replacingOccurrences(of: #"\/"#, with: "/")
            .replacingOccurrences(of: fileLocationSuffix, with: "", options: .regularExpression)
        return path.removingPercentEncoding ?? path
    }

    static func fileLineRange(for target: String) -> (line: Int, endLine: Int?)? {
        guard let match = fileLocationExpression.firstMatch(in: target, range: NSRange(target.startIndex..., in: target)) else {
            return nil
        }
        func lineNumber(at group: Int) -> Int? {
            guard let range = Range(match.range(at: group), in: target), let number = Int(target[range]), number > 0 else {
                return nil
            }
            return number
        }
        guard let line = lineNumber(at: 1) ?? lineNumber(at: 3) else { return nil }
        return (line, lineNumber(at: 2) ?? lineNumber(at: 4))
    }

    static func fileDisplayLabel(_ label: String, target: String) -> String {
        let decoded = target.removingPercentEncoding ?? target
        guard let basename = decoded.split(separator: "/").last else { return label }
        let name = basename.replacingOccurrences(of: #"[\r\n\t]"#, with: " ", options: .regularExpression)
        return label == target || label == "@\(target)" || label == "@\(name)" ? name : label
    }

    static func resolvedFilePath(target: String, workdir: String?) -> String? {
        let filePath = normalizeFileTarget(target).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !filePath.isEmpty else { return nil }
        if filePath.hasPrefix("/") {
            return URL(fileURLWithPath: filePath).standardizedFileURL.path
        }
        guard let workdir = workdir?.trimmingCharacters(in: .whitespacesAndNewlines),
              !workdir.isEmpty else {
            return nil
        }
        return URL(fileURLWithPath: workdir, isDirectory: true)
            .appendingPathComponent(filePath)
            .standardizedFileURL
            .path
    }

    /// `jobID` 只在从某个 Job 打开文件时才带上：文件浏览这类没有 Job 上下文的入口留空，
    /// 与 Web 端 `buildFilePreviewUrl` 的行为一致。
    static func filePreviewURL(baseURL: URL, path: String, jobID: String = "", lineRange: (line: Int, endLine: Int?)? = nil) -> URL? {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            return nil
        }
        components.fragment = nil
        var items = [
            URLQueryItem(name: "view", value: "file-preview"),
            URLQueryItem(name: "path", value: path)
        ]
        if !jobID.isEmpty {
            items.append(URLQueryItem(name: "jobId", value: jobID))
        }
        if let lineRange {
            items.append(URLQueryItem(name: "line", value: String(lineRange.line)))
            if let endLine = lineRange.endLine {
                items.append(URLQueryItem(name: "endLine", value: String(endLine)))
            }
        }
        components.queryItems = items
        // URLSearchParams on the preview page treats an unescaped + as a space.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return components.url
    }

    static func normalizedFileShareURL(_ url: URL) -> URL {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems,
              items.first(where: { $0.name == "view" })?.value == "file-preview",
              let token = items.first(where: { $0.name == "fileShareToken" })?.value,
              !token.isEmpty,
              items.contains(where: { $0.name == "path" }) else {
            return url
        }
        components.queryItems = items.filter { $0.name != "path" }
        return components.url ?? url
    }

    /// 把普通 Markdown 链接中的文件路径和正文里的裸文件路径都标成内部文件链接。
    static func decorateFileLinks(in attributed: inout AttributedString) {
        let markdownLinks = attributed.runs.compactMap { run -> (Range<AttributedString.Index>, URL)? in
            guard let link = run.link else { return nil }
            return (run.range, link)
        }
        for (range, link) in markdownLinks where isLocalFileTarget(link.absoluteString) {
            attributed[range].link = fileLinkURL(for: link.absoluteString)
        }

        let visibleText = String(attributed.characters)
        // Foundation flattens Markdown blocks without inserting a separator.
        let pathRanges = attributed.runs[\.presentationIntent].flatMap { _, range -> [NSRange] in
            guard let lower = String.Index(range.lowerBound, within: visibleText),
                  let upper = String.Index(range.upperBound, within: visibleText) else { return [] }
            let block = String(visibleText[lower..<upper])
            let offset = lower.utf16Offset(in: visibleText)
            return localPathExpression.matches(in: block, range: NSRange(block.startIndex..., in: block)).map { match in
                NSRange(location: offset + match.range.location, length: match.range.length)
            }
        }
        for pathRange in pathRanges {
            guard let stringRange = Range(pathRange, in: visibleText) else { continue }
            let target = String(visibleText[stringRange])
            var start = stringRange.lowerBound
            if target.hasPrefix("/"), start > visibleText.startIndex {
                let previous = visibleText.index(before: start)
                if visibleText[previous] == "@" { start = previous }
            }
            guard isLocalFileTarget(target),
                  let lower = AttributedString.Index(start, within: attributed),
                  let upper = AttributedString.Index(stringRange.upperBound, within: attributed) else {
                continue
            }
            let range = lower..<upper
            let alreadySemantic = attributed[range].runs.contains { run in
                run.link != nil || run.inlinePresentationIntent?.contains(.code) == true
            }
            guard !alreadySemantic else { continue }
            attributed[range].link = fileLinkURL(for: target)
        }
    }

    private static func matches(_ pattern: String, in value: String) -> Bool {
        value.range(of: pattern, options: .regularExpression) != nil
    }
}

/// `OpenURLAction` 必须保持稳定，避免聊天时间线每次重绘都生成新动作、连带重建所有气泡。
@MainActor
final class ChatLinkOpener {
    var presentError: ((APIError) -> Void)?
    var presentDestination: ((ChatWebDestination) -> Void)?

    private var baseURL: URL?
    private var workdir: String?
    private var jobID = ""
    private var canReadFiles = false

    private(set) lazy var action = OpenURLAction { [weak self] url in
        self?.open(url)
        return .handled
    }

    func configure(baseURL: URL?, workdir: String?, jobID: String, canReadFiles: Bool) {
        self.baseURL = baseURL
        self.workdir = workdir
        self.jobID = jobID
        self.canReadFiles = canReadFiles
    }

    private func open(_ url: URL) {
        if let target = ChatLinkTarget.fileTarget(from: url) {
            openFile(target)
            return
        }

        let destinationURL: URL?
        if let scheme = url.scheme?.lowercased(), !scheme.isEmpty {
            destinationURL = ["http", "https"].contains(scheme) ? url : nil
        } else if let baseURL {
            destinationURL = URL(string: url.absoluteString, relativeTo: baseURL)?.absoluteURL
        } else {
            destinationURL = nil
        }

        guard let destinationURL,
              let scheme = destinationURL.scheme?.lowercased(),
              ["http", "https"].contains(scheme) else {
            presentError?(APIError(
                summary: "链接已拦截",
                detail: "仅允许在 App 内打开 http/https 链接。\n当前链接：\n\(url.absoluteString)"
            ))
            return
        }
        let previewURL = ChatLinkTarget.normalizedFileShareURL(destinationURL)
        presentDestination?(ChatWebDestination(
            url: previewURL,
            title: previewURL.host ?? "网页",
            copyTarget: .webLink(previewURL)
        ))
    }

    private func openFile(_ target: String) {
        guard canReadFiles else {
            presentError?(APIError(
                summary: "无法预览文件",
                detail: "当前账号缺少 file.read 权限。\n文件路径：\n\(target)"
            ))
            return
        }
        guard let path = ChatLinkTarget.resolvedFilePath(target: target, workdir: workdir) else {
            presentError?(APIError(
                summary: "无法解析文件路径",
                detail: "相对文件路径需要当前 Job 的工作目录。\n文件路径：\n\(target)\n工作目录：\n\(workdir ?? "<empty>")"
            ))
            return
        }
        guard let baseURL,
              let previewURL = ChatLinkTarget.filePreviewURL(
                baseURL: baseURL, path: path, jobID: jobID, lineRange: ChatLinkTarget.fileLineRange(for: target)
              ) else {
            presentError?(APIError(
                summary: "无法生成文件 URL",
                detail: "Quartet 服务地址或文件预览 URL 无效。\n服务地址：\n\(baseURL?.absoluteString ?? "<empty>")\n文件路径：\n\(path)\nJob ID：\n\(jobID)"
            ))
            return
        }
        presentDestination?(ChatWebDestination(
            url: previewURL,
            title: URL(fileURLWithPath: path).lastPathComponent,
            copyTarget: .filePath(path)
        ))
    }
}

struct ChatWebViewPage: View {
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false
    @State private var resetCopyFeedbackTask: Task<Void, Never>?

    let destination: ChatWebDestination
    let onError: (APIError) -> Void
    /// 文件浏览把这颗按钮接到 App 内的文本编辑器上。聊天正文里的文件链接不传，
    /// 保持纯预览。
    var onEdit: (() -> Void)? = nil

    private var isFilePreview: Bool {
        if case .filePath = destination.copyTarget { return true }
        return false
    }

    var body: some View {
        QuartetWebView(url: destination.url, allowsElementFullscreen: isFilePreview, onError: onError)
            .ignoresSafeArea(.container, edges: .bottom)
            .quartetNavigationTitle(destination.title)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                .sharedBackgroundVisibility(.hidden)
                // 文件预览页已经在正文工具栏里提供「复制内容」和「复制路径」，
                // 原生导航栏只保留编辑入口。普通网页没有这套正文工具栏，继续在
                // 导航栏提供复制 URL。
                if !isFilePreview {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { copyDestination() } label: {
                            Label(
                                copied ? "已复制" : destination.copyTarget.buttonTitle,
                                systemImage: copied ? "checkmark" : "doc.on.doc"
                            )
                        }
                        .accessibilityLabel(copied ? destination.copyTarget.copiedAnnouncement : destination.copyTarget.buttonTitle)
                        .accessibilityHint(copyAccessibilityHint)
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
                if let onEdit {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { onEdit() } label: {
                            Image(systemName: "square.and.pencil")
                                .font(.quartet(.regular, weight: .semibold))
                                .foregroundStyle(QuartetTheme.accent)
                                .frame(width: 30, height: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("编辑")
                        .accessibilityHint("在 App 内编辑这个文件的内容")
                        .accessibilityIdentifier("file-preview-edit")
                    }
                    .sharedBackgroundVisibility(.hidden)
                }
            }
            .onDisappear {
                resetCopyFeedbackTask?.cancel()
            }
    }

    private var copyAccessibilityHint: String {
        switch destination.copyTarget {
        case .filePath:
            "复制当前预览文件的完整路径"
        case .webLink:
            "复制当前打开的 Web 链接"
        }
    }

    private func copyDestination() {
        UIPasteboard.general.string = destination.copyTarget.value
        copied = true
        UIAccessibility.post(notification: .announcement, argument: destination.copyTarget.copiedAnnouncement)
        resetCopyFeedbackTask?.cancel()
        resetCopyFeedbackTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            copied = false
        }
    }
}
