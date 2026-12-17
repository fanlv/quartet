import Foundation

/// 套餐名称与用量数值的统一格式化入口。
enum AIProviderUsageFormat {
    static func compactTokenCount(_ value: Int) -> String {
        guard value > 0 else { return "0" }
        guard value >= 1_000 else { return String(value) }
        guard value >= 1_000_000 else { return String(format: "%.2fK", Double(value) / 1_000) }
        return String(format: "%.2fM", Double(value) / 1_000_000)
    }

    static func credits(_ value: Double) -> String {
        value.rounded() == value ? String(Int64(value)) : String(format: "%.1f", value)
    }

    /// 人民币金额：整数保持干净（¥1400），小数保留两位（¥625.80）。
    static func cny(_ value: Double) -> String {
        value.rounded() == value ? "¥\(Int64(value))" : String(format: "¥%.2f", value)
    }

    static func trimmed(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
        return value
    }

    /// 接口给的套餐 ID（`personal_professional_trial`）转成可读标签（`Personal Professional Trial`）。
    static func plan(_ value: String?) -> String? {
        guard let value = trimmed(value) else { return nil }
        return value.split(separator: "_").map { $0.capitalized }.joined(separator: " ")
    }

    static func codexPlan(_ value: String?, locale: Locale = AppLanguage.currentLocale) -> String? {
        guard let planType = trimmed(value)?.lowercased() else { return nil }
        if planType == "ent26" || planType == "enterprise" || planType.hasPrefix("enterprise_") {
            return "企业版".localized(in: locale)
        }
        if planType == "team" || planType == "business" || planType.hasPrefix("self_serve_business_") {
            return "商业版".localized(in: locale)
        }
        if planType == "education" || planType == "edu" || planType.hasPrefix("edu_") {
            return "教育版".localized(in: locale)
        }
        return trimmed(plan(planType))
    }

    static func percent(_ value: Double, locale: Locale) -> String {
        (min(100, max(0, value)) / 100).formatted(.percent.precision(.fractionLength(0...1)).locale(locale))
    }

    static func usedLabel(_ value: String, locale: Locale) -> String {
        String(format: "已用 %@".localized(in: locale), locale: locale, value)
    }

    static func codexWindowLabel(_ seconds: Int64, locale: Locale) -> String {
        let units: [(size: Int64, unit: Duration.UnitsFormatStyle.Unit)] = [
            (86_400, .days), (3_600, .hours), (60, .minutes), (1, .seconds)
        ]
        guard seconds > 0, let unit = units.first(where: { seconds % $0.size == 0 }) else {
            return "额度窗口".localized(in: locale)
        }
        return Duration.seconds(seconds).formatted(.units(allowed: [unit.unit], width: .abbreviated).locale(locale))
    }

    static func codexSpendUsed(_ spend: CodexAIProviderSpendLimit) -> Double? {
        if let used = spend.used { return used }
        guard let limit = spend.limit, let remaining = spend.remaining, remaining <= limit else { return nil }
        return limit - remaining
    }

    static func codexSpendAmount(_ amount: Double, unit: String?, locale: Locale) -> String {
        let unit = trimmed(unit)
        let kind = unit?.lowercased()
        if kind == "usd" {
            return amount.formatted(.currency(code: "USD").presentation(.narrow).locale(locale))
        }
        let value = amount.formatted(.number.precision(.fractionLength(0...2)).locale(locale))
        guard let unit else { return value }
        let label = kind == "credit" || kind == "credits" ? "积分".localized(in: locale) : unit
        return "\(value) \(label)"
    }

    static func quotaDate(_ seconds: Int64, includesDate: Bool) -> String {
        let formatter = includesDate ? dateTimeFormatter : timeOnlyFormatter
        return formatter.string(from: Date(timeIntervalSince1970: TimeInterval(seconds)))
    }

    private static let dateTimeFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "MM-dd HH:mm"
        return formatter
    }()

    private static let timeOnlyFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateFormat = "HH:mm"
        return formatter
    }()
}

extension AIProviderUsageWindow {
    var durationLabel: String {
        guard limitWindowSeconds > 0 else { return "" }
        if limitWindowSeconds % 86_400 == 0 { return "\(limitWindowSeconds / 86_400)d" }
        if limitWindowSeconds % 3_600 == 0 { return "\(limitWindowSeconds / 3_600)h" }
        if limitWindowSeconds % 60 == 0 { return "\(limitWindowSeconds / 60)m" }
        return "\(limitWindowSeconds)s"
    }

    var percentLabel: String { "\(Int(usedPercent.rounded()))%" }

    var resetTimestamp: Int64? {
        if resetAt > 0 { return resetAt }
        guard resetAfterSeconds > 0 else { return nil }
        return Int64(Date().timeIntervalSince1970) + resetAfterSeconds
    }
}

struct CodexSpendDisplay {
    let title: String
    let summary: String
    let usedPercent: Double?
    let percentLabel: String?
    let lines: [String]

    init(_ spend: CodexAIProviderSpendLimit, locale: Locale) {
        title = (spend.reached == true ? "已达支出上限" : "个人支出额度").localized(in: locale)
        let used = AIProviderUsageFormat.codexSpendUsed(spend)
        let percent: Double? = if let percentage = spend.usedPercent {
            percentage
        } else if let used, let limit = spend.limit, limit > 0 {
            used / limit * 100
        } else {
            spend.reached == true ? 100 : nil
        }
        usedPercent = percent
        percentLabel = percent.map { AIProviderUsageFormat.percent($0, locale: locale) }

        func amount(_ value: Double) -> String {
            AIProviderUsageFormat.codexSpendAmount(value, unit: spend.unit, locale: locale)
        }
        func localized(_ key: String, _ value: String) -> String {
            String(format: key.localized(in: locale), locale: locale, value)
        }

        let usedLine = used.map { AIProviderUsageFormat.usedLabel(amount($0), locale: locale) }
        let limitLine = spend.limit.map { localized("上限 %@", amount($0)) }
        let resetLine = spend.resetAt.flatMap { seconds -> String? in
            guard seconds > 0 else { return nil }
            return localized("%@ 重置", AIProviderUsageFormat.quotaDate(seconds, includesDate: true))
        }
        lines = [usedLine, limitLine, resetLine].compactMap { $0 }

        if let used, let limit = spend.limit {
            let numeratorUnit = AIProviderUsageFormat.trimmed(spend.unit)?.lowercased() == "usd" ? spend.unit : nil
            let usedAmount = AIProviderUsageFormat.codexSpendAmount(used, unit: numeratorUnit, locale: locale)
            summary = "\(usedAmount) / \(amount(limit))"
        } else {
            summary = usedLine ?? limitLine ?? "个人支出".localized(in: locale)
        }
    }
}
