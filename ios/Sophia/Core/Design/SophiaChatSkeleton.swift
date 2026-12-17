import SwiftUI

struct SophiaChatSkeleton: View {
    let title: LocalizedStringKey
    var alignment: Alignment = .top

    var body: some View {
        GeometryReader { geometry in
            let padding = SophiaChatMetrics.timelineHorizontalPadding
            let width = max(0, geometry.size.width - 2 * padding)

            ViewThatFits(in: .vertical) {
                VStack(spacing: 16) {
                    rows(width: width)
                    status
                }
                .padding(.vertical, 14)

                status
                    .padding(.vertical, 6)
            }
            .padding(.horizontal, padding)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment)
        }
        .clipped()
        .allowsHitTesting(false)
    }

    private var status: some View {
        Text(title)
            .font(.sophia(.detail))
            .foregroundStyle(SophiaTheme.secondaryText)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func rows(width: CGFloat) -> some View {
        let bubbleWidth = min(width * 0.42, 176)
        let replyWidth = min(width * 0.62, 284)
        return VStack(alignment: .leading, spacing: 14) {
            UnevenRoundedRectangle(
                topLeadingRadius: 14, bottomLeadingRadius: 14, bottomTrailingRadius: 5, topTrailingRadius: 14
            )
            .fill(SophiaTheme.elevated)
            .frame(width: bubbleWidth, height: 32)
            .overlay(alignment: .leading) {
                Capsule()
                    .fill(SophiaTheme.divider)
                    .frame(width: bubbleWidth * 0.54, height: 6)
                    .padding(.leading, 10)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)

            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(SophiaTheme.elevated)
                        .frame(width: 16, height: 16)
                    Capsule().frame(width: min(replyWidth * 0.28, 52), height: 6)
                }
                Capsule().frame(width: replyWidth, height: 6)
                Capsule().frame(width: replyWidth * 0.68, height: 6)
            }
            .foregroundStyle(SophiaTheme.divider)
        }
        .accessibilityHidden(true)
    }
}
