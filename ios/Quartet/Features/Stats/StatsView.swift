import SwiftUI
import UIKit

struct StatsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.locale) private var locale
    @Environment(\.mainTabBarInset) private var mainTabBarInset

    @State private var preset: StatsRangePreset = .thirtyDays
    @State private var mode: StatsDisplayMode = .cost
    @State private var workspaceId = ""
    @State private var agentId = ""
    @State private var customFrom = Calendar.current.date(byAdding: .day, value: -29, to: Date()) ?? Date()
    @State private var customTo = Date()
    @State private var controlsPosition = ScrollPosition(idType: String.self)
    let onOpenWorkspace: (String) -> Void

    @State private var availableWorkspaces: [UsageDashboardWorkspace] = []
    @State private var knownAgents: [String: UsageDashboardAgent] = [:]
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

    private var agentOptions: [String] {
        let values = report?.agentIds ?? report?.dashboard?.agents.keys.map { $0 } ?? []
        return Set(values.filter { !$0.isEmpty } + (agentId.isEmpty ? [] : [agentId])).sorted()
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
                        if let agentError = report.agentError { errorCard(agentError) }
                        if let comparisonError = report.comparisonError { errorCard(comparisonError) }

                        if let dashboard = report.dashboard, mode == .cost {
                            StatsUsageOverview(
                                report: dashboard, mode: mode, agentId: agentId,
                                agents: report.agents ?? [:],
                                showIcons: model.can("agent.read")
                            )
                        } else if let activity = report.activity {
                            if report.byWorkspace.isEmpty, activity.partial != true {
                                emptyState
                            } else {
                                StatsActivityDashboard(
                                    report: report, activity: activity, mode: mode,
                                    showIcons: model.can("agent.read"), onOpenWorkspace: onOpenWorkspace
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
            agentId = ""
            availableWorkspaces = []
            knownAgents = [:]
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
                scopeFilters
                rangePresets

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

            if !agentOptions.isEmpty {
                Menu {
                    Picker("Agent", selection: $agentId) {
                        Text("所有 Agent").tag("")
                        ForEach(agentOptions, id: \.self) { id in
                            Text(knownAgents[id]?.displayName ?? id).tag(id)
                        }
                    }
                } label: {
                    scopeLabel(agentId.isEmpty ? "所有 Agent".localized(in: locale) : (knownAgents[agentId]?.displayName ?? agentId))
                }
                .accessibilityIdentifier("stats-agent")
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
            Text("完成一次 Agent 运行后，这里会显示耗时、Token、工具调用和趋势。")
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
        let scope = mode == .cost ? "cost" : "activity|\(agentId)"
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
                workspaceId: workspaceId, agentId: agentId,
                pastDay: preset == .pastDay
            )
            guard !Task.isCancelled, sequence == requestSequence, selection == selectionKey else { return }
            loadedReport = loaded
            loadedSelection = selection
            if let workspaces = loaded.workspaces {
                availableWorkspaces = workspaces
            }
            knownAgents.merge(loaded.agents ?? [:]) { _, current in current }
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
        case .duration, .turns: [.models, .workspaces, .periods]
        case .tools: [.tools, .periods]
        case .workspaces: [.workspaces, .periods]
        default: [.models, .periods]
        }
    }

    var needsTiming: Bool { self == .duration || self == .tools }
    var showsModelSeries: Bool { self == .tokens || self == .duration || self == .turns || self == .cache }

    func activityChartTitle(hourly: Bool) -> String {
        switch self {
        case .duration: hourly ? "每小时耗时" : "每日耗时"
        case .turns: hourly ? "每小时 Turn" : "每日 Turn"
        case .tools: hourly ? "每小时工具调用" : "每日工具调用"
        case .cache: hourly ? "每小时缓存命中率" : "每日缓存命中率"
        case .workspaces: hourly ? "每小时活跃工作区" : "每日活跃工作区"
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
    @Environment(\.locale) private var locale
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var group: StatsActivityGroup?
    @State private var trendByAgent = true
    @State private var hiddenSeries: Set<String> = []
    @State private var selectedStartAt: Int64?
    @State private var allTools = false

    let report: UsageStatsReport
    let activity: UsageActivityReport
    let mode: StatsDisplayMode
    let showIcons: Bool
    let onOpenWorkspace: (String) -> Void

    private var groups: [StatsActivityGroup] { mode.detailGroups }
    private var activeGroup: StatsActivityGroup { group ?? groups[0] }
    private var total: Double? {
        if activity.partial == true, report.byWorkspace.isEmpty { return nil }
        guard !mode.needsTiming || activity.partial != true || activity.detailedTurns > 0 else { return nil }
        return mode.activityValue(activity.totals, workspaceCount: report.byWorkspace.count)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            if activity.partial == true {
                Text("部分历史记录缺少所需的时段、Agent 或测量明细。此处汇总可用记录。")
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            let wide = sizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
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
                Text("按厂商上报的缓存读取占输入总量计算；本地估算 Turn 不参与。")
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            if mode == .tokens {
                if let sessions = activity.sessions, sessions > 0 {
                    Text(String(format: "%lld 个会话".localized(in: locale), locale: locale, Int64(sessions)))
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
                ForEach(activity.agentTokens.keys.sorted {
                    let lhs = activity.agentTokens[$0, default: 0]
                    let rhs = activity.agentTokens[$1, default: 0]
                    return lhs == rhs ? $0 < $1 : lhs > rhs
                }.filter { activity.agentTokens[$0, default: 0] > 0 }, id: \.self) { id in
                    let amount = activity.agentTokens[id, default: 0]
                    HStack {
                        if showIcons, let icon = report.agents?[id]?.iconUrl, icon.hasPrefix("/api/v1/icon?") {
                            AgentIdentityIcon(iconUrl: icon)
                        }
                        Text(agentName(id))
                        Spacer()
                        Text(StatsFormat.count(amount)).monospacedDigit()
                        if let share = share(Double(amount)) {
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

    private func agentName(_ id: String) -> String {
        id.isEmpty ? "未记录 Agent".localized(in: locale) : report.agents?[id]?.displayName ?? id
    }

    private func modelName(_ id: String) -> String { StatsFormat.modelName(id, locale: locale) }

    private func periodValue(_ period: UsageActivityPeriod) -> Double? {
        if period.partial == true, period.workspaces?.isEmpty != false { return nil }
        guard !mode.needsTiming || period.partial != true || period.detailedTurns > 0 else { return nil }
        return mode.activityValue(period.totals, workspaceCount: period.workspaces?.count ?? 0)
    }

    private func label(_ period: UsageActivityPeriod, full: Bool = true) -> String {
        StatsFormat.periodLabel(startAt: period.startAt, date: period.date, hourly: activity.hourly, full: full, locale: locale)
    }

    private var series: [StatsActivitySeries] {
        let palette = [QuartetTheme.chartBlue, QuartetTheme.chartOrange, QuartetTheme.chartViolet,
                       QuartetTheme.chartRose, QuartetTheme.chartCyan, QuartetTheme.chartAmber]
        let byAgent = mode == .tokens && trendByAgent
        let ids: [String]
        if byAgent {
            ids = activity.agentTokens.keys.sorted()
        } else if mode.showsModelSeries {
            ids = Set(activity.periods.flatMap { $0.models?.keys.map { $0 } ?? [] }).sorted()
        } else {
            ids = []
        }
        let total = StatsActivitySeries(title: "总计".localized(in: locale), plot: StatsTrendPlotSeries(
            id: "total", color: QuartetTheme.accent, values: activity.periods.map(periodValue)
        ))
        let groups = ids.enumerated().map { index, id in
            let values = activity.periods.map { period -> Double? in
                if period.partial == true, period.workspaces?.isEmpty != false { return nil }
                if byAgent { return Double(period.agentTokens?[id] ?? 0) }
                if mode.needsTiming && periodValue(period) == nil { return nil }
                if let model = period.models?[id] { return mode.activityValue(model) }
                return mode == .cache ? nil : 0
            }
            return StatsActivitySeries(title: byAgent ? agentName(id) : modelName(id), plot: StatsTrendPlotSeries(
                id: "\(byAgent ? "agent" : "model"):\(id)", color: palette[index % palette.count], values: values
            ))
        }
        return ([total] + groups).filter { $0.plot.values.contains { $0 != nil } }
    }

    private var selectedIndex: Int? {
        activity.periods.firstIndex { $0.startAt == selectedStartAt } ?? activity.periods.indices.last
    }

    private var trend: some View {
        let series = self.series
        let visible = series.filter { !hiddenSeries.contains($0.id) }
        let title = mode.activityChartTitle(hourly: activity.hourly)
        return VStack(alignment: .leading, spacing: 8) {
            heading(title)
            if mode == .tokens {
                Picker("趋势分组", selection: $trendByAgent) {
                    Text("Agent").tag(true)
                    Text("模型").tag(false)
                }
                .quartetAdaptiveSegmentedPicker()
                .onChange(of: trendByAgent) { _, _ in hiddenSeries = [] }
            }
            if series.isEmpty {
                Text((mode == .cache ? "所选范围内没有可计算缓存命中率的模型输入数据。" : "所选范围暂无数据").localized(in: locale))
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
                    formatAxis: { mode.formatActivity($0, locale: locale) },
                    minimumScale: mode == .duration ? 3_000 : 1,
                    axisMaximum: mode == .cache ? 1 : nil
                )
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(title.localized(in: locale))
                .accessibilityValue(selectedIndex.map { index in
                    let period = activity.periods[index]
                    return "\(label(period)) · \(mode.formatActivity(periodValue(period), locale: locale))"
                } ?? "")
                .accessibilityHint(activity.hourly ? "上下轻扫以逐小时浏览" : "上下轻扫以逐日浏览")
                .accessibilityAdjustableAction { direction in
                    guard let index = selectedIndex else { return }
                    switch direction {
                    case .increment: selectedStartAt = activity.periods[min(index + 1, activity.periods.count - 1)].startAt
                    case .decrement: selectedStartAt = activity.periods[max(index - 1, 0)].startAt
                    @unknown default: break
                    }
                }
                .accessibilityIdentifier("stats-usage-chart")
                if series.count > 1 {
                    ScrollView(.horizontal) {
                        HStack(spacing: 12) {
                            ForEach(series) { line in
                                let shown = visible.isEmpty || !hiddenSeries.contains(line.id)
                                Button {
                                    if visible.isEmpty { hiddenSeries = [] }
                                    if hiddenSeries.contains(line.id) { hiddenSeries.remove(line.id) }
                                    else if visible.count > 1 || visible.isEmpty { hiddenSeries.insert(line.id) }
                                } label: {
                                    Label {
                                        Text(line.title).strikethrough(!shown)
                                    } icon: {
                                        Circle().fill(line.plot.color.opacity(shown ? 1 : 0.35)).frame(width: 7, height: 7)
                                    }
                                    .font(.quartet(.detail))
                                    .frame(minHeight: 44)
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(shown ? .isSelected : [])
                            }
                        }
                    }
                    .scrollIndicators(.hidden)
                }
            }
            if let index = selectedIndex { periodDetail(activity.periods[index]) }
        }
    }

    private func periodDetail(_ period: UsageActivityPeriod) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            heading(label(period))
            LabeledContent(mode.statisticTitle.localized(in: locale), value: mode.formatActivity(periodValue(period), locale: locale))
            if mode == .tokens {
                LabeledContent("Turn", value: StatsFormat.count(period.totals.turnCount))
                LabeledContent("缓存命中率", value: StatsFormat.percentage(StatsFormat.cacheHitRate(period.totals.tokens), locale: locale))
            }
            ForEach(periodRows(period)) { row in
                LabeledContent(row.title, value: (mode == .workspaces ? StatsDisplayMode.duration : mode)
                    .formatActivity(row.value, locale: locale))
                    .accessibilityElement(children: .combine)
            }
            if mode == .tokens { StatsTokenComposition(totals: period.totals, selected: true) }
        }
        .font(.quartet(.detail))
        .statsCard(contentPadding: 11)
        .accessibilityIdentifier("stats-period-detail")
    }

    private func workspaceRow(_ workspace: UsageStatsWorkspaceRow, timing: Bool) -> StatsActivityRow {
        StatsActivityRow(
            id: "\(workspace.workspaceId)|\(workspace.workspaceName ?? "")",
            title: workspace.workspaceName ?? workspace.workspaceId,
            value: (mode == .workspaces || mode.needsTiming) && !timing ? nil
                : mode == .workspaces ? Double(workspace.totalMs) : mode.activityValue(workspace),
            tokens: workspace.tokens, turns: workspace.turnCount, toolCalls: workspace.toolCallCount, workspace: workspace
        )
    }

    private func toolRow(_ tool: UsageStatsToolRow) -> StatsActivityRow {
        StatsActivityRow(id: tool.toolKey, title: tool.toolKey, value: Double(tool.count), toolMs: tool.totalMs)
    }

    private func sorted(_ rows: [StatsActivityRow]) -> [StatsActivityRow] {
        rows.sorted {
            if $0.value == $1.value { return $0.title.localizedStandardCompare($1.title) == .orderedAscending }
            return ($0.value ?? -1) > ($1.value ?? -1)
        }
    }

    private func periodRows(_ period: UsageActivityPeriod) -> [StatsActivityRow] {
        switch mode {
        case .tools: sorted((period.tools ?? []).map(toolRow))
        case .workspaces:
            sorted((period.workspaces ?? []).map { workspaceRow($0, timing: period.partial != true || period.detailedTurns > 0) })
        default:
            sorted((period.models ?? [:]).map { id, totals in
                StatsActivityRow(id: id, title: modelName(id), value: mode.needsTiming && periodValue(period) == nil
                    ? nil : mode.activityValue(totals))
            })
        }
    }

    private var detailRows: [StatsActivityRow] {
        switch activeGroup {
        case .periods:
            return activity.periods.reversed().filter { $0.workspaces?.isEmpty == false || $0.partial == true }.map { period in
                StatsActivityRow(id: String(period.startAt), title: label(period), value: periodValue(period),
                    tokens: period.totals.tokens, turns: period.totals.turnCount, toolCalls: period.totals.toolCallCount)
            }
        case .models:
            return sorted(report.byModel.map { model in
                StatsActivityRow(id: model.id, title: modelName(model.modelName ?? model.id),
                    value: mode.needsTiming && total == nil ? nil : mode.activityValue(model), tokens: model.tokens)
            })
        case .workspaces:
            return sorted(report.byWorkspace.map { workspaceRow($0, timing: activity.partial != true || activity.detailedTurns > 0) })
        case .tools: return sorted(report.byTool.map(toolRow))
        }
    }

    private var details: some View {
        let rows = detailRows
        let capped = activeGroup == .tools && rows.count > 8
        return VStack(alignment: .leading, spacing: 8) {
            heading("明细")
            Picker("明细", selection: Binding(get: { activeGroup }, set: { group = $0 })) {
                ForEach(groups) { item in
                    Text(item.title(hourly: activity.hourly).localized(in: locale)).tag(item)
                }
            }
            .quartetAdaptiveSegmentedPicker()
            .accessibilityIdentifier("stats-usage-detail")
            if rows.isEmpty {
                Text((mode == .tools ? "所选范围内没有工具调用" : "所选范围暂无数据").localized(in: locale))
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(rows.prefix(capped && !allTools ? 8 : rows.count)) { row in
                    detailRow(row)
                    Divider().overlay(QuartetTheme.divider)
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

    private func detailRow(_ row: StatsActivityRow) -> some View {
        let valueMode: StatsDisplayMode = mode == .workspaces && activeGroup == .workspaces ? .duration : mode
        let display = mode.needsTiming && total == nil ? nil : row.value
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let workspace = row.workspace, workspace.deleted != true, !workspace.workspaceId.isEmpty {
                    Button {
                        onOpenWorkspace(workspace.workspaceId)
                    } label: {
                        Text(row.title).frame(minHeight: 44, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(QuartetTheme.accent)
                    .accessibilityIdentifier("stats-open-workspace-\(workspace.workspaceId)")
                } else {
                    Text(row.title)
                    if row.workspace?.deleted == true {
                        Text("（已删除）").font(.quartet(.detail)).foregroundStyle(QuartetTheme.secondaryText)
                    }
                }
                Spacer(minLength: 4)
                Text(valueMode.formatActivity(display, locale: locale)).fontWeight(.semibold).monospacedDigit()
                if mode != .cache, mode != .workspaces, let share = share(display) {
                    Text(share).font(.quartet(.detail)).foregroundStyle(QuartetTheme.secondaryText)
                }
            }
            let fields = rowFields(row)
            if !fields.isEmpty { StatsActivityValueGrid(fields: fields) }
        }
        .font(.quartet(.control))
        .padding(.vertical, 7)
        .accessibilityElement(children: .contain)
    }

    private func rowFields(_ row: StatsActivityRow) -> [StatsActivityField] {
        if mode == .tools, let toolMs = row.toolMs {
            return [StatsActivityField("总耗时", StatsFormat.duration(toolMs))]
        }
        guard let tokens = row.tokens else { return [] }
        if mode == .cache {
            return [
                StatsActivityField("缓存读取", StatsFormat.count(tokens.cachedRead)),
                StatsActivityField("缓存写入", StatsFormat.count(tokens.cachedWrite)),
                StatsActivityField("输入 Token", StatsFormat.count(Int(clamping: UInt64(StatsFormat.providerInput(tokens)))))
            ]
        }
        if mode == .workspaces {
            return [
                StatsActivityField("Turn", StatsFormat.count(row.turns ?? 0)),
                StatsActivityField("总 Token", StatsFormat.count(tokens.total)),
                StatsActivityField("工具调用", StatsFormat.count(row.toolCalls ?? 0))
            ]
        }
        return []
    }

    private func share(_ value: Double?) -> String? {
        guard let value, let total, total > 0 else { return nil }
        return StatsFormat.percentage(value / total, locale: locale)
    }

    private func heading(_ title: String) -> some View {
        Text(title.localized(in: locale))
            .font(.quartet(.headline, weight: .semibold))
            .accessibilityAddTraits(.isHeader)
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
    var turns: Int?
    var toolCalls: Int?
    var toolMs: Int64?
    var workspace: UsageStatsWorkspaceRow?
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
    var selected = false

    var body: some View {
        let tokens = totals.tokens
        let unclassified = max(0, tokens.total - tokens.reported - tokens.estimated)
        let unknownTurns = max(0, totals.turnCount - tokens.reportedTurns - tokens.estimatedTurns)
        let sources = [
            source("厂商上报", count: tokens.reported, turns: tokens.reportedTurns),
            source("本地估算", count: tokens.estimated, turns: tokens.estimatedTurns)
        ] + (unclassified > 0 || unknownTurns > 0 ? [source("未记录来源", count: unclassified, turns: unknownTurns)] : [])
        VStack(alignment: .leading, spacing: 8) {
            Text(selected ? "所选时段的 Token 来源" : "Token 统计方式（按 Turn）")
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
