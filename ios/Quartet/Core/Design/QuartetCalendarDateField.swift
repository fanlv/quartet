import SwiftUI

@MainActor
struct QuartetCalendarDateField: View {
    let title: LocalizedStringKey
    @Binding var value: String
    let identifier: String

    @State private var showsCalendar = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.secondaryText)

            Button {
                showsCalendar = true
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "calendar")
                        .foregroundStyle(QuartetTheme.accentDeep)
                    Group {
                        if value.isEmpty { Text("选择日期") } else { Text(value).monospacedDigit() }
                    }
                    .lineLimit(1)
                    .foregroundStyle(value.isEmpty ? QuartetTheme.secondaryText : QuartetTheme.primaryText)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.down")
                        .font(.quartet(.compact, weight: .bold))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
                .font(.quartet(.control))
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(title))
            .accessibilityValue(value.isEmpty ? Text("选择日期") : Text(value))
            .accessibilityIdentifier(identifier)
        }
        .sheet(isPresented: $showsCalendar) {
            QuartetCalendarSheet(value: value, identifier: identifier) { date in
                value = date
                showsCalendar = false
            }
            .presentationDetents([.height(490), .large])
            .quartetSheetStyle()
        }
    }
}

@MainActor
private struct QuartetCalendarSheet: View {
    @Environment(\.locale) private var locale

    let value: String
    let identifier: String
    let onSelect: (String) -> Void

    @State private var visibleMonth: Month
    @State private var choosingMonth = false
    private let today: String

    private struct Month {
        let year: Int
        let number: Int

        var firstDay: String { String(format: "%04d-%02d-01", year, number) }

        func shifted(by offset: Int) -> Month? {
            let index = (year - 1) * 12 + number - 1 + offset
            guard (0..<(9999 * 12)).contains(index) else { return nil }
            return Month(year: index / 12 + 1, number: index % 12 + 1)
        }
    }

    private static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return calendar
    }()

    private static let dateKeyFormatter: DateFormatter = {
        let formatter = makeFormatter(locale: Locale(identifier: "en_US_POSIX"))
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()

    private static func makeFormatter(
        locale: Locale,
        timeZone: TimeZone = .gmt,
        dateStyle: DateFormatter.Style = .none
    ) -> DateFormatter {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.calendar = calendar
        formatter.timeZone = timeZone
        formatter.gregorianStartDate = .distantPast
        formatter.dateStyle = dateStyle
        return formatter
    }

    init(value: String, identifier: String, onSelect: @escaping (String) -> Void) {
        let localFormatter = Self.makeFormatter(locale: Locale(identifier: "en_US_POSIX"), timeZone: .current)
        localFormatter.dateFormat = "yyyy-MM-dd"
        let today = localFormatter.string(from: .now)
        let selectedDate = value.isEmpty ? today : value
        let year = Int(selectedDate.prefix(4)) ?? 1
        let month = Int(selectedDate.dropFirst(5).prefix(2)) ?? 1
        self.today = today
        self.value = value
        self.identifier = identifier
        self.onSelect = onSelect
        _visibleMonth = State(initialValue: Month(year: year, number: month))
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 6) {
                    let formatter = Self.makeFormatter(locale: locale)
                    header(formatter)
                    if choosingMonth {
                        monthGrid(formatter)
                    } else {
                        dayGrid(formatter)
                    }
                    Divider().overlay(QuartetTheme.divider)
                    HStack {
                        footerButton("清除日期", suffix: "clear", date: "")
                            .disabled(value.isEmpty)
                            .opacity(value.isEmpty ? 0.5 : 1)
                        Spacer()
                        footerButton("今天", suffix: "today", date: today)
                    }
                }
                .padding(10)
                .frame(maxWidth: 400)
                .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
                .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(QuartetTheme.divider))
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity)
            }
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle("选择日期")
        }
    }

    private func header(_ formatter: DateFormatter) -> some View {
        formatter.setLocalizedDateFormatFromTemplate(choosingMonth ? "y" : "yMMMM")
        let start = Self.dateKeyFormatter.date(from: visibleMonth.firstDay)
        let title = start.map { formatter.string(from: $0) } ?? visibleMonth.firstDay
        let step = choosingMonth ? 12 : 1
        return HStack(spacing: 4) {
            Button {
                choosingMonth.toggle()
            } label: {
                HStack(spacing: 6) {
                    Text(title)
                        .font(.quartet(.control, weight: .semibold))
                    Image(systemName: "chevron.down")
                        .font(.quartet(.compact, weight: .semibold))
                        .rotationEffect(.degrees(choosingMonth ? 180 : 0))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
                .foregroundStyle(QuartetTheme.primaryText)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(choosingMonth ? Text("显示日期") : Text("选择月份"))
            .accessibilityValue(Text(title))
            .accessibilityIdentifier("\(identifier)-month-toggle")
            Spacer(minLength: 0)
            navigationButton(previous: true, offset: -step)
            navigationButton(previous: false, offset: step)
        }
    }

    private func navigationButton(previous: Bool, offset: Int) -> some View {
        let next = visibleMonth.shifted(by: offset)
        let label: LocalizedStringKey = previous
            ? (choosingMonth ? "上一年" : "上个月")
            : (choosingMonth ? "下一年" : "下个月")
        return Button {
            if let next { visibleMonth = next }
        } label: {
            Image(systemName: previous ? "chevron.left" : "chevron.right")
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.secondaryText)
                .frame(width: 32, height: 32)
                .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 9))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(next == nil)
        .opacity(next == nil ? 0.5 : 1)
        .accessibilityLabel(Text(label))
        .accessibilityIdentifier("\(identifier)-\(previous ? "previous" : "next")")
    }

    private func monthGrid(_ formatter: DateFormatter) -> some View {
        let columns = Array(repeating: GridItem(.flexible(), spacing: 4), count: 3)
        return LazyVGrid(columns: columns, spacing: 4) {
            ForEach(1...12, id: \.self) { month in
                let current = month == visibleMonth.number
                Button {
                    visibleMonth = Month(year: visibleMonth.year, number: month)
                    choosingMonth = false
                } label: {
                    Text(formatter.shortStandaloneMonthSymbols[month - 1])
                        .font(.quartet(.control, weight: current ? .semibold : .regular))
                        .foregroundStyle(current ? QuartetTheme.onAccent : QuartetTheme.primaryText)
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(current ? QuartetTheme.accentDeep : QuartetTheme.canvas, in: RoundedRectangle(cornerRadius: 9))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(formatter.standaloneMonthSymbols[month - 1]))
                .accessibilityAddTraits(current ? .isSelected : [])
                .accessibilityIdentifier("\(identifier)-month-\(month)")
            }
        }
        .frame(minHeight: 284)
    }

    @ViewBuilder
    private func dayGrid(_ formatter: DateFormatter) -> some View {
        if let first = Self.dateKeyFormatter.date(from: visibleMonth.firstDay),
           let minimum = Self.dateKeyFormatter.date(from: "0001-01-01"),
           let maximum = Self.dateKeyFormatter.date(from: "9999-12-31") {
            let columns = Array(repeating: GridItem(.flexible(minimum: 0), spacing: 0), count: 7)
            let weekStart = locale.language.languageCode?.identifier == "zh" ? 1 : 0
            let offset = (Self.calendar.component(.weekday, from: first) - 1 - weekStart + 7) % 7
            let fullDate = Self.makeFormatter(locale: locale, dateStyle: .full)
            let monthPrefix = visibleMonth.firstDay.prefix(7)
            LazyVGrid(columns: columns, spacing: 0) {
                ForEach(0..<7, id: \.self) { column in
                    let weekday = (column + weekStart) % 7
                    Text(formatter.shortWeekdaySymbols[weekday])
                        .font(.quartet(.compact, weight: .medium))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .frame(minHeight: 20)
                        .accessibilityHidden(true)
                }
                ForEach(0..<42, id: \.self) { index in
                    // Each cell represents midnight UTC, so a day has a fixed length here.
                    let date = first.addingTimeInterval(Double(index - offset) * 86400)
                    if (minimum...maximum).contains(date) {
                        let key = Self.dateKeyFormatter.string(from: date)
                        dayButton(key: key, outside: !key.hasPrefix(monthPrefix), label: fullDate.string(from: date))
                    } else {
                        Color.clear.frame(height: 44)
                            .accessibilityHidden(true)
                    }
                }
            }
        }
    }

    private func dayButton(key: String, outside: Bool, label: String) -> some View {
        let selected = value == key
        let isToday = today == key
        let day = Int(key.suffix(2)) ?? 1
        let foreground = selected ? QuartetTheme.onAccent
            : isToday ? QuartetTheme.accentDeep : outside ? QuartetTheme.secondaryText : QuartetTheme.primaryText
        return Button {
            onSelect(key)
        } label: {
            Text(day.formatted(.number.locale(locale)))
                .font(.quartet(.control, weight: selected || isToday ? .semibold : .regular))
                .monospacedDigit()
                .foregroundStyle(foreground)
                .frame(minWidth: 34, minHeight: 34)
                .background(selected ? QuartetTheme.accentDeep : .clear, in: RoundedRectangle(cornerRadius: 9))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(isToday && !selected ? QuartetTheme.accentDeep : .clear))
                .frame(maxWidth: .infinity, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(label))
        .accessibilityValue(isToday ? Text("今天") : Text(""))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("\(identifier)-day-\(key)")
    }

    private func footerButton(_ title: LocalizedStringKey, suffix: String, date: String) -> some View {
        Button {
            onSelect(date)
        } label: {
            Text(title)
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.accentDeep)
                .padding(.horizontal, 6)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("\(identifier)-\(suffix)")
    }
}
