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
    @State private var metric: StatsTrendMetric = .tokens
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
        report?.workspaces ?? model.workspaces.map { UsageDashboardWorkspace(id: $0.id, title: $0.title) }
    }

    private var selectedAgent: String {
        report?.dashboard?.agents[agentId] == nil ? "" : agentId
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    controls

                    if let errorDetail {
                        errorCard(errorDetail)
                    }

                    if mode != .activity, let report, let dashboard = report.dashboard {
                        StatsUsageOverview(
                            report: dashboard, mode: mode, agentId: selectedAgent,
                            agents: report.agents ?? [:], agentError: report.agentError,
                            showIcons: model.can("agent.read")
                        )
                    } else if mode == .activity || report != nil {
                        activityBody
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
            errorDetail = nil
        }
        .task(id: loadKey) {
            await loadStats()
        }
    }

    @ViewBuilder
    private var activityBody: some View {
        if let report, report.hasData {
            StatsKPIGrid(report: report, periodDays: periodDays(in: report.range))
            StatsTrendCard(report: report, metric: $metric)
            StatsWorkspaceRankCard(rows: report.byWorkspace)
            StatsModelRankCard(rows: report.byModel)
            StatsToolRankCard(rows: report.byTool)
        } else if isLoading || (report == nil && errorDetail == nil) {
            loadingState
        } else if errorDetail == nil {
            emptyState
        }
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 6) {
            Picker("统计视图", selection: $mode) {
                ForEach(StatsDisplayMode.allCases) { item in
                    Text(item.title.localized(in: locale))
                        .tag(item)
                        .accessibilityIdentifier("stats-mode-\(item.rawValue)")
                }
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("stats-mode")
            .onChange(of: mode) { _, value in
                if value == .activity, preset == .pastDay { preset = .thirtyDays }
                errorDetail = nil
            }

            scopeFilters
            ScrollView(.horizontal) {
                HStack(spacing: 5) {
                    ForEach(StatsRangePreset.allCases.filter { mode != .activity || $0 != .pastDay }) { item in
                        Button { preset = item } label: {
                            Text(item.title.localized(in: locale))
                                .font(.quartet(.detail, weight: .semibold))
                                .foregroundStyle(preset == item ? QuartetTheme.onAccent : QuartetTheme.secondaryText)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(preset == item ? QuartetTheme.accent : QuartetTheme.elevated, in: Capsule())
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(preset == item ? .isSelected : [])
                        .accessibilityIdentifier("stats-range-\(item.rawValue)")
                    }
                }
            }
            .scrollIndicators(.hidden)
            if preset == .custom {
                QuartetDateFieldPair {
                    QuartetCalendarDateField(title: "开始日期", selection: $customFrom, identifier: "stats-custom-from")
                    QuartetCalendarDateField(title: "结束日期", selection: $customTo, identifier: "stats-custom-to")
                }
                .onChange(of: customFrom) { _, value in
                    if value > customTo { customTo = value }
                }
                .onChange(of: customTo) { _, value in
                    if value < customFrom { customFrom = value }
                }
            }
        }
        .statsCard()
    }

    private var scopeFilters: some View {
        HStack(spacing: 12) {
            Menu {
                Picker("工作区", selection: $workspaceId) {
                    Text("所有工作区").tag("")
                    ForEach(workspaceOptions) { workspace in
                        Text(workspace.title).tag(workspace.id)
                    }
                }
            } label: {
                scopeLabel(workspaceOptions.first(where: { $0.id == workspaceId })?.title ?? "所有工作区".localized(in: locale))
            }
            .accessibilityIdentifier("stats-workspace")
            .onChange(of: workspaceId) { _, _ in agentId = "" }

            if mode != .activity, let report, let dashboard = report.dashboard {
                let ids = dashboard.agents.keys.filter { !$0.isEmpty }.sorted()
                if !ids.isEmpty {
                    Menu {
                        Picker("Agent", selection: $agentId) {
                            Text("所有 Agent").tag("")
                            ForEach(ids, id: \.self) { id in
                                Text(report.agents?[id]?.displayName ?? id).tag(id)
                            }
                        }
                    } label: {
                        scopeLabel(selectedAgent.isEmpty
                            ? "所有 Agent".localized(in: locale)
                            : (report.agents?[selectedAgent]?.displayName ?? selectedAgent))
                    }
                    .accessibilityIdentifier("stats-agent")
                }
            }
            Spacer(minLength: 0)
        }
        .font(.quartet(.control, weight: .semibold))
    }

    private func scopeLabel(_ title: String) -> some View {
        HStack(spacing: 4) {
            Text(title).lineLimit(1)
            Image(systemName: "chevron.down").font(.quartet(.compact, weight: .semibold))
                .accessibilityHidden(true)
        }
        .frame(minHeight: 44)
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
        let view = mode == .activity ? mode.rawValue : "usage"
        return "\(view)|\(preset.rawValue)|\(from)|\(to)|\(workspaceId)|\(model.connectionRevision)"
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
                compareWithPrevious: mode == .activity && preset != .allTime,
                dashboard: mode != .activity,
                workspaceId: workspaceId,
                pastDay: preset == .pastDay
            )
            guard !Task.isCancelled, sequence == requestSequence, selection == selectionKey else { return }
            loadedReport = loaded
            loadedSelection = selection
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

    private func periodDays(in range: UsageStatsRange) -> Int {
        guard let from = StatsFormat.date(range.from), let to = StatsFormat.date(range.to) else { return 0 }
        return (Calendar.current.dateComponents([.day], from: from, to: to).day ?? -1) + 1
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

enum StatsTrendMetric: String, CaseIterable, Identifiable {
    case duration
    case turns
    case tokens
    case cache

    var id: String { rawValue }

    var title: String {
        switch self {
        case .duration: "耗时"
        case .turns: "Turn"
        case .tokens: "Token"
        case .cache: "缓存"
        }
    }
}

private struct StatsKPIGrid: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let report: UsageStatsReport
    let periodDays: Int

    var body: some View {
        let cards = self.cards
        VStack(spacing: 0) {
            if dynamicTypeSize.isAccessibilitySize {
                ForEach(Array(cards.enumerated()), id: \.element.id) { index, card in
                    StatsKPIAccessibilityRow(card: card, periodDays: periodDays)
                    if index < cards.count - 1 {
                        Divider().overlay(QuartetTheme.divider)
                    }
                }
            } else {
                StatsKPIRow(cards: Array(cards.prefix(3)), periodDays: periodDays)
                Divider().overlay(QuartetTheme.divider)
                StatsKPIRow(cards: Array(cards.suffix(3)), periodDays: periodDays)
            }
        }
        .statsCard(contentPadding: 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stats-kpis")
    }

    private var cards: [StatsKPICard] {
        var totalMs: Int64 = 0
        var turns = 0
        var tokens = 0
        var reported = 0
        var input = 0
        var output = 0
        var cachedRead = 0
        var cachedWrite = 0
        var tools = 0
        for row in report.byWorkspace {
            totalMs += row.totalMs
            turns += row.turnCount
            tokens += row.tokens.total
            reported += row.tokens.reported
            input += row.tokens.input
            output += row.tokens.output
            cachedRead += row.tokens.cachedRead
            cachedWrite += row.tokens.cachedWrite
            tools += row.toolCallCount
        }
        let cacheHitRate = StatsFormat.cacheHitRate(UsageStatsTokenTotals(
            total: tokens,
            reported: reported,
            input: input,
            output: output,
            cachedRead: cachedRead,
            cachedWrite: cachedWrite
        ))
        return [
            StatsKPICard(id: "duration", title: "总耗时", value: StatsFormat.duration(totalMs), current: Double(totalMs), previous: report.previous.map { Double($0.totalMs) }, icon: "clock", color: QuartetTheme.accent),
            StatsKPICard(id: "turns", title: "Turn", value: StatsFormat.count(turns), current: Double(turns), previous: report.previous.map { Double($0.turnCount) }, icon: "bubble.left.and.bubble.right", color: QuartetTheme.chartGreen),
            StatsKPICard(id: "tokens", title: "Token", value: StatsFormat.count(tokens), current: Double(tokens), previous: report.previous.map { Double($0.tokensTotal) }, icon: "text.word.spacing", color: QuartetTheme.running),
            StatsKPICard(id: "tools", title: "工具调用", value: StatsFormat.count(tools), current: Double(tools), previous: report.previous.map { Double($0.toolCallCount) }, icon: "wrench.and.screwdriver", color: QuartetTheme.chartForest),
            StatsKPICard(id: "cache", title: "缓存命中率", value: StatsFormat.percentage(cacheHitRate), current: cacheHitRate, previous: report.previous?.cacheHitRate, icon: "archivebox", color: QuartetTheme.chartMutedGreen),
            StatsKPICard(id: "workspaces", title: "统计工作区", value: StatsFormat.count(report.byWorkspace.count), current: Double(report.byWorkspace.count), previous: report.previous.map { Double($0.workspaceCount) }, icon: "square.grid.2x2", color: QuartetTheme.chartGraphite)
        ]
    }
}

private struct StatsKPIRow: View {
    let cards: [StatsKPICard]
    let periodDays: Int

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(cards.enumerated()), id: \.element.id) { index, card in
                StatsKPICell(card: card, periodDays: periodDays)
                if index < cards.count - 1 {
                    Divider()
                        .overlay(QuartetTheme.divider)
                        .padding(.vertical, 10)
                }
            }
        }
    }
}

private struct StatsKPICell: View {
    @Environment(\.locale) private var locale
    let card: StatsKPICard
    let periodDays: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                Image(systemName: card.icon)
                    .font(.quartet(.compact, weight: .semibold))
                    .foregroundStyle(card.color)
                    .accessibilityHidden(true)
                Text(card.title.localized(in: locale))
                    .font(.quartet(.compact, weight: .medium))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }

            Text(card.value)
                .font(.quartet(.headline, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(QuartetTheme.primaryText)
                .minimumScaleFactor(0.72)
                .lineLimit(1)

            StatsDeltaLabel(current: card.current, previous: card.previous, periodDays: periodDays)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, minHeight: 76, alignment: .leading)
    }
}

private struct StatsKPIAccessibilityRow: View {
    @Environment(\.locale) private var locale
    let card: StatsKPICard
    let periodDays: Int

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: card.icon)
                .foregroundStyle(card.color)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(card.title.localized(in: locale))
                    .font(.quartet(.detail, weight: .medium))
                    .foregroundStyle(QuartetTheme.secondaryText)
                StatsDeltaLabel(current: card.current, previous: card.previous, periodDays: periodDays)
            }
            Spacer(minLength: 12)
            Text(card.value)
                .font(.quartet(.headline, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(QuartetTheme.primaryText)
                .multilineTextAlignment(.trailing)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }
}

private struct StatsKPICard: Identifiable {
    let id: String
    let title: String
    let value: String
    let current: Double?
    let previous: Double?
    let icon: String
    let color: Color
}

private struct StatsDeltaLabel: View {
    @Environment(\.locale) private var locale
    let current: Double?
    let previous: Double?
    let periodDays: Int

    var body: some View {
        Group {
            if let current, let previous, previous > 0 {
                let delta = (current - previous) / previous * 100
                let roundedDelta = Int(abs(delta).rounded())
                Label(
                    "\(roundedDelta)%",
                    systemImage: delta >= 0 ? "arrow.up.right" : "arrow.down.right"
                )
                .foregroundStyle(delta >= 0 ? QuartetTheme.accent : QuartetTheme.secondaryText)
                .accessibilityLabel(String(
                    format: (delta >= 0 ? "较前 %lld 天增加 %lld%%" : "较前 %lld 天减少 %lld%%").localized(in: locale),
                    locale: locale,
                    Int64(periodDays),
                    Int64(roundedDelta)
                ))
            } else if let current, previous == 0, current > 0 {
                Text("—  前期无数据")
                    .foregroundStyle(QuartetTheme.secondaryText)
            } else if previous != nil {
                Text("无对比周期")
                    .foregroundStyle(QuartetTheme.secondaryText)
            } else {
                Text(" ")
                    .accessibilityHidden(true)
            }
        }
        .font(.quartet(.compact, weight: .medium))
        .frame(minHeight: 14)
    }
}

private struct StatsTrendCard: View {
    @Environment(\.locale) private var locale
    let report: UsageStatsReport
    @Binding var metric: StatsTrendMetric

    var body: some View {
        // 派生数据在这里算一次后按值下传：图内选中日变化只会重算内容视图，
        // 不会再走一遍补齐日期、解析日期串和拆分模型序列的计算。
        StatsTrendCardContent(
            data: StatsTrendData(report: report, metric: metric, locale: locale),
            metric: $metric
        )
    }
}

private struct StatsTrendCardContent: View {
    @Environment(\.locale) private var locale
    let data: StatsTrendData
    @Binding var metric: StatsTrendMetric
    @State private var selectedDate: Date?

    var body: some View {
        let selectedIndex = data.nearestIndex(to: selectedDate ?? Calendar.current.startOfDay(for: Date()))
        let selectedDay = selectedIndex.map { data.days[$0] }
        let entries = selectedIndex.map { data.entries(at: $0, metric: metric) } ?? []

        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 10) {
                Text(trendTitle.localized(in: locale))
                    .font(.quartet(.headline, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)

                Picker("趋势指标", selection: $metric) {
                    ForEach(StatsTrendMetric.allCases) { item in
                        Text(item.title.localized(in: locale)).tag(item)
                    }
                }
                .quartetAdaptiveSegmentedPicker()
                .font(.quartet(.compact, weight: .semibold))
                .frame(maxWidth: .infinity)
                .accessibilityLabel("趋势指标")
                .accessibilityValue(metric.title.localized(in: locale))
                .accessibilityIdentifier("stats-trend-metric")
            }

            if metric == .cache {
                Label("按厂商上报的缓存读取占输入总量计算；本地估算 Turn 不参与。", systemImage: "externaldrive.badge.checkmark")
                    .font(.quartet(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }

            if !data.hasData {
                Text((metric == .cache ? "所选范围内没有可计算缓存命中率的模型输入数据。" : "所选范围暂无数据").localized(in: locale))
                    .font(.quartet(.control))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .frame(maxWidth: .infinity, minHeight: 180)
            } else {
                StatsTrendPlot(
                    series: data.series.map(\.plot),
                    periodCount: data.days.count,
                    selectedIndex: chartSelection(current: selectedIndex),
                    labelAt: { data.dates[$0].formatted(.dateTime.month(.abbreviated).day().locale(locale)) },
                    formatAxis: { StatsFormat.trend($0, metric: metric) },
                    minimumScale: metric == .duration ? 3_000 : 1,
                    axisMaximum: metric == .cache ? 1 : nil
                )
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(String(
                    format: "%@使用趋势图".localized(in: locale),
                    locale: locale,
                    metric.title.localized(in: locale)
                ))
                .accessibilityValue(accessibilityValue(for: selectedDay))
                .accessibilityHint("上下轻扫以逐日浏览")
                .accessibilityAdjustableAction { direction in
                    adjustAccessibilitySelection(direction, from: selectedIndex)
                }

                if let selectedDay {
                    if metric == .tokens {
                        StatsTokenDayDetail(
                            day: selectedDay,
                            modelEntries: entries.filter { !$0.isTotal }
                        )
                    } else {
                        StatsTrendDayTip(
                            date: selectedDay.date,
                            metric: metric,
                            entries: entries
                        )
                    }
                }

                ScrollView(.horizontal) {
                    HStack(spacing: 14) {
                        ForEach(data.series) { line in
                            Label {
                                Text(line.name).lineLimit(1)
                            } icon: {
                                Circle().fill(line.plot.color).frame(width: 8, height: 8)
                            }
                            .font(.quartet(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                        }
                    }
                }
                .scrollIndicators(.hidden)
            }
        }
        .statsCard()
        .accessibilityIdentifier("stats-trend")
    }

    private func chartSelection(current: Int?) -> Binding<Int?> {
        Binding(
            get: { current },
            set: { index in
                guard let index else { return }
                selectedDate = data.dates[index]
            }
        )
    }

    private var trendTitle: String {
        switch metric {
        case .tokens: "每日 Token"
        case .cache: "每日缓存命中率"
        case .duration, .turns: "使用趋势"
        }
    }

    private func accessibilityValue(for selectedDay: UsageStatsDailyRow?) -> String {
        guard let selectedDay else {
            return String(
                format: "共 %lld 天".localized(in: locale),
                locale: locale,
                Int64(data.days.count)
            )
        }
        let value = metric == .tokens
            ? StatsFormat.count(selectedDay.tokens.total)
            : StatsFormat.trend(StatsFormat.optionalMetricValue(selectedDay, metric: metric), metric: metric)
        return String(
            format: "%@，%@".localized(in: locale),
            locale: locale,
            selectedDay.date,
            value
        )
    }

    private func adjustAccessibilitySelection(
        _ direction: AccessibilityAdjustmentDirection,
        from currentIndex: Int?
    ) {
        guard !data.days.isEmpty else { return }
        let targetIndex: Int
        switch direction {
        case .increment:
            targetIndex = min((currentIndex ?? -1) + 1, data.days.count - 1)
        case .decrement:
            targetIndex = max((currentIndex ?? data.days.count) - 1, 0)
        @unknown default:
            return
        }
        selectedDate = data.dates[targetIndex]
    }
}

// 趋势图需要的全部派生数据。补齐范围内缺失的日期、解析日期串、按模型拆分
// 序列都集中在初始化里做一次，视图只做读取，避免在图表内容闭包里对每个数据
// 点重复做日历运算——90 天范围下这曾让页面卡住。
private struct StatsTrendData {
    // 与 dates 一一对应，按日期升序且已补齐范围内缺失的天。
    let days: [UsageStatsDailyRow]
    let dates: [Date]
    let series: [StatsTrendSeries]
    let hasData: Bool

    private static let totalSeriesID = "__total__"

    init(report: UsageStatsReport, metric: StatsTrendMetric, locale: Locale) {
        let calendar = Calendar.current
        var days: [UsageStatsDailyRow] = []
        var dates: [Date] = []

        if let from = StatsFormat.date(report.range.from, calendar: calendar),
           let to = StatsFormat.date(report.range.to, calendar: calendar),
           from <= to {
            let byDate = Dictionary(report.daily.map { ($0.date, $0) }, uniquingKeysWith: { _, latest in latest })
            var current = from
            while current <= to {
                let key = StatsFormat.dateKey(current, calendar: calendar)
                days.append(byDate[key] ?? .empty(date: key))
                dates.append(current)
                guard let next = calendar.date(byAdding: .day, value: 1, to: current) else { break }
                current = next
            }
        } else {
            for row in report.daily.sorted(by: { $0.date < $1.date }) {
                guard let date = StatsFormat.date(row.date, calendar: calendar) else { continue }
                days.append(row)
                dates.append(date)
            }
        }

        let series = Self.makeSeries(days: days, metric: metric, locale: locale)
        self.days = days
        self.dates = dates
        self.series = series
        self.hasData = series.contains { line in
            line.plot.values.contains { value in metric == .cache ? value != nil : (value ?? 0) > 0 }
        }
    }

    // dates 已按升序排列，二分定位最接近的一天。
    func nearestIndex(to date: Date) -> Int? {
        guard !dates.isEmpty else { return nil }
        var low = 0
        var high = dates.count - 1
        while low < high {
            let middle = low + (high - low) / 2
            if dates[middle] < date {
                low = middle + 1
            } else {
                high = middle
            }
        }
        guard low > 0 else { return low }
        let previousGap = abs(dates[low - 1].timeIntervalSince(date))
        let currentGap = abs(dates[low].timeIntervalSince(date))
        return previousGap <= currentGap ? low - 1 : low
    }

    func entries(at index: Int, metric: StatsTrendMetric) -> [StatsTrendTipEntry] {
        series.compactMap { line in
            guard let value = line.plot.values[index] else { return nil }
            guard line.isTotal || metric == .cache || value > 0 else { return nil }
            return StatsTrendTipEntry(
                id: line.id,
                name: line.name,
                value: value,
                color: line.plot.color,
                isTotal: line.isTotal
            )
        }
    }

    private static func makeSeries(
        days: [UsageStatsDailyRow],
        metric: StatsTrendMetric,
        locale: Locale
    ) -> [StatsTrendSeries] {
        guard !days.isEmpty else { return [] }

        var result = [StatsTrendSeries(
            plot: StatsTrendPlotSeries(
                id: totalSeriesID,
                color: QuartetTheme.accent,
                values: days.map { StatsFormat.optionalMetricValue($0, metric: metric) }
            ),
            name: "总计".localized(in: locale),
            isTotal: true
        )]

        // 每天已归属到具体模型的量，用来补出未归属的差额。
        var attributed = [Double](repeating: 0, count: days.count)
        if metric != .cache {
            for (index, row) in days.enumerated() {
                attributed[index] = row.models?.values.reduce(0) { partial, totals in
                    partial + StatsFormat.metricValue(totals, metric: metric)
                } ?? 0
            }
        }

        var modelIDSet = Set<String>()
        // 模型显示名按日期升序取首次出现的那个，一次遍历收齐，不用按模型反复扫全部天。
        var modelNames: [String: String] = [:]
        for row in days {
            if let names = row.modelNames {
                for (modelID, name) in names where modelNames[modelID] == nil {
                    modelNames[modelID] = name
                }
            }
            guard let models = row.models else { continue }
            for (modelID, totals) in models
            where StatsFormat.optionalMetricValue(totals, metric: metric) != nil {
                modelIDSet.insert(modelID)
            }
        }
        if metric != .cache, days.indices.contains(where: { index in
            StatsFormat.metricValue(days[index], metric: metric) > attributed[index]
        }) {
            modelIDSet.insert(StatsFormat.unknownModelID)
        }

        let palette: [Color] = [
            QuartetTheme.chartBlue,
            QuartetTheme.chartOrange,
            QuartetTheme.chartViolet,
            QuartetTheme.chartRose,
            QuartetTheme.chartCyan,
            QuartetTheme.chartAmber,
            QuartetTheme.chartGraphite
        ]
        for (index, modelID) in modelIDSet.sorted().enumerated() {
            let name = modelNames[modelID] ?? StatsFormat.modelName(modelID, locale: locale)
            let values: [Double?] = days.enumerated().map { dayIndex, row in
                if metric == .cache {
                    return row.models?[modelID].flatMap { StatsFormat.optionalMetricValue($0, metric: metric) }
                }
                var value = row.models?[modelID].map { StatsFormat.metricValue($0, metric: metric) } ?? 0
                if modelID == StatsFormat.unknownModelID {
                    value += max(0, StatsFormat.metricValue(row, metric: metric) - attributed[dayIndex])
                }
                return value
            }
            result.append(StatsTrendSeries(
                plot: StatsTrendPlotSeries(id: modelID, color: palette[index % palette.count], values: values),
                name: StatsFormat.modelName(name, locale: locale),
                isTotal: false
            ))
        }
        return result
    }
}

private struct StatsTrendSeries: Identifiable {
    let plot: StatsTrendPlotSeries
    let name: String
    let isTotal: Bool

    var id: String { plot.id }
}

private struct StatsTrendTipEntry: Identifiable {
    let id: String
    let name: String
    let value: Double
    let color: Color
    let isTotal: Bool
}

private struct StatsTrendDayTip: View {
    @Environment(\.locale) private var locale
    let date: String
    let metric: StatsTrendMetric
    let entries: [StatsTrendTipEntry]

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(date)
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)

            if entries.isEmpty {
                Text((metric == .cache ? "该日没有可计算的缓存命中率。" : "所选范围暂无数据").localized(in: locale))
                    .font(.quartet(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
            } else {
                ForEach(entries) { entry in
                    HStack(spacing: 8) {
                        Circle()
                            .fill(entry.color)
                            .frame(width: entry.isTotal ? 9 : 7, height: entry.isTotal ? 9 : 7)
                            .accessibilityHidden(true)

                        Text(entry.name)
                            .font(.quartet(.detail, weight: entry.isTotal ? .semibold : .regular))
                            .foregroundStyle(entry.isTotal ? QuartetTheme.primaryText : QuartetTheme.secondaryText)
                            .lineLimit(1)

                        Spacer(minLength: 12)

                        Text(StatsFormat.trend(entry.value, metric: metric))
                            .font(.quartet(.detail, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(QuartetTheme.primaryText)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .padding(10)
        .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 9))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stats-trend-day-tip")
    }
}

private struct StatsTokenSourceSummary: View {
    @Environment(\.locale) private var locale
    let rows: [UsageStatsDailyRow]
    var compact = false
    var title = "Token 统计方式（按 Turn）"

    var body: some View {
        let coverage = StatsTokenCoverage(rows: rows)
        VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title.localized(in: locale))
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                Spacer(minLength: 8)
                if coverage.totalTurns > 0 {
                    Text(String(
                        format: "%lld Turn".localized(in: locale),
                        locale: locale,
                        Int64(coverage.totalTurns)
                    ))
                        .font(.quartet(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .multilineTextAlignment(.trailing)
                }
            }

            if coverage.totalTurns <= 0 {
                Text("暂无可计算来源的 Turn。")
                    .font(.quartet(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
            } else {
                GeometryReader { proxy in
                    HStack(spacing: 0) {
                        Rectangle()
                            .fill(QuartetTheme.accent)
                            .frame(width: proxy.size.width * coverage.reportedRatio)
                        Rectangle()
                            .fill(QuartetTheme.secondaryText.opacity(0.48))
                    }
                    .clipShape(Capsule())
                }
                .frame(height: 7)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(String(
                    format: "按 Turn：厂商上报占 %lld%%，本地估算占 %lld%%".localized(in: locale),
                    locale: locale,
                    Int64(coverage.reportedPercent),
                    Int64(coverage.estimatedPercent)
                ))

                VStack(spacing: 0) {
                    StatsTokenSourceRow(
                        title: "厂商上报",
                        tokenCount: coverage.reportedTokens,
                        runCount: coverage.reportedTurns,
                        percent: coverage.reportedPercent,
                        detail: compact ? nil : "由厂商 CLI 提供的 Token 用量，通常更准确。",
                        color: QuartetTheme.accent
                    )
                    Divider().overlay(QuartetTheme.divider)
                    StatsTokenSourceRow(
                        title: "本地估算",
                        tokenCount: coverage.estimatedTokens,
                        runCount: coverage.estimatedTurns,
                        percent: coverage.estimatedPercent,
                        detail: compact ? nil : "未收到厂商用量时，由 Quartet 根据可见内容在本地估算，仅供参考。",
                        color: QuartetTheme.secondaryText.opacity(0.65)
                    )
                }
                .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(QuartetTheme.divider.opacity(0.75), lineWidth: 1)
                }

            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("stats-token-coverage")
    }
}

private struct StatsTokenSourceRow: View {
    @Environment(\.locale) private var locale
    let title: String
    let tokenCount: Int
    let runCount: Int
    let percent: Int
    let detail: String?
    let color: Color

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            RoundedRectangle(cornerRadius: 2)
                .fill(color)
                .frame(width: 8, height: 8)
                .padding(.top, 4)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text(title.localized(in: locale))
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                Text(String(
                    format: "%lld Turn · %lld%%".localized(in: locale),
                    locale: locale,
                    Int64(runCount),
                    Int64(percent)
                ))
                    .font(.quartet(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
                if let detail {
                    Text(detail.localized(in: locale))
                        .font(.quartet(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText.opacity(0.82))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            Spacer(minLength: 8)

            Text(StatsFormat.count(tokenCount))
                .font(.quartet(.headline, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(QuartetTheme.primaryText)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
    }
}

// Every recorded turn is classified as either vendor-reported or locally
// estimated, so the two counters always add up to the turn count.
private struct StatsTokenCoverage {
    let totalTurns: Int
    let reportedTurns: Int
    let estimatedTurns: Int
    let reportedPercent: Int
    let estimatedPercent: Int
    let reportedTokens: Int
    let estimatedTokens: Int

    var reportedRatio: Double {
        totalTurns > 0 ? min(1, max(0, Double(reportedTurns) / Double(totalTurns))) : 0
    }

    init(rows: [UsageStatsDailyRow]) {
        totalTurns = rows.reduce(0) { $0 + max(0, $1.turnCount) }
        reportedTurns = rows.reduce(0) { $0 + max(0, $1.tokens.reportedTurns) }
        estimatedTurns = rows.reduce(0) { $0 + max(0, $1.tokens.estimatedTurns) }
        reportedTokens = rows.reduce(0) { $0 + max(0, $1.tokens.reported) }
        estimatedTokens = rows.reduce(0) { $0 + max(0, $1.tokens.estimated) }
        reportedPercent = totalTurns > 0
            ? Int((Double(reportedTurns) / Double(totalTurns) * 100).rounded())
            : 0
        estimatedPercent = totalTurns > 0 ? max(0, 100 - reportedPercent) : 0
    }
}

private struct StatsTokenDayDetail: View {
    @Environment(\.locale) private var locale
    let day: UsageStatsDailyRow
    let modelEntries: [StatsTrendTipEntry]

    var body: some View {
        let cacheHitRate = StatsFormat.cacheHitRate(day.tokens)

        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(day.date)
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                    Text("总 Token")
                        .font(.quartet(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
                Spacer(minLength: 12)
                VStack(alignment: .trailing, spacing: 3) {
                    Text(StatsFormat.count(day.tokens.total))
                        .contentTransition(.numericText())
                        .font(.quartet(.headline, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(QuartetTheme.primaryText)

                    HStack(spacing: 5) {
                        Text("缓存命中率")
                            .foregroundStyle(QuartetTheme.secondaryText)
                        Text(StatsFormat.percentage(cacheHitRate, locale: locale))
                            .contentTransition(.numericText())
                            .foregroundStyle(QuartetTheme.accent)
                    }
                    .font(.quartet(.compact, weight: .semibold))
                    .monospacedDigit()
                }
            }

            StatsTokenSourceSummary(rows: [day], compact: true, title: "当日 Token 统计方式（按 Turn）")

            if !modelEntries.isEmpty {
                Divider().overlay(QuartetTheme.divider)

                Text("模型".localized(in: locale))
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)

                ForEach(modelEntries) { entry in
                    HStack(spacing: 8) {
                        Circle()
                            .fill(entry.color)
                            .frame(width: 7, height: 7)
                            .accessibilityHidden(true)

                        Text(entry.name)
                            .font(.quartet(.detail))
                            .foregroundStyle(QuartetTheme.secondaryText)
                            .lineLimit(1)

                        Spacer(minLength: 12)

                        Text(StatsFormat.count(Int(max(0, entry.value))))
                            .font(.quartet(.detail, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(QuartetTheme.primaryText)
                    }
                    .accessibilityElement(children: .combine)
                }
            }

            Divider().overlay(QuartetTheme.divider)

            Text("厂商上报的用量明细")
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)

            Text("仅统计“厂商上报”的 Token；缓存与推理是其中的明细，不能与输入、输出重复相加。")
                .font(.quartet(.compact))
                .foregroundStyle(QuartetTheme.secondaryText)

            LazyVGrid(columns: columns, alignment: .leading, spacing: 9) {
                ForEach(details) { detail in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(detail.title.localized(in: locale))
                            .font(.quartet(.compact))
                            .foregroundStyle(QuartetTheme.secondaryText)
                        Text(StatsFormat.count(detail.value))
                            .font(.quartet(.detail, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(QuartetTheme.primaryText)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(String(
                        format: "%@，%@".localized(in: locale),
                        locale: locale,
                        detail.title.localized(in: locale),
                        StatsFormat.count(detail.value)
                    ))
                }
            }

            Text("按厂商上报的缓存读取占输入总量计算；本地估算 Turn 不参与。")
                .font(.quartet(.compact))
                .foregroundStyle(QuartetTheme.secondaryText)
        }
        .padding(12)
        .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(String(
            format: "%@ Token 明细，总 Token %@，缓存命中率 %@".localized(in: locale),
            locale: locale,
            day.date,
            StatsFormat.count(day.tokens.total),
            StatsFormat.percentage(cacheHitRate, locale: locale)
        ))
        .accessibilityIdentifier("stats-token-day-detail")
    }

    private var columns: [GridItem] {
        [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)]
    }

    private var details: [StatsTokenDetail] {
        [
            StatsTokenDetail(id: "input", title: "输入 Token", value: day.tokens.input),
            StatsTokenDetail(id: "output", title: "输出 Token", value: day.tokens.output),
            StatsTokenDetail(id: "cached-read", title: "缓存读取", value: day.tokens.cachedRead),
            StatsTokenDetail(id: "cached-write", title: "缓存写入", value: day.tokens.cachedWrite),
            StatsTokenDetail(id: "reasoning", title: "推理 Token", value: day.tokens.reasoning),
            StatsTokenDetail(id: "image-estimate", title: "图片估算", value: day.tokens.imageEstimate)
        ]
    }
}

private struct StatsTokenDetail: Identifiable {
    let id: String
    let title: String
    let value: Int
}

private struct StatsWorkspaceRankCard: View {
    @Environment(\.locale) private var locale
    let rows: [UsageStatsWorkspaceRow]

    var body: some View {
        StatsRankCard(
            title: "按工作区",
            icon: "folder",
            color: QuartetTheme.chartBlue,
            emptyText: "所选范围暂无数据",
            items: rows.map { row in
                StatsRankItem(
                    id: row.workspaceId,
                    label: (row.workspaceName?.isEmpty == false ? row.workspaceName! : row.workspaceId)
                        + (row.deleted == true ? "（已删除）".localized(in: locale) : ""),
                    value: StatsFormat.duration(row.totalMs),
                    raw: Double(row.totalMs)
                )
            }
        )
    }
}

private struct StatsModelRankCard: View {
    @Environment(\.locale) private var locale
    let rows: [UsageStatsModelRow]

    var body: some View {
        StatsRankCard(
            title: "按模型",
            icon: "cpu",
            color: QuartetTheme.chartViolet,
            emptyText: "所选范围暂无数据",
            items: rows.map { row in
                StatsRankItem(
                    id: row.modelId,
                    label: StatsFormat.modelName(
                        row.modelName?.isEmpty == false ? row.modelName! : row.modelId,
                        locale: locale
                    ),
                    value: StatsFormat.duration(row.totalMs),
                    raw: Double(row.totalMs)
                )
            }
        )
    }
}

private struct StatsToolRankCard: View {
    let rows: [UsageStatsToolRow]

    var body: some View {
        StatsRankCard(
            title: "按工具",
            icon: "wrench.and.screwdriver",
            color: QuartetTheme.accentDeep,
            emptyText: "所选范围内没有工具调用",
            items: rows.map { row in
                StatsRankItem(id: row.toolKey, label: row.toolKey, value: StatsFormat.count(row.count), raw: Double(row.count))
            }
        )
    }
}

private struct StatsRankCard: View {
    @Environment(\.locale) private var locale
    let title: String
    let icon: String
    let color: Color
    let emptyText: String
    let items: [StatsRankItem]

    var body: some View {
        let sorted = items.filter { $0.raw > 0 }.sorted { lhs, rhs in
            lhs.raw == rhs.raw ? lhs.label.localizedStandardCompare(rhs.label) == .orderedAscending : lhs.raw > rhs.raw
        }
        let ranked = sorted.prefix(8)
        let hiddenCount = sorted.count - ranked.count
        let maximum = ranked.first?.raw ?? 1

        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(color)
                    .frame(width: 28, height: 28)
                    .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                    .accessibilityHidden(true)
                Text(title.localized(in: locale))
                    .font(.quartet(.headline, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .accessibilityAddTraits(.isHeader)
            }

            if ranked.isEmpty {
                Text(emptyText.localized(in: locale))
                    .font(.quartet(.control))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .frame(maxWidth: .infinity, minHeight: 72)
            } else {
                ForEach(ranked) { item in
                    VStack(spacing: 4) {
                        HStack(spacing: 12) {
                            Text(item.label)
                                .font(.quartet(.control))
                                .foregroundStyle(QuartetTheme.primaryText)
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            Text(item.value)
                                .font(.quartet(.detail, weight: .semibold))
                                .monospacedDigit()
                                .foregroundStyle(QuartetTheme.secondaryText)
                        }
                        GeometryReader { proxy in
                            Capsule()
                                .fill(color)
                                .frame(width: max(2, proxy.size.width * (item.raw / maximum)))
                        }
                        .frame(height: 8)
                        .accessibilityHidden(true)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(String(
                        format: "%@，%@".localized(in: locale),
                        locale: locale,
                        item.label,
                        item.value
                    ))
                }

                if hiddenCount > 0 {
                    Text("另有 \(hiddenCount) 项未显示")
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
            }
        }
        .statsCard()
        .accessibilityIdentifier("stats-rank-\(title)")
    }
}

private struct StatsRankItem: Identifiable {
    let id: String
    let label: String
    let value: String
    let raw: Double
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
    static func cacheHitRate(_ tokens: UsageStatsTokenTotals) -> Double? {
        let reportedInput = max(0, Double(tokens.reported) - Double(tokens.output))
        let input = max(0, Double(tokens.input))
        let cachedRead = max(0, Double(tokens.cachedRead))
        let cachedWrite = max(0, Double(tokens.cachedWrite))
        let providerInput = max(max(reportedInput, input), cachedRead + cachedWrite)
        guard providerInput > 0 else { return nil }
        return min(1, cachedRead / providerInput)
    }

    static func percentage(_ value: Double?, locale: Locale = AppLanguage.currentLocale) -> String {
        guard let value else { return "—" }
        return value.formatted(.percent.precision(.fractionLength(1)).locale(locale))
    }

    static func metricValue(_ totals: some UsageStatsTotals, metric: StatsTrendMetric) -> Double {
        optionalMetricValue(totals, metric: metric) ?? 0
    }

    static func optionalMetricValue(_ totals: some UsageStatsTotals, metric: StatsTrendMetric) -> Double? {
        switch metric {
        case .duration: Double(totals.totalMs)
        case .turns: Double(totals.turnCount)
        case .tokens: Double(totals.tokens.total)
        case .cache: cacheHitRate(totals.tokens)
        }
    }

    static func trend(_ value: Double?, metric: StatsTrendMetric) -> String {
        guard let value else { return "—" }
        return switch metric {
        case .duration: duration(Int64(max(0, value)))
        case .turns, .tokens: count(Int(max(0, value)))
        case .cache: percentage(value)
        }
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

private extension UsageStatsDailyRow {
    static func empty(date: String) -> UsageStatsDailyRow {
        UsageStatsDailyRow(
            date: date, totalMs: 0, turnCount: 0, assistantCount: 0, thoughtCount: 0, toolCallCount: 0,
            tokens: UsageStatsTokenTotals(total: 0),
            models: [:], modelNames: [:]
        )
    }
}
