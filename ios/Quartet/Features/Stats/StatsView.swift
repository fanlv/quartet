import SwiftUI
import UIKit

struct StatsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.locale) private var locale
    @Environment(\.mainTabBarInset) private var mainTabBarInset

    @State private var preset: StatsRangePreset = .thirtyDays
    @State private var mode: StatsDisplayMode = .cost
    @State private var workspaceMetric: StatsDisplayMode = .turns
    @State private var workspaceId = ""
    @State private var aiProviderId = ""
    @State private var customFrom = Calendar.current.date(byAdding: .day, value: -29, to: Date()) ?? Date()
    @State private var customTo = Date()
    @State private var controlsPosition = ScrollPosition(idType: String.self)
    let onOpenWorkspace: (String) -> Void

    @State private var availableWorkspaces: [UsageDashboardWorkspace] = []
    @State private var knownAIProviders: [String: UsageDashboardAIProvider] = [:]
    @State private var loadedReport: UsageStatsReport?
    @State private var loadedSelection: String?
    @State private var isLoading = false
    @State private var errorDetail: String?
    @State private var refreshRevision = 0
    @State private var requestSequence: UInt64 = 0

    private var report: UsageStatsReport? {
        loadedSelection == selectionKey ? loadedReport : nil
    }

    private var workspaceOptions: [UsageDashboardWorkspace] {
        availableWorkspaces.isEmpty
            ? model.workspaces.map { UsageDashboardWorkspace(id: $0.id, title: $0.displayName) }
            : availableWorkspaces
    }

    private var aiProviderOptions: [String] {
        let values = report?.aiProviderIds ?? report?.dashboard?.aiProviders.keys.map { $0 } ?? []
        return Set(values.filter { !$0.isEmpty } + (aiProviderId.isEmpty ? [] : [aiProviderId])).sorted()
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    controls

                    if let errorDetail {
                        errorCard(errorDetail)
                    }

                    if let report {
                        if let aiProviderError = report.aiProviderError { errorCard(aiProviderError) }
                        if let comparisonError = report.comparisonError { errorCard(comparisonError) }

                        if let dashboard = report.dashboard, mode == .cost {
                            StatsUsageOverview(
                                report: dashboard, aiProviderId: aiProviderId,
                                aiProviders: report.aiProviders ?? [:],
                                showIcons: model.can("ai-provider.read")
                            )
                        } else if let activity = report.activity {
                            if report.byWorkspace.isEmpty, activity.partial != true {
                                emptyState
                            } else {
                                StatsActivityDashboard(
                                    report: report, activity: activity, mode: mode,
                                    workspaceMetric: $workspaceMetric,
                                    showIcons: model.can("ai-provider.read"), onOpenWorkspace: onOpenWorkspace
                                )
                                .id(mode)
                            }
                        }
                    } else if errorDetail == nil {
                        loadingState
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            }
            .background(QuartetTheme.canvas)
            .mainTabBarBottomInset(mainTabBarInset)
            .quartetNavigationTitle("使用统计")
            .refreshable {
                await loadStats()
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        refreshRevision &+= 1
                    } label: {
                        if isLoading {
                            ProgressView()
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(isLoading)
                    .accessibilityLabel("刷新使用统计")
                    .accessibilityIdentifier("stats-refresh")
                }
                .sharedBackgroundVisibility(.hidden)
            }
        }
        .toolbarBackground(QuartetTheme.canvas, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .onChange(of: model.connectionRevision) { _, _ in
            workspaceId = ""
            aiProviderId = ""
            availableWorkspaces = []
            knownAIProviders = [:]
            errorDetail = nil
        }
        .task(id: loadKey) {
            await loadStats()
        }
    }

    private var controls: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 12) {
                modeFilter
                if mode.usesActivityLayout { rangeFilter }
                scopeFilters
                if !mode.usesActivityLayout { rangePresets }

                if preset == .custom {
                    HStack(alignment: .top, spacing: 12) {
                        QuartetCalendarDateField(title: "开始日期", selection: $customFrom, identifier: "stats-custom-from")
                        QuartetCalendarDateField(title: "结束日期", selection: $customTo, identifier: "stats-custom-to")
                    }
                    .id("stats-custom-range")
                    .onAppear {
                        controlsPosition.scrollTo(id: "stats-custom-range", anchor: .leading)
                    }
                    .onChange(of: customFrom) { _, value in
                        if value > customTo { customTo = value }
                    }
                    .onChange(of: customTo) { _, value in
                        if value < customFrom { customFrom = value }
                    }
                }
            }
            .scrollTargetLayout()
        }
        .scrollPosition($controlsPosition)
        .statsCard()
    }

    private var modeFilter: some View {
        Menu {
            ForEach(StatsDisplayMode.allCases) { item in
                Button {
                    mode = item
                } label: {
                    if mode == item {
                        Label(item.title.localized(in: locale), systemImage: "checkmark")
                    } else {
                        Text(item.title.localized(in: locale))
                    }
                }
                .accessibilityIdentifier("stats-mode-\(item.rawValue)")
            }
        } label: {
            scopeLabel(mode.title.localized(in: locale))
                .font(.quartet(.control, weight: .semibold))
        }
        .accessibilityLabel("统计视图")
        .accessibilityValue(mode.title.localized(in: locale))
        .accessibilityIdentifier("stats-mode")
        .onChange(of: mode) { _, _ in errorDetail = nil }
    }

    private var scopeFilters: some View {
        HStack(spacing: 12) {
            Menu {
                Picker("工作区", selection: $workspaceId) {
                    Text("所有工作区").tag("")
                    ForEach(workspaceOptions) { workspace in
                        Text(workspace.title).tag(workspace.id)
                    }
                    if !workspaceId.isEmpty, !workspaceOptions.contains(where: { $0.id == workspaceId }) {
                        Text(workspaceId).tag(workspaceId)
                    }
                }
            } label: {
                scopeLabel(workspaceOptions.first { $0.id == workspaceId }?.title
                    ?? (workspaceId.isEmpty ? "所有工作区".localized(in: locale) : workspaceId))
            }
            .accessibilityIdentifier("stats-workspace")

            if !aiProviderOptions.isEmpty {
                Menu {
                    Picker("提供商", selection: $aiProviderId) {
                        Text("所有 AI 提供商").tag("")
                        ForEach(aiProviderOptions, id: \.self) { id in
                            Text(knownAIProviders[id]?.displayName ?? id).tag(id)
                        }
                    }
                } label: {
                    scopeLabel(aiProviderId.isEmpty ? "所有 AI 提供商".localized(in: locale) : (knownAIProviders[aiProviderId]?.displayName ?? aiProviderId))
                }
                .accessibilityIdentifier("stats-ai-provider")
            }
        }
        .font(.quartet(.control, weight: .semibold))
    }

    private var rangePresets: some View {
        HStack(spacing: 5) {
            ForEach(StatsRangePreset.allCases) { item in
                Button { preset = item } label: {
                    Text(item.title.localized(in: locale))
                        .font(.quartet(.detail, weight: .semibold))
                        .foregroundStyle(preset == item ? QuartetTheme.onAccent : QuartetTheme.secondaryText)
                        .lineLimit(1)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(preset == item ? QuartetTheme.accent : QuartetTheme.elevated, in: Capsule())
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(preset == item ? .isSelected : [])
                .accessibilityIdentifier("stats-range-\(item.rawValue)")
            }
        }
    }

    private var rangeFilter: some View {
        Menu {
            Picker("范围", selection: $preset) {
                ForEach(StatsRangePreset.allCases) { item in
                    Text(item.title.localized(in: locale)).tag(item)
                        .accessibilityIdentifier("stats-range-\(item.rawValue)")
                }
            }
        } label: {
            scopeLabel(preset.title.localized(in: locale))
                .font(.quartet(.control, weight: .semibold))
        }
        .accessibilityLabel("范围")
        .accessibilityValue(preset.title.localized(in: locale))
        .accessibilityIdentifier("stats-range-menu")
    }

    private func scopeLabel(_ title: String) -> some View {
        HStack(spacing: 4) {
            Text(title).lineLimit(1)
            Image(systemName: "chevron.down").font(.quartet(.compact, weight: .semibold))
                .accessibilityHidden(true)
        }
        .frame(minWidth: 44, minHeight: 44)
        .contentShape(Rectangle())
    }

    private var loadingState: some View {
        VStack(spacing: 12) {
            ProgressView()
                .controlSize(.large)
                .tint(QuartetTheme.accent)
            Text("正在加载使用统计…")
                .font(.quartet(.control))
                .foregroundStyle(QuartetTheme.secondaryText)
        }
        .frame(maxWidth: .infinity, minHeight: 180)
        .statsCard()
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("stats-loading")
    }

    private func errorCard(_ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("使用统计加载失败", systemImage: "exclamationmark.triangle.fill")
                .font(.quartet(.headline, weight: .semibold))
                .foregroundStyle(QuartetTheme.failed)

            Text(detail)
                .font(.quartet(.detail, design: .monospaced))
                .foregroundStyle(QuartetTheme.primaryText)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 16) {
                Button("重试") { refreshRevision &+= 1 }
                Button("复制完整错误") { UIPasteboard.general.string = detail }
            }
            .font(.quartet(.control, weight: .semibold))
        }
        .statsCard(stroke: QuartetTheme.failed.opacity(0.35))
        .accessibilityIdentifier("stats-error")
    }

    private var emptyState: some View {
        ContentUnavailableView {
            Label("所选范围暂无数据", systemImage: "chart.xyaxis.line")
                .font(.quartet(.headline, weight: .semibold))
        } description: {
            Text("完成一次 AI 提供商运行后，这里会显示耗时、Token、工具调用和趋势。")
                .font(.quartet(.control))
        } actions: {
            Button("刷新") { refreshRevision &+= 1 }
                .font(.quartet(.control, weight: .semibold))
        }
        .frame(maxWidth: .infinity, minHeight: 300)
        .statsCard()
        .accessibilityIdentifier("stats-empty")
    }

    private var selectionKey: String {
        let from = preset == .custom ? StatsFormat.dateKey(customFrom) : ""
        let to = preset == .custom ? StatsFormat.dateKey(customTo) : ""
        let scope = mode == .cost ? "cost" : "activity|\(aiProviderId)"
        return "\(scope)|\(preset.rawValue)|\(from)|\(to)|\(workspaceId)|\(model.connectionRevision)"
    }

    private var loadKey: String {
        "\(selectionKey)|\(refreshRevision)"
    }

    private func loadStats() async {
        requestSequence &+= 1
        let sequence = requestSequence
        let selection = selectionKey
        isLoading = true
        errorDetail = nil

        let bounds = requestedBounds
        do {
            let loaded = try await model.fetchUsageStats(
                from: bounds.from,
                to: bounds.to,
                allTime: preset == .allTime,
                compareWithPrevious: mode != .cost && preset != .allTime,
                dashboard: mode == .cost,
                workspaceId: workspaceId, aiProviderId: aiProviderId,
                pastDay: preset == .pastDay
            )
            guard !Task.isCancelled, sequence == requestSequence, selection == selectionKey else { return }
            loadedReport = loaded
            loadedSelection = selection
            if let workspaces = loaded.workspaces {
                availableWorkspaces = workspaces
            }
            knownAIProviders.merge(loaded.aiProviders ?? [:]) { _, current in current }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, sequence == requestSequence, selection == selectionKey else { return }
            if let apiError = error as? APIError {
                errorDetail = apiError.detail
            } else {
                errorDetail = String(describing: error)
            }
        }

        if sequence == requestSequence { isLoading = false }
    }

    private var requestedBounds: (from: String?, to: String?) {
        if preset == .allTime || preset == .pastDay { return (nil, nil) }
        if preset == .custom {
            return (StatsFormat.dateKey(customFrom), StatsFormat.dateKey(customTo))
        }
        let today = Calendar.current.startOfDay(for: Date())
        let from = Calendar.current.date(byAdding: .day, value: -(preset.dayCount - 1), to: today) ?? today
        return (StatsFormat.dateKey(from), StatsFormat.dateKey(today))
    }

}

private enum StatsRangePreset: String, CaseIterable, Identifiable {
    case pastDay = "24h"
    case sevenDays = "7d"
    case thirtyDays = "30d"
    case ninetyDays = "90d"
    case allTime = "all"
    case custom

    var id: String { rawValue }

    var title: String {
        switch self {
        case .pastDay: "过去 24 小时"
        case .sevenDays: "7 天"
        case .thirtyDays: "30 天"
        case .ninetyDays: "90 天"
        case .allTime: "全部"
        case .custom: "自定义"
        }
    }

    var dayCount: Int {
        switch self {
        case .sevenDays: 7
        case .thirtyDays, .custom: 30
        case .ninetyDays: 90
        case .allTime, .pastDay: 0
        }
    }
}

private enum StatsActivityGroup: String, Identifiable {
    case models, workspaces, tools, periods
    var id: Self { self }

    func title(hourly: Bool) -> String {
        switch self {
        case .models: "模型"
        case .workspaces: "工作区"
        case .tools: "工具"
        case .periods: hourly ? "小时" : "天"
        }
    }
}

private extension StatsDisplayMode {
    static var workspaceMetrics: [Self] { [.turns, .tokens, .tools] }
    var usesActivityLayout: Bool { self != .cost && self != .tokens }

    var statisticTitle: String {
        switch self {
        case .tokens: "总 Token"
        case .duration: "总耗时"
        case .cache: "缓存命中率"
        case .workspaces: "活跃工作区"
        case .cost, .turns, .tools: title
        }
    }

    var detailGroups: [StatsActivityGroup] {
        switch self {
        case .duration: [.models, .workspaces]
        case .turns: [.workspaces, .models]
        case .tools: [.tools]
        case .cache: [.models]
        case .workspaces: [.workspaces]
        default: [.models, .periods]
        }
    }

    var needsTiming: Bool { self == .duration || self == .tools }

    func activityChartTitle(hourly: Bool) -> String {
        switch self {
        case .duration: hourly ? "每小时耗时" : "每日耗时"
        case .turns: hourly ? "每小时 Turn" : "每日 Turn"
        case .tools: hourly ? "每小时工具调用" : "每日工具调用"
        case .cache: hourly ? "每小时缓存命中率" : "每日缓存命中率"
        case .workspaces: hourly ? "每小时工作区用量" : "每日工作区用量"
        case .tokens, .cost: chartTitle(hourly: hourly)
        }
    }

    func activityValue(_ totals: some UsageStatsTotals, workspaceCount: Int = 0) -> Double? {
        switch self {
        case .duration: Double(totals.totalMs)
        case .turns: Double(totals.turnCount)
        case .tokens: Double(totals.tokens.total)
        case .tools: Double(totals.toolCallCount)
        case .cache: StatsFormat.cacheHitRate(totals.tokens)
        case .workspaces: Double(workspaceCount)
        case .cost: nil
        }
    }

    func previousValue(_ totals: UsageStatsPreviousTotals) -> Double? {
        switch self {
        case .duration: Double(totals.totalMs)
        case .turns: Double(totals.turnCount)
        case .tokens: Double(totals.tokensTotal)
        case .tools: Double(totals.toolCallCount)
        case .cache: totals.cacheHitRate
        case .workspaces: Double(totals.workspaceCount)
        case .cost: nil
        }
    }

    func formatActivity(_ value: Double?, locale: Locale) -> String {
        guard let value else { return "—" }
        switch self {
        case .duration: return StatsFormat.duration(Int64(clamping: UInt64(max(0, value))))
        case .cache: return StatsFormat.percentage(value, locale: locale)
        default: return StatsFormat.count(Int(clamping: UInt64(max(0, value))))
        }
    }
}

private struct StatsActivityDashboard: View {
    private static let tokenColors = [QuartetTheme.chartBlue, QuartetTheme.chartOrange, QuartetTheme.chartViolet,
                                      QuartetTheme.chartRose, QuartetTheme.chartCyan, QuartetTheme.chartAmber]
    private static let groupedColors = tokenColors + [QuartetTheme.chartGraphite, QuartetTheme.accentDeep,
                                                      QuartetTheme.failed, QuartetTheme.chartMutedGreen]

    @EnvironmentObject private var model: AppModel
    @Environment(\.locale) private var locale
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var group: StatsActivityGroup?
    @State private var trendByAIProvider = true
    @State private var hiddenSeries: Set<String> = []
    @State private var selectedStartAt: Int64?
    @State private var periodOnly = false
    @State private var allTools = false

    let report: UsageStatsReport
    let activity: UsageActivityReport
    let mode: StatsDisplayMode
    @Binding var workspaceMetric: StatsDisplayMode
    let showIcons: Bool
    let onOpenWorkspace: (String) -> Void

    private var groups: [StatsActivityGroup] { mode.detailGroups }
    private var activeGroup: StatsActivityGroup { group ?? groups[0] }
    private var trendMetric: StatsDisplayMode { mode == .workspaces ? workspaceMetric : mode }
    private var dailyGrouped: Bool { !activity.hourly && mode.usesActivityLayout && mode != .workspaces }
    private var workspaceColumns: [StatsDisplayMode] {
        StatsDisplayMode.workspaceMetrics.filter { $0 != workspaceMetric } + [.duration]
    }
    private var total: Double? { rangeValue(as: mode) }

    private func rangeValue(as metric: StatsDisplayMode) -> Double? {
        if activity.partial == true, report.byWorkspace.isEmpty { return nil }
        guard !metric.needsTiming || activity.partial != true || activity.detailedTurns > 0 else { return nil }
        return metric.activityValue(activity.totals, workspaceCount: report.byWorkspace.count)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            if activity.partial == true {
                Text("部分历史记录缺少所需的时段、AI 提供商或测量明细。此处汇总可用记录。")
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            let wide = mode == .tokens && sizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
            let layout = wide ? AnyLayout(HStackLayout(alignment: .top, spacing: 24))
                : AnyLayout(VStackLayout(alignment: .leading, spacing: 18))
            layout {
                headline.frame(maxWidth: wide ? 260 : .infinity, alignment: .leading)
                trend.frame(maxWidth: .infinity, alignment: .leading)
            }
            if mode == .tokens { StatsTokenComposition(totals: activity.totals) }
            details
        }
        .padding(.horizontal, 2)
        .foregroundStyle(QuartetTheme.primaryText)
    }

    private var headline: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(mode.formatActivity(total, locale: locale))
                .font(.quartet(.display, weight: .bold))
                .monospacedDigit()
                .accessibilityIdentifier("stats-usage-total")
            Text(mode.statisticTitle.localized(in: locale))
                .font(.quartet(.detail))
                .foregroundStyle(QuartetTheme.secondaryText)
            if let change = comparison {
                Text(change)
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            if mode == .cache {
                DisclosureGroup("计算口径") {
                    Text("按厂商上报的缓存读取占输入总量计算；本地估算 Turn 不参与。")
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .font(.quartet(.detail))
                .frame(minHeight: 44)
                .accessibilityIdentifier("stats-cache-calculation")
            }
            if mode == .tokens {
                if let sessions = activity.sessions, sessions > 0 {
                    Text(String(format: "%lld 个会话".localized(in: locale), locale: locale, Int64(sessions)))
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
                ForEach(activity.aiProviderTokens.keys.sorted {
                    let lhs = activity.aiProviderTokens[$0, default: 0]
                    let rhs = activity.aiProviderTokens[$1, default: 0]
                    return lhs == rhs ? $0 < $1 : lhs > rhs
                }.filter { activity.aiProviderTokens[$0, default: 0] > 0 }, id: \.self) { id in
                    let amount = activity.aiProviderTokens[id, default: 0]
                    HStack {
                        if showIcons, let icon = report.aiProviders?[id]?.iconUrl, icon.hasPrefix("/api/v1/icon?") {
                            AIProviderIdentityIcon(iconUrl: icon)
                        }
                        Text(aiProviderName(id))
                        Spacer()
                        Text(StatsFormat.count(amount)).monospacedDigit()
                        if let share = share(Double(amount), of: total) {
                            Text(share).font(.quartet(.detail)).foregroundStyle(QuartetTheme.secondaryText)
                        }
                    }
                    .font(.quartet(.regular))
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    private var comparison: String? {
        guard activity.partial != true, let total, let prior = report.previous, prior.partial != true,
              let previous = mode.previousValue(prior) else { return nil }
        let change: String
        if mode == .cache {
            let points = ((total - previous) * 100).formatted(.number.precision(.fractionLength(0...1))
                .sign(strategy: .always(includingZero: false)).locale(locale))
            change = String(format: "%@ 个百分点".localized(in: locale), points)
        } else if previous > 0 {
            change = ((total - previous) / previous).formatted(.percent.precision(.fractionLength(0...1))
                .sign(strategy: .always(includingZero: false)).locale(locale))
        } else {
            change = "上期为 0".localized(in: locale)
        }
        let title = activity.hourly ? "对比前 24 小时 · %@" : "对比前一等长区间 · %@"
        return String(format: title.localized(in: locale), change)
    }

    private func aiProviderName(_ id: String) -> String {
        id.isEmpty ? "未记录 AI 提供商".localized(in: locale) : report.aiProviders?[id]?.displayName ?? id
    }

    private func modelName(_ id: String) -> String { StatsFormat.modelName(id, locale: locale) }

    private var modelNames: [String: String] {
        Dictionary(report.byModel.map { ($0.id, $0.modelName ?? $0.id) }, uniquingKeysWith: { first, _ in first })
    }

    private var periodModelIds: [String] {
        Set(activity.periods.flatMap { $0.models?.keys.map { $0 } ?? [] }).sorted()
    }

    private func periodValue(_ period: UsageActivityPeriod, as metric: StatsDisplayMode) -> Double? {
        if period.partial == true, period.workspaces?.isEmpty != false { return nil }
        guard !metric.needsTiming || period.partial != true || period.detailedTurns > 0 else { return nil }
        return metric.activityValue(period.totals)
    }

    private func label(_ period: UsageActivityPeriod, full: Bool = true) -> String {
        StatsFormat.periodLabel(startAt: period.startAt, date: period.date, hourly: activity.hourly, full: full, locale: locale)
    }

    private var series: [StatsActivitySeries] {
        if mode == .workspaces || (dailyGrouped && mode == .turns) {
            return workspaceSeries(StatsWorkspaceTrend(periods: activity.periods, summary: report.byWorkspace))
        }
        if dailyGrouped && (mode == .duration || mode == .cache) { return modelSeries(as: mode) }
        if dailyGrouped && mode == .tools { return toolSeries }

        let total = StatsActivitySeries(title: "总计".localized(in: locale), plot: StatsTrendPlotSeries(
            id: "total", color: QuartetTheme.accent, values: activity.periods.map { periodValue($0, as: mode) }
        ))
        guard mode == .tokens else { return [total] }

        let byAIProvider = trendByAIProvider
        let ids = byAIProvider ? activity.aiProviderTokens.keys.sorted() : periodModelIds
        let palette = Self.tokenColors
        let groups = ids.enumerated().map { index, id in
            let values = activity.periods.map { period -> Double? in
                if period.partial == true, period.workspaces?.isEmpty != false { return nil }
                if byAIProvider { return Double(period.aiProviderTokens?[id] ?? 0) }
                return Double(period.models?[id]?.tokens.total ?? 0)
            }
            return StatsActivitySeries(title: byAIProvider ? aiProviderName(id) : modelName(id), plot: StatsTrendPlotSeries(
                id: "\(byAIProvider ? "aiProvider" : "model"):\(id)", color: palette[index % palette.count], values: values
            ))
        }
        return [total] + groups
    }

    private func modelSeries(as metric: StatsDisplayMode) -> [StatsActivitySeries] {
        let names = modelNames
        let palette = Self.groupedColors
        return periodModelIds.enumerated().map { index, id in
            let values = activity.periods.map { period -> Double? in
                let row = period.models?[id]
                if metric == .cache { return row.flatMap { StatsFormat.cacheHitRate($0.tokens) } }
                if period.partial == true, row == nil || period.detailedTurns == 0 { return nil }
                return Double(row?.totalMs ?? 0)
            }
            return StatsActivitySeries(title: modelName(names[id] ?? id), plot: StatsTrendPlotSeries(
                id: "model:\(id)", color: palette[index % palette.count], values: values
            ))
        }
    }

    private var toolSeries: [StatsActivitySeries] {
        let topTools = report.byTool.filter { $0.count > 0 }.sorted { $0.count > $1.count }.prefix(10)
        let counts = activity.periods.map { period in
            Dictionary((period.tools ?? []).map { ($0.toolKey, $0.count) }, uniquingKeysWith: +)
        }
        return topTools.enumerated().map { index, tool in
            let values = activity.periods.enumerated().map { i, period -> Double? in
                if let count = counts[i][tool.toolKey] { return Double(count) }
                return period.partial == true ? nil : 0
            }
            return StatsActivitySeries(title: tool.toolKey, plot: StatsTrendPlotSeries(
                id: "tool:\(tool.toolKey)", color: Self.groupedColors[index], values: values
            ))
        }
    }

    private func workspaceColor(_ id: String) -> Color {
        model.workspaces.first { $0.id == id }.map(QuartetTheme.workspaceTint) ?? QuartetTheme.workspaceTint(id)
    }

    private func workspaceValue(_ entries: [UsageStatsWorkspaceRow], as metric: StatsDisplayMode) -> Double {
        entries.reduce(0) { $0 + (metric.activityValue($1) ?? 0) }
    }

    private func workspaceSeries(_ trend: StatsWorkspaceTrend) -> [StatsActivitySeries] {
        let workspaces = trend.identities.values.sorted {
            $0.title.localizedStandardCompare($1.title) == .orderedAscending
        }
        return workspaces.map { workspace in
            let id = workspace.id
            let values = activity.periods.enumerated().map { index, period -> Double? in
                let entries = trend.byPeriod[index][id]
                if period.partial == true, entries == nil || trendMetric.needsTiming && period.detailedTurns == 0 {
                    return nil
                }
                return workspaceValue(entries ?? [], as: trendMetric)
            }
            return StatsActivitySeries(title: workspace.title, plot: StatsTrendPlotSeries(
                id: id, color: workspaceColor(id), values: values
            ))
        }
    }

    private var selectedIndex: Int? {
        activity.periods.firstIndex { $0.startAt == selectedStartAt }
            ?? (mode == .tokens ? activity.periods.indices.last : nil)
    }

    private var selectedPeriod: UsageActivityPeriod? { selectedIndex.map { activity.periods[$0] } }

    private var trend: some View {
        let series = self.series.filter { $0.plot.values.contains { $0 != nil } }
        let visible = series.filter { !hiddenSeries.contains($0.id) }
        let title = mode.activityChartTitle(hourly: activity.hourly)
        return VStack(alignment: .leading, spacing: 8) {
            heading(title)
            if mode == .tokens {
                Picker("趋势分组", selection: $trendByAIProvider) {
                    Text("提供商").tag(true)
                    Text("模型").tag(false)
                }
                .quartetAdaptiveSegmentedPicker()
                .onChange(of: trendByAIProvider) { _, _ in hiddenSeries = [] }
            }
            if mode == .workspaces {
                Picker("趋势指标", selection: $workspaceMetric) {
                    ForEach(StatsDisplayMode.workspaceMetrics) { metric in
                        Text(metric.statisticTitle.localized(in: locale)).tag(metric)
                            .accessibilityIdentifier("stats-workspace-metric-\(metric.rawValue)")
                    }
                }
                .quartetAdaptiveSegmentedPicker()
                .frame(minHeight: 44)
                .accessibilityIdentifier("stats-workspace-metric")
            }
            if series.isEmpty {
                Text((mode == .cache ? "所选范围内没有可计算缓存命中率的模型输入数据。"
                    : mode == .tools ? "所选范围内没有工具调用" : "所选范围暂无数据").localized(in: locale))
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            } else {
                StatsTrendPlot(
                    series: (visible.isEmpty ? series : visible).map(\.plot),
                    periodCount: activity.periods.count,
                    selectedIndex: Binding(get: { selectedIndex }, set: { index in
                        if let index { selectedStartAt = activity.periods[index].startAt }
                    }),
                    labelAt: { label(activity.periods[$0], full: false) },
                    formatAxis: { trendMetric.formatActivity($0, locale: locale) },
                    minimumScale: mode == .duration ? 3_000 : mode == .workspaces ? 3 : 1,
                    axisMaximum: mode == .cache ? 1 : nil,
                    tapToSelect: mode.usesActivityLayout,
                    showArea: !dailyGrouped
                )
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(title.localized(in: locale))
                .accessibilityValue(selectedPeriod.map(periodCaption) ?? "")
                .accessibilityHint(activity.hourly ? "上下轻扫以逐小时浏览" : "上下轻扫以逐日浏览")
                .accessibilityAdjustableAction { direction in
                    guard let index = selectedIndex ?? activity.periods.indices.last else { return }
                    switch direction {
                    case .increment: selectedStartAt = activity.periods[min(index + 1, activity.periods.count - 1)].startAt
                    case .decrement: selectedStartAt = activity.periods[max(index - 1, 0)].startAt
                    @unknown default: break
                    }
                }
                .accessibilityIdentifier("stats-usage-chart")
                if series.count > 1 || dailyGrouped || mode == .workspaces {
                    ScrollView(.horizontal) {
                        HStack(spacing: 12) {
                            ForEach(series) { line in
                                let shown = visible.isEmpty || !hiddenSeries.contains(line.id)
                                let value = dailyGrouped && shown ? selectedIndex.map {
                                    trendMetric.formatActivity(line.plot.values[$0], locale: locale)
                                } : nil
                                Button {
                                    if visible.isEmpty { hiddenSeries = [] }
                                    if hiddenSeries.contains(line.id) { hiddenSeries.remove(line.id) }
                                    else if visible.count > 1 || visible.isEmpty { hiddenSeries.insert(line.id) }
                                } label: {
                                    Label {
                                        HStack(spacing: 5) {
                                            Text(line.title).strikethrough(!shown)
                                            if let value { Text(value).fontWeight(.semibold).monospacedDigit() }
                                        }
                                    } icon: {
                                        Circle().fill(line.plot.color.opacity(shown ? 1 : 0.35)).frame(width: 7, height: 7)
                                    }
                                    .font(.quartet(.detail))
                                    .frame(minHeight: 44)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(line.title)
                                .accessibilityValue(value ?? "")
                                .accessibilityAddTraits(shown ? .isSelected : [])
                                .accessibilityIdentifier("stats-series-\(line.id)")
                            }
                        }
                    }
                    .scrollIndicators(dailyGrouped ? .visible : .hidden)
                }
            }
            if mode.usesActivityLayout, let selectedPeriod {
                Text(periodCaption(selectedPeriod))
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .accessibilityHidden(true)
            }
        }
    }

    private func periodCaption(_ period: UsageActivityPeriod) -> String {
        let value = trendMetric.formatActivity(periodValue(period, as: trendMetric), locale: locale)
        let name = trendMetric.statisticTitle.localized(in: locale)
        return "\(label(period)) · \(name) \(value)"
    }

    private func workspaceRow(_ workspace: StatsWorkspaceIdentity, entries: [UsageStatsWorkspaceRow], timing: Bool) -> StatsActivityRow {
        StatsActivityRow(
            id: "\(workspace.id)|\(workspace.title)",
            title: workspace.title,
            value: trendMetric.needsTiming && !timing ? nil : workspaceValue(entries, as: trendMetric),
            workspace: workspace, workspaceEntries: entries
        )
    }

    private func modelRow(id: String, title: String, totals: some UsageStatsTotals, timing: Bool) -> StatsActivityRow {
        StatsActivityRow(id: id, title: modelName(title),
                         value: mode.needsTiming && !timing ? nil : mode.activityValue(totals), tokens: totals.tokens)
    }

    private func sorted(_ rows: [StatsActivityRow]) -> [StatsActivityRow] {
        rows.sorted {
            if $0.value == $1.value { return $0.title.localizedStandardCompare($1.title) == .orderedAscending }
            return ($0.value ?? -1) > ($1.value ?? -1)
        }
    }

    private func detailRows(period: UsageActivityPeriod?, timing: Bool) -> [StatsActivityRow] {
        switch activeGroup {
        case .periods:
            return activity.periods.reversed().filter { $0.workspaces?.isEmpty == false || $0.partial == true }.map { period in
                StatsActivityRow(id: String(period.startAt), title: label(period), value: periodValue(period, as: mode))
            }
        case .models:
            if let period {
                let names = modelNames
                return sorted((period.models ?? [:]).map { id, totals in
                    modelRow(id: id, title: names[id] ?? id, totals: totals, timing: timing)
                })
            }
            return sorted(report.byModel.map { model in
                modelRow(id: model.id, title: model.modelName ?? model.id, totals: model, timing: timing)
            })
        case .workspaces:
            if let period {
                let workspaceUsage = StatsWorkspaceTrend(periods: [period], summary: report.byWorkspace)
                return sorted(workspaceUsage.byPeriod[0].compactMap { id, entries in
                    workspaceUsage.identities[id].map { workspaceRow($0, entries: entries, timing: timing) }
                })
            }
            return sorted(report.byWorkspace.map { workspaceRow(StatsWorkspaceIdentity($0), entries: [$0], timing: timing) })
        case .tools:
            let tools = period.map { $0.tools ?? [] } ?? report.byTool
            return sorted(tools.map { tool in
                StatsActivityRow(id: tool.toolKey, title: tool.toolKey,
                                 value: timing ? Double(tool.count) : nil, toolMs: timing ? tool.totalMs : nil)
            })
        }
    }

    private var details: some View {
        let period = periodOnly ? selectedPeriod : nil
        let timing = period.map { $0.partial != true || $0.detailedTurns > 0 }
            ?? (activity.partial != true || activity.detailedTurns > 0)
        let total = detailValue(as: trendMetric, period: period)
        let rows = detailRows(period: period, timing: timing)
        let capped = activeGroup == .tools && rows.count > 8
        return VStack(alignment: .leading, spacing: 8) {
            heading(mode == .workspaces ? "工作区汇总" : "明细")
            if mode.usesActivityLayout { detailScope(period) }
            if groups.count > 1 {
                Picker("明细", selection: Binding(get: { activeGroup }, set: { group = $0 })) {
                    ForEach(groups) { item in
                        Text(item.title(hourly: activity.hourly).localized(in: locale)).tag(item)
                    }
                }
                .quartetAdaptiveSegmentedPicker()
                .accessibilityIdentifier("stats-usage-detail")
            }
            if rows.isEmpty {
                Text((mode == .tools ? "所选范围内没有工具调用" : "所选范围暂无数据").localized(in: locale))
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            LazyVStack(alignment: .leading, spacing: 0) {
                if mode == .workspaces, !rows.isEmpty {
                    HStack {
                        Text("工作区")
                        Spacer()
                        Text(trendMetric.statisticTitle.localized(in: locale))
                    }
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .accessibilityHidden(true)
                }
                ForEach(rows.prefix(capped && !allTools ? 8 : rows.count)) { row in
                    detailRow(row, total: total, timing: timing)
                    Divider().overlay(QuartetTheme.divider)
                }
                if mode == .workspaces, !rows.isEmpty {
                    workspaceTotals(period)
                }
            }
            if capped {
                Button(allTools ? "收起排行".localized(in: locale)
                       : String(format: "显示全部 %lld 项".localized(in: locale), Int64(rows.count))) {
                    allTools.toggle()
                }
                .font(.quartet(.control, weight: .semibold))
                .frame(minHeight: 44)
                .accessibilityIdentifier("stats-tools-expand")
            }
        }
    }

    private func detailScope(_ period: UsageActivityPeriod?) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) { detailScopeControls(period) }
            VStack(alignment: .leading, spacing: 4) { detailScopeControls(period) }
        }
        .font(.quartet(.detail))
    }

    @ViewBuilder
    private func detailScopeControls(_ period: UsageActivityPeriod?) -> some View {
        Text(period.map { label($0) } ?? "整个区间".localized(in: locale))
            .foregroundStyle(QuartetTheme.secondaryText)
            .accessibilityIdentifier("stats-detail-scope")
        if selectedPeriod != nil {
            let action = period != nil ? "返回整个区间" : activity.hourly ? "仅看这一小时" : "仅看这一天"
            Button {
                periodOnly = period == nil
            } label: {
                Text(action.localized(in: locale))
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(QuartetTheme.accent)
            .accessibilityIdentifier("stats-detail-period-toggle")
        }
    }

    private func detailValue(as metric: StatsDisplayMode, period: UsageActivityPeriod?) -> Double? {
        if let period { return periodValue(period, as: metric) }
        return rangeValue(as: metric)
    }

    private func workspaceTotals(_ period: UsageActivityPeriod?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("总计")
                Spacer()
                metricValue(detailValue(as: trendMetric, period: period))
            }
            .font(.quartet(.control, weight: .semibold))
            StatsActivityValueGrid(fields: workspaceFields { detailValue(as: $0, period: period) })
        }
        .padding(.vertical, 7)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stats-workspace-totals")
    }

    private func metricValue(_ value: Double?) -> some View {
        let formatted = trendMetric.formatActivity(value, locale: locale)
        return Text(formatted)
            .fontWeight(.semibold)
            .monospacedDigit()
            .accessibilityLabel("\(trendMetric.statisticTitle.localized(in: locale)) \(formatted)")
    }

    private func detailRow(_ row: StatsActivityRow, total: Double?, timing: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if mode == .workspaces, let workspace = row.workspace {
                    Circle().fill(workspaceColor(workspace.id)).frame(width: 7, height: 7).accessibilityHidden(true)
                }
                if let workspace = row.workspace, !workspace.deleted, !workspace.id.isEmpty {
                    Button {
                        onOpenWorkspace(workspace.id)
                    } label: {
                        Text(row.title).frame(minHeight: 44, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(QuartetTheme.accent)
                    .accessibilityIdentifier("stats-open-workspace-\(workspace.id)")
                } else {
                    Text(row.title)
                    if row.workspace?.deleted == true {
                        Text("（已删除）").font(.quartet(.detail)).foregroundStyle(QuartetTheme.secondaryText)
                    }
                }
                Spacer(minLength: 4)
                metricValue(row.value)
                if mode != .cache, mode != .workspaces, let share = share(row.value, of: total) {
                    Text(share).font(.quartet(.detail)).foregroundStyle(QuartetTheme.secondaryText)
                }
            }
            let fields = rowFields(row, timing: timing)
            if !fields.isEmpty { StatsActivityValueGrid(fields: fields) }
        }
        .font(.quartet(.control))
        .padding(.vertical, 7)
        .accessibilityElement(children: .contain)
    }

    private func rowFields(_ row: StatsActivityRow, timing: Bool) -> [StatsActivityField] {
        if mode == .tools {
            return [StatsActivityField("累计工具耗时", row.toolMs.map(StatsFormat.duration) ?? "—")]
        }
        if mode == .cache, let tokens = row.tokens {
            return [
                StatsActivityField("缓存读取", StatsFormat.count(tokens.cachedRead)),
                StatsActivityField("缓存写入", StatsFormat.count(tokens.cachedWrite)),
                StatsActivityField("输入 Token", StatsFormat.count(Int(clamping: UInt64(StatsFormat.providerInput(tokens)))))
            ]
        }
        if mode == .workspaces {
            return workspaceFields { metric in
                if metric.needsTiming && !timing { return nil }
                return workspaceValue(row.workspaceEntries, as: metric)
            }
        }
        return []
    }

    private func workspaceFields(_ value: (StatsDisplayMode) -> Double?) -> [StatsActivityField] {
        workspaceColumns.map { metric in
            StatsActivityField(metric.statisticTitle, metric.formatActivity(value(metric), locale: locale))
        }
    }

    private func share(_ value: Double?, of total: Double?) -> String? {
        guard let value, let total, total > 0 else { return nil }
        return StatsFormat.percentage(value / total, locale: locale)
    }

    private func heading(_ title: String) -> some View {
        Text(title.localized(in: locale))
            .font(.quartet(.headline, weight: .semibold))
            .accessibilityAddTraits(.isHeader)
    }
}

private struct StatsWorkspaceTrend {
    let identities: [String: StatsWorkspaceIdentity]
    let byPeriod: [[String: [UsageStatsWorkspaceRow]]]

    init(periods: [UsageActivityPeriod], summary: [UsageStatsWorkspaceRow]) {
        let byId = Dictionary(summary.map { ($0.workspaceId, $0) }, uniquingKeysWith: { _, last in last })
        let byName = Dictionary(summary.compactMap { row in row.workspaceName.map { ($0, row) } }, uniquingKeysWith: { _, last in last })
        var identities: [String: StatsWorkspaceIdentity] = [:]
        byPeriod = periods.map { period in
            Dictionary(grouping: period.workspaces ?? []) { workspace in
                // The range summary can bind historical IDs to a current workspace by name.
                let row = byId[workspace.workspaceId] ?? workspace.workspaceName.flatMap { byName[$0] }
                let id = row?.workspaceId ?? workspace.workspaceId
                let fallback = workspace.workspaceName.flatMap { $0.isEmpty ? nil : $0 } ?? identities[id]?.title
                let identity = StatsWorkspaceIdentity(row ?? workspace, fallbackTitle: fallback, unmatched: row == nil)
                identities[identity.id] = identity
                return identity.id
            }
        }
        self.identities = identities
    }
}

private struct StatsWorkspaceIdentity {
    let id: String
    let title: String
    let deleted: Bool

    init(_ row: UsageStatsWorkspaceRow, fallbackTitle: String? = nil, unmatched: Bool = false) {
        id = row.workspaceId
        title = row.workspaceName.flatMap { $0.isEmpty ? nil : $0 } ?? fallbackTitle ?? row.workspaceId
        deleted = unmatched || row.deleted == true
    }
}

private struct StatsActivitySeries: Identifiable {
    let title: String
    let plot: StatsTrendPlotSeries
    var id: String { plot.id }
}

private struct StatsActivityRow: Identifiable {
    let id: String
    let title: String
    let value: Double?
    var tokens: UsageStatsTokenTotals?
    var toolMs: Int64?
    var workspace: StatsWorkspaceIdentity?
    var workspaceEntries: [UsageStatsWorkspaceRow] = []
}

private struct StatsActivityField: Identifiable {
    let title: String
    let value: String
    var id: String { title }

    init(_ title: String, _ value: String) {
        self.title = title
        self.value = value
    }
}

private struct StatsActivityValueGrid: View {
    @Environment(\.locale) private var locale
    let fields: [StatsActivityField]

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 112), alignment: .leading)], alignment: .leading, spacing: 7) {
            ForEach(fields) { field in
                VStack(alignment: .leading, spacing: 2) {
                    Text(field.title.localized(in: locale)).foregroundStyle(QuartetTheme.secondaryText)
                    Text(field.value).fontWeight(.semibold).monospacedDigit()
                }
                .font(.quartet(.detail))
                .accessibilityElement(children: .combine)
            }
        }
    }
}

private struct StatsTokenComposition: View {
    @Environment(\.locale) private var locale
    let totals: UsageStatsSectionTotals

    var body: some View {
        let tokens = totals.tokens
        let unclassified = max(0, tokens.total - tokens.reported - tokens.estimated)
        let unknownTurns = max(0, totals.turnCount - tokens.reportedTurns - tokens.estimatedTurns)
        let sources = [
            source("厂商上报", count: tokens.reported, turns: tokens.reportedTurns),
            source("本地估算", count: tokens.estimated, turns: tokens.estimatedTurns)
        ] + (unclassified > 0 || unknownTurns > 0 ? [source("未记录来源", count: unclassified, turns: unknownTurns)] : [])
        VStack(alignment: .leading, spacing: 8) {
            Text("Token 统计方式（按 Turn）")
                .font(.quartet(.control, weight: .semibold))
                .accessibilityAddTraits(.isHeader)
            if totals.turnCount > 0 {
                let counts = [tokens.reportedTurns, tokens.estimatedTurns, unknownTurns]
                let colors = [QuartetTheme.accent, QuartetTheme.chartBlue, QuartetTheme.secondaryText]
                GeometryReader { proxy in
                    HStack(spacing: 0) {
                        ForEach(counts.indices, id: \.self) { index in
                            Rectangle().fill(colors[index]).frame(width: proxy.size.width * CGFloat(counts[index]) / CGFloat(totals.turnCount))
                        }
                    }
                    .clipShape(Capsule())
                }
                .frame(height: 8)
                .accessibilityHidden(true)
            }
            StatsActivityValueGrid(fields: sources)
            Text("厂商上报的用量明细")
                .font(.quartet(.control, weight: .semibold))
                .accessibilityAddTraits(.isHeader)
            StatsActivityValueGrid(fields: [
                StatsActivityField("输入 Token", StatsFormat.count(tokens.input)),
                StatsActivityField("输出 Token", StatsFormat.count(tokens.output)),
                StatsActivityField("缓存读取", StatsFormat.count(tokens.cachedRead)),
                StatsActivityField("缓存写入", StatsFormat.count(tokens.cachedWrite)),
                StatsActivityField("推理 Token", StatsFormat.count(tokens.reasoning)),
                StatsActivityField("图片估算", StatsFormat.count(tokens.imageEstimate))
            ])
            Text("总 Token 由厂商上报与本地估算合并。缓存、推理和图片估算用于解释总量。")
                .font(.quartet(.detail))
                .foregroundStyle(QuartetTheme.secondaryText)
        }
    }

    private func source(_ title: String, count: Int, turns: Int) -> StatsActivityField {
        let amount = "\(StatsFormat.count(count)) Token"
        guard totals.turnCount > 0 else { return StatsActivityField(title, amount) }
        let portion = StatsFormat.percentage(Double(turns) / Double(totals.turnCount), locale: locale)
        return StatsActivityField(title, "\(amount) · \(StatsFormat.count(turns)) Turn · \(portion)")
    }
}

enum StatsFormat {
    static let unknownModelID = "(unknown model)"

    static func duration(_ milliseconds: Int64) -> String {
        guard milliseconds >= 1_000 else { return "0s" }
        if milliseconds < 60_000 { return "\(milliseconds / 1_000)s" }
        if milliseconds < 3_600_000 { return "\(milliseconds / 60_000)m" }
        let hours = milliseconds / 3_600_000
        let minutes = milliseconds % 3_600_000 / 60_000
        return minutes == 0 ? "\(hours)h" : "\(hours)h \(minutes)m"
    }

    static func count(_ value: Int) -> String {
        guard value > 0 else { return "0" }
        if value < 1_000 { return String(value) }
        if value < 1_000_000 {
            return compactCount(value, divisor: 1_000, suffix: "K")
        }
        if value < 1_000_000_000 {
            return compactCount(value, divisor: 1_000_000, suffix: "M")
        }
        return compactCount(value, divisor: 1_000_000_000, suffix: "B")
    }

    private static func compactCount(_ value: Int, divisor: Double, suffix: String) -> String {
        let number = String(format: "%.1f", Double(value) / divisor)
        let trimmed = number.hasSuffix(".0") ? String(number.dropLast(2)) : number
        return trimmed + suffix
    }

    // Provider APIs differ on whether input already includes cache reads and
    // writes. Provider total minus output gives the shared input total; the
    // other candidates preserve partial reports and cap the rate at 100%.
    static func providerInput(_ tokens: UsageStatsTokenTotals) -> Double {
        let reportedInput = max(0, Double(tokens.reported) - Double(tokens.output))
        let input = max(0, Double(tokens.input))
        let cachedRead = max(0, Double(tokens.cachedRead))
        let cachedWrite = max(0, Double(tokens.cachedWrite))
        return max(max(reportedInput, input), cachedRead + cachedWrite)
    }

    static func cacheHitRate(_ tokens: UsageStatsTokenTotals) -> Double? {
        let providerInput = providerInput(tokens)
        guard providerInput > 0 else { return nil }
        return min(1, max(0, Double(tokens.cachedRead)) / providerInput)
    }

    static func percentage(_ value: Double?, locale: Locale = AppLanguage.currentLocale) -> String {
        guard let value else { return "—" }
        return value.formatted(.percent.precision(.fractionLength(1)).locale(locale))
    }

    // 批量转换时传入同一个 Calendar：Calendar.current 每次取值都会复制一份日历。
    static func dateKey(_ date: Date, calendar: Calendar = .current) -> String {
        let components = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", components.year ?? 0, components.month ?? 0, components.day ?? 0)
    }

    static func date(_ key: String, calendar: Calendar = .current) -> Date? {
        let values = key.split(separator: "-").compactMap { Int($0) }
        guard values.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: values[0], month: values[1], day: values[2]))
    }

    static func modelName(_ value: String, locale: Locale = AppLanguage.currentLocale) -> String {
        value.isEmpty || value == unknownModelID || value == "__unknown_model__"
            ? "未知模型".localized(in: locale)
            : value
    }
}
