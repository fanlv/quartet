import Foundation

/// 套餐名称与用量数值的统一格式化入口。
enum AgentUsageFormat {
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
}

struct CodexSpendDisplay {
    let title: String
    let summary: String
    let usedPercent: Double?
    let percentLabel: String?
    let lines: [String]

    init(_ spend: CodexAgentSpendLimit, locale: Locale) {
        title = (spend.reached == true ? "已达支出上限" : "个人支出额度").localized(in: locale)
        usedPercent = spend.usedPercent.map { min(100, max(0, $0)) }
        percentLabel = usedPercent.map { ($0 / 100).formatted(.percent.precision(.fractionLength(0)).locale(locale)) }

        func amount(_ value: Double) -> String {
            AgentUsageFormat.codexSpendAmount(value, unit: spend.unit, locale: locale)
        }
        func localized(_ key: String, _ value: String) -> String {
            String(format: key.localized(in: locale), locale: locale, value)
        }

        let usedLine = spend.used.map { localized("已用 %@", amount($0)) }
        let limitLine = spend.limit.map { localized("上限 %@", amount($0)) }
        let remainingLine = spend.remaining.map { localized("剩余 %@", amount($0)) }
        let resetLine = spend.resetAt.flatMap { seconds -> String? in
            guard seconds > 0 else { return nil }
            let date = Date(timeIntervalSince1970: TimeInterval(seconds))
                .formatted(.dateTime.month(.twoDigits).day(.twoDigits).hour().minute().locale(locale))
            return localized("%@ 重置", date)
        }
        lines = [usedLine, limitLine, remainingLine, resetLine].compactMap { $0 }

        if spend.reached == true {
            summary = title
        } else if let used = spend.used, let limit = spend.limit {
            let currency = AgentUsageFormat.trimmed(spend.unit)?.lowercased() == "usd" ? spend.unit : nil
            let usedAmount = AgentUsageFormat.codexSpendAmount(used, unit: currency, locale: locale)
            summary = "\(usedAmount) / \(amount(limit))"
        } else {
            summary = usedLine ?? limitLine ?? remainingLine ?? title
        }
    }
}
