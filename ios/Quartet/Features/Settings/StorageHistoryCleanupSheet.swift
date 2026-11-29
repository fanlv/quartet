import SwiftUI

@MainActor
struct StorageHistoryCleanupSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale

    let target: StorageHistoryTarget
    let workspaces: [StorageCleanupWorkspace]
    let onApplied: () -> Void

    @State private var workspaceId = ""
    @State private var date = Date()
    @State private var showsWorkspaces = false
    @State private var review: Review?
    @State private var result: StorageHistoryCleanupResult?
    @State private var operation: Task<Void, Never>?
    @State private var error: PresentedError?

    private struct Review {
        let request: StorageHistoryRequest
        let preview: StorageHistoryPreview
    }

    private var isTasks: Bool { target == .tasks }
    private var isBusy: Bool { operation != nil }

    private var labels: (dateRule: String, matches: String, effect: String, removed: String, skipped: String) {
        switch target {
        case .tasks:
            (
                "按服务端日期筛选任务的最后更新时间，保留所选当天。",
                "匹配的任务",
                "确认后将永久删除这些任务、聊天记录和工作流执行记录。",
                "已清理的任务",
                "跳过运行中、排队中或已变化的任务。"
            )
        case .uploads:
            (
                "按服务端日期筛选附件的文件修改时间，保留所选当天。",
                "匹配的附件",
                "确认后将永久删除这些文件。历史消息和分享链接中的相关附件将无法打开。",
                "已清理的附件",
                "跳过已变化或已移除的附件。"
            )
        case .pushMessages:
            (
                "按服务端日期筛选推送记录的创建时间，保留所选当天。",
                "匹配的推送消息",
                "确认后将永久删除服务端的推送及其原文。iOS 会在下次同步时移除离线副本。",
                "已清理的推送消息",
                "跳过已变化或已移除的推送。"
            )
        }
    }

    private func workspaceTitle(for id: String?) -> String {
        guard let id, !id.isEmpty else { return "全部工作空间".localized(in: locale) }
        return workspaces.first { $0.id == id }?.displayName ?? id
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    if let result {
                        resultCard(result)
                    } else if let review {
                        reviewCard(review)
                    } else {
                        formCard
                    }
                }
                .padding(20)
            }
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle(target.actionTitle)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                        .disabled(isBusy)
                        .accessibilityIdentifier("storage-history-close")
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                AgentSettingsSaveBar(
                    title: result != nil ? "完成" : review == nil ? "预览清理" : "确认清理",
                    savingTitle: review == nil ? "正在预览…" : "正在清理…",
                    isSaving: isBusy,
                    isEnabled: review?.preview.count != 0,
                    identifier: "storage-history-submit",
                    destructive: review != nil && result == nil,
                    action: submit
                )
            }
        }
        .interactiveDismissDisabled(isBusy)
        .sheet(isPresented: $showsWorkspaces) {
            QuartetChoiceSheet(
                title: "选择工作空间",
                choices: [QuartetChoice(id: "", title: "全部工作空间")] +
                    workspaces.map { QuartetChoice(id: $0.id, title: $0.displayName) },
                selection: $workspaceId,
                accessibilityPrefix: "storage-history-workspace"
            )
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
        .sheet(item: $error) { error in
            AgentSettingsErrorSheet(error: error)
                .presentationDetents([.medium, .large])
                .quartetSheetStyle()
        }
        .onDisappear { operation?.cancel() }
    }

    private var formCard: some View {
        AgentSettingsCard {
            if isTasks {
                AgentSettingsSelectionRow(
                    title: "工作空间",
                    value: workspaceTitle(for: workspaceId),
                    identifier: "storage-history-workspace"
                ) { showsWorkspaces = true }
            }
            DatePicker("截止日期", selection: $date, displayedComponents: .date)
                .environment(\.calendar, Calendar(identifier: .gregorian))
                .frame(minHeight: 44)
                .accessibilityIdentifier("storage-history-date")
            agentSettingsHint(labels.dateRule)
        }
        .font(.quartet(.control))
    }

    private func reviewCard(_ review: Review) -> some View {
        AgentSettingsCard {
            if isTasks { LabeledContent("工作空间", value: workspaceTitle(for: review.request.workspaceId)) }
            Text(AppLanguage.localizedFormat("清理 %@ 之前的数据，保留当天。", review.request.beforeDate))
            if review.preview.count > 0 {
                metric(labels.matches, count(review.preview.count))
                metric("预计释放空间", size(review.preview.bytes))
                agentSettingsHint(labels.effect)
            } else {
                agentSettingsHint("没有符合条件的项目。")
            }
            if review.preview.skippedCount > 0 { skippedRows(review.preview.skippedCount) }
            Button("返回修改") { self.review = nil }
                .buttonStyle(.plain)
                .foregroundStyle(QuartetTheme.accent)
                .frame(minHeight: 44)
                .disabled(isBusy)
                .accessibilityIdentifier("storage-history-edit")
        }
        .font(.quartet(.control))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("storage-history-preview-summary")
    }

    private func resultCard(_ result: StorageHistoryCleanupResult) -> some View {
        AgentSettingsCard {
            metric(labels.removed, count(result.removedCount))
            metric("已释放空间", size(result.removedBytes))
            if result.skippedCount > 0 { skippedRows(result.skippedCount) }
            if let detail = result.error {
                Button("清理未全部完成") {
                    error = PresentedError(title: "清理未全部完成", detail: detail)
                }
                .buttonStyle(.plain)
                .foregroundStyle(QuartetTheme.failed)
                .frame(minHeight: 44)
                .accessibilityIdentifier("storage-history-result-error")
            }
        }
        .font(.quartet(.control))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("storage-history-result")
    }

    @ViewBuilder
    private func skippedRows(_ skipped: Int) -> some View {
        metric("已跳过", count(skipped))
        agentSettingsHint(labels.skipped)
    }

    private func metric(_ title: String, _ value: String) -> some View {
        LabeledContent(title.localized(in: locale), value: value)
    }

    private func size(_ bytes: Int64) -> String {
        bytes.formatted(.byteCount(style: .binary).locale(locale))
    }

    private func count(_ value: Int) -> String {
        value.formatted(.number.locale(locale))
    }

    private func submit() {
        if result != nil {
            dismiss()
            return
        }
        guard !isBusy, model.can("system.manage"), model.can(target.permission) else { return }
        let revision = model.connectionRevision
        let address = model.serverAddress
        let selection = review
        operation = Task {
            defer { operation = nil }
            do {
                if let selection {
                    var request = selection.request
                    request.snapshot = selection.preview.snapshot
                    let next = try await model.cleanStorageHistory(request)
                    guard !Task.isCancelled, model.connectionRevision == revision, model.serverAddress == address else { return }
                    result = next
                    onApplied()
                } else {
                    let formatter = DateFormatter()
                    formatter.locale = Locale(identifier: "en_US_POSIX")
                    formatter.calendar = Calendar(identifier: .gregorian)
                    formatter.dateFormat = "yyyy-MM-dd"
                    let request = StorageHistoryRequest(
                        target: target,
                        workspaceId: isTasks && !workspaceId.isEmpty ? workspaceId : nil,
                        beforeDate: formatter.string(from: date)
                    )
                    let next = try await model.previewStorageHistory(request)
                    guard !Task.isCancelled, model.connectionRevision == revision, model.serverAddress == address else { return }
                    review = Review(request: request, preview: next)
                }
            } catch {
                guard !Task.isCancelled, model.connectionRevision == revision, model.serverAddress == address else { return }
                review = nil
                self.error = PresentedError(
                    title: (error as? APIError)?.summary ?? "操作失败",
                    detail: (error as? APIError)?.detail ?? String(describing: error)
                )
            }
        }
    }
}
