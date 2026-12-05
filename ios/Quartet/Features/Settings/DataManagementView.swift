import SwiftUI
import UIKit

@MainActor
struct DataManagementView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase

    @State private var report: StorageOverview?
    @State private var reportConnection: Connection?
    @State private var revision = 0
    @State private var refreshRequested = false
    @State private var isLoading = true
    @State private var loadError = ""
    @State private var cleanupNotice: AIProviderSettingsMessage?
    @State private var confirmation: [StorageItem] = []
    @State private var confirmsCleanup = false
    @State private var cleaningIDs: [String] = []
    @State private var copiedPath: String?
    @State private var historyTarget: StorageHistoryTarget?

    private struct Connection: Equatable {
        let address: String
        let revision: UInt64
    }

    private struct Scan: Equatable {
        let connection: Connection
        let revision: Int
        let phase: ScenePhase
    }

    private var connection: Connection {
        Connection(address: model.serverAddress, revision: model.connectionRevision)
    }

    private var scanRequest: Scan { Scan(connection: connection, revision: revision, phase: scenePhase) }
    private var isCleaning: Bool { !cleaningIDs.isEmpty }
    private var isRefreshing: Bool { reportConnection == connection && report?.refreshing == true && loadError.isEmpty }

    var body: some View {
        Group {
            if let report, reportConnection == connection {
                content(report)
            } else if !loadError.isEmpty && reportConnection == connection {
                AIProviderSettingsLoadFailure(detail: loadError) { reload() }
            } else {
                AIProviderSettingsLoadingView(title: "正在统计存储占用…")
            }
        }
        .background(QuartetTheme.canvas)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { reload(refresh: report?.refreshing != nil && reportConnection == connection) } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.quartet(.control, weight: .semibold))
                        .frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.plain)
                .foregroundStyle(QuartetTheme.accent)
                .disabled(isLoading || isRefreshing || isCleaning)
                .accessibilityLabel("刷新占用")
                .accessibilityIdentifier("storage-refresh")
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .task(id: scanRequest) { [request = scanRequest] in
            await load(request)
        }
        .task(id: cleaningIDs) { [ids = cleaningIDs, source = connection] in
            if !ids.isEmpty { await cleanup(ids, from: source) }
        }
        .onDisappear { cleaningIDs = [] }
        .sheet(item: $historyTarget) { target in
            StorageHistoryCleanupSheet(target: target, workspaces: report?.workspaces ?? []) { reload() }
                .presentationDetents([.medium, .large])
                .quartetSheetStyle()
        }
        .alert("清理所选数据？", isPresented: $confirmsCleanup, presenting: confirmation) { items in
            Button("关闭", role: .cancel) {}
            Button("清理", role: .destructive) {
                guard reportConnection == connection, !isLoading, !isCleaning,
                      model.can("system.manage") else { return }
                cleaningIDs = items.map(\.id)
            }
        } message: { items in
            let sizes = items.map { "\(itemTitle($0))  \(size($0.cleanupBytes ?? 0))" }.joined(separator: "\n")
            Text("将永久删除下列项目中的可清理文件。缓存会按需重建，服务会继续写入新日志。".localized(in: locale) + "\n\n" + sizes)
        }
    }

    private func content(_ report: StorageOverview) -> some View {
        let managed = report.items.filter { $0.kind == "quartet" }
        let dependencies = report.items.filter { $0.kind == "dependency" }

        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                overview(report: report, items: managed)
                if let error = report.error { errorButton("更新存储缓存失败", detail: error, identifier: "storage-cache-error") }
                if !loadError.isEmpty { errorButton("读取存储占用失败", detail: loadError, identifier: "storage-load-error") }
                if let cleanupNotice {
                    AIProviderSettingsMessageView(cleanupNotice)
                        .accessibilityIdentifier("storage-cleanup-feedback")
                }
                if !managed.isEmpty { storageGroup("Quartet 数据", items: managed) }
                if !dependencies.isEmpty {
                    storageGroup("外部存储依赖", items: dependencies)
                }
            }
            .padding(20)
        }
    }

    private func errorButton(_ title: String, detail: String, identifier: String) -> some View {
        Button {
            model.present(APIError(summary: title, detail: detail))
        } label: {
            Label(title.localized(in: locale), systemImage: "exclamationmark.triangle")
                .frame(minHeight: 44)
        }
        .buttonStyle(.plain)
        .font(.quartet(.detail, weight: .semibold))
        .foregroundStyle(QuartetTheme.failed)
        .accessibilityIdentifier(identifier)
    }

    private func overview(report: StorageOverview, items: [StorageItem]) -> some View {
        let cleanable = items.filter { ($0.cleanupBytes ?? 0) > 0 }
        let used = items.reduce(Int64(0)) { $0 + ($1.bytes ?? 0) }
        let reclaimable = cleanable.reduce(Int64(0)) { $0 + ($1.cleanupBytes ?? 0) }
        let hasCachedSizes = items.contains { $0.cachedAt != nil }
        let usedLabel = (!hasCachedSizes && items.contains { $0.error != nil } ? "≥ " : "") + size(used)

        return AIProviderSettingsCard("服务存储") {
            if let date = report.scannedAt {
                aiProviderSettingsHint(AppLanguage.localizedFormat("上次扫描 %@", formatDate(date)))
                    .accessibilityIdentifier("storage-last-scan")
            }
            if isRefreshing {
                aiProviderSettingsHint("正在后台统计存储占用…")
                    .accessibilityIdentifier("storage-refreshing")
            }
            aiProviderSettingsFieldLabel("本地文件（LOCAL_MEMORY）")
            pathRow(report.root, identifier: "root")
            if report.hasMeasurements {
                aiProviderSettingsDivider()
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .top, spacing: 24) {
                        usageMetric("Quartet 数据占用", value: usedLabel)
                        usageMetric("可快速清理大小", value: size(reclaimable))
                    }
                    VStack(alignment: .leading, spacing: 12) {
                        usageMetric("Quartet 数据占用", value: usedLabel)
                        usageMetric("可快速清理大小", value: size(reclaimable))
                    }
                }
                aiProviderSettingsHint("占用按普通文件大小汇总。工作空间和工具目录单独统计。")
                if hasCachedSizes { aiProviderSettingsHint("部分目录沿用上次成功统计的大小。") }
                Button {
                    selectForCleanup(cleanable)
                } label: {
                    Label((isCleaning ? "正在清理…" : "快速清理").localized(in: locale), systemImage: "trash")
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12))
                        .foregroundStyle(QuartetTheme.failed)
                }
                .buttonStyle(.plain)
                .font(.quartet(.control, weight: .semibold))
                .disabled(cleanable.isEmpty || isLoading || isCleaning)
                .opacity(cleanable.isEmpty || isLoading ? 0.55 : 1)
                .accessibilityIdentifier("storage-clean-all")
            }
        }
    }

    private func usageMetric(_ title: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            aiProviderSettingsFieldLabel(title)
            Text(value)
                .font(.quartet(.large, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
                .monospacedDigit()
        }
    }

    private func storageGroup(_ label: String, items: [StorageItem]) -> some View {
        AIProviderSettingsCard(label) {
            ForEach(items) { item in
                storageRow(item)
                if item.id != items.last?.id {
                    aiProviderSettingsDivider()
                }
            }
        }
    }

    private func storageRow(_ item: StorageItem) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    rowTitle(item)
                    rowUsage(item)
                }
                VStack(alignment: .leading, spacing: 4) {
                    rowTitle(item)
                    rowUsage(item)
                }
            }
            if let description = itemDescription(item.id) { aiProviderSettingsHint(description) }
            if let path = item.path {
                pathRow(path, identifier: item.id)
            } else if item.id == "backend-log" {
                aiProviderSettingsHint("标准输出由启动环境管理。")
            }
            if let resolvedPath = item.resolvedPath {
                aiProviderSettingsFieldLabel("实际路径")
                pathRow(resolvedPath, identifier: "\(item.id)-resolved")
            }
            if let date = item.cachedAt {
                aiProviderSettingsHint(AppLanguage.localizedFormat("沿用 %@ 的占用", formatDate(date)))
            }
            if let error = item.error {
                Button("查看扫描错误") {
                    model.present(APIError(summary: "读取存储占用失败", detail: error))
                }
                .buttonStyle(.plain)
                .font(.quartet(.detail))
                .foregroundStyle(QuartetTheme.failed)
                .frame(minHeight: 44)
                .accessibilityIdentifier("storage-error-\(item.id)")
            }
            if (item.cleanupBytes ?? 0) > 0 {
                Button {
                    selectForCleanup([item])
                } label: {
                    Label("清理", systemImage: "trash")
                        .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.failed)
                .disabled(isLoading || isCleaning)
                .accessibilityLabel(AppLanguage.localizedFormat("清理%@", itemTitle(item)))
                .accessibilityIdentifier("storage-clean-\(item.id)")
            }
            if report?.workspaces != nil, let target = StorageHistoryTarget(rawValue: item.id), model.can(target.permission) {
                Button {
                    historyTarget = target
                } label: {
                    Label("按日期清理", systemImage: "calendar")
                        .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.failed)
                .disabled(isLoading || isCleaning)
                .accessibilityLabel(target.actionTitle.localized(in: locale))
                .accessibilityIdentifier("storage-history-\(item.id)")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("storage-item-\(item.id)")
    }

    private func rowTitle(_ item: StorageItem) -> some View {
        Text(itemTitle(item))
            .font(.quartet(.control, weight: .semibold))
            .foregroundStyle(QuartetTheme.primaryText)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func rowUsage(_ item: StorageItem) -> some View {
        let value: String
        if item.pathOnly == true {
            value = "仅显示路径".localized(in: locale)
        } else if item.missing == true {
            value = "尚未创建".localized(in: locale)
        } else if let bytes = item.bytes {
            value = (item.error != nil && item.cachedAt == nil ? "≥ " : "") + size(bytes)
        } else {
            value = "未知".localized(in: locale)
        }
        return Text(value)
            .font(.quartet(.detail, weight: .semibold))
            .foregroundStyle(QuartetTheme.secondaryText)
            .monospacedDigit()
            .fixedSize()
    }

    private func pathRow(_ path: String, identifier: String) -> some View {
        HStack(alignment: .center, spacing: 4) {
            Text(path)
                .font(.quartet(.detail, design: .monospaced))
                .foregroundStyle(QuartetTheme.secondaryText)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                UIPasteboard.general.string = path
                copiedPath = path
            } label: {
                Image(systemName: copiedPath == path ? "checkmark" : "doc.on.doc")
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.accent)
                    .frame(width: 44, height: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel((copiedPath == path ? "已复制" : "复制路径").localized(in: locale))
            .accessibilityIdentifier("storage-copy-\(identifier)")
        }
    }

    private func selectForCleanup(_ items: [StorageItem]) {
        confirmation = items
        confirmsCleanup = true
    }

    private func reload(refresh: Bool = false) {
        refreshRequested = refresh
        isLoading = true
        revision += 1
    }

    private func load(_ request: Scan) async {
        guard !Task.isCancelled, scanRequest == request else { return }
        if reportConnection != request.connection {
            report = nil
            reportConnection = request.connection
            cleanupNotice = nil
            confirmation = []
            confirmsCleanup = false
            cleaningIDs = []
            copiedPath = nil
            historyTarget = nil
            refreshRequested = false
            loadError = ""
        }
        guard request.phase == .active else { return }
        isLoading = true
        var refresh = refreshRequested
        refreshRequested = false
        repeat {
            var delay = Duration.seconds(60)
            do {
                let next = try await model.storageOverview(refresh: refresh)
                guard !Task.isCancelled, scanRequest == request else { return }
                report = next
                loadError = ""
                if next.refreshing == nil {
                    // Older servers scan on GET.
                    isLoading = false
                    return
                }
                if next.refreshing == true { delay = .seconds(2) }
            } catch {
                guard !Task.isCancelled, scanRequest == request else { return }
                loadError = (error as? APIError)?.detail ?? String(describing: error)
            }
            isLoading = false
            refresh = false
            try? await Task.sleep(for: delay)
        } while !Task.isCancelled && scanRequest == request
    }

    private func cleanup(_ ids: [String], from source: Connection) async {
        guard source == connection, model.can("system.manage") else { return }
        cleanupNotice = nil
        do {
            let results = try await model.cleanStorage(ids: ids).results
            guard !Task.isCancelled, source == connection else { return }
            let removed = results.reduce(Int64(0)) { $0 + $1.removedBytes }
            let errors = results.compactMap { result in
                result.error.map { "\(itemTitle(id: result.id))\n\($0)" }
            }
            cleanupNotice = AIProviderSettingsMessage(
                kind: errors.isEmpty ? .success : .info,
                text: AppLanguage.localizedFormat("已清理 %@", size(removed))
            )
            if !errors.isEmpty {
                model.present(APIError(summary: "清理未全部完成", detail: errors.joined(separator: "\n\n")))
            }
        } catch {
            guard !Task.isCancelled, source == connection else { return }
            model.present(error)
        }
        cleaningIDs = []
        reload()
    }

    private func size(_ bytes: Int64) -> String {
        bytes.formatted(.byteCount(style: .binary).locale(locale))
    }

    private func formatDate(_ value: String) -> String {
        guard let date = try? Date.ISO8601FormatStyle().parse(value) else { return value }
        return date.formatted(.dateTime.year().month().day().hour().minute().locale(locale))
    }

    private func itemTitle(_ item: StorageItem) -> String {
        if item.id.hasPrefix("workspace-") {
            return AppLanguage.localizedFormat("工作空间 · %@", item.name ?? String(item.id.dropFirst("workspace-".count)))
        }
        return item.name ?? itemTitle(id: item.id)
    }

    private func itemTitle(id: String) -> String {
        let label: String = switch id {
        case "configuration": "配置"
        case "tasks": "任务与会话"
        case "uploads": "附件"
        case "push-messages": "推送消息"
        case "im": "即时通讯"
        case "wechat": "微信数据"
        case "user-input": "用户输入记录"
        case "data": "实例数据"
        case "usage": "用量统计"
        case "state": "运行状态"
        case "secrets": "服务凭据"
        case "cache": "缓存"
        case "temporary": "临时文件"
        case "backend-log": "后端日志"
        case "watchdog-log": "Watchdog 日志"
        case "restart-log": "启动脚本日志"
        case "web-restart-log": "Web 重启日志"
        case "tls-certificate": "HTTPS 证书"
        case "tls-key": "HTTPS 私钥"
        case "push-key": "APNs 推送私钥"
        case "legacy-media": "旧版即时通讯缓存"
        case _ where id.hasPrefix("skills-"): "全局技能"
        default: id
        }
        return label.localized(in: locale)
    }

    private func itemDescription(_ id: String) -> String? {
        switch id {
        case "configuration": "账号与权限、Prompt、工作流、定时任务、预置消息和 AI 提供商配置。"
        case "tasks": "任务、聊天记录、工作流执行记录和工作空间配置。"
        case "uploads": "聊天上传和即时通讯附件。"
        case "push-messages": "CLI 推送存档，每条消息的正文保存为独立的 Markdown 文件。"
        case "im": "消息记录和会话映射。"
        case "wechat": "账号、同步状态和待发送消息。"
        case "data": "服务设置、AI 提供商目录及文件分享记录。"
        case "state": "登录会话、定时任务执行记录和其他持久运行状态。"
        case "cache": "AI 提供商能力探测、图标和即时通讯处理缓存。"
        case "temporary": "脚本、登录及其他运行中的操作使用的文件。"
        default: nil
        }
    }
}
