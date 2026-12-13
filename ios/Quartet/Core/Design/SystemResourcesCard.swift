import SwiftUI

struct SystemResourcesCard: View {
    enum Placement {
        case card
        case toolbar
        case composer
    }

    private struct SummaryMetric {
        let title: String
        let icon: String
        let usage: Double?
        let value: String
    }

    @EnvironmentObject private var model: AppModel
    @Environment(\.locale) private var locale
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var parentRefreshRevision = 0
    var placement: Placement = .card
    var showsPercentages = false

    @State private var report: SystemStatsReport?
    @State private var isLoading = false
    @State private var errorDetail: String?
    @State private var refreshRevision = 0
    @State private var requestSequence: UInt64 = 0
    @State private var namespace = ""
    @State private var presentedError: PresentedError?
    @State private var isDetailsExpanded = false

    private var refreshKey: String {
        "\(model.connectionRevision)|\(scenePhase)|\(parentRefreshRevision)|\(refreshRevision)"
    }

    private var collectionError: String? {
        let details = ([errorDetail].compactMap { $0 } + (report?.errors ?? [])).joined(separator: "\n\n")
        return details.isEmpty ? nil : details
    }

    var body: some View {
        Group {
            switch placement {
            case .card:
                card
            case .toolbar, .composer:
                resourceSummary
            }
        }
        .task(id: refreshKey) {
            let currentNamespace = "\(model.serverAddress)|\(model.connectionRevision)"
            if namespace != currentNamespace {
                namespace = currentNamespace
                report = nil
                errorDetail = nil
            }
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                let started = ContinuousClock.now
                await load()
                do {
                    try await Task.sleep(until: started.advanced(by: .seconds(5)), clock: .continuous)
                } catch { return }
            }
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 8) {
            cardHeader
            cardMetrics
            if isDetailsExpanded {
                Divider().overlay(QuartetTheme.divider)
                resourceDetails
            }
            errorButton
        }
        .statsCard(contentPadding: 12)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stats-system-resources")
        .sheet(item: $presentedError) { error in
            ErrorDetailView(error: error)
        }
    }

    @ViewBuilder private var errorButton: some View {
        if let detail = collectionError {
            Button {
                presentedError = PresentedError(title: "机器资源采集失败", detail: detail)
            } label: {
                Label("机器资源采集失败", systemImage: "exclamationmark.circle.fill")
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.failed)
                    .frame(minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("stats-system-error")
        }
    }

    private var cardHeader: some View {
        HStack(spacing: 8) {
            Label("机器资源", systemImage: "desktopcomputer")
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.primaryText)
            Spacer(minLength: 8)
            if isLoading {
                ProgressView()
                    .controlSize(.small)
                    .tint(QuartetTheme.accent)
            }
            Button { isDetailsExpanded.toggle() } label: {
                HStack(spacing: 4) {
                    Text("详情")
                    Image(systemName: isDetailsExpanded ? "chevron.up" : "chevron.down")
                }
                .font(.quartet(.compact))
                .foregroundStyle(QuartetTheme.secondaryText)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(detailsAccessibilityValue)
            .accessibilityIdentifier("stats-system-details")
            refreshButton
        }
    }

    private var cardMetrics: some View {
        metricsLayout {
            resourceMetric(
                title: "CPU", icon: "cpu", usage: report?.cpu?.usagePercent,
                detail: report?.cpu.map {
                    String(format: "%d 个逻辑核心".localized(in: locale), $0.logicalCores)
                }
            )
            resourceMetric(
                title: "内存", icon: "memorychip", usage: report?.memory?.usagePercent,
                detail: report?.memory.map { compactCapacity(used: $0.usedBytes, total: $0.totalBytes) },
                accessibilityDetail: report?.memory.map { capacity(used: $0.usedBytes, total: $0.totalBytes) }
            )
            resourceMetric(
                title: "磁盘", icon: "internaldrive", usage: report?.disk?.usagePercent,
                detail: report?.disk.map { compactCapacity(used: $0.usedBytes, total: $0.totalBytes) },
                accessibilityDetail: report?.disk.map { capacity(used: $0.usedBytes, total: $0.totalBytes) }
            )
        }
    }

    private var resourceSummary: some View {
        let metrics = summaryMetrics
        return Button { isDetailsExpanded = true } label: {
            HStack(spacing: 4) {
                ForEach(metrics, id: \.icon) { metric in
                    let usage = metric.usage ?? 0
                    HStack(spacing: 3) {
                        UsageRing(percent: usage, color: usageColor(usage), diameter: 20) {
                            Image(systemName: metric.icon)
                                .resizable()
                                .scaledToFit()
                                .frame(width: 10, height: 10)
                                .foregroundStyle(QuartetTheme.secondaryText)
                        }
                        if showsPercentages {
                            Text(metric.usage.map { percent($0) } ?? "—")
                                .font(.chat(.compact))
                                .monospacedDigit()
                                .foregroundStyle(QuartetTheme.secondaryText)
                        }
                    }
                }
                if collectionError != nil {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.quartet(.compact))
                        .foregroundStyle(QuartetTheme.failed)
                }
            }
            .frame(minWidth: 44, minHeight: placement == .composer && !showsPercentages ? 30 : 44)
            .contentShape(.interaction, Rectangle().inset(by: placement == .composer && !showsPercentages ? -7 : 0))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("机器资源")
        .accessibilityValue(metrics.map { "\($0.title) \($0.value)" }.joined(separator: " · "))
        .accessibilityHint("查看用量详情")
        .accessibilityIdentifier("stats-system-summary")
        .popover(isPresented: $isDetailsExpanded, arrowEdge: placement == .composer ? .bottom : .top) {
            let content = VStack(alignment: .leading, spacing: 8) {
                Text("机器资源")
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                ForEach(summaryMetrics, id: \.icon) { metric in
                    LabeledContent(metric.title, value: metric.value)
                        .font(.quartet(.detail))
                        .monospacedDigit()
                }
                if let dataDisk = report?.dataDisk {
                    Divider().overlay(QuartetTheme.divider)
                    LabeledContent {
                        Text(compactCapacity(used: dataDisk.usedBytes, total: dataDisk.totalBytes))
                    } label: {
                        Text("Quartet 数据盘")
                    }
                    .font(.quartet(.detail))
                    .monospacedDigit()
                    .fixedSize(horizontal: false, vertical: true)
                }
                errorButton
            }
            .padding(14)
            ViewThatFits(in: .vertical) {
                content
                ScrollView { content }
            }
            .frame(width: 240)
            .presentationCompactAdaptation(.popover)
            .presentationBackground(QuartetTheme.surface)
            .sheet(item: $presentedError) { error in
                ErrorDetailView(error: error)
            }
        }
    }

    private var summaryMetrics: [SummaryMetric] {
        [
            SummaryMetric(
                title: "CPU".localized(in: locale), icon: "cpu", usage: report?.cpu?.usagePercent,
                value: report?.cpu.map { percent($0.usagePercent) } ?? unavailableText
            ),
            SummaryMetric(
                title: "内存".localized(in: locale), icon: "memorychip", usage: report?.memory?.usagePercent,
                value: report?.memory.map { compactCapacity(used: $0.usedBytes, total: $0.totalBytes) } ?? unavailableText
            ),
            SummaryMetric(
                title: "磁盘".localized(in: locale), icon: "internaldrive", usage: report?.disk?.usagePercent,
                value: report?.disk.map { compactCapacity(used: $0.usedBytes, total: $0.totalBytes) } ?? unavailableText
            ),
        ]
    }

    private var detailsAccessibilityValue: String {
        (isDetailsExpanded ? "已展开" : "已收起").localized(in: locale)
    }

    private var refreshButton: some View {
        Button { refreshRevision &+= 1 } label: {
            Image(systemName: "arrow.clockwise")
                .font(.quartet(.control, weight: .semibold))
                .foregroundStyle(QuartetTheme.accent)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isLoading)
        .accessibilityLabel("刷新机器资源")
        .accessibilityIdentifier("stats-system-refresh")
    }

    private var metricsLayout: AnyLayout {
        dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
    }

    private func usageColor(_ usage: Double) -> Color {
        if usage >= 90 { return QuartetTheme.failed }
        if usage >= 75 { return QuartetTheme.warning }
        return QuartetTheme.accent
    }

    private var unavailableText: String {
        (isLoading && report == nil ? "正在采集…" : "不可用").localized(in: locale)
    }

    private func percent(_ usage: Double) -> String {
        (usage / 100).formatted(.percent.precision(.fractionLength(1)).locale(locale))
    }

    private func resourceMetric(title: String, icon: String, usage: Double?, detail: String?, accessibilityDetail: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Label(title.localized(in: locale), systemImage: icon)
                .font(.quartet(.compact, weight: .semibold))
                .foregroundStyle(QuartetTheme.secondaryText)
            Text(usage.map(percent) ?? "—")
                .font(.quartet(.headline, weight: .semibold, design: .monospaced))
                .foregroundStyle(QuartetTheme.primaryText)
            if let usage {
                ProgressView(value: min(100, max(0, usage)), total: 100)
                    .tint(usageColor(usage))
                    .accessibilityLabel(title.localized(in: locale))
            }
            Text(detail ?? unavailableText)
                .font(.quartet(.compact))
                .foregroundStyle(QuartetTheme.secondaryText)
                .monospacedDigit()
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel(accessibilityDetail ?? detail ?? unavailableText)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var resourceDetails: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("后端所在机器 · 每 5 秒更新")
            if let report, !report.hostname.isEmpty {
                Text(report.hostname)
            }
            if let cpu = report?.cpu {
                if !cpu.model.isEmpty { Text(cpu.model) }
            }
            if let memory = report?.memory {
                Text("内存")
                    .foregroundStyle(QuartetTheme.primaryText)
                Text(capacity(used: memory.usedBytes, total: memory.totalBytes))
                Text(available(memory.availableBytes))
            }
            if let disk = report?.disk {
                diskDetails("磁盘", disk)
            }
            if let dataDisk = report?.dataDisk {
                diskDetails("Quartet 数据盘", dataDisk)
            }
            if let sampledAt = report?.sampledAt, let date = sampleDate(sampledAt) {
                Text(String(format: "更新于 %@".localized(in: locale), date.formatted(.dateTime.hour().minute().second().locale(locale))))
            }
        }
        .font(.quartet(.detail))
        .foregroundStyle(QuartetTheme.secondaryText)
        .monospacedDigit()
        .textSelection(.enabled)
    }

    private func diskDetails(_ title: LocalizedStringKey, _ disk: SystemDiskStats) -> some View {
        Group {
            Text(title)
                .foregroundStyle(QuartetTheme.primaryText)
            Text(capacity(used: disk.usedBytes, total: disk.totalBytes))
            Text(available(disk.availableBytes))
            Text(disk.path)
                .font(.quartet(.compact, design: .monospaced))
        }
    }

    private func byteParts(_ value: UInt64) -> (value: String, unit: String) {
        let units = ["B", "KiB", "MiB", "GiB", "TiB"]
        let index = value > 0 ? min(Int(log(Double(value)) / log(1024)), units.count - 1) : 0
        let number = (Double(value) / pow(1024, Double(index))).formatted(.number.precision(.fractionLength(0...1)).locale(locale))
        return (number, units[index])
    }

    private func bytes(_ value: UInt64) -> String {
        let parts = byteParts(value)
        return "\(parts.value) \(parts.unit)"
    }

    private func compactCapacity(used: UInt64, total: UInt64) -> String {
        let usedParts = byteParts(used)
        let totalParts = byteParts(total)
        return usedParts.unit == totalParts.unit
            ? "\(usedParts.value) / \(totalParts.value) \(totalParts.unit)"
            : "\(usedParts.value) \(usedParts.unit) / \(totalParts.value) \(totalParts.unit)"
    }

    private func sampleDate(_ value: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.date(from: value) ?? ISO8601DateFormatter().date(from: value)
    }

    private func capacity(used: UInt64, total: UInt64) -> String {
        String(format: "已用 %@ / 共 %@".localized(in: locale), bytes(used), bytes(total))
    }

    private func available(_ value: UInt64) -> String {
        String(format: "可用 %@".localized(in: locale), bytes(value))
    }

    private func load() async {
        requestSequence &+= 1
        let sequence = requestSequence
        let connectionRevision = model.connectionRevision
        isLoading = true
        defer {
            if sequence == requestSequence, connectionRevision == model.connectionRevision { isLoading = false }
        }
        do {
            let loaded = try await model.fetchSystemStats()
            guard !Task.isCancelled, sequence == requestSequence,
                  connectionRevision == model.connectionRevision else { return }
            report = loaded
            errorDetail = nil
        } catch {
            guard !Task.isCancelled, sequence == requestSequence,
                  connectionRevision == model.connectionRevision else { return }
            errorDetail = (error as? APIError)?.detail ?? String(describing: error)
        }
    }
}

extension View {
    func statsCard(
        stroke: Color = QuartetTheme.divider,
        contentPadding: CGFloat = 16
    ) -> some View {
        padding(contentPadding)
            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(stroke, lineWidth: 1)
            )
    }
}
