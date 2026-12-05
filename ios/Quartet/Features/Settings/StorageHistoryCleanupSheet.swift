import SwiftUI

@MainActor
struct StorageHistoryCleanupSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let target: StorageHistoryTarget
    let workspaces: [StorageCleanupWorkspace]
    let onApplied: () -> Void

    @State private var workspaceId = ""
    @State private var beforeDate = ""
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

    private var canSubmit: Bool {
        if result != nil { return true }
        if let review { return review.preview.count > 0 }
        return !beforeDate.isEmpty
    }

    private var labels: (dateRule: String, matches: String, effect: String, removed: String, skipped: String) {
        switch target {
        case .tasks:
            (
                "以服务端的任务更新时间为准，保留截止当天的数据。",
                "匹配的任务",
                "确认后将永久删除这些任务、聊天记录和工作流执行记录。",
                "已清理的任务",
                "跳过运行中、排队中或已变化的任务。"
            )
        case .uploads:
            (
                "以服务端的文件修改时间为准，保留截止当天的数据。",
                "匹配的附件",
                "确认后将永久删除这些文件。历史消息和分享链接中的相关附件将无法打开。",
                "已清理的附件",
                "跳过已变化或已移除的附件。"
            )
        case .pushMessages:
            (
                "以服务端的推送创建时间为准，保留截止当天的数据。",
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
                AIProviderSettingsSaveBar(
                    title: result != nil ? "完成" : review == nil ? "预览清理" : "确认清理",
                    savingTitle: review == nil ? "正在预览…" : "正在清理…",
                    isSaving: isBusy,
                    isEnabled: canSubmit,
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
            AIProviderSettingsErrorSheet(error: error)
                .presentationDetents([.medium, .large])
                .quartetSheetStyle()
        }
        .onDisappear { operation?.cancel() }
    }

    private var formCard: some View {
        let layout = horizontalSizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(HStackLayout(alignment: .top, spacing: 12))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 12))

        return AIProviderSettingsCard {
            layout {
                if isTasks {
                    AIProviderSettingsSelectionRow(
                        title: "工作空间",
                        value: workspaceTitle(for: workspaceId),
                        identifier: "storage-history-workspace"
                    ) { showsWorkspaces = true }
                }
                QuartetCalendarDateField(
                    title: "截止日期",
                    value: $beforeDate,
                    identifier: "storage-history-date"
                )
            }
            aiProviderSettingsHint(labels.dateRule)
        }
        .disabled(isBusy)
    }

    private func reviewCard(_ review: Review) -> some View {
        AIProviderSettingsCard {
            VStack(alignment: .leading, spacing: 4) {
                let date = QuartetCalendarDateField.formattedDate(review.request.beforeDate, locale: locale)
                Text(AppLanguage.localizedFormat("清理 %@ 之前的数据，保留当天。", date))
                    .font(.quartet(.control, weight: .medium))
                if isTasks {
                    aiProviderSettingsHint(AppLanguage.localizedFormat("工作空间 · %@", workspaceTitle(for: review.request.workspaceId)))
                }
            }
            if review.preview.count > 0 {
                metrics(labels.matches, count: review.preview.count, spaceTitle: "预计释放空间", bytes: review.preview.bytes)
                aiProviderSettingsHint(labels.effect)
            } else {
                aiProviderSettingsHint("没有符合条件的项目。")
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
        AIProviderSettingsCard {
            metrics(labels.removed, count: result.removedCount, spaceTitle: "已释放空间", bytes: result.removedBytes)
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
        aiProviderSettingsHint(labels.skipped)
    }

    private func metric(_ title: String, _ value: String) -> some View {
        LabeledContent {
            Text(value)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
                .monospacedDigit()
        } label: {
            Text(title.localized(in: locale))
                .foregroundStyle(QuartetTheme.secondaryText)
        }
    }

    private func metrics(_ title: String, count value: Int, spaceTitle: String, bytes: Int64) -> some View {
        VStack(spacing: 8) {
            metric(title, count(value))
            metric(spaceTitle, size(bytes))
        }
        .padding(12)
        .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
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
        let selection = review
        let cutoff = selection?.request.beforeDate ?? beforeDate
        guard !isBusy, model.can("system.manage"), model.can(target.permission),
              selection?.preview.count != 0, !cutoff.isEmpty else { return }
        let request = selection?.request ?? StorageHistoryRequest(
            target: target,
            workspaceId: isTasks && !workspaceId.isEmpty ? workspaceId : nil,
            beforeDate: cutoff
        )
        let revision = model.connectionRevision
        let address = model.serverAddress
        operation = Task {
            defer { operation = nil }
            do {
                if let selection {
                    var request = request
                    request.snapshot = selection.preview.snapshot
                    let next = try await model.cleanStorageHistory(request)
                    guard !Task.isCancelled, model.connectionRevision == revision, model.serverAddress == address else { return }
                    result = next
                    onApplied()
                } else {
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
