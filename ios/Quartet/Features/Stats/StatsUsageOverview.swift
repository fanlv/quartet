import Charts
import SwiftUI

enum StatsDisplayMode: String, CaseIterable, Identifiable {
    case cost, tokens, duration, turns, tools, cache, workspaces

    var id: String { rawValue }

    var title: String {
        switch self {
        case .cost: "费用"
        case .tokens: "Token"
        case .duration: "耗时"
        case .turns: "Turn"
        case .tools: "工具调用"
        case .cache: "缓存"
        case .workspaces: "工作区"
        }
    }

    func amount(_ totals: UsageDashboardTotals) -> Double? {
        self == .cost ? totals.cost?.total : Double(totals.tokens)
    }

    func format(_ value: Double?, locale: Locale) -> String {
        guard let value else { return self == .cost ? "未计价".localized(in: locale) : "—" }
        if self == .cost {
            let currency = FloatingPointFormatStyle<Double>.Currency(code: "USD", locale: locale).presentation(.isoCode)
            if value > 0 && value < 0.01 { return "< \(0.01.formatted(currency))" }
            return value.formatted(currency)
        }
        return StatsFormat.count(Int(clamping: UInt64(max(0, value))))
    }

    func chartTitle(hourly: Bool) -> String {
        switch (self, hourly) {
        case (.cost, true): "每小时费用"
        case (.cost, false): "每日费用"
        case (_, true): "每小时 Token"
        case (_, false): "每日 Token"
        }
    }
}

struct StatsUsageOverview: View {
    @Environment(\.locale) private var locale
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var detail: Detail = .models

    let report: UsageDashboardReport
    let mode: StatsDisplayMode
    let agentId: String
    let agents: [String: UsageDashboardAgent]
    let showIcons: Bool

    private enum Detail: String, CaseIterable {
        case models, periods
    }

    private var totals: UsageDashboardTotals {
        agentId.isEmpty ? report.totals : report.agents[agentId] ?? .empty
    }

    private var series: [StatsUsageSeries] {
        let colors = [QuartetTheme.primaryText, QuartetTheme.chartBlue, QuartetTheme.accentDeep,
                      QuartetTheme.chartViolet, QuartetTheme.chartOrange, QuartetTheme.chartRose]
        return report.agents.sorted { a, b in
            a.value.tokens == b.value.tokens ? a.key < b.key : a.value.tokens > b.value.tokens
        }.enumerated().compactMap { index, entry in
            guard agentId.isEmpty || agentId == entry.key else { return nil }
            return StatsUsageSeries(
                id: entry.key,
                title: entry.key.isEmpty ? "未记录 Agent".localized(in: locale) : agents[entry.key]?.displayName ?? entry.key,
                icon: showIcons ? agents[entry.key]?.iconUrl : nil,
                color: entry.key.isEmpty ? QuartetTheme.secondaryText : colors[index % colors.count],
                totals: entry.value
            )
        }.sorted { a, b in
            (mode.amount(a.totals) ?? -1) > (mode.amount(b.totals) ?? -1)
        }
    }

    var body: some View {
        if series.isEmpty {
            ContentUnavailableView("所选范围暂无数据", systemImage: "chart.xyaxis.line")
                .accessibilityIdentifier("stats-empty")
        } else {
            VStack(alignment: .leading, spacing: 22) {
                if mode == .cost, let error = report.pricingError {
                    errorDetails("模型价格表刷新失败", error: error)
                }
                let layout = sizeClass == .regular
                    ? AnyLayout(HStackLayout(alignment: .top, spacing: 24))
                    : AnyLayout(VStackLayout(alignment: .leading, spacing: 20))
                layout {
                    headline.frame(maxWidth: sizeClass == .regular ? 270 : .infinity, alignment: .leading)
                    StatsUsageTrend(periods: report.periods, series: series, mode: mode, hourly: report.hourly)
                        .id("\(agentId):\(report.hourly)")
                }
                summary
                categories
                details
            }
            .padding(.horizontal, 2)
            .foregroundStyle(QuartetTheme.primaryText)
        }
    }

    private var headline: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(mode.format(mode.amount(totals), locale: locale))
                    .font(.quartet(.display, weight: .bold))
                    .monospacedDigit()
                    .accessibilityIdentifier("stats-usage-total")
                HStack(spacing: 8) {
                    if let count = totals.sessions {
                        Text(sessionLabel(count))
                    }
                    Text((mode == .cost ? "API 估算" : "处理的 Token").localized(in: locale))
                }
                .font(.quartet(.detail))
                .foregroundStyle(QuartetTheme.secondaryText)
                .accessibilityHint(mode == .cost ? "按 Agent 提供的金额或公开 API 标准费率估算。".localized(in: locale) : "")
                let unpricedTokens = totals.tokens - (totals.cost?.pricedTokens ?? 0)
                if mode == .cost, unpricedTokens > 0 {
                    Text(String(
                        format: "%@ 个 Token 未计价".localized(in: locale),
                        StatsFormat.count(unpricedTokens)
                    ))
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
            }

            ForEach(series) { entry in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 7) {
                        Circle().fill(entry.color).frame(width: 7, height: 7)
                            .accessibilityHidden(true)
                        if let icon = entry.icon, icon.hasPrefix("/api/v1/icon?") {
                            AgentIdentityIcon(iconUrl: icon)
                        }
                        Text(entry.title)
                        Spacer(minLength: 6)
                        Text(mode.format(mode.amount(entry.totals), locale: locale))
                            .fontWeight(.semibold)
                            .monospacedDigit()
                    }
                    .font(.quartet(.regular))
                    HStack(spacing: 8) {
                        if let count = entry.totals.sessions {
                            Text(sessionLabel(count))
                        }
                        if let share = share(entry.totals) {
                            Text(String(format: "占比 %@".localized(in: locale), share.formatted(.percent.precision(.fractionLength(1)).locale(locale))))
                        }
                        if mode == .cost {
                            Text("\(StatsFormat.count(entry.totals.tokens)) Token")
                        }
                    }
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: 9) {
            heading("总计")
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), alignment: .leading)], alignment: .leading, spacing: 10) {
                summaryItem("处理的 Token", value: StatsFormat.count(totals.tokens))
                if let breakdown = totals.breakdown {
                    summaryItem("缓存的输入", value: StatsFormat.count(breakdown.cacheRead))
                    summaryItem("未缓存的输入", value: StatsFormat.count(breakdown.input))
                    if breakdown.cacheWrite > 0 {
                        summaryItem("缓存写入", value: StatsFormat.count(breakdown.cacheWrite))
                    }
                    summaryItem("输出", value: StatsFormat.count(breakdown.output))
                }
                if let savings = totals.cost?.cacheSavings {
                    summaryItem("缓存节省", value: StatsDisplayMode.cost.format(savings, locale: locale))
                }
            }
        }
    }

    private func summaryItem(_ label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label.localized(in: locale))
                .font(.quartet(.detail))
                .foregroundStyle(QuartetTheme.secondaryText)
            Text(value)
                .font(.quartet(.headline, weight: .semibold))
                .monospacedDigit()
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var categories: some View {
        let segments = StatsUsageCategory.allCases.compactMap { category -> StatsUsageSegment? in
            guard let value = category.amount(totals, mode: mode), value > 0 else { return nil }
            return StatsUsageSegment(category: category, value: value)
        }
        if !segments.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                heading(mode == .cost ? "按类型统计的费用" : "按类型统计的 Token")
                let total = segments.reduce(0) { $0 + $1.value }
                GeometryReader { proxy in
                    HStack(spacing: 2) {
                        ForEach(segments) { segment in
                            Rectangle().fill(segment.category.color)
                                .frame(width: max(0, proxy.size.width - CGFloat(segments.count - 1) * 2) * segment.value / total)
                        }
                    }
                    .clipShape(Capsule())
                }
                .frame(height: 8)
                .accessibilityHidden(true)

                LazyVGrid(columns: [GridItem(.adaptive(minimum: 132), alignment: .leading)], alignment: .leading, spacing: 7) {
                    ForEach(segments) { segment in
                        HStack(spacing: 5) {
                            RoundedRectangle(cornerRadius: 2).fill(segment.category.color)
                                .frame(width: 7, height: 7)
                                .accessibilityHidden(true)
                            Text(segment.category.title.localized(in: locale))
                                .foregroundStyle(QuartetTheme.secondaryText)
                            Text(mode.format(segment.value, locale: locale))
                                .monospacedDigit()
                        }
                        .font(.quartet(.detail))
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                heading("明细")
                Spacer()
                Picker("明细", selection: $detail) {
                    Text("模型").tag(Detail.models)
                    Text((report.hourly ? "小时" : "天").localized(in: locale)).tag(Detail.periods)
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 170)
                .accessibilityIdentifier("stats-usage-detail")
            }
            Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 7) {
                GridRow {
                    Text((detail == .models ? "模型" : report.hourly ? "小时" : "天").localized(in: locale))
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if mode == .cost { Text("费用").gridColumnAlignment(.trailing) }
                    Text("占比").gridColumnAlignment(.trailing)
                    Text("Token").gridColumnAlignment(.trailing)
                }
                .font(.quartet(.detail))
                .foregroundStyle(QuartetTheme.secondaryText)

                if detail == .models {
                    let visible = report.models.filter { agentId.isEmpty || $0.agentId == agentId }.sorted {
                        let a = mode.amount($0.totals) ?? -1, b = mode.amount($1.totals) ?? -1
                        return a == b ? $0.totals.tokens > $1.totals.tokens : a > b
                    }
                    ForEach(Array(visible.enumerated()), id: \.offset) { _, row in
                        let agent = series.first(where: { $0.id == row.agentId })
                        detailRow(label: StatsFormat.modelName(row.modelId, locale: locale), totals: row.totals, agent: agent)
                    }
                } else {
                    ForEach(report.periods.reversed()) { period in
                        let usage = agentId.isEmpty ? period.totals : period.agents?[agentId] ?? .empty
                        if usage.tokens > 0 || usage.sessions != nil {
                            detailRow(label: period.label(hourly: report.hourly, full: true, locale: locale), totals: usage, agent: nil)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func detailRow(label: String, totals: UsageDashboardTotals, agent: StatsUsageSeries?) -> some View {
        GridRow {
            VStack(alignment: .leading, spacing: 3) {
                Text(label).fontWeight(.medium).fixedSize(horizontal: false, vertical: true)
                if let agent {
                    Text(agent.title)
                        .font(.quartet(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
                if let share = share(totals), share > 0 {
                    GeometryReader { proxy in
                        Capsule().fill(agent?.color ?? QuartetTheme.primaryText)
                            .frame(width: min(140, proxy.size.width) * share)
                    }
                    .frame(height: 2)
                    .accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if mode == .cost { Text(mode.format(mode.amount(totals), locale: locale)) }
            Text(StatsFormat.percentage(share(totals), locale: locale))
                .foregroundStyle(QuartetTheme.secondaryText)
            Text(StatsFormat.count(totals.tokens))
                .foregroundStyle(QuartetTheme.secondaryText)
        }
        .font(.quartet(.detail))
        .monospacedDigit()
        .padding(.vertical, 5)
        .accessibilityElement(children: .combine)
        Divider()
    }

    private func sessionLabel(_ count: Int) -> String {
        String(format: "%lld 个会话".localized(in: locale), locale: locale, Int64(count))
    }

    private func share(_ usage: UsageDashboardTotals) -> Double? {
        guard let total = mode.amount(totals), total > 0, let value = mode.amount(usage) else { return nil }
        return min(1, value / total)
    }

    private func heading(_ title: String) -> some View {
        Text(title.localized(in: locale))
            .font(.quartet(.headline, weight: .semibold))
            .accessibilityAddTraits(.isHeader)
    }

    private func errorDetails(_ title: String, error: String) -> some View {
        DisclosureGroup(title.localized(in: locale)) {
            Text(error).textSelection(.enabled)
        }
        .font(.quartet(.detail))
        .foregroundStyle(QuartetTheme.failed)
    }
}

private struct StatsUsageSeries: Identifiable {
    let id: String
    let title: String
    let icon: String?
    let color: Color
    let totals: UsageDashboardTotals
}

private enum StatsUsageCategory: CaseIterable {
    case input, cacheRead, cacheWrite, output, uncategorized

    var title: String {
        switch self {
        case .input: "未缓存的输入"
        case .cacheRead: "缓存的输入"
        case .cacheWrite: "缓存写入"
        case .output: "输出"
        case .uncategorized: "未拆分费用"
        }
    }

    var color: Color {
        switch self {
        case .input: QuartetTheme.secondaryText
        case .cacheRead: QuartetTheme.chartBlue
        case .cacheWrite: QuartetTheme.chartViolet
        case .output: QuartetTheme.primaryText
        case .uncategorized: QuartetTheme.chartGraphite
        }
    }

    func amount(_ totals: UsageDashboardTotals, mode: StatsDisplayMode) -> Double? {
        if mode == .cost {
            guard let cost = totals.cost else { return nil }
            return switch self {
            case .input: cost.input
            case .cacheRead: cost.cacheRead
            case .cacheWrite: cost.cacheWrite
            case .output: cost.output
            case .uncategorized:
                cost.total - cost.input - cost.cacheRead - cost.cacheWrite - cost.output > 1e-8
                    ? cost.total - cost.input - cost.cacheRead - cost.cacheWrite - cost.output : nil
            }
        }
        guard let breakdown = totals.breakdown else { return nil }
        return switch self {
        case .input: Double(breakdown.input)
        case .cacheRead: Double(breakdown.cacheRead)
        case .cacheWrite: Double(breakdown.cacheWrite)
        case .output: Double(breakdown.output)
        case .uncategorized: nil
        }
    }
}

private struct StatsUsageSegment: Identifiable {
    let category: StatsUsageCategory
    let value: Double
    var id: StatsUsageCategory { category }
}

private struct StatsUsageTrend: View {
    @Environment(\.locale) private var locale
    @State private var selectedIndex: Int?

    let periods: [UsageDashboardPeriod]
    let series: [StatsUsageSeries]
    let mode: StatsDisplayMode
    let hourly: Bool

    var body: some View {
        let visible = series.filter { mode.amount($0.totals) != nil }
        let title = mode.chartTitle(hourly: hourly).localized(in: locale)
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.quartet(.headline, weight: .semibold))
                .accessibilityAddTraits(.isHeader)
            if visible.isEmpty || periods.isEmpty {
                Text("所选范围暂无可计价用量。")
                    .font(.quartet(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .frame(maxWidth: .infinity, minHeight: 85)
            } else {
                chart(visible: visible, title: title)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func chart(visible: [StatsUsageSeries], title: String) -> some View {
        let selected = selectedIndex.flatMap { periods.indices.contains($0) ? $0 : nil }
        let lines = visible.map { entry in
            StatsTrendPlotSeries(
                id: entry.id, color: entry.color,
                values: periods.map { period in
                    guard let totals = period.agents?[entry.id] else { return 0 }
                    return mode.amount(totals)
                }
            )
        }

        return VStack(alignment: .leading, spacing: 6) {
            StatsTrendPlot(
                series: lines,
                periodCount: periods.count,
                selectedIndex: $selectedIndex,
                labelAt: { periods[$0].label(hourly: hourly, full: false, locale: locale) },
                formatAxis: { $0 == 0 ? "0" : mode.format($0, locale: locale) },
                minimumScale: mode == .cost ? 0.03 : 1
            )
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(title)
            .accessibilityValue(selected.map { index in
                ([periods[index].label(hourly: hourly, full: true, locale: locale)] + visible.map { caption($0, periods[index]) })
                    .joined(separator: " · ")
            } ?? "")
            .accessibilityAdjustableAction { direction in
                let index = selected ?? periods.count - 1
                switch direction {
                case .increment: selectedIndex = min(index + 1, periods.count - 1)
                case .decrement: selectedIndex = max(index - 1, 0)
                @unknown default: break
                }
            }
            .accessibilityIdentifier("stats-usage-chart")

            if let selected {
                let period = periods[selected]
                Text(period.label(hourly: hourly, full: true, locale: locale))
                    .font(.quartet(.detail, weight: .semibold))
                ForEach(visible) { entry in
                    Text(caption(entry, period))
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
            }
        }
    }

    private func caption(_ entry: StatsUsageSeries, _ period: UsageDashboardPeriod) -> String {
        let value = period.agents?[entry.id].map { mode.amount($0) } ?? 0
        return "\(entry.title) \(mode.format(value, locale: locale))"
    }
}

struct StatsTrendPlotSeries: Identifiable {
    fileprivate struct Point: Identifiable {
        let index: Int
        let value: Double
        let run: Int
        let isIsolated: Bool
        var id: Int { index }
    }

    let id: String
    let color: Color
    let values: [Double?]
    fileprivate let points: [Point]

    init(id: String, color: Color, values: [Double?]) {
        self.id = id
        self.color = color
        self.values = values
        var run = 0
        self.points = values.enumerated().compactMap { index, value in
            guard let value else {
                run += 1
                return nil
            }
            let isIsolated = (index == 0 || values[index - 1] == nil)
                && (index == values.count - 1 || values[index + 1] == nil)
            return Point(index: index, value: value, run: run, isIsolated: isIsolated)
        }
    }
}

struct StatsTrendPlot: View {
    let series: [StatsTrendPlotSeries]
    let periodCount: Int
    @Binding var selectedIndex: Int?
    let labelAt: (Int) -> String
    let formatAxis: (Double) -> String
    var minimumScale: Double = 1
    var axisMaximum: Double?
    var tapToSelect = false
    var showArea = true

    private var chartSelection: Binding<Double?> {
        Binding(
            get: { selectedIndex.map { Double($0) } },
            set: { value in
                let index = value.map { min(max(Int($0.rounded()), 0), periodCount - 1) }
                if index != selectedIndex { selectedIndex = index }
            }
        )
    }

    var body: some View {
        if tapToSelect {
            plot.chartGesture { proxy in
                SpatialTapGesture().onEnded { proxy.selectXValue(at: $0.location.x) }
            }
        } else {
            plot
        }
    }

    private var plot: some View {
        let labels = Array(Set([0, periodCount / 2, periodCount - 1])).sorted()
        let maxValue = series.lazy.flatMap(\.points).map(\.value).max() ?? 0
        let xDomain = periodCount == 1 ? -1.0...1.0 : 0.0...Double(periodCount - 1)

        return Chart {
            ForEach(series) { line in
                ForEach(line.points) { point in
                    if !point.isIsolated {
                        let key = "\(line.id):\(point.run)"
                        if showArea {
                            AreaMark(
                                x: .value("Period", Double(point.index)),
                                yStart: .value("Baseline", 0),
                                yEnd: .value("Usage", point.value),
                                series: .value("Series", key)
                            )
                            .foregroundStyle(line.color.opacity(0.12))
                            .interpolationMethod(.monotone)
                        }
                        LineMark(
                            x: .value("Period", Double(point.index)),
                            y: .value("Usage", point.value),
                            series: .value("Series", key)
                        )
                        .foregroundStyle(line.color)
                        .lineStyle(StrokeStyle(lineWidth: 2))
                        .interpolationMethod(.monotone)
                    }
                    if point.isIsolated || selectedIndex == point.index {
                        PointMark(x: .value("Period", Double(point.index)), y: .value("Usage", point.value))
                            .foregroundStyle(line.color)
                    }
                }
            }
            if let selectedIndex, (0..<periodCount).contains(selectedIndex) {
                RuleMark(x: .value("Period", Double(selectedIndex)))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 3]))
            }
        }
        .chartXScale(domain: xDomain)
        .chartYScale(domain: 0...(axisMaximum ?? max(maxValue * 1.1, minimumScale)))
        .chartXAxis {
            AxisMarks(values: labels.map(Double.init)) { value in
                if let index = value.as(Double.self) {
                    AxisValueLabel {
                        Text(labelAt(Int(index)))
                            .font(.quartet(.compact))
                            .foregroundStyle(QuartetTheme.secondaryText)
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
                AxisGridLine().foregroundStyle(QuartetTheme.divider)
                AxisValueLabel {
                    if let number = value.as(Double.self) {
                        Text(formatAxis(number))
                            .font(.quartet(.compact))
                            .foregroundStyle(QuartetTheme.secondaryText)
                    }
                }
            }
        }
        .chartXSelection(value: chartSelection)
        .frame(height: 208)
    }
}

private extension UsageDashboardPeriod {
    func label(hourly: Bool, full: Bool, locale: Locale) -> String {
        StatsFormat.periodLabel(startAt: startAt, date: date, hourly: hourly, full: full, locale: locale)
    }
}

extension StatsFormat {
    static func periodLabel(startAt: Int64, date: String, hourly: Bool, full: Bool, locale: Locale) -> String {
        if hourly {
            let date = Date(timeIntervalSince1970: Double(startAt) / 1_000)
            let style = Date.FormatStyle.dateTime.hour().minute()
            return date.formatted((full ? style.month(.abbreviated).day() : style).locale(locale))
        }
        guard let day = StatsFormat.date(date) else { return date }
        let style = Date.FormatStyle.dateTime.month(.abbreviated).day()
        return day.formatted((full ? style.year() : style).locale(locale))
    }
}
