import SwiftUI

@MainActor
struct QuartetCalendarDateField: View {
    @Environment(\.locale) private var locale

    private let title: String
    @Binding private var value: String
    private let timeZone: TimeZone
    private let allowsClearing: Bool
    private let identifier: String

    @State private var showsCalendar = false

    init(title: String, value: Binding<String>, identifier: String, timeZone: TimeZone = .current) {
        self.title = title
        _value = value
        self.timeZone = timeZone
        allowsClearing = true
        self.identifier = identifier
    }

    init(title: String, selection: Binding<Date>, identifier: String, timeZone: TimeZone = .current) {
        self.title = title
        self.timeZone = timeZone
        allowsClearing = false
        self.identifier = identifier

        let formatter = QuartetCalendarFormatting.keyFormatter(timeZone: timeZone)
        _value = Binding {
            formatter.string(from: selection.wrappedValue)
        } set: { key in
            let date = selection.wrappedValue
            guard key != formatter.string(from: date) else { return }
            // Carry the local clock time to the new day and let the calendar resolve DST gaps.
            let parser = QuartetCalendarFormatting.keyFormatter(timeZone: timeZone)
            parser.defaultDate = date
            parser.isLenient = true
            if let newDate = parser.date(from: key) {
                selection.wrappedValue = newDate
            }
        }
    }

    static func formattedDate(_ key: String, locale: Locale) -> String {
        guard let date = QuartetCalendarFormatting.dateKey.date(from: key) else { return key }
        return QuartetCalendarFormatting.formatter(locale: locale, dateStyle: .medium).string(from: date)
    }

    var body: some View {
        QuartetDateTimeField(
            title: title,
            value: value.isEmpty ? Text("选择日期") : Text(Self.formattedDate(value, locale: locale)),
            isPlaceholder: value.isEmpty,
            systemImage: "calendar",
            identifier: identifier
        ) {
            showsCalendar = true
        }
        .sheet(isPresented: $showsCalendar) {
            QuartetCalendarSheet(
                title: title,
                value: value,
                timeZone: timeZone,
                allowsClearing: allowsClearing,
                identifier: identifier
            ) { date in
                value = date
                showsCalendar = false
            }
        }
    }
}

struct QuartetTimeField: View {
    @Environment(\.locale) private var locale
    @Environment(\.timeZone) private var timeZone

    let title: String
    @Binding var selection: Date
    let identifier: String

    @State private var draft = Date.now
    @State private var showsTime = false

    var body: some View {
        let format = Date.FormatStyle(locale: locale, timeZone: timeZone)
            .hour(.twoDigits(amPM: .abbreviated))
            .minute(.twoDigits)

        QuartetDateTimeField(
            title: title,
            value: Text(selection.formatted(format)),
            systemImage: "clock",
            identifier: identifier
        ) {
            draft = selection
            showsTime = true
        }
        .sheet(isPresented: $showsTime) {
            QuartetDateSelectionSheet(title: title, height: 330) {
                VStack(spacing: 8) {
                    DatePicker(LocalizedStringKey(title), selection: $draft, displayedComponents: .hourAndMinute)
                        .datePickerStyle(.wheel)
                        .labelsHidden()
                        .frame(maxWidth: .infinity)
                        .quartetRecordListStyle()
                        .accessibilityIdentifier("\(identifier)-picker")

                    Button {
                        selection = draft
                        showsTime = false
                    } label: {
                        Text("完成")
                            .font(.quartet(.control, weight: .semibold))
                            .foregroundStyle(QuartetTheme.onAccent)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background(QuartetTheme.accentDeep, in: RoundedRectangle(cornerRadius: 12))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("\(identifier)-done")
                }
            }
        }
    }
}

struct QuartetDateFieldPair<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @ViewBuilder let content: Content

    var body: some View {
        ViewThatFits(in: .horizontal) {
            if !dynamicTypeSize.isAccessibilitySize {
                HStack(alignment: .top, spacing: 12) {
                    content
                }
                .frame(minWidth: 300)
            }
            VStack(alignment: .leading, spacing: 12) {
                content
            }
        }
    }
}

private struct QuartetDateTimeField: View {
    @Environment(\.isEnabled) private var isEnabled

    let title: String
    let value: Text
    var isPlaceholder = false
    let systemImage: String
    let identifier: String
    let action: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(LocalizedStringKey(title))
                .font(.quartet(.detail, weight: .semibold))
                .foregroundStyle(QuartetTheme.secondaryText)
                .accessibilityHidden(true)

            Button {
                quartetDismissKeyboard()
                action()
            } label: {
                HStack(spacing: 8) {
                    value
                        .font(.quartet(.control, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(isPlaceholder ? QuartetTheme.secondaryText : QuartetTheme.primaryText)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: systemImage)
                        .font(.quartet(.detail, weight: .semibold))
                        .foregroundStyle(QuartetTheme.accentDeep)
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .frame(minHeight: 48)
                .background(QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 12))
                .contentShape(Rectangle())
                .opacity(isEnabled ? 1 : 0.5)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(LocalizedStringKey(title)))
            .accessibilityValue(value)
            .accessibilityIdentifier(identifier)
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
    }
}

private struct QuartetDateSelectionSheet<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let title: String
    let height: CGFloat
    @ViewBuilder let content: Content

    var body: some View {
        NavigationStack {
            ScrollView {
                content
                    .frame(maxWidth: 400)
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
                    .padding(.bottom, 12)
                    .frame(maxWidth: .infinity)
            }
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle(title)
        }
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.height(height), .large])
        .quartetSheetStyle()
    }
}

private enum QuartetCalendarFormatting {
    static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        return calendar
    }()

    static let dateKey = keyFormatter(timeZone: .gmt)

    static func keyFormatter(timeZone: TimeZone) -> DateFormatter {
        let formatter = formatter(locale: Locale(identifier: "en_US_POSIX"), timeZone: timeZone)
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }

    static func formatter(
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
}

@MainActor
private struct QuartetCalendarSheet: View {
    @Environment(\.locale) private var locale

    let title: String
    let value: String
    let allowsClearing: Bool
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

    init(
        title: String,
        value: String,
        timeZone: TimeZone,
        allowsClearing: Bool,
        identifier: String,
        onSelect: @escaping (String) -> Void
    ) {
        let today = QuartetCalendarFormatting.keyFormatter(timeZone: timeZone).string(from: .now)
        let selectedDate = QuartetCalendarFormatting.dateKey.date(from: value) == nil ? today : value
        let year = Int(selectedDate.prefix(4)) ?? 1
        let month = Int(selectedDate.dropFirst(5).prefix(2)) ?? 1
        self.title = title
        self.today = today
        self.value = value
        self.allowsClearing = allowsClearing
        self.identifier = identifier
        self.onSelect = onSelect
        _visibleMonth = State(initialValue: Month(year: year, number: month))
    }

    var body: some View {
        QuartetDateSelectionSheet(title: title, height: 460) {
            VStack(spacing: 4) {
                let formatter = QuartetCalendarFormatting.formatter(locale: locale)
                header(formatter)
                    .padding(.leading, 8)
                if choosingMonth {
                    monthGrid(formatter)
                } else {
                    dayGrid(formatter)
                }
                Divider().overlay(QuartetTheme.divider)
                HStack {
                    if allowsClearing {
                        footerButton("清除日期", suffix: "clear", date: "")
                            .disabled(value.isEmpty)
                            .opacity(value.isEmpty ? 0.5 : 1)
                    }
                    Spacer()
                    footerButton("今天", suffix: "today", date: today)
                }
                .padding(.horizontal, 8)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .quartetRecordListStyle()
        }
    }

    private func header(_ formatter: DateFormatter) -> some View {
        formatter.setLocalizedDateFormatFromTemplate(choosingMonth ? "y" : "yMMMM")
        let start = QuartetCalendarFormatting.dateKey.date(from: visibleMonth.firstDay)
        let title = start.map { formatter.string(from: $0) } ?? visibleMonth.firstDay
        let step = choosingMonth ? 12 : 1
        return HStack(spacing: 4) {
            Button {
                choosingMonth.toggle()
            } label: {
                HStack(spacing: 6) {
                    Text(title)
                        .font(.quartet(.control, weight: .semibold))
                        .fixedSize(horizontal: false, vertical: true)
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
        let columns = Array(repeating: GridItem(.flexible(), spacing: 6), count: 3)
        return LazyVGrid(columns: columns, spacing: 6) {
            ForEach(1...12, id: \.self) { month in
                let current = month == visibleMonth.number
                Button {
                    visibleMonth = Month(year: visibleMonth.year, number: month)
                    choosingMonth = false
                } label: {
                    Text(formatter.shortStandaloneMonthSymbols[month - 1])
                        .font(.quartet(.control, weight: current ? .semibold : .regular))
                        .foregroundStyle(current ? QuartetTheme.onAccent : QuartetTheme.primaryText)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, minHeight: 62)
                        .background(current ? QuartetTheme.accentDeep : QuartetTheme.elevated, in: RoundedRectangle(cornerRadius: 9))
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
        let dateKey = QuartetCalendarFormatting.dateKey
        if let first = dateKey.date(from: visibleMonth.firstDay),
           let minimum = dateKey.date(from: "0001-01-01"),
           let maximum = dateKey.date(from: "9999-12-31") {
            let columns = Array(repeating: GridItem(.flexible(minimum: 0), spacing: 0), count: 7)
            let weekStart = locale.language.languageCode?.identifier == "zh" ? 1 : 0
            let offset = (QuartetCalendarFormatting.calendar.component(.weekday, from: first) - 1 - weekStart + 7) % 7
            let fullDate = QuartetCalendarFormatting.formatter(locale: locale, dateStyle: .full)
            let monthPrefix = visibleMonth.firstDay.prefix(7)
            LazyVGrid(columns: columns, spacing: 0) {
                ForEach(0..<7, id: \.self) { column in
                    let weekday = (column + weekStart) % 7
                    Text(formatter.shortWeekdaySymbols[weekday])
                        .font(.quartet(.compact, weight: .medium))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .frame(minHeight: 24)
                        .accessibilityHidden(true)
                }
                ForEach(0..<42, id: \.self) { index in
                    // Each cell represents midnight UTC, so a day has a fixed length here.
                    let date = first.addingTimeInterval(Double(index - offset) * 86400)
                    if (minimum...maximum).contains(date) {
                        let key = dateKey.string(from: date)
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
                .lineLimit(1)
                .minimumScaleFactor(0.7)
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
