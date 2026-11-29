import SwiftUI

struct UsageRing: View {
    let label: String
    let percent: Double?
    let title: String
    var value: String? = nil
    var caption: String? = nil
    var lines: [String] = []
    var isResetCredit = false
    let identifier: String

    @Environment(\.locale) private var locale
    @ScaledMetric(relativeTo: .caption2) private var scaledDiameter: CGFloat = 20
    @State private var showsTip = false

    private var used: Double { min(100, max(0, percent ?? 0)) }

    private var arcColor: Color {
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
        let diameter = max(32, scaledDiameter)
        let width = diameter * 3 / 20
        Button { showsTip = true } label: {
            VStack(spacing: 2) {
                ZStack {
                    Circle().strokeBorder(QuartetTheme.divider, lineWidth: width)
                    if used > 0 {
                        Circle()
                            .trim(from: 0, to: used / 100)
                            .stroke(arcColor, style: StrokeStyle(lineWidth: width, lineCap: .round))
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

                if let caption {
                    Text(caption)
                        .font(.quartet(.compact))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .monospacedDigit()
                        .multilineTextAlignment(.center)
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
}

struct CodexUsageRings: View {
    let usage: CodexAgentUsage
    let identifierPrefix: String
    var showsPercent = false
    var spendIdentifier: String? = nil

    @Environment(\.locale) private var locale

    var body: some View {
        Group {
            if let window = usage.primaryWindow { windowRing(window, key: "primary") }
            if let window = usage.secondaryWindow { windowRing(window, key: "secondary") }
            if let spend = usage.spendLimit { spendRing(spend) }
        }
    }

    private func windowRing(_ window: AgentUsageWindow, key: String) -> some View {
        let label = window.durationLabel
        let title = label.isEmpty ? "额度窗口".localized(in: locale) : label
        let used = AgentUsageFormat.usedLabel(AgentUsageFormat.percent(window.usedPercent, locale: locale), locale: locale)
        let reset = window.resetTimestamp.map {
            let date = AgentUsageFormat.quotaDate($0, includesDate: window.limitWindowSeconds >= 86_400)
            return String(format: "%@ 重置".localized(in: locale), locale: locale, date)
        }
        return UsageRing(
            label: label.isEmpty ? "—" : label,
            percent: window.usedPercent,
            title: title,
            value: used,
            caption: showsPercent ? used : nil,
            lines: [used, reset].compactMap { $0 },
            identifier: "\(identifierPrefix)-\(key)"
        )
    }

    private func spendRing(_ spend: CodexAgentSpendLimit) -> some View {
        let display = CodexSpendDisplay(spend, locale: locale)
        let used = display.percentLabel.map { AgentUsageFormat.usedLabel($0, locale: locale) }
        let hasAmount = AgentUsageFormat.codexSpendUsed(spend) != nil
        let unavailable = used == nil && !hasAmount ? "暂未提供用量".localized(in: locale) : nil
        return UsageRing(
            label: display.percentLabel ?? "—",
            percent: display.usedPercent,
            title: display.title,
            value: used ?? unavailable ?? display.summary,
            caption: display.summary,
            lines: [used, unavailable].compactMap { $0 } + display.lines,
            identifier: spendIdentifier ?? "\(identifierPrefix)-spend"
        )
    }
}
