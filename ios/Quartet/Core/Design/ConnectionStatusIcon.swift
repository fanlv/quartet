import SwiftUI

enum ConnectionStatus {
    case connecting
    case connected
    case failed

    init(_ state: AppModel.ConnectionState) {
        switch state.phase {
        case .booting, .connecting:
            self = .connecting
        case .connected:
            self = state.isReconnecting ? .failed : .connected
        case .disconnected:
            self = .failed
        }
    }

    var label: String {
        switch self {
        case .connecting: "正在连接".localizedForApp
        case .connected: "连接正常".localizedForApp
        case .failed: "连接失败".localizedForApp
        }
    }
}

struct ConnectionStatusIcon: View {
    let status: ConnectionStatus
    var size: CGFloat = 22

    private var colors: (background: Color, foreground: Color) {
        switch status {
        case .connecting: (QuartetTheme.warning, QuartetTheme.onWarning)
        case .connected: (QuartetTheme.accent, QuartetTheme.onAccent)
        case .failed: (QuartetTheme.failed, QuartetTheme.onDanger)
        }
    }

    var body: some View {
        Canvas { context, size in
            var context = context
            let (background, glyphColor) = colors
            // Use the same 24-point coordinates as the Web SVG.
            let scale = size.width / 24
            context.scaleBy(x: scale, y: scale)
            context.fill(Path(ellipseIn: CGRect(x: 0, y: 0, width: 24, height: 24)), with: .color(background))

            let foreground = GraphicsContext.Shading.color(glyphColor)
            let leftLink = Path { path in
                path.move(to: CGPoint(x: 9, y: 8.5))
                path.addLine(to: CGPoint(x: 7.5, y: 8.5))
                path.addCurve(
                    to: CGPoint(x: 4, y: 12),
                    control1: CGPoint(x: 5.57, y: 8.5),
                    control2: CGPoint(x: 4, y: 10.07)
                )
                path.addCurve(
                    to: CGPoint(x: 7.5, y: 15.5),
                    control1: CGPoint(x: 4, y: 13.93),
                    control2: CGPoint(x: 5.57, y: 15.5)
                )
                path.addLine(to: CGPoint(x: 9, y: 15.5))
            }
            var glyph = leftLink
            glyph.addPath(leftLink, transform: CGAffineTransform(translationX: 24, y: 0).scaledBy(x: -1, y: 1))

            switch status {
            case .connecting:
                context.fill(Path(ellipseIn: CGRect(x: 10.6, y: 10.6, width: 2.8, height: 2.8)), with: foreground)
            case .connected:
                glyph.move(to: CGPoint(x: 8.5, y: 12))
                glyph.addLine(to: CGPoint(x: 15.5, y: 12))
            case .failed:
                glyph.move(to: CGPoint(x: 10.5, y: 10.5))
                glyph.addLine(to: CGPoint(x: 13.5, y: 13.5))
                glyph.move(to: CGPoint(x: 13.5, y: 10.5))
                glyph.addLine(to: CGPoint(x: 10.5, y: 13.5))
            }
            context.stroke(glyph, with: foreground, style: StrokeStyle(lineWidth: 2, lineCap: .round))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}
