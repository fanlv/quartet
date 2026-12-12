import Foundation
import SwiftUI
import UIKit

struct WorkspaceDirectoryToolbarButton: View {
    let workspaceTitle: String
    let workspaceRoot: String?
    let identifier: String
    var width: CGFloat = 30

    @State private var presentsDirectory = false

    var body: some View {
        Button {
            presentsDirectory = true
        } label: {
            Image(systemName: "folder")
                .font(.quartet(.regular, weight: .semibold))
                .foregroundStyle(QuartetTheme.accent)
                .frame(width: width, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("查看当前工作空间目录".localizedForApp)
        .accessibilityHint(workspaceRoot ?? "当前工作空间没有可浏览的目录。".localizedForApp)
        .accessibilityIdentifier(identifier)
        .sheet(isPresented: $presentsDirectory) {
            WorkspaceDirectoryBrowserView(
                workspaceTitle: workspaceTitle,
                workspaceRoot: workspaceRoot ?? ""
            )
            .id(workspaceRoot)
            .quartetSheetStyle()
        }
    }
}

/// 工作空间目录浏览弹窗。
struct WorkspaceDirectoryBrowserView: View {
    @EnvironmentObject private var model: AppModel

    let workspaceTitle: String
    let workspaceRoot: String

    @State private var routes: [WorkspaceDirectoryRoute] = []
    @State private var fileDestination: WorkspaceFileDestination?
    /// 文件保存成功后 +1，触发已经打开的目录列表重新读取。
    @State private var directoryReloadToken = 0

    private var normalizedRoot: String {
        workspaceRoot.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        NavigationStack(path: $routes) {
            rootContent
                .background(QuartetTheme.canvas)
                .quartetNavigationTitle(workspaceTitle)
                .navigationDestination(for: WorkspaceDirectoryRoute.self) { route in
                    directoryView(route.path)
                        .quartetNavigationTitle(route.name)
                        .quartetPlainNavigationBackButton()
                }
        }
        .environment(\.workspaceDirectoryReloadToken, directoryReloadToken)
        .fullScreenCover(item: $fileDestination) { destination in
            NavigationStack {
                WorkspaceFilePage(
                    destination: destination,
                    onError: { model.present($0) },
                    onSaved: { directoryReloadToken += 1 }
                )
            }
            .quartetSheetStyle()
        }
    }

    private var rootContent: some View {
        Group {
            if !model.can("file.read") {
                ContentUnavailableView {
                    Label("无法浏览文件".localizedForApp, systemImage: "lock.fill")
                        .font(.quartet(.control, weight: .semibold))
                } description: {
                    Text("当前账号缺少 file.read 权限，无法读取工作空间目录。".localizedForApp)
                        .font(.quartet(.detail))
                }
            } else if normalizedRoot.isEmpty {
                ContentUnavailableView {
                    Label("工作空间没有工作目录".localizedForApp, systemImage: "folder.badge.questionmark")
                        .font(.quartet(.control, weight: .semibold))
                } description: {
                    Text("当前工作空间没有可浏览的目录。".localizedForApp)
                        .font(.quartet(.detail))
                }
            } else {
                directoryView(normalizedRoot)
            }
        }
    }

    private func directoryView(_ path: String) -> some View {
        WorkspaceDirectoryView(
            directory: path,
            onOpenFile: openFile,
            onOpenParent: { openParent($0, from: path) }
        )
    }

    private func openParent(_ parent: String, from directory: String) {
        guard directory == (routes.last?.path ?? normalizedRoot) else { return }
        if !routes.isEmpty, parent == (routes.dropLast().last?.path ?? normalizedRoot) {
            routes.removeLast()
        } else {
            routes.append(WorkspaceDirectoryRoute(path: parent))
        }
    }

    private func openFile(_ filePath: String) {
        do {
            let baseURL = try model.apiClient().baseURL
            guard let previewURL = ChatLinkTarget.filePreviewURL(baseURL: baseURL, path: filePath) else {
                throw APIError(
                    summary: "无法生成文件 URL",
                    detail: "Quartet 服务地址或文件预览 URL 无效。\n服务地址：\n\(baseURL.absoluteString)\n文件路径：\n\(filePath)"
                )
            }
            fileDestination = WorkspaceFileDestination(path: filePath, previewURL: previewURL)
        } catch {
            model.present(error)
        }
    }
}

/// 目录下钻的导航值：只带绝对路径，标题从最后一段推导。
struct WorkspaceDirectoryRoute: Hashable {
    let path: String

    var name: String {
        path.split(separator: "/", omittingEmptySubsequences: true).last.map(String.init) ?? path
    }
}

/// 目录列表的重读信号。文件行上带着大小和修改时间，App 内保存过文件之后不重读，
/// 关掉编辑器看到的还是保存前的数字。浮层里的编辑器与目录列表之间没有直接引用，
/// 所以用环境值把这个信号下发给导航栈里已经打开的每一层目录。
private struct WorkspaceDirectoryReloadTokenKey: EnvironmentKey {
    static let defaultValue = 0
}

extension EnvironmentValues {
    var workspaceDirectoryReloadToken: Int {
        get { self[WorkspaceDirectoryReloadTokenKey.self] }
        set { self[WorkspaceDirectoryReloadTokenKey.self] = newValue }
    }
}

/// 单层目录列表：目录行下钻到下一层，文件行交给外层打开预览。
private struct WorkspaceDirectoryView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.workspaceDirectoryReloadToken) private var reloadToken

    let directory: String
    let onOpenFile: (String) -> Void
    let onOpenParent: (String) -> Void

    @State private var listedPath: String?
    @State private var parentPath: String?
    @State private var directories: [String] = []
    @State private var files: [DirectoryFileEntry] = []
    @State private var isLoading = true
    @State private var error: PresentedError?
    @State private var requestGeneration = 0
    @State private var downloadingPath: String?
    @State private var exportRequest: WorkspaceFileExport?

    private var currentPath: String {
        listedPath ?? directory
    }

    private var isEmptyDirectory: Bool {
        directories.isEmpty && files.isEmpty
    }

    private var entryCountSummary: String {
        AppLanguage.localizedFormat(
            "%lld 个目录 · %lld 个文件",
            Int64(directories.count),
            Int64(files.count)
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            locationHeader

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    directoryContent
                }
                .padding(.bottom, 18)
            }
            .refreshable { await load() }
        }
        .background(QuartetTheme.canvas)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await load() }
                } label: {
                    Group {
                        if isLoading {
                            ProgressView()
                                .controlSize(.small)
                                .tint(QuartetTheme.accent)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.quartet(.control, weight: .semibold))
                                .foregroundStyle(QuartetTheme.accent)
                        }
                    }
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isLoading)
                .accessibilityLabel("刷新".localizedForApp)
                .accessibilityIdentifier("files-refresh")
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .task(id: directory) { await load() }
        .onChange(of: reloadToken) { _, _ in
            Task { await load() }
        }
        .sheet(item: $exportRequest) { request in
            WorkspaceFileExportPicker(url: request.url) {
                finishExport()
            }
        }
    }

    @ViewBuilder
    private var directoryContent: some View {
        if let parentPath {
            WorkspaceBrowserRow(
                title: "..",
                detail: parentPath,
                systemImage: "folder",
                tint: QuartetTheme.secondaryText,
                showsDivider: !isEmptyDirectory,
                path: parentPath,
                pathKind: .directory,
                actionAccessibilityLabel: "返回上级目录".localizedForApp,
                onOpen: { onOpenParent(parentPath) }
            )
            .accessibilityIdentifier("files-parent-directory")
        }

        if let error {
            WorkspaceBrowserErrorCard(error: error) {
                Task { await load() }
            }
            .padding(.horizontal, 18)
            .padding(.top, 10)
        }

        if !isEmptyDirectory {
            entryRows
        } else if isLoading {
            loadingCard
        } else if error == nil {
            emptyCard
        }
    }

    private var locationHeader: some View {
        WorkspaceBrowserLocationHeader(
            path: currentPath,
            detail: error == nil && !isLoading ? entryCountSummary : nil
        )
        .accessibilityIdentifier("files-location-card")
    }

    @ViewBuilder
    private var entryRows: some View {
        ForEach(directories, id: \.self) { name in
            let path = Self.join(currentPath, name)
            WorkspaceBrowserRow(
                title: name,
                detail: nil,
                systemImage: "folder.fill",
                tint: QuartetTheme.running,
                showsDivider: name != directories.last || !files.isEmpty,
                path: path,
                pathKind: .directory,
                actionAccessibilityLabel: AppLanguage.localizedFormat("打开目录 %@", name),
                navigationRoute: WorkspaceDirectoryRoute(path: path)
            )
            .accessibilityIdentifier("files-directory-\(name)")
        }

        ForEach(files) { file in
            let path = Self.join(currentPath, file.name)
            WorkspaceBrowserRow(
                title: file.name,
                detail: fileDetail(file),
                systemImage: "doc.text.fill",
                tint: QuartetTheme.secondaryText,
                showsDivider: file.id != files.last?.id,
                path: path,
                pathKind: .file,
                actionAccessibilityLabel: AppLanguage.localizedFormat("打开文件 %@", file.name),
                onOpen: { onOpenFile(path) },
                isDownloading: downloadingPath == path,
                downloadDisabled: downloadingPath != nil || exportRequest != nil,
                onDownload: { Task { await download(path: path, name: file.name) } }
            )
            .accessibilityIdentifier("files-file-\(file.name)")
        }
    }

    private var loadingCard: some View {
        HStack(spacing: 10) {
            ProgressView().tint(QuartetTheme.accent)
            Text("正在读取目录…".localizedForApp)
                .font(.quartet(.detail))
                .foregroundStyle(QuartetTheme.secondaryText)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 34)
        .accessibilityIdentifier("files-loading")
    }

    private var emptyCard: some View {
        ContentUnavailableView {
            Label("当前目录为空".localizedForApp, systemImage: "folder")
                .font(.quartet(.control, weight: .semibold))
        } description: {
            Text("这个目录下没有子目录或文件。".localizedForApp)
                .font(.quartet(.detail))
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 22)
        .accessibilityIdentifier("files-empty")
    }

    private func download(path: String, name: String) async {
        guard downloadingPath == nil, exportRequest == nil else { return }
        downloadingPath = path
        defer { downloadingPath = nil }
        do {
            let url = try await model.apiClient().downloadWorkspaceFile(path: path, fileName: name)
            exportRequest = WorkspaceFileExport(url: url)
        } catch {
            model.present(error)
        }
    }

    /// 导出对话框关闭后清理下载到临时目录的文件。
    private func finishExport() {
        if let url = exportRequest?.url {
            try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
        }
        exportRequest = nil
    }

    private func load() async {
        guard !Task.isCancelled else { return }
        requestGeneration += 1
        let generation = requestGeneration
        let connectionGeneration = model.currentConnectionGeneration
        isLoading = true
        error = nil
        defer {
            if generation == requestGeneration {
                isLoading = false
            }
        }

        do {
            let listing = try await model.apiClient().listDirectory(path: directory, includeAncestors: true)
            guard generation == requestGeneration,
                  connectionGeneration == model.currentConnectionGeneration,
                  !Task.isCancelled else { return }
            listedPath = listing.current
            parentPath = listing.parent.flatMap { $0.isEmpty || $0 == listing.current ? nil : $0 }
            directories = listing.dirs.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
            files = listing.files.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        } catch is CancellationError {
            return
        } catch let caught {
            guard generation == requestGeneration,
                  connectionGeneration == model.currentConnectionGeneration,
                  !Task.isCancelled else { return }
            if let apiError = caught as? APIError {
                error = PresentedError(title: apiError.summary, detail: apiError.detail)
            } else {
                error = PresentedError(title: "目录读取失败", detail: String(describing: caught))
            }
        }
    }

    /// 目录列表每一行都会用到这两个 formatter，复用同一份避免逐行重建。
    @MainActor
    private static let modTimeParser = ISO8601DateFormatter()

    @MainActor
    private static let modTimeFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = .autoupdatingCurrent
        formatter.timeZone = .autoupdatingCurrent
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        return formatter
    }()

    private func fileDetail(_ file: DirectoryFileEntry) -> String {
        let size = ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file)
        guard let date = Self.modTimeParser.date(from: file.modTime) else { return size }
        return "\(size) · \(Self.modTimeFormatter.string(from: date))"
    }

    private static func join(_ parent: String, _ child: String) -> String {
        parent.hasSuffix("/") ? parent + child : parent + "/" + child
    }
}

/// 文件页与路径选择器共用的目录列表表头。第一行说明列表语义与条目数量，第二行显示
/// 当前路径；进入子目录后再用一行提示浏览边界。表头保持扁平，便于滚动时固定在列表顶部。
struct WorkspaceBrowserLocationHeader: View {
    let path: String
    var title = "当前目录"
    var systemImage = "folder.fill"
    var pathKind: WorkspaceBrowserPathKind = .directory
    var workspaceRoot: String? = nil
    var workspaceRootTitle = "当前工作空间"
    var detail: String? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 7) {
                Image(systemName: systemImage)
                    .font(.quartet(.compact, weight: .semibold))
                    .foregroundStyle(QuartetTheme.accent)
                    .accessibilityHidden(true)

                Text(title.localizedForApp)
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .layoutPriority(1)

                Spacer(minLength: 6)

                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.quartet(.compact, weight: .medium, design: .monospaced))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .lineLimit(1)
                        .minimumScaleFactor(0.78)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(QuartetTheme.elevated.opacity(0.72))

            HStack(alignment: .center, spacing: 4) {
                Text(path)
                    .font(.quartet(.compact, weight: .medium, design: .monospaced))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .textSelection(.enabled)
                    .lineLimit(2)
                    .truncationMode(.middle)
                    .frame(maxWidth: .infinity, alignment: .leading)

                WorkspacePathCopyButton(path: path, kind: pathKind)
            }
            .padding(.leading, 16)
            .padding(.trailing, 6)
            .padding(.vertical, 3)
            .frame(minHeight: 48)

            if let workspaceRoot, workspaceRoot != path {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Image(systemName: "arrow.turn.up.left")
                        .font(.quartet(.tiny, weight: .semibold))
                        .accessibilityHidden(true)
                    Text(workspaceRootTitle.localizedForApp)
                        .font(.quartet(.compact, weight: .semibold))
                    Text(workspaceRoot)
                        .font(.quartet(.compact, design: .monospaced))
                        .textSelection(.enabled)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .foregroundStyle(QuartetTheme.secondaryText)
                .padding(.horizontal, 16)
                .padding(.bottom, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(QuartetTheme.surface)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(QuartetTheme.divider)
                .frame(height: 1)
        }
        .zIndex(1)
        .accessibilityElement(children: .contain)
    }
}

/// 与首页 Job 行一致的连续列表项：整行使用 surface，项目之间只用分隔线，不使用卡片描边。
struct WorkspaceBrowserRow: View {
    let title: String
    let detail: String?
    let systemImage: String
    let tint: Color
    let showsDivider: Bool
    let path: String
    let pathKind: WorkspaceBrowserPathKind
    let actionAccessibilityLabel: String
    var actionDisabled = false
    var navigationRoute: WorkspaceDirectoryRoute? = nil
    var onOpen: (() -> Void)? = nil
    var isDownloading = false
    var downloadDisabled = false
    var onDownload: (() -> Void)? = nil

    var body: some View {
        HStack(spacing: 0) {
            mainAction

            WorkspacePathCopyButton(path: path, kind: pathKind)
                .padding(.leading, 4)

            if onDownload != nil {
                Button(action: { onDownload?() }) {
                    Group {
                        if isDownloading {
                            ProgressView()
                                .controlSize(.small)
                                .tint(QuartetTheme.accent)
                        } else {
                            Image(systemName: "square.and.arrow.down")
                                .font(.quartet(.detail, weight: .semibold))
                                .foregroundStyle(QuartetTheme.accent)
                        }
                    }
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isDownloading || downloadDisabled)
                .accessibilityLabel((isDownloading ? "正在下载文件" : "下载文件").localizedForApp)
                .accessibilityHint(path)
                .accessibilityIdentifier("files-download-\(title)")
            }

            Image(systemName: "chevron.right")
                .font(.quartet(.compact, weight: .bold))
                .foregroundStyle(QuartetTheme.secondaryText.opacity(0.72))
                .frame(width: 18)
                .padding(.leading, 2)
                .padding(.trailing, 14)
                .accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .background(QuartetTheme.surface)
        .overlay(alignment: .bottom) {
            if showsDivider {
                Divider()
                    .overlay(QuartetTheme.divider)
                    .padding(.leading, 62)
            }
        }
    }

    @ViewBuilder
    private var mainAction: some View {
        if let navigationRoute {
            NavigationLink(value: navigationRoute) { rowLabel }
                .buttonStyle(.plain)
                .disabled(actionDisabled)
                .accessibilityLabel(actionAccessibilityLabel)
        } else {
            Button(action: { onOpen?() }) { rowLabel }
                .buttonStyle(.plain)
                .disabled(actionDisabled || onOpen == nil)
                .accessibilityLabel(actionAccessibilityLabel)
        }
    }

    private var rowLabel: some View {
        HStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 34, height: 34)
                .background(tint.opacity(0.1), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.quartet(.control, weight: .medium))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .lineLimit(2)
                    .truncationMode(.middle)

                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(.quartet(.compact, design: .monospaced))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.leading, 16)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// 目录列表与文件编辑器共用的失败卡片：标题取错误摘要，正文原样保留后端返回的全文
/// 并允许选中复制，底部提供重试。
struct WorkspaceBrowserErrorCard: View {
    let error: PresentedError
    let onRetry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(error.title.localizedForApp, systemImage: "exclamationmark.triangle.fill")
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.failed)

            Text(error.detail)
                .font(.quartet(.compact, design: .monospaced))
                .foregroundStyle(QuartetTheme.primaryText)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)

            Button(action: onRetry) {
                Label("重试".localizedForApp, systemImage: "arrow.clockwise")
                    .font(.quartet(.control, weight: .semibold))
            }
            .buttonStyle(.plain)
            .foregroundStyle(QuartetTheme.accent)
        }
        .padding(15)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(QuartetTheme.failed.opacity(0.08), in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.failed.opacity(0.22)))
        .accessibilityIdentifier("files-error")
    }
}

enum WorkspaceBrowserPathKind {
    case directory
    case file

    var copyLabel: String {
        switch self {
        case .directory: "复制目录地址".localizedForApp
        case .file: "复制文件地址".localizedForApp
        }
    }

    var copiedAnnouncement: String {
        switch self {
        case .directory: "目录地址已复制".localizedForApp
        case .file: "文件地址已复制".localizedForApp
        }
    }
}

/// 一次待导出的工作区文件下载：临时文件 URL + 用于驱动 `.sheet(item:)` 的身份。
private struct WorkspaceFileExport: Identifiable {
    let id = UUID()
    let url: URL
}

/// 把已下载到临时目录的文件交给系统「存储到文件」对话框保存。
///
/// 这里刻意不用 SwiftUI 的 `fileExporter(isPresented:item:...)`：它要求 `Transferable`
/// 给出非空的 `suggestedFileName`，而 `FileRepresentation` 默认没有文件名，导出时会在
/// `-[NSFileWrapper setPreferredFilename:]` 抛异常把 App 打崩。导出模式的
/// `UIDocumentPickerViewController` 直接用文件自身的名字，不受这个约束。
private struct WorkspaceFileExportPicker: UIViewControllerRepresentable {
    let url: URL
    let onFinish: @MainActor () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onFinish: onFinish)
    }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIDocumentPickerViewController, context: Context) {}

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        private let onFinish: @MainActor () -> Void

        init(onFinish: @escaping @MainActor () -> Void) {
            self.onFinish = onFinish
        }

        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            Task { @MainActor in onFinish() }
        }

        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
            Task { @MainActor in onFinish() }
        }
    }
}

struct WorkspacePathCopyButton: View {
    let path: String
    let kind: WorkspaceBrowserPathKind

    @State private var copied = false
    @State private var feedbackTask: Task<Void, Never>?

    var body: some View {
        Button(action: copyPath) {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(copied ? QuartetTheme.running : QuartetTheme.accent)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(path.isEmpty)
        .accessibilityLabel(copied ? kind.copiedAnnouncement : kind.copyLabel)
        .accessibilityHint(path)
        .onDisappear {
            feedbackTask?.cancel()
            feedbackTask = nil
        }
    }

    private func copyPath() {
        guard !path.isEmpty else { return }
        UIPasteboard.general.string = path
        copied = true
        UIAccessibility.post(notification: .announcement, argument: kind.copiedAnnouncement)
        feedbackTask?.cancel()
        feedbackTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            guard !Task.isCancelled else { return }
            copied = false
        }
    }
}
