import SwiftUI
import UIKit

struct SettingsView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.mainTabBarInset) private var mainTabBarInset
    @Environment(\.locale) private var locale
    @Environment(\.openURL) private var openURL
    @State private var confirmsLogout = false
    @State private var confirmsRestartWeb = false
    @State private var showsRestartSuccess = false
    @State private var showsServerSwitcher = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("服务连接")
                            .font(.quartet(.detail, weight: .bold))
                            .foregroundStyle(QuartetTheme.secondaryText)
                            .padding(.horizontal, 4)

                        VStack(spacing: 0) {
                            connectionStatusRow
                            serviceInfoDivider
                            serverAddressRow
                            serviceInfoDivider
                            serverSwitchRow
                            serviceInfoDivider
                            serviceInfoRow(
                                title: "服务端编译时间",
                                value: formattedServerBuildTime,
                                identifier: "settings-server-build-time"
                            )
                            serviceInfoDivider
                            serviceInfoRow(
                                title: "最后成功同步",
                                value: formattedLastSuccessfulSyncTime,
                                identifier: "settings-last-successful-sync"
                            )
                            if model.can("system.manage") {
                                serviceInfoDivider
                                agentManagementLink(
                                    title: "数据管理",
                                    icon: "internaldrive",
                                    identifier: "settings-data-management"
                                ) { DataManagementView() }
                            }
                        }
                        .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .stroke(QuartetTheme.divider.opacity(0.8))
                        }
                    }

                    if model.can("job.read") {
                        TaskPushSettingsRow(push: model.taskPush)
                    }

                    if model.can("agent.read") {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Agent 管理")
                                .font(.quartet(.detail, weight: .bold))
                                .foregroundStyle(QuartetTheme.secondaryText)
                                .padding(.horizontal, 4)

                            VStack(spacing: 0) {
                                agentManagementLink(
                                    title: "安装与升级",
                                    icon: "arrow.down.circle",
                                    identifier: "settings-agent-catalog"
                                ) { AgentCatalogSettingsView() }
                                if model.can("agent.manage") {
                                    settingsDivider
                                    agentManagementLink(
                                        title: "Codex 账号",
                                        icon: "person.crop.circle.badge.checkmark",
                                        identifier: "settings-codex-accounts"
                                    ) { CodexAccountsSettingsView() }
                                }
                                if model.can("config.read") {
                                    settingsDivider
                                    agentManagementLink(
                                        title: "环境变量",
                                        icon: "key",
                                        identifier: "settings-agent-environment"
                                    ) { AgentEnvSettingsView() }
                                    settingsDivider
                                    agentManagementLink(
                                        title: "默认参数",
                                        icon: "slider.horizontal.3",
                                        identifier: "settings-agent-defaults"
                                    ) { AgentDefaultsSettingsView() }
                                    settingsDivider
                                    agentManagementLink(
                                        title: "角色分工",
                                        icon: "person.2.badge.gearshape",
                                        identifier: "settings-agent-roles"
                                    ) { AgentRoleSettingsView() }
                                }
                            }
                            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
                            .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.divider))
                        }
                    }

                    if model.can("config.read") || model.can("workspace.read") {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("对话")
                                .font(.quartet(.detail, weight: .bold))
                                .foregroundStyle(QuartetTheme.secondaryText)
                                .padding(.horizontal, 4)

                            VStack(spacing: 0) {
                                agentManagementLink(
                                    title: "预置消息",
                                    icon: "text.bubble",
                                    identifier: "settings-message-presets"
                                ) { MessagePresetSettingsView() }
                            }
                            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
                            .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.divider))
                        }
                    }

                    if model.can("workspace.read") {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("项目")
                                .font(.quartet(.detail, weight: .bold))
                                .foregroundStyle(QuartetTheme.secondaryText)
                                .padding(.horizontal, 4)

                            VStack(spacing: 0) {
                                agentManagementLink(
                                    title: "工作空间",
                                    icon: "folder.badge.gearshape",
                                    identifier: "settings-workspaces"
                                ) { WorkspaceSettingsView() }
                            }
                            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
                            .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.divider))
                        }
                    }

                    if model.can("skills.read") {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("技能")
                                .font(.quartet(.detail, weight: .bold))
                                .foregroundStyle(QuartetTheme.secondaryText)
                                .padding(.horizontal, 4)

                            VStack(spacing: 0) {
                                agentManagementLink(
                                    title: "技能列表",
                                    icon: "puzzlepiece.extension",
                                    identifier: "settings-skills"
                                ) { SkillSettingsView() }
                            }
                            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
                            .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.divider))
                        }
                    }

                    VStack(spacing: 0) {
                        agentManagementLink(
                            title: "用户配置",
                            icon: "person.crop.circle",
                            identifier: "settings-user-config"
                        ) { UserConfigSettingsView() }
                    }
                    .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
                    .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.divider))

                    VStack(spacing: 0) {
                        Button { confirmsRestartWeb = true } label: {
                            settingsRow(
                                model.isRestartingWeb ? "正在重启 Web..." : "重启 Web",
                                icon: "arrow.clockwise",
                                loading: model.isRestartingWeb
                            )
                        }
                        .disabled(model.isRestartingWeb)
                        .accessibilityIdentifier("settings-restart-web")
                        Divider().overlay(QuartetTheme.divider).padding(.leading, 54)
                        Button(role: .destructive) { confirmsLogout = true } label: {
                            settingsRow("退出", icon: "rectangle.portrait.and.arrow.right", destructive: true)
                        }
                        .accessibilityIdentifier("settings-logout")
                    }
                    .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
                    .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.divider))

                    Text("Sophia 仅在可访问后端的局域网内工作。应用进入后台后不保证持续接收运行事件，重新打开时会同步最新状态。")
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                        .lineSpacing(3)
                }
                .padding(20)
            }
            .background(QuartetTheme.canvas)
            .mainTabBarBottomInset(mainTabBarInset)
            .quartetNavigationTitle("设置")
        }
        .toolbarBackground(QuartetTheme.canvas, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .sheet(isPresented: $showsServerSwitcher) {
            ServerSwitcherSheet { bookmark in
                Task { await model.switchServer(to: bookmark) }
            }
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
        .alert("退出当前账号？", isPresented: $confirmsLogout) {
            Button("关闭", role: .cancel) {}
            Button("退出", role: .destructive) { model.logout() }
        } message: {
            Text("将清除本机登录状态和密码，服务地址与账号会保留。")
        }
        .alert("重启 Web？", isPresented: $confirmsRestartWeb) {
            Button("关闭", role: .cancel) {}
            Button("重启 Web", role: .destructive) {
                Task {
                    do {
                        try await model.restartWeb()
                        showsRestartSuccess = true
                    } catch is CancellationError {
                        return
                    } catch {
                        model.present(error)
                    }
                }
            }
        } message: {
            Text("将执行 make web，当前连接会短暂断开。")
        }
        .alert("Web 重启完成", isPresented: $showsRestartSuccess) {
            Button("好", role: .cancel) {}
        } message: {
            Text("新的 Web 服务已就绪。")
        }
    }

    private var connectionStatusRow: some View {
        HStack(spacing: 12) {
            Text("连接状态")
                .foregroundStyle(QuartetTheme.secondaryText)
            Spacer(minLength: 8)
            HStack(spacing: 7) {
                Circle()
                    .fill(connectionStatusColor)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(connectionStatusText)
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
            }
        }
        .font(.quartet(.detail))
        .padding(.horizontal, 16)
        .frame(minHeight: 52)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("settings-connection-status")
    }

    private var serverAddressRow: some View {
        Button { openServerAddress() } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 5) {
                    Text("服务地址")
                        .font(.quartet(.detail))
                        .foregroundStyle(QuartetTheme.secondaryText)
                    Text(model.serverAddress)
                        .font(.quartet(.detail, design: .monospaced))
                        .foregroundStyle(QuartetTheme.primaryText)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "safari")
                    .font(.quartet(.control))
                    .foregroundStyle(QuartetTheme.accentDeep)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("点按在系统浏览器中打开该服务地址")
        .accessibilityIdentifier("settings-server-address")
    }

    private var serviceInfoDivider: some View {
        Divider()
            .overlay(QuartetTheme.divider)
            .padding(.leading, 16)
    }

    /// 服务器切换入口。这里只显示当前条目的备注名/主机名——完整地址已经在上一行，
    /// 重复出现会让按地址定位的 UI 测试变成歧义查询。
    private var serverSwitchRow: some View {
        Button { showsServerSwitcher = true } label: {
            HStack(spacing: 12) {
                Text("切换服务器")
                    .foregroundStyle(QuartetTheme.secondaryText)
                Spacer(minLength: 8)
                Text(model.currentServerBookmark?.displayName ?? model.serverAddress)
                    .font(.quartet(.detail, weight: .semibold))
                    .foregroundStyle(QuartetTheme.primaryText)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Image(systemName: "chevron.right")
                    .font(.quartet(.compact, weight: .bold))
                    .foregroundStyle(QuartetTheme.secondaryText.opacity(0.7))
            }
            .font(.quartet(.detail))
            .padding(.horizontal, 16)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings-switch-server")
    }

    private func openServerAddress() {
        do {
            let url = try serverWebURL()
            openURL(url) { accepted in
                guard !accepted else { return }
                model.present(APIError(
                    summary: "无法打开服务地址",
                    detail: "系统浏览器未接受当前 URL。\nURL：\n\(url.absoluteString)\n服务地址：\n\(model.serverAddress)"
                ))
            }
        } catch {
            model.present(error)
        }
    }

    private func serverWebURL() throws -> URL {
        let baseURL = try model.apiClient().baseURL
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw APIError(
                summary: "无法打开服务地址",
                detail: "Quartet 服务地址无法转换为 Web URL。\n解析后的地址：\n\(baseURL.absoluteString)\n服务地址：\n\(model.serverAddress)"
            )
        }
        if components.path.isEmpty {
            components.path = "/"
        }
        components.query = nil
        components.fragment = nil
        guard let url = components.url else {
            throw APIError(
                summary: "无法打开服务地址",
                detail: "无法为当前服务地址生成有效的 Web URL。\n解析后的地址：\n\(baseURL.absoluteString)\n服务地址：\n\(model.serverAddress)"
            )
        }
        return url
    }

    private func serviceInfoRow(title: String, value: String, identifier: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(LocalizedStringKey(title))
                .foregroundStyle(QuartetTheme.secondaryText)
                .layoutPriority(1)
            Spacer(minLength: 8)
            Text(value)
                .font(.quartet(.detail, design: .monospaced))
                .foregroundStyle(QuartetTheme.primaryText)
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.quartet(.detail))
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(minHeight: 52)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }

    private var connectionStatusText: String {
        (model.connectionState.isConnected
            ? (model.connectionState.isStale ? "缓存中" : "已连接")
            : "未连接").localizedForApp
    }

    private var connectionStatusColor: Color {
        guard model.connectionState.isConnected else { return QuartetTheme.failed }
        return model.connectionState.isStale ? QuartetTheme.warning : QuartetTheme.terminalGreen
    }

    private var formattedServerBuildTime: String {
        guard let rawValue = model.health?.buildTime?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawValue.isEmpty else {
            return "未知".localizedForApp
        }
        guard rawValue.lowercased() != "unknown" else {
            return "未知".localizedForApp
        }

        let parser = ISO8601DateFormatter()
        let date = parser.date(from: rawValue)
        guard let date else { return rawValue }

        return formattedDate(date)
    }

    private var formattedLastSuccessfulSyncTime: String {
        guard let date = model.connectionState.lastSuccessfulSyncAt else {
            return "尚未同步".localizedForApp
        }
        return formattedDate(date)
    }

    private func formattedDate(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.timeZone = .autoupdatingCurrent
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        return formatter.string(from: date)
    }

    private func settingsRow(
        _ title: String,
        icon: String,
        destructive: Bool = false,
        loading: Bool = false
    ) -> some View {
        HStack(spacing: 14) {
            Image(systemName: icon).frame(width: 22)
            Text(LocalizedStringKey(title))
            Spacer()
            if loading {
                ProgressView()
            } else {
                Image(systemName: "chevron.right")
                    .font(.quartet(.compact, weight: .bold))
            }
        }
        .font(.quartet(.regular))
        .foregroundStyle(destructive ? QuartetTheme.failed : QuartetTheme.primaryText)
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .frame(minHeight: 54)
        .contentShape(Rectangle())
    }

    private var settingsDivider: some View {
        Divider().overlay(QuartetTheme.divider).padding(.leading, 54)
    }

    private func agentManagementLink<Destination: View>(
        title: String,
        icon: String,
        identifier: String,
        @ViewBuilder destination: () -> Destination
    ) -> some View {
        NavigationLink {
            AgentSettingsDestination(title: title, content: destination)
        } label: {
            settingsRow(title, icon: icon)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }
}

private struct TaskPushSettingsRow: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.locale) private var locale
    @Environment(\.openURL) private var openURL
    @ObservedObject var push: TaskPushController

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Toggle(isOn: Binding(get: { push.isEnabled }, set: { enabled in push.setEnabled(enabled) })) {
                Label("任务提醒", systemImage: "bell")
                    .font(.quartet(.regular))
            }
            .toggleStyle(QuartetCheckmarkToggleStyle())
            .accessibilityIdentifier("settings-task-push-toggle")
            Text(push.state.rawValue.localized(in: locale))
                .font(.quartet(.detail))
                .foregroundStyle(QuartetTheme.secondaryText)
                .padding(.bottom, 12)
                .accessibilityIdentifier("settings-task-push-status")

            if push.state == .permission, let url = URL(string: UIApplication.openSettingsURLString) {
                Button("打开系统设置") { openURL(url) }
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("settings-task-push-system-settings")
            }
            if let error = push.error {
                Button("查看通知错误") { model.present(error) }
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("settings-task-push-error")
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(QuartetTheme.divider))
    }
}

/// 显示语言弹窗。入口在“用户配置”页，与 Web 端“用户配置”里的语言下拉一一对应。
struct LanguagePickerSheet: View {
    let selection: AppLanguage
    let onSelect: (AppLanguage) -> Void

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ForEach(Array(AppLanguage.allCases.enumerated()), id: \.element.id) { index, language in
                    if index > 0 {
                        Divider().overlay(QuartetTheme.divider).padding(.leading, 54)
                    }
                    Button { onSelect(language) } label: {
                        HStack(spacing: 12) {
                            Image(systemName: selection == language ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(selection == language ? QuartetTheme.accent : QuartetTheme.secondaryText)
                                .frame(width: 28)
                            Text(LocalizedStringKey(language.localizationKey))
                                .font(.quartet(.control, weight: .semibold))
                                .foregroundStyle(QuartetTheme.primaryText)
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .frame(minHeight: 60)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selection == language ? .isSelected : [])
                    .accessibilityIdentifier("settings-language-\(language.rawValue)")
                }
            }
            .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(QuartetTheme.divider.opacity(0.8), lineWidth: 1)
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .frame(maxHeight: .infinity, alignment: .top)
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle("显示语言")
        }
    }
}
