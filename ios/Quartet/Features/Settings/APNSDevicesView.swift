import SwiftUI

@MainActor
struct APNSDevicesView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.locale) private var locale
    @State private var refreshRevision = 0
    @State private var loadResult: (request: LoadRequest, result: Result<APNSDeviceSettings, Error>)?

    private struct LoadRequest: Equatable {
        let address: String
        let connectionRevision: UInt64
        let refreshRevision: Int
    }

    private var request: LoadRequest {
        LoadRequest(address: model.serverAddress, connectionRevision: model.connectionRevision, refreshRevision: refreshRevision)
    }

    var body: some View {
        Group {
            if !model.can("system.manage") {
                Text("权限不足")
                    .font(.quartet(.regular))
                    .foregroundStyle(QuartetTheme.secondaryText)
            } else if let loadResult, loadResult.request == request {
                switch loadResult.result {
                case .success(let settings):
                    content(settings)
                case .failure(let error):
                    AIProviderSettingsLoadFailure(detail: (error as? APIError)?.detail ?? String(reflecting: error), onRetry: reload)
                }
            } else {
                AIProviderSettingsLoadingView(title: "正在加载 APNs 设备…")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(QuartetTheme.canvas)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: reload) {
                    Image(systemName: "arrow.clockwise")
                        .font(.quartet(.control, weight: .semibold))
                        .frame(minWidth: 44, minHeight: 44)
                }
                .buttonStyle(.plain)
                .foregroundStyle(QuartetTheme.accent)
                .disabled(loadResult?.request != request || !model.can("system.manage"))
                .accessibilityLabel("刷新")
                .accessibilityIdentifier("apns-devices-refresh")
            }
            .sharedBackgroundVisibility(.hidden)
        }
        .task(id: request) { [request = request] in await load(request) }
    }

    private func content(_ settings: APNSDeviceSettings) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if let error = settings.configurationError {
                    AIProviderSettingsMessageView(kind: .failure, text: error)
                }
                if settings.devices.isEmpty {
                    Text("暂无已登记设备")
                        .font(.quartet(.regular))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                ForEach(settings.devices) { device in
                    AIProviderSettingsCard {
                        Text(device.deviceModel ?? "iOS 设备".localized(in: locale))
                            .font(.quartet(.regular, weight: .semibold))
                            .foregroundStyle(QuartetTheme.primaryText)
                        field("所属账号", device.account)
                        field("Bundle ID", device.bundleId)
                        field("APNs 环境", environment(device.environment))
                        field("最近登记", registrationTime(device.updatedAt))
                        field("登记 ID", device.id)
                    }
                }
            }
            .padding(20)
        }
    }

    private func field(_ title: LocalizedStringKey, _ value: String) -> some View {
        LabeledContent(title) {
            Text(value)
                .foregroundStyle(QuartetTheme.primaryText)
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
        }
        .font(.quartet(.detail))
        .foregroundStyle(QuartetTheme.secondaryText)
    }

    private func environment(_ value: String) -> String {
        switch value {
        case "development": "沙箱".localized(in: locale)
        case "production": "生产".localized(in: locale)
        default: value
        }
    }

    private func registrationTime(_ value: String) -> String {
        let date = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value))
            ?? (try? Date.ISO8601FormatStyle().parse(value))
        return date?.formatted(.dateTime.year().month().day().hour().minute().locale(locale)) ?? value
    }

    private func reload() { refreshRevision += 1 }

    private func load(_ request: LoadRequest) async {
        guard !Task.isCancelled, self.request == request, model.can("system.manage") else { return }
        let result: Result<APNSDeviceSettings, Error>
        do {
            result = .success(try await model.apnsDeviceSettings())
        } catch {
            result = .failure(error)
        }
        guard !Task.isCancelled, self.request == request, model.can("system.manage") else { return }
        loadResult = (request, result)
    }
}
