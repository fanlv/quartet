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
    @Environment(\.scenePhase) private var scenePhase

    let status: ConnectionStatus
    var size: CGFloat = 22

    var body: some View {
        Group {
            switch status {
            case .connected:
                Image("ConnectionStatusConnected")
                    .renderingMode(.template)
                    .resizable()
                    .foregroundStyle(QuartetTheme.success)
            case .connecting:
                TimelineView(.animation(
                    minimumInterval: QuartetRunningMotion.minimumFrameInterval,
                    paused: scenePhase != .active
                )) { context in
                    statusCanvas(approach: QuartetRunningMotion.breathProgress(at: context.date))
                }
            case .failed:
                statusCanvas()
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func statusCanvas(approach: Double? = nil) -> some View {
        Canvas { context, size in
            var context = context
            let (background, glyphColor) = approach != nil
                ? (QuartetTheme.connecting, QuartetTheme.onConnecting)
                : (QuartetTheme.failed, QuartetTheme.onDanger)
            // Use the same 24-point coordinates as the Web SVG.
            let scale = size.width / 24
            context.scaleBy(x: scale, y: scale)
            context.fill(Path(ellipseIn: CGRect(x: 0, y: 0, width: 24, height: 24)), with: .color(background))

            let foreground = GraphicsContext.Shading.color(glyphColor)
            let leftLink = Path { path in
                path.move(to: CGPoint(x: 9, y: 8.5))
                path.addRelativeArc(
                    center: CGPoint(x: 7.5, y: 12),
                    radius: 3.5,
                    startAngle: .degrees(-90),
                    delta: .degrees(-180)
                )
                path.addLine(to: CGPoint(x: 9, y: 15.5))
            }
            let offset = approach.map { 1.6 * $0 - 1 } ?? 0
            var glyph = leftLink.applying(CGAffineTransform(translationX: offset, y: 0))
            glyph.addPath(leftLink, transform: CGAffineTransform(translationX: 24 - offset, y: 0).scaledBy(x: -1, y: 1))

            if let approach {
                let width = 2 + 3 * approach
                let connector = CGRect(x: 12 - width / 2, y: 11, width: width, height: 2)
                context.fill(Path(roundedRect: connector, cornerRadius: 1), with: .color(glyphColor.opacity(0.4 + 0.6 * approach)))
            } else {
                glyph.move(to: CGPoint(x: 10.5, y: 10.5))
                glyph.addLine(to: CGPoint(x: 13.5, y: 13.5))
                glyph.move(to: CGPoint(x: 13.5, y: 10.5))
                glyph.addLine(to: CGPoint(x: 10.5, y: 13.5))
            }
            context.stroke(glyph, with: foreground, style: StrokeStyle(lineWidth: 2, lineCap: .round))
        }
    }
}
