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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    let status: ConnectionStatus
    var size: CGFloat = 22

    var body: some View {
        Group {
            if status == .connected {
                Image("ConnectionStatusConnected")
                    .renderingMode(.template)
                    .resizable()
                    .foregroundStyle(QuartetTheme.success)
            } else {
                statusCanvas
            }
        }
        .frame(width: size, height: size)
        .overlay {
            if status == .connecting {
                connectingArc
            }
        }
        .accessibilityHidden(true)
    }

    private var connectingArc: some View {
        TimelineView(.animation(
            minimumInterval: QuartetRunningMotion.minimumFrameInterval,
            paused: reduceMotion || scenePhase != .active
        )) { context in
            let progress = reduceMotion ? 0 : QuartetRunningMotion.sweepProgress(at: context.date)
            let scale = size / 24
            Circle()
                .trim(from: 0, to: 0.25)
                .stroke(QuartetTheme.onConnecting, style: StrokeStyle(lineWidth: 1.5 * scale, lineCap: .round))
                .frame(width: 21 * scale, height: 21 * scale)
                .rotationEffect(.degrees(progress * 360 - 90))
        }
    }

    private var statusCanvas: some View {
        Canvas { context, size in
            var context = context
            let isConnecting = status == .connecting
            let (background, glyphColor) = isConnecting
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
            var glyph = leftLink
            glyph.addPath(leftLink, transform: CGAffineTransform(translationX: 24, y: 0).scaledBy(x: -1, y: 1))

            if isConnecting {
                context.fill(Path(ellipseIn: CGRect(x: 10.6, y: 10.6, width: 2.8, height: 2.8)), with: foreground)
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
