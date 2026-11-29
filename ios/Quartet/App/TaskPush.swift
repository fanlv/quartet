import Combine
import Foundation
import UIKit
import UserNotifications

struct TaskPushRoute: Equatable, Sendable {
    enum Destination: Equatable, Sendable {
        case job(id: String, sessionID: String?, graphRunID: String?)
        case message(id: String)
    }

    let bindingID: String
    let destination: Destination

    init?(_ payload: [AnyHashable: Any]) {
        guard let bindingID = payload["bindingId"] as? String, UUID(uuidString: bindingID) != nil else { return nil }
        self.bindingID = bindingID
        if let messageID = payload["messageId"] as? String, let id = UUID(uuidString: messageID) {
            destination = .message(id: id.uuidString.lowercased())
        } else if let jobID = payload["jobId"] as? String, !jobID.isEmpty,
                  jobID.rangeOfCharacter(from: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_")).inverted) == nil {
            destination = .job(id: jobID, sessionID: payload["sessionId"] as? String, graphRunID: payload["graphRunId"] as? String)
        } else {
            return nil
        }
    }
}

@MainActor
final class TaskPushDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate, ObservableObject {
    enum Registration: Sendable {
        case token(String)
        case failure(String)
    }

    @Published private(set) var registration: Registration?
    @Published private(set) var opened: TaskPushRoute?
    @Published private(set) var received: TaskPushRoute?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        registration = .token(deviceToken.map { String(format: "%02x", $0) }.joined())
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        registration = .failure(String(reflecting: error))
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let payload = notification.request.content.userInfo
        if payload["quartetPushTest"] as? Bool == true {
            return [.banner, .list, .sound]
        }
        if let route = TaskPushRoute(payload) {
            await MainActor.run { received = route }
            if case .message = route.destination { return [.banner, .list, .sound] }
        }
        return []
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping @Sendable () -> Void
    ) {
        let route = response.actionIdentifier == UNNotificationDefaultActionIdentifier
            ? TaskPushRoute(response.notification.request.content.userInfo)
            : nil
        // UIKit updates its restoration state when this callback runs, so it must run on the main thread.
        Task { @MainActor in
            if let route { opened = route }
            completionHandler()
        }
    }
}

struct TaskPushSubscription: Codable {
    let serverAddress: String
    let userID: String
    let localID: String
    var enabled = false
    var bindingID: String?
    var revokeKey: String?
    var revocationPending = false
}

@MainActor
final class TaskPushController: ObservableObject {
    enum State: String {
        case off = "通知已关闭"
        case synchronizing = "正在同步任务提醒"
        case permission = "请在系统设置中允许通知"
        case local = "本地任务提醒已开启"
        case registered = "远程任务提醒已登记"
        case failed = "远程任务提醒不可用"
        case revocationPending = "通知撤销待同步"
    }

    private struct Connection {
        let serverAddress: String
        let userID: String
        let client: APIClient
    }

    @Published private(set) var isEnabled = false
    @Published private(set) var state: State = .off
    @Published private(set) var error: APIError?

    private static let subscriptionsKey = "quartet.task-push.subscriptions"
    private static let installationKey = "quartet.task-push.installation"
    private let defaults: UserDefaults
    private var subscriptions: [TaskPushSubscription]
    private var connection: Connection?
    private var language = "en"
    private var token: String?
    private var requestedToken = false
    private var promptForPermission = false
    private var generation: UInt64 = 0
    private var syncTask: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?

    init(defaults: UserDefaults) {
        self.defaults = defaults
        if let data = defaults.data(forKey: Self.subscriptionsKey) {
            do {
                subscriptions = try JSONDecoder().decode([TaskPushSubscription].self, from: data)
            } catch {
                subscriptions = []
                self.error = APIError(summary: "无法读取任务提醒设置", detail: String(reflecting: error))
            }
        } else {
            subscriptions = []
        }
    }

    var localNotificationSource: String? {
        guard isEnabled, state == .local, let connection else { return nil }
        return subscription(for: connection)?.localID
    }

    var registeredBindingID: String? {
        guard state == .registered, let connection else { return nil }
        return subscription(for: connection)?.bindingID
    }

    func source(for bindingID: String) -> TaskPushSubscription? {
        subscriptions.first { $0.enabled && ($0.bindingID == bindingID || $0.localID == bindingID) }
    }

    func connect(serverAddress: String, userID: String, client: APIClient, language: String) {
        let context = Connection(serverAddress: serverAddress, userID: userID, client: client)
        let changedAccount = connection?.serverAddress != serverAddress || connection?.userID != userID
        connection = context
        self.language = language
        requestedToken = false
        if changedAccount {
            for var previous in subscriptions where previous.serverAddress == serverAddress && previous.userID != userID && previous.enabled {
                previous.enabled = false
                previous.revocationPending = previous.revokeKey != nil
                store(previous)
            }
            error = nil
            let source = subscription(for: context)
            isEnabled = source?.enabled ?? false
            state = source?.revocationPending == true ? .revocationPending : isEnabled ? .synchronizing : .off
        }
        synchronize()
        retryOtherRevocations()
    }

    func disconnect() {
        connection = nil
        generation &+= 1
        promptForPermission = false
        isEnabled = false
        state = .off
        error = nil
    }

    func setEnabled(_ enabled: Bool) {
        guard let connection else { return }
        var source = subscription(for: connection) ?? TaskPushSubscription(
            serverAddress: connection.serverAddress, userID: connection.userID, localID: UUID().uuidString
        )
        source.enabled = enabled
        if !enabled {
            source.revocationPending = source.revokeKey != nil
        }
        store(source)
        isEnabled = enabled
        state = source.revocationPending ? .revocationPending : enabled ? .synchronizing : .off
        error = nil
        promptForPermission = enabled
        synchronize()
    }

    func setLanguage(_ language: String) {
        self.language = language
        synchronize()
    }

    func receivedRegistration(_ registration: TaskPushDelegate.Registration) {
        requestedToken = false
        switch registration {
        case .token(let token):
            self.token = token
            synchronize()
        case .failure(let detail):
            guard isEnabled, state == .synchronizing, token == nil else { return }
            state = .failed
            error = APIError(summary: "无法向 APNs 登记设备", detail: detail)
        }
    }

    func leaveAccount(serverAddress: String, userID: String) async -> APIError? {
        let client = connection?.client
        disconnect()
        await syncTask?.value
        guard var source = subscriptions.first(where: { $0.serverAddress == serverAddress && $0.userID == userID }) else { return nil }
        source.enabled = false
        source.revocationPending = source.revokeKey != nil
        store(source)
        return await revokeIfNeeded(source, client: client)
    }

    func removeServer(_ address: String) async -> APIError? {
        var failure: APIError?
        for var source in subscriptions where source.serverAddress == address {
            source.enabled = false
            source.revocationPending = source.revokeKey != nil
            store(source)
            if let error = await revokeIfNeeded(source) {
                failure = error
            } else {
                subscriptions.removeAll { $0.localID == source.localID }
                saveSubscriptions()
            }
        }
        return failure
    }

    func retryOtherRevocations() {
        guard retryTask == nil else { return }
        let pending = subscriptions.filter {
            $0.revocationPending && ($0.serverAddress != connection?.serverAddress || $0.userID != connection?.userID)
        }
        guard !pending.isEmpty else { return }
        retryTask = Task { [weak self] in
            guard let self else { return }
            for source in pending {
                _ = await revokeIfNeeded(source)
            }
            retryTask = nil
        }
    }

    private func synchronize() {
        generation &+= 1
        let revision = generation
        let previous = syncTask
        syncTask = Task { [weak self] in
            await previous?.value
            guard let self, generation == revision, let connection else { return }
            await sync(connection, revision: revision)
        }
    }

    private func sync(_ context: Connection, revision: UInt64) async {
        guard let source = subscription(for: context) else { return }
        if source.revocationPending {
            let failure = await revokeIfNeeded(source, client: context.client)
            guard generation == revision else { return }
            if let failure {
                state = .revocationPending
                error = failure
                return
            }
        }
        guard source.enabled else {
            state = .off
            error = nil
            return
        }
        let center = UNUserNotificationCenter.current()
        var permission = await center.notificationSettings().authorizationStatus
        guard generation == revision else { return }
        do {
            if promptForPermission {
                promptForPermission = false
                if permission == .notDetermined {
                    _ = try await center.requestAuthorization(options: [.alert, .sound])
                    permission = await center.notificationSettings().authorizationStatus
                }
            }
            guard generation == revision else { return }
            guard permission == .authorized || permission == .provisional else {
                var current = subscription(for: context) ?? source
                current.revocationPending = current.revokeKey != nil
                store(current)
                let failure = await revokeIfNeeded(current, client: context.client)
                guard generation == revision else { return }
                state = .permission
                error = failure
                return
            }
            let installationID = try installationID()
            let remoteStatus: TaskPushRegistrationStatus
            do {
                remoteStatus = try await context.client.taskPushStatus(installationID: installationID)
            } catch let apiError as APIError where apiError.httpStatusCode == 404 {
                guard generation == revision else { return }
                state = .local
                error = nil
                return
            }
            guard generation == revision else { return }
            if let detail = remoteStatus.configurationError {
                throw APIError(summary: "APNs 配置错误", detail: detail)
            }
            guard remoteStatus.available else {
                state = .local
                error = nil
                return
            }
            guard let environment = Bundle.main.object(forInfoDictionaryKey: "QuartetAPNSEnvironment") as? String,
                  ["development", "production"].contains(environment), let bundleID = Bundle.main.bundleIdentifier else {
                throw APIError(summary: "当前构建未启用 APNs", detail: "请使用已启用 Push Notifications 能力的签名构建。".localizedForApp)
            }
            guard let token else {
                state = .synchronizing
                if !requestedToken {
                    requestedToken = true
                    UIApplication.shared.registerForRemoteNotifications()
                }
                return
            }
            var current = subscription(for: context) ?? source
            let secret = try revocationToken(for: &current)
            let registration = TaskPushRegistration(
                deviceToken: token, deviceModel: UIDevice.current.model, bundleId: bundleID,
                environment: environment, language: language, revokeToken: secret
            )
            let updated = try await context.client.registerTaskPush(installationID: installationID, registration: registration)
            guard generation == revision else { return }
            guard let bindingID = updated.bindingId else {
                throw APIError(summary: "无法登记任务提醒", detail: "服务端未返回推送绑定标识。".localizedForApp)
            }
            current.bindingID = bindingID
            store(current)
            state = .registered
            error = updated.deliveryError.map { APIError(summary: "最近一次推送失败", detail: $0) }
        } catch {
            guard generation == revision else { return }
            state = .failed
            self.error = error as? APIError ?? APIError(summary: "无法登记任务提醒", detail: String(reflecting: error))
        }
    }

    private func subscription(for context: Connection) -> TaskPushSubscription? {
        subscriptions.first { $0.serverAddress == context.serverAddress && $0.userID == context.userID }
    }

    private func installationID() throws -> String {
        if let id = try KeychainStore.read(account: Self.installationKey), UUID(uuidString: id) != nil {
            return id
        }
        let id = UUID().uuidString
        try KeychainStore.write(id, account: Self.installationKey)
        return id
    }

    private func revocationToken(for source: inout TaskPushSubscription) throws -> String {
        if let key = source.revokeKey, let token = try KeychainStore.read(account: key) {
            return token
        }
        let key = "task-push-revoke-\(UUID().uuidString)"
        let token = (UUID().uuidString + UUID().uuidString).replacingOccurrences(of: "-", with: "").lowercased()
        try KeychainStore.write(token, account: key)
        source.revokeKey = key
        store(source)
        return token
    }

    private func revokeIfNeeded(_ source: TaskPushSubscription, client: APIClient? = nil) async -> APIError? {
        guard source.revocationPending, let key = source.revokeKey else { return nil }
        do {
            if let token = try KeychainStore.read(account: key) {
                let server: APIClient
                if let client {
                    server = client
                } else {
                    let entry = try APIClient(serverAddress: source.serverAddress)
                    server = try await APIClient(serverAddress: entry.resolvedBaseURL().absoluteString)
                }
                try await server.revokeTaskPush(token: token)
                try KeychainStore.delete(account: key)
            } else if let client {
                try await client.revokeTaskPush(installationID: installationID())
            } else {
                throw APIError(summary: "通知撤销待同步", detail: "请重新连接该服务器以完成撤销。".localizedForApp)
            }
            if var latest = subscriptions.first(where: { $0.localID == source.localID && $0.revokeKey == key }) {
                latest.revocationPending = false
                latest.revokeKey = nil
                latest.bindingID = nil
                store(latest)
            }
            return nil
        } catch {
            let detail = (error as? APIError)?.detail ?? String(reflecting: error)
            return APIError(summary: "通知撤销待同步", detail: detail)
        }
    }

    private func store(_ source: TaskPushSubscription) {
        subscriptions.removeAll { $0.localID == source.localID }
        subscriptions.append(source)
        saveSubscriptions()
    }

    private func saveSubscriptions() {
        do {
            defaults.set(try JSONEncoder().encode(subscriptions), forKey: Self.subscriptionsKey)
        } catch {
            self.error = APIError(summary: "无法保存任务提醒设置", detail: String(reflecting: error))
        }
    }
}
