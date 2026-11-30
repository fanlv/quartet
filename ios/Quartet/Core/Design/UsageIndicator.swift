import SwiftUI

struct UsageIndicator: View {
    enum Style {
        case ring
        case bar
    }

    let label: String
    let percent: Double?
    let title: String
    var value: String? = nil
    var caption: String? = nil
    var lines: [String] = []
    var isResetCredit = false
    let identifier: String
    var style: Style = .ring

    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .caption2) private var scaledDiameter: CGFloat = 20
    @State private var showsTip = false

    private var used: Double { min(100, max(0, percent ?? 0)) }

    private var fillColor: Color {
        if isResetCredit { return QuartetTheme.accent }
        if used >= 80 { return QuartetTheme.failed }
        if used >= 50 { return QuartetTheme.warning }
        return QuartetTheme.success
    }

    private var labelColor: Color {
        if isResetCredit, used > 0 { return QuartetTheme.accentDeep }
        if used >= 80 { return QuartetTheme.failed }
        return QuartetTheme.secondaryText
    }

    var body: some View {
        Button { showsTip = true } label: {
            Group {
                switch style {
                case .ring: ring
                case .bar: bar
                }
            }
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityValue(value ?? "")
        .accessibilityHint("查看用量详情".localized(in: locale))
        .accessibilityIdentifier(identifier)
        .popover(isPresented: $showsTip, arrowEdge: .bottom) {
            let content = VStack(alignment: .leading, spacing: 6) {
                Text(title)
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    Text(line)
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .textSelection(.enabled)

            ViewThatFits(in: .vertical) {
                content
                ScrollView { content }
            }
            .frame(width: 220)
            .presentationCompactAdaptation(.popover)
            .presentationBackground(QuartetTheme.surface)
        }
    }

    private var ring: some View {
        let diameter = max(32, scaledDiameter)
        let width = diameter * 3 / 20
        let touchSize = max(44, diameter + 4)
        return HStack(spacing: 2) {
            ZStack {
                Circle().strokeBorder(QuartetTheme.divider, lineWidth: width)
                if used > 0 {
                    Circle()
                        .trim(from: 0, to: used / 100)
                        .stroke(fillColor, style: StrokeStyle(lineWidth: width, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .padding(width / 2)
                }
                Text(label)
                    .font(.chat(.compact, weight: .semibold, design: .monospaced))
                    .foregroundStyle(labelColor)
                    .lineLimit(1)
                    .minimumScaleFactor(0.5)
                    .frame(width: diameter - 2 * width)
            }
            .frame(width: diameter, height: diameter)
            .frame(width: touchSize, height: touchSize)

            if let caption {
                Text(caption)
                    .font(.quartet(.compact))
                    .foregroundStyle(QuartetTheme.secondaryText)
                    .monospacedDigit()
            }
        }
    }

    private var bar: some View {
        let name = Text(label)
        let percentage = percent.map {
            Text(AgentUsageFormat.usedLabel(AgentUsageFormat.percent($0, locale: locale), locale: locale))
                .font(.quartet(.compact, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
                .monospacedDigit()
        }
        return VStack(alignment: .leading, spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    name
                    Spacer(minLength: 0)
                    percentage
                }
                VStack(alignment: .leading, spacing: 2) {
                    name
                    percentage
                }
            }
            if percent != nil {
                ProgressView(value: used, total: 100)
                    .progressViewStyle(.linear)
                    .tint(fillColor)
                    .accessibilityHidden(true)
            }
            if let caption {
                Text(caption)
                    .monospacedDigit()
            }
        }
        .font(.quartet(.compact))
        .foregroundStyle(QuartetTheme.secondaryText)
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct CodexUsageIndicators: View {
    let usage: CodexAgentUsage
    let identifierPrefix: String
    var spendIdentifier: String? = nil
    var style: UsageIndicator.Style = .ring

    @Environment(\.locale) private var locale

    var body: some View {
        if style == .bar {
            indicators
        } else if usage.hasQuotaDetails || usage.showsResetCredits {
            WrappingHStack(spacing: 0, rowAlignment: .center) {
                indicators
            }
        }
    }

    @ViewBuilder
    private var indicators: some View {
        if let window = usage.primaryWindow { windowIndicator(window, key: "primary") }
        if let window = usage.secondaryWindow { windowIndicator(window, key: "secondary") }
        if style == .ring, usage.showsResetCredits { resetCreditIndicator }
        if let spend = usage.spendLimit { spendIndicator(spend) }
    }

    private var resetCreditIndicator: some View {
        UsageIndicator(
            label: String(usage.resetCredits),
            percent: usage.resetCredits > 0 ? 100 : 0,
            title: AppLanguage.localizedFormat("重置卡 %d 张", usage.resetCredits),
            lines: (usage.resetCreditExpiries ?? []).map {
                AppLanguage.localizedFormat("%@ 到期", AgentUsageFormat.quotaDate($0, includesDate: true))
            },
            isResetCredit: true,
            identifier: "\(identifierPrefix)-reset-credits"
        )
    }

    private func windowIndicator(_ window: AgentUsageWindow, key: String) -> some View {
        let label = style == .bar ? AgentUsageFormat.codexWindowLabel(window.limitWindowSeconds, locale: locale) : window.durationLabel
        let title = label.isEmpty ? "额度窗口".localized(in: locale) : label
        let used = AgentUsageFormat.usedLabel(AgentUsageFormat.percent(window.usedPercent, locale: locale), locale: locale)
        let reset = window.resetTimestamp.map {
            let date = AgentUsageFormat.quotaDate($0, includesDate: window.limitWindowSeconds >= 86_400)
            return String(format: "%@ 重置".localized(in: locale), locale: locale, date)
        }
        return UsageIndicator(
            label: label.isEmpty ? "—" : label,
            percent: window.usedPercent,
            title: title,
            value: used,
            lines: [used, reset].compactMap { $0 },
            identifier: "\(identifierPrefix)-\(key)",
            style: style
        )
    }

    private func spendIndicator(_ spend: CodexAgentSpendLimit) -> some View {
        let display = CodexSpendDisplay(spend, locale: locale)
        let used = display.percentLabel.map { AgentUsageFormat.usedLabel($0, locale: locale) }
        let hasAmount = AgentUsageFormat.codexSpendUsed(spend) != nil
        let unavailable = used == nil && !hasAmount ? "暂未提供用量".localized(in: locale) : nil
        let label = style == .bar
            ? (spend.reached == true ? display.title : "个人支出".localized(in: locale))
            : display.percentLabel ?? "—"
        let caption = style == .bar && !hasAmount && spend.limit == nil ? unavailable : display.summary
        let value = style == .bar
            ? [used, caption].compactMap { $0 }.joined(separator: " · ")
            : used ?? unavailable ?? display.summary
        return UsageIndicator(
            label: label,
            percent: display.usedPercent,
            title: display.title,
            value: value,
            caption: caption,
            lines: [used, unavailable].compactMap { $0 } + display.lines,
            identifier: spendIdentifier ?? "\(identifierPrefix)-spend",
            style: style
        )
    }
}
