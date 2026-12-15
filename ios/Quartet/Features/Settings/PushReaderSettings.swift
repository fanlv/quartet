import SwiftUI

struct PushReaderPreferences: Codable, Equatable {
    var appearance: PushReaderAppearance = .system
    var font: PushReaderFont = .sans
    var size = 17
    var spacing: PushReaderSpacing = .standard
    var width: PushReaderWidth = .standard
}

enum PushReaderAppearance: String, Codable, CaseIterable {
    case system, light, paper, dark

    var label: LocalizedStringKey {
        switch self {
        case .system: "跟随系统"
        case .light: "浅色"
        case .paper: "纸张"
        case .dark: "夜间"
        }
    }

    func resolved(_ scheme: ColorScheme) -> Self {
        self == .system ? (scheme == .dark ? .dark : .light) : self
    }

    var colorScheme: ColorScheme { self == .dark ? .dark : .light }

    var palette: PushReaderPalette {
        switch self {
        case .paper:
            PushReaderPalette(surface: 0xFBF6E9, canvas: 0xF4EDDF, ink: 0x342E25, prose: 0x473E30,
                              muted: 0x6E6252, divider: 0xE3D8C7, accent: 0x79501E, tint: 0xF3EAD7)
        case .dark:
            PushReaderPalette(surface: 0x1A1E25, canvas: 0x15181E, ink: 0xF0F3F9, prose: 0xD2D8E1,
                              muted: 0xA2ADBF, divider: 0x333B47, accent: 0x88E2AE, tint: 0x212D29)
        case .light, .system:
            PushReaderPalette(surface: 0xFFFFFF, canvas: 0xF6F8FA, ink: 0x1B2331, prose: 0x343D4B,
                              muted: 0x596677, divider: 0xE2E7EE, accent: 0x047857, tint: 0xEDF9F0)
        }
    }
}

struct PushReaderPalette {
    let surface: UInt32
    let canvas: UInt32
    let ink: UInt32
    let prose: UInt32
    let muted: UInt32
    let divider: UInt32
    let accent: UInt32
    let tint: UInt32

    var background: Color { color(surface) }
    var text: Color { color(ink) }
    var bodyText: Color { color(prose) }
    var secondary: Color { color(muted) }
    var rule: Color { color(divider) }
    var link: Color { color(accent) }

    private func color(_ rgb: UInt32) -> Color {
        Color(red: Double((rgb >> 16) & 0xff) / 255, green: Double((rgb >> 8) & 0xff) / 255,
              blue: Double(rgb & 0xff) / 255)
    }

    var css: String {
        let tokens = [
            ("surface", surface), ("canvas", canvas), ("ink", ink), ("prose", prose),
            ("muted", muted), ("divider", divider), ("accent", accent), ("tint", tint)
        ]
        return tokens.map { "--\($0.0): \(String(format: "#%06x", $0.1));" }.joined(separator: " ")
    }
}

enum PushReaderFont: String, Codable, CaseIterable {
    case sans, serif, mono

    var label: LocalizedStringKey {
        switch self {
        case .sans: "黑体"
        case .serif: "宋体"
        case .mono: "等宽"
        }
    }

    var css: String {
        switch self {
        case .sans: #"-apple-system, "PingFang SC", sans-serif"#
        case .serif: #"Charter, "Songti SC", "STSong", Georgia, serif"#
        case .mono: #""SFMono-Regular", Menlo, "PingFang SC", monospace"#
        }
    }
}

enum PushReaderSpacing: String, Codable, CaseIterable {
    case compact, standard, relaxed

    var label: LocalizedStringKey {
        switch self {
        case .compact: "紧凑"
        case .standard: "标准"
        case .relaxed: "宽松"
        }
    }

    var css: String {
        switch self {
        case .compact: "1.6"
        case .standard: "1.9"
        case .relaxed: "2.2"
        }
    }
}

enum PushReaderWidth: Int, Codable, CaseIterable {
    case narrow = 600, standard = 748, wide = 960

    var label: LocalizedStringKey {
        switch self {
        case .narrow: "窄"
        case .standard: "标准"
        case .wide: "宽"
        }
    }
}

struct PushReaderSettingsButton: View {
    @Binding var preferences: PushReaderPreferences
    let palette: PushReaderPalette
    @State private var isPresented = false

    var body: some View {
        Button { isPresented = true } label: {
            Image(systemName: "textformat")
                .font(.quartet(.control, weight: .semibold))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(palette.link)
        .accessibilityLabel("阅读设置")
        .accessibilityIdentifier("push-reader-settings")
        .sheet(isPresented: $isPresented) {
            NavigationStack {
                Form {
                    Picker("外观", selection: $preferences.appearance) {
                        ForEach(PushReaderAppearance.allCases, id: \.self) { Text($0.label).tag($0) }
                    }
                    .accessibilityIdentifier("push-reader-appearance")
                    Picker("字体", selection: $preferences.font) {
                        ForEach(PushReaderFont.allCases, id: \.self) { Text($0.label).tag($0) }
                    }
                    .accessibilityIdentifier("push-reader-font")
                    Stepper(value: $preferences.size, in: 13...26) {
                        LabeledContent("字号", value: "\(preferences.size) pt")
                    }
                    .accessibilityIdentifier("push-reader-text-size")
                    Picker("行距", selection: $preferences.spacing) {
                        ForEach(PushReaderSpacing.allCases, id: \.self) { Text($0.label).tag($0) }
                    }
                    .accessibilityIdentifier("push-reader-line-spacing")
                    Picker("页宽", selection: $preferences.width) {
                        ForEach(PushReaderWidth.allCases, id: \.self) { Text($0.label).tag($0) }
                    }
                    .accessibilityIdentifier("push-reader-page-width")
                    Button("恢复默认设置") { preferences = PushReaderPreferences() }
                        .accessibilityIdentifier("push-reader-reset-settings")
                }
                .quartetNavigationTitle("阅读设置")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { isPresented = false }
                            .accessibilityIdentifier("push-reader-close-settings")
                    }
                }
            }
            .quartetSheetStyle()
        }
    }
}
