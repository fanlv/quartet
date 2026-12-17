import Foundation

struct APIClient: @unchecked Sendable {
    let baseURL: URL
    private let csrfToken: String
    private let session: URLSession
    private let onUnauthorized: (@MainActor @Sendable (APIError) async -> Void)?

    init(
        serverAddress: String,
        csrfToken: String = "",
        session: URLSession = .shared,
        onUnauthorized: (@MainActor @Sendable (APIError) async -> Void)? = nil
    ) throws {
        let trimmed = serverAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              components.host != nil,
              components.user == nil,
              components.password == nil else {
            throw APIError(
                summary: "服务地址无效",
                detail: "请输入不含用户名或密码的完整 HTTP/HTTPS 地址。\n当前值：\(trimmed)"
            )
        }
        let cleanPath = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        components.path = cleanPath.isEmpty ? "" : "/" + cleanPath
        components.query = nil
        components.fragment = nil
        guard let normalized = components.url else {
            throw APIError(summary: "服务地址无效", detail: "无法解析地址：\(trimmed)")
        }
        self.baseURL = normalized
        self.csrfToken = csrfToken.trimmingCharacters(in: .whitespacesAndNewlines)
        self.session = session
        self.onUnauthorized = onUnauthorized
    }

    private static func decode<Response: Decodable>(_ type: Response.Type, from data: Data) throws -> Response {
        try JSONDecoder().decode(type, from: data)
    }

    func health() async throws -> HealthResponse {
        try await request(path: "api/v1/health", authenticated: false)
    }

    func resolvedBaseURL() async throws -> URL {
        var request = URLRequest(
            url: baseURL,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: 15
        )
        request.httpMethod = "GET"
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        request.setValue("ios", forHTTPHeaderField: "X-Sophia-Client")
        request.setValue("ios", forHTTPHeaderField: "X-Quartet-Client")

        let response: URLResponse
        do {
            (_, response) = try await session.data(for: request)
        } catch {
            throw APIError(
                summary: "无法解析服务地址",
                detail: "GET \(baseURL.absoluteString)\n\n\(String(describing: error))",
                transportFailure: error is URLError
            )
        }

        guard let http = response as? HTTPURLResponse,
              let responseURL = http.url else {
            throw APIError(
                summary: "响应无效",
                detail: "GET \(baseURL.absoluteString)\n\n服务入口未返回 HTTP 响应。"
            )
        }

        let resolvedClient: APIClient
        do {
            resolvedClient = try APIClient(serverAddress: responseURL.absoluteString, session: session)
        } catch {
            throw APIError(
                summary: "跳转地址无效",
                detail: "GET \(baseURL.absoluteString)\nHTTP \(http.statusCode)\n\n最终地址：\n\(responseURL.absoluteString)\n\n\(String(describing: error))"
            )
        }

        if baseURL.scheme?.lowercased() == "https",
           resolvedClient.baseURL.scheme?.lowercased() != "https" {
            throw APIError(
                summary: "拒绝不安全的地址跳转",
                detail: "GET \(baseURL.absoluteString)\nHTTP \(http.statusCode)\n\nHTTPS 服务入口跳转到了未加密地址：\n\(resolvedClient.baseURL.absoluteString)"
            )
        }
        return resolvedClient.baseURL
    }

    func restartHealthProbe() async throws -> HealthResponse {
        let query = [
            URLQueryItem(
                name: "restartProbe",
                value: String(Int64(Date().timeIntervalSince1970 * 1_000))
            )
        ]
        let endpoint = endpointURL(path: "api/v1/health", query: query)
        var request = URLRequest(
            url: endpoint,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: 3
        )
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw APIError(
                summary: "无法连接 Sophia",
                detail: "GET \(endpoint.absoluteString)\n\n\(String(describing: error))"
            )
        }

        guard let http = response as? HTTPURLResponse else {
            throw APIError(
                summary: "响应无效",
                detail: "GET \(endpoint.absoluteString)\n\n服务未返回 HTTP 响应。"
            )
        }
        let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
        guard (200..<300).contains(http.statusCode) else {
            throw APIError(
                summary: "Sophia 请求失败",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n\(body)"
            )
        }

        do {
            return try Self.decode(HealthResponse.self, from: data)
        } catch {
            throw APIError(
                summary: "无法解析 Sophia 响应",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n解析错误：\(String(describing: error))\n\n原始响应：\n\(body)"
            )
        }
    }

    func restartWeb() async throws -> WebRestartResponse {
        try await request(path: "api/v1/system/restart-web", method: "POST")
    }

    func currentUser() async throws -> AuthPrincipal {
        try await request(path: "api/v1/auth/me")
    }

    func login(username: String, password: String) async throws -> AuthPrincipal {
        try await request(path: "api/v1/auth/login", method: "POST", body: LoginRequest(username: username, password: password), authenticated: false)
    }

    func logout() async throws {
        let _: StatusResponse = try await request(path: "api/v1/auth/logout", method: "POST")
    }

    func taskPushStatus(installationID: String) async throws -> TaskPushRegistrationStatus {
        try await request(path: "api/v1/push/registrations/\(installationID)", timeout: 8)
    }

    func pushMessages(cursor: String?) async throws -> PushMessagePage {
        let query = cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? []
        return try await request(path: "api/v1/push/messages", query: query) { page in
            guard page.messages.allSatisfy({ UUID(uuidString: $0.id) != nil && $0.createdAt > 0 }) else {
                return "push message list contains an invalid ID or creation timestamp"
            }
            return nil
        }
    }

    func pushMessage(id: String, renderHTML: Bool = true) async throws -> PushMessage {
        try await request(
            path: "api/v1/push/messages/\(id)",
            query: renderHTML ? [URLQueryItem(name: "format", value: "html")] : []
        ) { message in
            guard message.id == id, message.createdAt > 0 else {
                return "push message ID or creation timestamp does not match the request"
            }
            return nil
        }
    }

    func pushMessageShare(id: String, createdAt: Int64, action: PushMessageShareAction) async throws -> String? {
        let response: PushMessageShareResponse = try await request(
            path: "api/v1/push/messages/\(id)/share", method: action.rawValue,
            query: [URLQueryItem(name: "createdAt", value: String(createdAt))]
        ) { response in
            guard response.code == 0, action != .create || response.token?.isEmpty == false else {
                return "invalid push message share response"
            }
            return nil
        }
        return response.token
    }

    func fileShareURL(token: String) async throws -> URL {
        let settings: FileLinkOriginResponse = try await request(path: "api/v1/config/settings/file-link-origin")
        if var components = URLComponents(string: settings.origin.isEmpty ? baseURL.absoluteString : settings.origin) {
            components.percentEncodedPath = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? ""
            components.fragment = nil
            components.queryItems = [
                URLQueryItem(name: "view", value: "file-preview"),
                URLQueryItem(name: "fileShareToken", value: token)
            ]
            if let url = components.url { return url }
        }
        throw APIError(summary: "分享操作失败", detail: "Invalid file link origin: \(settings.origin)")
    }

    func markPushMessageRead(id: String, receipt: PushMessageReadRequest) async throws -> Int64 {
        let response: PushMessageReadResponse = try await request(
            path: "api/v1/push/messages/\(id)/read", method: "PUT", body: receipt
        ) { response in
            response.code == 0 && response.readAt > 0 ? nil : "invalid push message read receipt"
        }
        return response.readAt
    }

    private static let publicPushImageSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        return URLSession(configuration: configuration)
    }()

    func pushMessageImage(at url: URL) async throws -> String {
        let isSameOrigin = baseURL.scheme == url.scheme && baseURL.host == url.host && baseURL.port == url.port
        let imageSession = isSameOrigin ? session : Self.publicPushImageSession
        var request = URLRequest(url: url)
        if isSameOrigin {
            request.setValue("ios", forHTTPHeaderField: "X-Sophia-Client")
            request.setValue("ios", forHTTPHeaderField: "X-Quartet-Client")
        }
        let detail = "GET \(url.absoluteString)"
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await imageSession.data(for: request)
        } catch {
            throw APIError(summary: "无法下载推送图片", detail: "\(detail)\n\n\(String(describing: error))",
                           transportFailure: error is URLError)
        }
        guard let http = response as? HTTPURLResponse else {
            throw APIError(summary: "无法下载推送图片", detail: "\(detail)\n\n\("响应无效".localizedForApp)")
        }
        let mimeType = http.mimeType?.lowercased() ?? ""
        guard (200..<300).contains(http.statusCode), !data.isEmpty,
              mimeType.range(of: #"^image/[a-z0-9][a-z0-9.+-]*$"#, options: .regularExpression) != nil else {
            let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
            throw APIError(summary: "无法下载推送图片", detail: "\(detail)\nHTTP \(http.statusCode)\nContent-Type: \(mimeType)\n\n\(body)",
                           httpStatusCode: http.statusCode)
        }
        return "data:\(mimeType);base64,\(data.base64EncodedString())"
    }

    func apnsDeviceSettings() async throws -> APNSDeviceSettings {
        let response: APNSSettingsResponse = try await request(path: "api/v1/system/apns") { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
        return response.status
    }

    func registerTaskPush(
        installationID: String,
        registration: TaskPushRegistration
    ) async throws -> TaskPushRegistrationStatus {
        try await request(
            path: "api/v1/push/registrations/\(installationID)", method: "PUT", body: registration, timeout: 8
        )
    }

    func revokeTaskPush(token: String) async throws {
        let _: StatusResponse = try await request(
            path: "api/v1/push/revoke", method: "POST", body: TaskPushRevocation(token: token), authenticated: false, timeout: 8
        )
    }

    func revokeTaskPush(installationID: String) async throws {
        let _: StatusResponse = try await request(path: "api/v1/push/registrations/\(installationID)", method: "DELETE", timeout: 8)
    }

    func agents() async throws -> AgentsResponse {
        try await request(path: "api/v1/agent/list")
    }

    func defaultAgentWorkdir() async throws -> AgentDefaultWorkdirResponse {
        try await request(
            path: "api/v1/agent/default-workdir",
            validate: { response in
                response.code == 0 ? nil : "code must equal 0; received \(response.code)"
            }
        )
    }

    func agent(id: String) async throws -> AgentDetails {
        try await request(path: "api/v1/agent/\(id)")
    }

    func saveAgent(id: String?, body: SaveAgentRequest) async throws -> AgentDetails {
        let path = "api/v1/agent/\(id ?? "create")"
        return try await request(path: path, method: id == nil ? "POST" : "PATCH", body: body)
    }

    func setAgentFavorite(id: String, favorite: Bool) async throws -> AgentsResponse {
        try await request(
            path: "api/v1/agent/\(id)/favorite",
            method: "PUT",
            body: AgentFavoriteRequest(favorite: favorite)
        )
    }

    func setMainAgent(id: String) async throws -> AgentsResponse {
        try await request(path: "api/v1/agent/\(id)/main", method: "PUT")
    }

    func reorderAgents(_ agentIDs: [String]) async throws -> AgentsResponse {
        try await request(
            path: "api/v1/agent/order",
            method: "PUT",
            body: AgentReorderRequest(agentIds: agentIDs)
        )
    }

    func regenerateAgentColors() async throws -> AgentsResponse {
        try await request(path: "api/v1/agent/regenerate-colors", method: "POST")
    }

    func deleteAgent(id: String) async throws {
        let _: StatusResponse = try await request(path: "api/v1/agent/\(id)", method: "DELETE")
    }

    func listDirectory(path: String, showFiles: Bool = true, includeAncestors: Bool = false) async throws -> DirectoryListingResponse {
        var query = [
            URLQueryItem(name: "path", value: path),
            URLQueryItem(name: "showFiles", value: showFiles ? "true" : "false")
        ]
        if includeAncestors {
            query.append(URLQueryItem(name: "includeAncestors", value: "true"))
        }
        return try await request(
            path: "api/v1/list-dir",
            query: query,
            validate: { response in
                response.code == 0 ? nil : "code must equal 0; received \(response.code)"
            }
        )
    }

    func gitBranch(path: String) async throws -> GitBranchResponse {
        try await request(
            path: "api/v1/git-branch",
            query: [URLQueryItem(name: "path", value: path)]
        )
    }

    func readFileContent(path: String) async throws -> FileContentResponse {
        try await request(
            path: "api/v1/read-file",
            method: "POST",
            body: ReadFileRequest(path: path),
            validate: { response in
                response.code == 0 ? nil : "code must equal 0; received \(response.code)"
            }
        )
    }

    /// 覆盖写入文本文件。后端限制正文不超过 1MB，并且拒绝非 UTF-8 的请求体。
    func writeFileContent(path: String, content: String) async throws {
        let _: WriteFileResponse = try await request(
            path: "api/v1/write-file",
            method: "POST",
            body: WriteFileRequest(path: path, content: content),
            validate: { response in
                response.code == 0 ? nil : "code must equal 0; received \(response.code)"
            }
        )
    }

    func systemStats() async throws -> SystemStatsReport {
        try await request(path: "api/v1/stats/system")
    }

    func usageStats(
        from: String?,
        to: String?,
        allTime: Bool,
        compareWithPrevious: Bool,
        dashboard: Bool = false,
        agentId: String? = nil,
        aiProviderId: String? = nil,
        pastDay: Bool = false
    ) async throws -> UsageStatsReport {
        var query: [URLQueryItem] = []
        if let from, !from.isEmpty {
            query.append(URLQueryItem(name: "from", value: from))
        }
        if let to, !to.isEmpty {
            query.append(URLQueryItem(name: "to", value: to))
        }
        if allTime {
            query.append(URLQueryItem(name: "all", value: "1"))
        }
        if compareWithPrevious {
            query.append(URLQueryItem(name: "compare", value: "1"))
        }
        if dashboard {
            query.append(URLQueryItem(name: "dashboard", value: "1"))
        } else {
            query.append(URLQueryItem(name: "activity", value: "1"))
            if let aiProviderId, !aiProviderId.isEmpty {
                query.append(URLQueryItem(name: "aiProviderId", value: aiProviderId))
            }
        }
        if let agentId, !agentId.isEmpty {
            query.append(URLQueryItem(name: "agentId", value: agentId))
        }
        if pastDay {
            query.append(URLQueryItem(name: "hours", value: "24"))
        }

        let endpoint = endpointURL(path: "api/v1/stats/usage", query: query)
        var urlRequest = URLRequest(url: endpoint)
        urlRequest.setValue("application/json", forHTTPHeaderField: "Accept")

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: urlRequest)
        } catch {
            throw APIError(
                summary: "无法连接 Sophia",
                detail: "GET \(endpoint.absoluteString)\n\n\(String(describing: error))"
            )
        }

        guard let http = response as? HTTPURLResponse else {
            throw APIError(
                summary: "响应无效",
                detail: "GET \(endpoint.absoluteString)\n\n服务未返回 HTTP 响应。"
            )
        }
        let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
        guard (200..<300).contains(http.statusCode) else {
            let error = APIError(
                summary: http.statusCode == 401 ? "登录状态已失效" : http.statusCode == 403 ? "权限不足" : "Sophia 请求失败",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n\(body)",
                requestWasRejected: true,
                httpStatusCode: http.statusCode
            )
            await notifyUnauthorizedIfNeeded(status: http.statusCode, error: error)
            throw error
        }

        let report: UsageStatsReport
        do {
            report = try Self.decode(UsageStatsReport.self, from: data)
        } catch {
            throw APIError(
                summary: "无法解析 Sophia 响应",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n解析错误：\(String(describing: error))\n\n原始响应：\n\(body)"
            )
        }
        if report.failed == true || report.error?.isEmpty == false || (dashboard ? report.dashboard == nil : report.activity == nil) {
            throw APIError(
                summary: "使用统计加载失败",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n\(body)"
            )
        }
        return report
    }

    func updateAgentDefaults(_ agent: AgentSummary, defaultAIProvider: String, defaultModel: String) async throws -> AgentSummary {
        return try await request(
            path: "api/v1/agent/\(agent.id)",
            method: "PATCH",
            body: UpdateAgentRequest(
                expectedVersion: agent.version,
                defaultAIProvider: defaultAIProvider,
                defaultModel: defaultModel
            )
        )
    }

    func aiProviders() async throws -> AIProviderListResponse {
        try await request(path: "api/v1/ai-provider/list")
    }

    func aiProviderUsage(provider: String) async throws -> AIProviderUsageResponse {
        try await request(
            path: "api/v1/ai-provider/usage",
            query: [URLQueryItem(name: "type", value: provider)]
        )
    }

    func aiProviderVersion(command: String) async throws -> AIProviderVersionResponse {
        try await request(
            path: "api/v1/ai-provider/version",
            query: [URLQueryItem(name: "command", value: command)]
        )
    }

    func setACPConfig(_ body: SetACPConfigRequest) async throws -> SetACPConfigResponse {
        try await request(path: "api/v1/ai-provider/config", method: "POST", body: body)
    }

    func aiProviderPreferences() async throws -> AIProviderPreferencesResponse {
        try await request(path: "api/v1/config/settings/get")
    }

    func settingsSnapshot() async throws -> SettingsSnapshotResponse {
        try await request(
            path: "api/v1/config/settings/get",
            validate: { response in
                response.code == 0
                    ? nil
                    : "code=\(response.code)，msg=\(response.msg ?? "<empty>")"
            }
        )
    }

    func saveUserConfig(_ settings: [String: JSONValue]) async throws -> SettingsSaveResponse {
        try await request(
            path: "api/v1/config/settings/general",
            method: "PUT",
            body: settings,
            validate: { response in
                response.code == 0
                    ? nil
                    : "code=\(response.code)，msg=\(response.msg ?? "<empty>")"
            }
        )
    }

    // MARK: - AI 提供商管理

    func storageOverview(refresh: Bool = false) async throws -> StorageOverview {
        try await request(path: refresh ? "api/v1/system/storage/refresh" : "api/v1/system/storage", method: refresh ? "POST" : "GET") { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func cleanStorage(ids: [String]) async throws -> StorageCleanupResponse {
        try await request(path: "api/v1/system/storage/cleanup", method: "POST", body: StorageCleanupRequest(ids: ids)) { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func previewStorageHistory(_ body: StorageHistoryRequest) async throws -> StorageHistoryPreview {
        try await request(path: "api/v1/system/storage/history-cleanup/preview", method: "POST", body: body) { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func cleanStorageHistory(_ body: StorageHistoryRequest) async throws -> StorageHistoryCleanupResult {
        try await request(path: "api/v1/system/storage/history-cleanup", method: "POST", body: body, timeout: 180) { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func codexAccounts() async throws -> CodexAccountsResponse {
        try await request(path: "api/v1/ai-provider/codex/accounts") { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func codexAccountUsage(liveRevision: String) async throws -> CodexAccountUsageResponse {
        try await request(
            path: "api/v1/ai-provider/codex/accounts/current/usage",
            query: [URLQueryItem(name: "live_revision", value: liveRevision)]
        ) { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func savedCodexAccountUsage(accountID: String, revision: String) async throws -> CodexAccountUsageResponse {
        try await request(
            path: "api/v1/ai-provider/codex/accounts/\(accountID)/usage",
            query: [URLQueryItem(name: "revision", value: revision)]
        ) { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func redeemCodexReset(_ body: CodexAccountResetRequest) async throws -> CodexAccountResetResponse {
        try await request(path: "api/v1/ai-provider/codex/accounts/current/reset", method: "POST", body: body) { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func mutateCodexAccount(action: String, accountID: String? = nil, body: CodexAccountMutation) async throws -> CodexAccountsResponse {
        let base = "api/v1/ai-provider/codex/accounts"
        let path: String
        let method: String
        if let accountID {
            path = action == "update" || action == "delete" ? "\(base)/\(accountID)" : "\(base)/\(accountID)/\(action)"
            method = action == "update" ? "PUT" : action == "delete" ? "DELETE" : "POST"
        } else {
            path = "\(base)/actions/\(action)"
            method = "POST"
        }
        return try await request(path: path, method: method, body: body) { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func startCodexAccountLogin(_ body: CodexAccountMutation) async throws -> CodexAccountLoginResponse {
        try await request(path: "api/v1/ai-provider/codex/accounts/login", method: "POST", body: body)
    }

    func codexAccountLogin(id: String) async throws -> CodexAccountLoginResponse {
        try await request(path: "api/v1/ai-provider/codex/accounts/login/\(id)")
    }

    func cancelCodexAccountLogin(id: String) async throws {
        let _: AIProviderCodeResponse = try await request(path: "api/v1/ai-provider/codex/accounts/login/\(id)/cancel", method: "POST", body: EmptyRequest())
    }

    func aiProviderCatalogItems() async throws -> AIProviderCatalogListResponse {
        try await request(path: "api/v1/ai-provider/catalog") { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func deletedAIProviderCatalogItems() async throws -> AIProviderCatalogListResponse {
        try await request(path: "api/v1/ai-provider/catalog/deleted") { response in
            response.code == 0 ? nil : "code must equal 0; received \(response.code)"
        }
    }

    func aiProviderCatalogDetail(aiProviderID: String) async throws -> AIProviderCatalogDetailResponse {
        try await request(path: "api/v1/ai-provider/catalog/\(aiProviderID)")
    }

    /// `force` 跳过后端的版本检查缓存，对应设置页的“检查更新”按钮。
    func aiProviderVersionCheck(force: Bool) async throws -> AIProviderVersionCheckResponse {
        try await request(
            path: "api/v1/ai-provider/versions",
            query: force ? [URLQueryItem(name: "force", value: "1")] : [],
            validate: { response in
                response.code == 0 ? nil : "code must equal 0; received \(response.code)"
            }
        )
    }

    func installAIProvider(aiProviderID: String) async throws -> AIProviderInstallResponse {
        try await request(
            path: "api/v1/ai-provider/install",
            method: "POST",
            body: AIProviderInstallRequest(aiProviderId: aiProviderID)
        )
    }

    func upgradeAIProvider(aiProviderID: String) async throws -> AIProviderInstallResponse {
        try await request(
            path: "api/v1/ai-provider/\(aiProviderID)/upgrade",
            method: "POST",
            body: EmptyRequest(),
            validate: { response in
                guard response.code == 0 else {
                    return "code must equal 0; received \(response.code)"
                }
                guard let result = response.result else {
                    return "result must be an object"
                }
                guard !result.aiProviderId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    return "result.ai_provider_id must be a non-empty string"
                }
                guard result.aiProviderId == aiProviderID else {
                    return "result.ai_provider_id must equal \(String(reflecting: aiProviderID))"
                }
                guard !result.steps.isEmpty else {
                    return "result.steps must contain at least one step"
                }
                guard result.steps.allSatisfy({ $0.durationMs >= 0 }) else {
                    return "result.steps contain a negative duration_ms"
                }
                return nil
            }
        )
    }

    func uninstallAIProvider(aiProviderID: String) async throws -> AIProviderInstallResponse {
        try await request(path: "api/v1/ai-provider/\(aiProviderID)/uninstall", method: "POST", body: EmptyRequest())
    }

    func revalidateAIProvider(aiProviderID: String) async throws -> AIProviderRevalidateResponse {
        try await request(path: "api/v1/ai-provider/\(aiProviderID)/revalidate", method: "POST", body: EmptyRequest())
    }

    func createCustomAIProvider(_ body: CustomAIProviderUpsertRequest) async throws -> CustomAIProviderResponse {
        try await request(path: "api/v1/ai-provider/custom", method: "POST", body: body)
    }

    func updateCustomAIProvider(aiProviderID: String, body: CustomAIProviderUpsertRequest) async throws -> CustomAIProviderResponse {
        try await request(path: "api/v1/ai-provider/custom/\(aiProviderID)", method: "PUT", body: body)
    }

    func restoreCustomAIProvider(aiProviderID: String, body: CustomAIProviderUpsertRequest) async throws -> CustomAIProviderResponse {
        try await request(path: "api/v1/ai-provider/custom/\(aiProviderID)/restore", method: "POST", body: body)
    }

    func customAIProviderDeleteImpact(aiProviderID: String) async throws -> AIProviderDeleteImpactResponse {
        try await request(path: "api/v1/ai-provider/custom/\(aiProviderID)/delete-impact")
    }

    func deleteCustomAIProvider(aiProviderID: String, force: Bool) async throws -> AIProviderDeleteResponse {
        try await request(
            path: "api/v1/ai-provider/custom/\(aiProviderID)/delete",
            method: "POST",
            body: AIProviderDeleteRequest(force: force)
        )
    }

    func saveAIProviderEnvVars(aiProviderID: String, entries: [AIProviderEnvironmentItem]) async throws -> AIProviderEnvSaveResponse {
        try await request(
            path: "api/v1/config/settings/ai-provider/\(aiProviderID)/env",
            method: "PUT",
            body: AIProviderEnvSaveRequest(entries: entries)
        )
    }

    func aiProviderProxyBinding(aiProviderID: String) async throws -> AIProviderProxyBindingStatus {
        try await request(path: "api/v1/config/settings/ai-provider/\(aiProviderID)/proxy")
    }

    func saveAIProviderProxyBinding(aiProviderID: String, bound: Bool) async throws -> AIProviderEnvSaveResponse {
        try await request(
            path: "api/v1/config/settings/ai-provider/\(aiProviderID)/proxy",
            method: "PUT",
            body: AIProviderProxyBindingRequest(bound: bound)
        )
    }

    func startAIProviderProxyOperation(_ body: AIProviderProxyAction) async throws -> AIProviderProxyStatus {
        try await request(path: "api/v1/system/ai-provider-proxy/operations", method: "POST", body: body)
    }

    func cancelAIProviderProxyDownload(id: String) async throws -> AIProviderProxyStatus {
        try await request(path: "api/v1/system/ai-provider-proxy/operations/\(id)/cancel", method: "POST")
    }

    func deleteAIProviderProxySubscription(id: String) async throws -> AIProviderProxyStatus {
        try await request(path: "api/v1/system/ai-provider-proxy/subscriptions/\(id)", method: "DELETE")
    }

    func pollAIProviderProxy(etag: String?) async throws -> (AIProviderProxyStatus?, String?) {
        let endpoint = endpointURL(path: "api/v1/system/ai-provider-proxy", query: [])
        var request = URLRequest(url: endpoint)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("ios", forHTTPHeaderField: "X-Sophia-Client")
        request.setValue("ios", forHTTPHeaderField: "X-Quartet-Client")
        request.setValue(etag, forHTTPHeaderField: "If-None-Match")
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw APIError(
                summary: "无法连接 Sophia",
                detail: "GET \(endpoint.absoluteString)\n\n\(String(describing: error))",
                transportFailure: error is URLError
            )
        }
        guard let http = response as? HTTPURLResponse else {
            throw APIError(summary: "响应无效", detail: "GET \(endpoint.absoluteString)\n\n服务未返回 HTTP 响应。")
        }
        let responseETag = http.value(forHTTPHeaderField: "ETag")
        if http.statusCode == 304 { return (nil, responseETag ?? etag) }
        let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
        let detail = "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n\(body)"
        guard (200..<300).contains(http.statusCode) else {
            let error = APIError(
                summary: http.statusCode == 401 ? "登录状态已失效" : http.statusCode == 403 ? "权限不足" : "Sophia 请求失败",
                detail: detail, requestWasRejected: true, httpStatusCode: http.statusCode
            )
            await notifyUnauthorizedIfNeeded(status: http.statusCode, error: error)
            throw error
        }
        do {
            return (try Self.decode(AIProviderProxyStatus.self, from: data), responseETag)
        } catch {
            throw APIError(summary: "无法解析 Sophia 响应", detail: "\(detail)\n\n\(String(describing: error))")
        }
    }

    func saveAIProviderPrefs(aiProviderID: String, prefs: AIProviderPreferences) async throws -> AIProviderCodeResponse {
        try await request(
            path: "api/v1/config/settings/ai-provider/\(aiProviderID)/prefs",
            method: "PUT",
            body: AIProviderPrefsSaveRequest(prefs: prefs)
        )
    }

    func titleGenerationAIProvider() async throws -> AIProviderRoleConfigResponse {
        try await request(path: "api/v1/config/settings/title-generation-ai-provider")
    }

    func groupReplyAIProvider() async throws -> AIProviderRoleConfigResponse {
        try await request(path: "api/v1/config/settings/group-reply-ai-provider")
    }

    func imSessionAIProvider() async throws -> AIProviderRoleConfigResponse {
        try await request(path: "api/v1/config/settings/im-session-ai-provider")
    }

    func saveTitleGenerationAIProvider(_ config: AIProviderRoleConfig) async throws -> AIProviderCodeResponse {
        try await request(
            path: "api/v1/config/settings/title-generation-ai-provider",
            method: "PUT",
            body: AIProviderRoleSaveRequest(config: config, includeMode: false)
        )
    }

    func saveGroupReplyAIProvider(_ config: AIProviderRoleConfig) async throws -> AIProviderCodeResponse {
        try await request(
            path: "api/v1/config/settings/group-reply-ai-provider",
            method: "PUT",
            body: AIProviderRoleSaveRequest(config: config, includeMode: false)
        )
    }

    func saveIMSessionAIProvider(_ config: AIProviderRoleConfig) async throws -> AIProviderCodeResponse {
        try await request(
            path: "api/v1/config/settings/im-session-ai-provider",
            method: "PUT",
            body: AIProviderRoleSaveRequest(config: config, includeMode: true)
        )
    }

    func effectiveMessagePresets(agentID: String) async throws -> EffectiveMessagePresetsResponse {
        try await request(
            path: "api/v1/config/message-presets/effective",
            query: [URLQueryItem(name: "agentId", value: agentID)],
            cachePolicy: .reloadIgnoringLocalCacheData,
            validate: { response in
                response.code == 0 ? nil : "返回 code=\(response.code)。"
            }
        )
    }

    func globalMessagePresets() async throws -> MessagePresetScopeResponse {
        try await request(path: "api/v1/config/message-presets/global")
    }

    func agentMessagePresets(agentID: String) async throws -> MessagePresetScopeResponse {
        try await request(path: "api/v1/config/message-presets/agents/\(agentID)")
    }

    func saveGlobalMessagePresets(
        revision: String,
        messages: [MessagePreset]
    ) async throws -> MessagePresetScopeResponse {
        try await request(
            path: "api/v1/config/message-presets/global",
            method: "PUT",
            body: SaveMessagePresetScopeRequest(revision: revision, messages: messages)
        )
    }

    func saveAgentMessagePresets(
        agentID: String,
        revision: String,
        messages: [MessagePreset]
    ) async throws -> MessagePresetScopeResponse {
        try await request(
            path: "api/v1/config/message-presets/agents/\(agentID)",
            method: "PUT",
            body: SaveMessagePresetScopeRequest(revision: revision, messages: messages)
        )
    }

    func orphanMessagePresets() async throws -> ListOrphanMessagePresetsResponse {
        try await request(path: "api/v1/config/message-presets/orphans")
    }

    func deleteOrphanMessagePresets(
        agentID: String,
        revision: String
    ) async throws -> MessagePresetCodeResponse {
        try await request(
            path: "api/v1/config/message-presets/orphans/\(agentID)",
            method: "DELETE",
            query: [URLQueryItem(name: "revision", value: revision)]
        )
    }

    func rebindOrphanMessagePresets(
        agentID: String,
        revision: String,
        targetAgentID: String
    ) async throws -> MessagePresetCodeResponse {
        try await request(
            path: "api/v1/config/message-presets/orphans/\(agentID)/rebind",
            method: "POST",
            body: RebindMessagePresetRequest(revision: revision, targetAgentId: targetAgentID)
        )
    }

    // MARK: - 技能列表

    /// 项目作用域必须带 agentId：AI 提供商以Agent目录为 cwd 启动，只有装在那里
    /// 的项目技能才加载得到，后端也会拒绝没有 agentId 的项目作用域请求。
    func skills(global: Bool, agentID: String) async throws -> SkillListResponse {
        var query = [URLQueryItem(name: "global", value: global ? "true" : "false")]
        if !global {
            query.append(URLQueryItem(name: "agentId", value: agentID))
        }
        return try await request(path: "api/v1/skills/list", query: query)
    }

    func addSkill(
        package: String,
        global: Bool,
        agentID: String,
        aiProviders: [String]
    ) async throws -> SkillCommandResponse {
        try await request(
            path: "api/v1/skills/add",
            method: "POST",
            body: SkillAddRequest(
                package: package,
                global: global,
                agentId: agentID,
                aiProviders: aiProviders
            ),
            timeout: 330
        )
    }

    func removeSkill(name: String, global: Bool, agentID: String) async throws -> SkillCommandResponse {
        try await request(
            path: "api/v1/skills/remove",
            method: "POST",
            body: SkillRemoveRequest(name: name, global: global, agentId: agentID),
            timeout: 150
        )
    }

    /// skills CLI 没有只读的检查更新命令，这个接口一定会改动已安装的技能。
    func updateSkills(global: Bool, agentID: String) async throws -> SkillCommandResponse {
        try await request(
            path: "api/v1/skills/update",
            method: "POST",
            body: SkillUpdateRequest(global: global, agentId: agentID),
            timeout: 630
        )
    }

    func findSkills(query searchQuery: String) async throws -> SkillFindResponse {
        try await request(
            path: "api/v1/skills/find",
            query: [URLQueryItem(name: "query", value: searchQuery)],
            timeout: 90
        )
    }

    func installProjectTools() async throws -> ProjectToolsInstallResponse {
        try await request(
            path: "api/v1/skills/install-project-tools",
            method: "POST",
            body: EmptyRequest(),
            timeout: 630
        )
    }

    func jobs(
        agentID: String?,
        cursor: String? = nil,
        limit: Int = 50,
        excludeScheduled: Bool = false
    ) async throws -> JobsPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let agentID, !agentID.isEmpty {
            query.append(URLQueryItem(name: "agentId", value: agentID))
        }
        if let cursor, !cursor.isEmpty {
            query.append(URLQueryItem(name: "cursor", value: cursor))
        }
        if excludeScheduled {
            query.append(URLQueryItem(name: "excludeScheduled", value: "true"))
        }
        return try await request(path: "api/v1/job/list", query: query)
    }

    func pollJobs(
        agentID: String?,
        limit: Int = 50,
        excludeScheduled: Bool = false,
        etag: String?
    ) async throws -> ConditionalJobsPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let agentID, !agentID.isEmpty {
            query.append(URLQueryItem(name: "agentId", value: agentID))
        }
        if excludeScheduled {
            query.append(URLQueryItem(name: "excludeScheduled", value: "true"))
        }

        let endpoint = endpointURL(path: "api/v1/job/list", query: query)
        var request = URLRequest(url: endpoint)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let etag, !etag.isEmpty {
            request.setValue(etag, forHTTPHeaderField: "If-None-Match")
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw APIError(
                summary: "无法连接 Sophia",
                detail: "GET \(endpoint.absoluteString)\n\n\(String(describing: error))",
                transportFailure: error is URLError
            )
        }

        guard let http = response as? HTTPURLResponse else {
            throw APIError(
                summary: "响应无效",
                detail: "GET \(endpoint.absoluteString)\n\n服务未返回 HTTP 响应。"
            )
        }
        let responseETag = http.value(forHTTPHeaderField: "ETag") ?? etag
        if http.statusCode == 304 {
            return .notModified(etag: responseETag)
        }

        let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
        guard (200..<300).contains(http.statusCode) else {
            let error = APIError(
                summary: http.statusCode == 401 ? "登录状态已失效" : http.statusCode == 403 ? "权限不足" : "Sophia 请求失败",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n\(body)",
                requestWasRejected: true,
                httpStatusCode: http.statusCode
            )
            await notifyUnauthorizedIfNeeded(status: http.statusCode, error: error)
            throw error
        }

        do {
            return .updated(try Self.decode(JobsPage.self, from: data), etag: responseETag)
        } catch {
            throw APIError(
                summary: "无法解析 Sophia 响应",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n解析错误：\(String(describing: error))\n\n原始响应：\n\(body)"
            )
        }
    }

    func job(id: String) async throws -> JobDetail {
        try await request(path: "api/v1/job/\(id)")
    }

    func shareJob(id: String) async throws -> JobShareResponse {
        try await request(
            path: "api/v1/job/\(id)/share",
            method: "POST",
            validate: { response in
                response.shareToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? "响应中缺少 shareToken。"
                    : nil
            }
        )
    }

    func createJob(_ body: CreateJobRequest) async throws -> CreateJobResponse {
        try await request(path: "api/v1/job/create", method: "POST", body: body)
    }

    func graphWorkflows() async throws -> GraphWorkflowListResponse {
        try await request(path: "api/v1/graph/workflow/list")
    }

    func schedules() async throws -> ScheduleListResponse {
        try await request(path: "api/v1/schedule/list")
    }

    func createSchedule(_ body: ScheduleMutationRequest) async throws -> ScheduleInfo {
        let response: ScheduleCreateResponse = try await request(
            path: "api/v1/schedule/create",
            method: "POST",
            body: body
        )
        return response.schedule
    }

    func updateSchedule(id: String, body: ScheduleMutationRequest) async throws -> ScheduleInfo {
        try await request(path: "api/v1/schedule/\(id)", method: "PUT", body: body)
    }

    func previewSchedule(id: String?, body: ScheduleMutationRequest) async throws -> ScheduleInfo {
        let path = id.map { "api/v1/schedule/\($0)/preview" } ?? "api/v1/schedule/preview"
        return try await request(path: path, method: "POST", body: body)
    }

    func setTimerEnabled(id: String, enabled: Bool, approval: String?) async throws -> ScheduleInfo {
        let body = TimerActivationRequest(enabled: enabled, expectedApproval: approval)
        return try await request(path: "api/v1/schedule/\(id)", method: "PUT", body: body)
    }

    func runSchedule(id: String, intent: String) async throws -> ScheduleRunResponse {
        try await request(path: "api/v1/schedule/\(id)/run", method: "POST", body: TimerRunRequest(clientRequestId: intent))
    }

    func timerExecutions(
        scheduleId: String, agentId: String, status: String, cursor: String
    ) async throws -> TimerExecutionPage {
        try await request(path: "api/v1/schedule/executions", query: [
            URLQueryItem(name: "scheduleId", value: scheduleId),
            URLQueryItem(name: "agentId", value: agentId),
            URLQueryItem(name: "status", value: status),
            URLQueryItem(name: "cursor", value: cursor)
        ])
    }

    func deleteSchedule(id: String) async throws {
        let _: StatusResponse = try await request(path: "api/v1/schedule/\(id)", method: "DELETE")
    }

    func graphWorkflow(id: String) async throws -> GraphWorkflow {
        let response: GraphWorkflowResponse = try await request(path: "api/v1/graph/workflow/\(id)")
        guard let workflow = response.workflow else {
            throw APIError(
                summary: "工作流响应为空",
                detail: "GET \(endpointURL(path: "api/v1/graph/workflow/\(id)", query: []).absoluteString)\nHTTP 200\n\n响应中缺少 workflow。"
            )
        }
        return workflow
    }

    func updateGraphWorkflow(id: String, body: UpdateGraphWorkflowRequest) async throws -> GraphWorkflow {
        let response: GraphWorkflowResponse = try await request(
            path: "api/v1/graph/workflow/\(id)",
            method: "PUT",
            body: body
        )
        guard let workflow = response.workflow else {
            let validation = response.errors?.map { error in
                [error.location, error.message].compactMap { $0 }.joined(separator: ": ")
            }.joined(separator: "\n")
            throw APIError(
                summary: "工作流响应为空",
                detail: "PUT \(endpointURL(path: "api/v1/graph/workflow/\(id)", query: []).absoluteString)\nHTTP 200\n\n\(validation?.isEmpty == false ? validation! : "响应中缺少 workflow。")"
            )
        }
        return workflow
    }

    func validateGraphWorkflow(config: GraphConfig) async throws -> GraphValidationResponse {
        try await request(
            path: "api/v1/graph/workflow/validate",
            method: "POST",
            body: GraphValidationRequest(config: config)
        )
    }

    func startGraphRun(_ body: StartGraphRunRequest) async throws -> GraphRunSummary {
        let response: StartGraphRunResponse = try await request(
            path: "api/v1/graph/run/start",
            method: "POST",
            body: body
        )
        guard let run = response.run else {
            let validation = response.errors?.map { error in
                [error.location, error.message].compactMap { $0 }.joined(separator: ": ")
            }.joined(separator: "\n")
            throw APIError(
                summary: "Graph 工作流未启动",
                detail: "POST \(endpointURL(path: "api/v1/graph/run/start", query: []).absoluteString)\nHTTP 200\n\n\(validation?.isEmpty == false ? validation! : "响应中缺少 run。")"
            )
        }
        return run
    }

    func sessionMessages(id: String, beforeCursor: String? = nil, limit: Int = 80) async throws -> SessionMessagesResponse {
        var query = [
            URLQueryItem(name: "paged", value: "true"),
            URLQueryItem(name: "limit", value: String(limit))
        ]
        if let beforeCursor, !beforeCursor.isEmpty {
            query.append(URLQueryItem(name: "before", value: beforeCursor))
        }
        return try await request(path: "api/v1/sessions/\(id)/messages", query: query)
    }

    func sessionTokenUsage(id: String) async throws -> SessionTokenUsageResponse {
        try await request(path: "api/v1/sessions/\(id)/token-usage")
    }

    func resolveAIProviderDisplayInfo(ids: [String]) async throws -> ResolveAIProviderDisplayInfoResponse {
        try await request(
            path: "api/v1/ai-provider/display-info/resolve",
            method: "POST",
            body: ResolveAIProviderDisplayInfoRequest(ids: ids)
        )
    }

    func sendMessage(jobID: String, body: SendMessageRequest) async throws -> SendMessageResponse {
        try await request(path: "api/v1/job/\(jobID)/message", method: "POST", body: body)
    }

    func groupChat(before: String? = nil, revision: String? = nil, runningJobID: String? = nil) async throws -> GroupChatPage {
        var query: [URLQueryItem] = []
        if let before { query.append(URLQueryItem(name: "before", value: before)) }
        if let revision { query.append(URLQueryItem(name: "revision", value: revision)) }
        if let runningJobID { query.append(URLQueryItem(name: "runningJobId", value: runningJobID)) }
        return try await request(path: "api/v1/job/group-chat", query: query)
    }

    func searchChatFiles(keyword: String, workdir: String) async throws -> [ChatFileMatch] {
        let response: ChatFileSearchResponse = try await request(path: "api/v1/search-files", query: [
            URLQueryItem(name: "keyword", value: keyword),
            URLQueryItem(name: "dir", value: workdir),
        ])
        return response.files ?? []
    }

    func messageQueue(jobID: String) async throws -> MessageQueueSnapshot {
        let response: MessageQueueEnvelope = try await request(path: "api/v1/job/\(jobID)/message-queue")
        return response.queue
    }

    func deleteQueuedMessage(jobID: String, messageID: String) async throws -> MessageQueueSnapshot {
        let response: MessageQueueEnvelope = try await request(
            path: "api/v1/job/\(jobID)/message-queue/\(messageID)", method: "DELETE"
        )
        return response.queue
    }

    func continueMessageQueue(jobID: String) async throws -> MessageQueueSnapshot {
        let response: MessageQueueEnvelope = try await request(
            path: "api/v1/job/\(jobID)/message-queue/continue", method: "POST", body: EmptyRequest()
        )
        return response.queue
    }

    func uploadFile(data: Data, filename: String, mimeType: String) async throws -> FileAttachment {
        let endpoint = endpointURL(path: "api/v1/upload-file", query: [])
        let boundary = "Boundary-\(UUID().uuidString)"
        let multipartFilename = filename
            .replacingOccurrences(of: "\r", with: "_")
            .replacingOccurrences(of: "\n", with: "_")
            .replacingOccurrences(of: "\"", with: "_")
        let uploadURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("quartet-upload-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: uploadURL) }
        do {
            try Data().write(to: uploadURL)
            let handle = try FileHandle(forWritingTo: uploadURL)
            defer { try? handle.close() }
            try handle.write(contentsOf: Data("--\(boundary)\r\n".utf8))
            try handle.write(contentsOf: Data("Content-Disposition: form-data; name=\"file\"; filename=\"\(multipartFilename)\"\r\n".utf8))
            try handle.write(contentsOf: Data("Content-Type: \(mimeType)\r\n\r\n".utf8))
            try handle.write(contentsOf: data)
            try handle.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
        } catch {
            throw APIError(
                summary: "附件上传失败",
                detail: AppLanguage.localizedFormat("准备上传文件失败：%@", String(describing: error))
            )
        }

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.timeoutInterval = 30 * 60
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !csrfToken.isEmpty { request.setValue(csrfToken, forHTTPHeaderField: "X-CSRF-Token") }

        let responseData: Data
        let response: URLResponse
        do {
            (responseData, response) = try await session.upload(for: request, fromFile: uploadURL)
        } catch {
            throw APIError(summary: "附件上传失败", detail: "POST \(endpoint.absoluteString)\n\n\(String(describing: error))")
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let raw = String(data: responseData, encoding: .utf8) ?? "<\(responseData.count) bytes of non-UTF-8 data>"
        guard (200..<300).contains(status) else {
            let error = APIError(
                summary: status == 401 ? "登录状态已失效" : "附件上传失败",
                detail: "POST \(endpoint.absoluteString)\nHTTP \(status)\n\n\(raw)",
                httpStatusCode: status
            )
            await notifyUnauthorizedIfNeeded(status: status, error: error)
            throw error
        }
        do {
            let response = try Self.decode(UploadResponse.self, from: responseData)
            guard response.code == 0 else {
                throw APIError(summary: "附件上传失败", detail: "POST \(endpoint.absoluteString)\nHTTP \(status)\n\n\(raw)")
            }
            return FileAttachment(
                path: response.path,
                name: response.name ?? filename,
                mimeType: response.mimeType ?? mimeType,
                size: response.size ?? Int64(data.count)
            )
        } catch let apiError as APIError {
            throw apiError
        } catch {
            throw APIError(summary: "无法解析上传响应", detail: "\(String(describing: error))\n\n原始响应：\n\(raw)")
        }
    }

    func renameJob(id: String, title: String) async throws {
        let _: JobTitleResponse = try await request(
            path: "api/v1/job/\(id)/title", method: "PUT", body: JobTitleRequest(title: title)
        )
    }

    func setJobPinned(id: String, pinned: Bool) async throws {
        let _: JobPinResponse = try await request(
            path: "api/v1/job/\(id)/pin", method: "PUT", body: JobPinRequest(pinned: pinned)
        )
    }

    func deleteJob(id: String) async throws {
        let _: StatusResponse = try await request(path: "api/v1/job/\(id)", method: "DELETE")
    }

    func graphRunStatus(jobID: String) async throws -> GraphRunStatusResponse {
        try await request(path: "api/v1/job/\(jobID)/graph-run")
    }

    func graphRunAction(jobID: String, action: String) async throws -> GraphRunActionResponse {
        try await request(
            path: "api/v1/job/\(jobID)/graph-run/\(action)",
            method: "POST",
            body: EmptyRequest()
        )
    }

    func updateGraphRunVersion(jobID: String, config: GraphConfig) async throws -> GraphRunActionResponse {
        try await request(
            path: "api/v1/job/\(jobID)/graph-run/version",
            method: "PUT",
            body: UpdateGraphRunVersionRequest(config: config, reason: "iOS run configuration edit")
        )
    }

    func stopJob(id: String) async throws {
        let _: StatusResponse = try await request(path: "api/v1/job/\(id)/stop", method: "POST")
    }

    func streamEvents(
        jobID: String,
        lastEventID: UInt64,
        onOpen: @escaping @MainActor () async -> Void = {},
        onEvent: @escaping @MainActor (ServerEvent, UInt64?) async -> Void
    ) async throws {
        try await streamSSE(
            path: "api/v1/job/\(jobID)/events",
            lastEventID: lastEventID,
            eventType: ServerEvent.self,
            onOpen: onOpen,
            onEvent: onEvent
        )
    }

    func streamGraphEvents(
        jobID: String,
        lastEventID: UInt64,
        onOpen: @escaping @MainActor () async -> Void = {},
        onEvent: @escaping @MainActor (GraphStreamEvent, UInt64?) async -> Void
    ) async throws {
        try await streamSSE(
            path: "api/v1/job/\(jobID)/graph-run/events",
            lastEventID: lastEventID,
            eventType: GraphStreamEvent.self,
            onOpen: onOpen,
            onEvent: onEvent
        )
    }

    private func streamSSE<Event: Decodable & Sendable>(
        path: String,
        lastEventID: UInt64,
        eventType: Event.Type,
        onOpen: @escaping @MainActor () async -> Void,
        onEvent: @escaping @MainActor (Event, UInt64?) async -> Void
    ) async throws {
        let endpoint = endpointURL(path: path, query: [])
        var request = URLRequest(url: endpoint)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue(String(lastEventID), forHTTPHeaderField: "Last-Event-ID")

        let bytes: URLSession.AsyncBytes
        let response: URLResponse
        do {
            (bytes, response) = try await session.bytes(for: request)
        } catch {
            if Self.isCancellation(error) {
                throw CancellationError()
            }
            throw APIError(
                summary: "实时连接失败",
                detail: "GET \(endpoint.absoluteString)\n\n\(String(describing: error))"
            )
        }
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            var bodyLines: [String] = []
            do {
                for try await line in bytes.lines { bodyLines.append(line) }
            } catch {
                bodyLines.append("读取错误响应失败：\(String(describing: error))")
            }
            let body = bodyLines.joined(separator: "\n")
            let error = APIError(
                summary: status == 401 ? "登录状态已失效" : status == 410 ? "事件位置已过期" : "实时连接被拒绝",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(status)\n\n\(body)",
                httpStatusCode: status
            )
            await notifyUnauthorizedIfNeeded(status: status, error: error)
            throw error
        }

        await onOpen()
        var parser = SSEFrameParser()
        var lineBytes: [UInt8] = []

        func deliver(_ frame: SSEFrame) async throws {
            do {
                let event = try Self.decode(eventType, from: Data(frame.data.utf8))
                await onEvent(event, frame.id)
            } catch {
                throw APIError(
                    summary: "无法解析实时事件",
                    detail: "GET \(endpoint.absoluteString)\n\n解析错误：\(String(describing: error))\n\n原始事件：\n\(frame.data)"
                )
            }
        }

        do {
            for try await byte in bytes {
                try Task.checkCancellation()
                guard byte == 0x0A else {
                    lineBytes.append(byte)
                    continue
                }
                if lineBytes.last == 0x0D {
                    lineBytes.removeLast()
                }
                let line = String(decoding: lineBytes, as: UTF8.self)
                lineBytes.removeAll(keepingCapacity: true)
                if let frame = parser.consume(line) {
                    try await deliver(frame)
                }
            }
            if !lineBytes.isEmpty {
                let line = String(decoding: lineBytes, as: UTF8.self)
                if let frame = parser.consume(line) {
                    try await deliver(frame)
                }
            }
            if let frame = parser.finish() {
                try await deliver(frame)
            }
        } catch {
            if Self.isCancellation(error) {
                throw CancellationError()
            }
            throw error
        }
    }

    private static func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError || Task.isCancelled {
            return true
        }
        let nsError = error as NSError
        return nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled
    }

    func fileData(path: String, downloadName: String? = nil) async throws -> Data {
        if path.hasPrefix("data:"), let comma = path.firstIndex(of: ","), path[..<comma].contains(";base64") {
            let encoded = String(path[path.index(after: comma)...])
            guard let data = Data(base64Encoded: encoded) else {
                throw APIError(summary: "文件数据无效", detail: "无法解码 data URL。")
            }
            return data
        }
        let endpoint: URL
        if let remoteURL = URL(string: path),
           let scheme = remoteURL.scheme?.lowercased(),
           scheme == "https" || scheme == "http" {
            endpoint = remoteURL
        } else if path.hasPrefix("/api/v1/icon") || path.hasPrefix("/api/v1/agent/"),
                  let relativeURL = URL(string: path, relativeTo: baseURL)?.absoluteURL {
            endpoint = relativeURL
        } else {
            var query = [URLQueryItem(name: "path", value: path)]
            if let downloadName, !downloadName.isEmpty {
                query.append(URLQueryItem(name: "name", value: downloadName))
            }
            endpoint = endpointURL(
                path: "api/v1/serve-file",
                query: query
            )
        }
        let request = URLRequest(url: endpoint)
        do {
            let (data, response) = try await session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(status) else {
                let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
                let error = APIError(
                    summary: status == 401 ? "登录状态已失效" : "文件加载失败",
                    detail: "GET \(endpoint.absoluteString)\nHTTP \(status)\n\n\(body)",
                    httpStatusCode: status
                )
                if isSophiaAPIURL(endpoint) {
                    await notifyUnauthorizedIfNeeded(status: status, error: error)
                }
                throw error
            }
            return data
        } catch let error as APIError {
            throw error
        } catch {
            throw APIError(summary: "文件加载失败", detail: "GET \(endpoint.absoluteString)\n\n\(String(describing: error))")
        }
    }

    /// Streams an authenticated agent file to a temporary directory and
    /// returns the local file URL. The caller deletes the parent directory
    /// after the user finishes saving it.
    func downloadAgentFile(path: String, fileName: String) async throws -> URL {
        let endpoint = endpointURL(
            path: "api/v1/serve-file",
            query: [
                URLQueryItem(name: "path", value: path),
                URLQueryItem(name: "download", value: "1"),
                URLQueryItem(name: "name", value: fileName)
            ]
        )
        var request = URLRequest(url: endpoint)
        request.setValue("ios", forHTTPHeaderField: "X-Sophia-Client")
        request.setValue("ios", forHTTPHeaderField: "X-Quartet-Client")

        let temporary: URL
        let response: URLResponse
        do {
            (temporary, response) = try await session.download(for: request)
        } catch {
            throw APIError(
                summary: "文件下载失败",
                detail: "GET \(endpoint.absoluteString)\n\n\(String(describing: error))"
            )
        }

        guard let http = response as? HTTPURLResponse else {
            try? FileManager.default.removeItem(at: temporary)
            throw APIError(
                summary: "响应无效",
                detail: "GET \(endpoint.absoluteString)\n\n服务未返回 HTTP 响应。"
            )
        }
        guard (200..<300).contains(http.statusCode) else {
            let data = (try? Data(contentsOf: temporary)) ?? Data()
            try? FileManager.default.removeItem(at: temporary)
            let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
            let error = APIError(
                summary: http.statusCode == 401 ? "登录状态已失效" : http.statusCode == 403 ? "权限不足" : "文件下载失败",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n\(body)",
                requestWasRejected: true,
                httpStatusCode: http.statusCode
            )
            await notifyUnauthorizedIfNeeded(status: http.statusCode, error: error)
            throw error
        }

        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("quartet-download-\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let destination = directory.appendingPathComponent(Self.sanitizedDownloadFileName(fileName))
            try FileManager.default.moveItem(at: temporary, to: destination)
            return destination
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            try? FileManager.default.removeItem(at: directory)
            throw APIError(
                summary: "文件下载失败",
                detail: "GET \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n无法保存临时文件：\n\(String(describing: error))"
            )
        }
    }

    private static func sanitizedDownloadFileName(_ name: String) -> String {
        let base = URL(fileURLWithPath: name).lastPathComponent
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if base.isEmpty || base == "." || base == ".." {
            return "download"
        }
        return base
    }

    private func request<Response: Decodable & Sendable>(
        path: String,
        method: String = "GET",
        query: [URLQueryItem] = [],
        authenticated: Bool = true,
        timeout: TimeInterval? = nil,
        cachePolicy: URLRequest.CachePolicy = .useProtocolCachePolicy,
        validate: ((Response) -> String?)? = nil
    ) async throws -> Response {
        try await request(
            path: path,
            method: method,
            query: query,
            bodyData: nil,
            authenticated: authenticated,
            timeout: timeout,
            cachePolicy: cachePolicy,
            validate: validate
        )
    }

    private func request<Response: Decodable & Sendable, Body: Encodable & Sendable>(
        path: String,
        method: String,
        query: [URLQueryItem] = [],
        body: Body,
        authenticated: Bool = true,
        timeout: TimeInterval? = nil,
        validate: ((Response) -> String?)? = nil
    ) async throws -> Response {
        let bodyData: Data
        do {
            bodyData = try JSONEncoder().encode(body)
        } catch {
            throw APIError(
                summary: "无法编码请求",
                detail: String(describing: error),
                requestWasRejected: true
            )
        }
        return try await request(
            path: path,
            method: method,
            query: query,
            bodyData: bodyData,
            authenticated: authenticated,
            timeout: timeout,
            validate: validate
        )
    }

    private func request<Response: Decodable & Sendable>(
        path: String,
        method: String,
        query: [URLQueryItem],
        bodyData: Data?,
        authenticated: Bool,
        timeout: TimeInterval? = nil,
        cachePolicy: URLRequest.CachePolicy = .useProtocolCachePolicy,
        validate: ((Response) -> String?)?
    ) async throws -> Response {
        let endpoint = endpointURL(path: path, query: query)
        var request = URLRequest(url: endpoint, cachePolicy: cachePolicy)
        request.httpMethod = method
        // 默认沿用 URLSession 的 60s；只有明确会跑很久的操作（例如技能安装要
        // 拉取 npm 包）才放宽，否则客户端会在服务端还在干活时就先超时。
        if let timeout {
            request.timeoutInterval = timeout
        }
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("ios", forHTTPHeaderField: "X-Sophia-Client")
        request.setValue("ios", forHTTPHeaderField: "X-Quartet-Client")
        if let bodyData {
            request.httpBody = bodyData
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if authenticated, method != "GET", method != "HEAD", !csrfToken.isEmpty {
            request.setValue(csrfToken, forHTTPHeaderField: "X-CSRF-Token")
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            try Task.checkCancellation()
            throw APIError(
                summary: "无法连接 Sophia",
                detail: "\(method) \(endpoint.absoluteString)\n\n\(String(describing: error))",
                transportFailure: error is URLError
            )
        }

        guard let http = response as? HTTPURLResponse else {
            throw APIError(
                summary: "响应无效",
                detail: "\(method) \(endpoint.absoluteString)\n\n服务未返回 HTTP 响应。"
            )
        }
        guard (200..<300).contains(http.statusCode) else {
            let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
            let error = APIError(
                summary: http.statusCode == 401 ? "登录状态已失效" : http.statusCode == 403 ? "权限不足" : "Sophia 请求失败",
                detail: "\(method) \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n\(body)",
                requestWasRejected: true,
                httpStatusCode: http.statusCode
            )
            if authenticated {
                await notifyUnauthorizedIfNeeded(status: http.statusCode, error: error)
            }
            throw error
        }

        do {
            let decoded = try Self.decode(Response.self, from: data)
            if let reason = validate?(decoded) {
                let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
                throw APIError(
                    summary: "Sophia 响应无效",
                    detail: "\(method) \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n响应校验错误：\(reason)\n\n原始响应：\n\(body)",
                    httpStatusCode: http.statusCode
                )
            }
            return decoded
        } catch let error as APIError {
            throw error
        } catch {
            let body = String(data: data, encoding: .utf8) ?? "<\(data.count) bytes of non-UTF-8 data>"
            throw APIError(
                summary: "无法解析 Sophia 响应",
                detail: "\(method) \(endpoint.absoluteString)\nHTTP \(http.statusCode)\n\n解析错误：\(String(describing: error))\n\n原始响应：\n\(body)"
            )
        }
    }

    private func endpointURL(path: String, query: [URLQueryItem]) -> URL {
        var url = baseURL
        for component in path.split(separator: "/") {
            url = url.appendingPathComponent(String(component))
        }
        guard !query.isEmpty, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return url
        }
        components.queryItems = query
        // Preserve literal plus signs when the backend decodes query values.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return components.url ?? url
    }

    private func notifyUnauthorizedIfNeeded(status: Int, error: APIError) async {
        guard status == 401 else { return }
        await onUnauthorized?(error)
    }

    private func isSophiaAPIURL(_ url: URL) -> Bool {
        guard let baseComponents = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              let urlComponents = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return false
        }
        return baseComponents.scheme?.lowercased() == urlComponents.scheme?.lowercased()
            && baseComponents.host?.lowercased() == urlComponents.host?.lowercased()
            && baseComponents.port == urlComponents.port
            && urlComponents.path.contains("/api/v1/")
    }

}

private struct SSEFrame {
    let id: UInt64?
    let data: String
}

private struct SSEFrameParser {
    private var eventID: UInt64?
    private var dataLines: [String] = []

    mutating func consume(_ line: String) -> SSEFrame? {
        if line.isEmpty {
            return finish()
        }
        if line.hasPrefix("data:") {
            dataLines.append(fieldValue(line, prefixLength: 5))
        } else if line.hasPrefix("id:") {
            eventID = UInt64(fieldValue(line, prefixLength: 3))
        }
        return nil
    }

    mutating func finish() -> SSEFrame? {
        guard !dataLines.isEmpty else {
            eventID = nil
            return nil
        }
        let frame = SSEFrame(id: eventID, data: dataLines.joined(separator: "\n"))
        eventID = nil
        dataLines.removeAll(keepingCapacity: true)
        return frame
    }

    private func fieldValue(_ line: String, prefixLength: Int) -> String {
        var value = line.dropFirst(prefixLength)
        if value.first == " " {
            value.removeFirst()
        }
        return String(value)
    }
}

enum ConditionalJobsPage: Sendable {
    case notModified(etag: String?)
    case updated(JobsPage, etag: String?)
}

struct APIError: Error, Sendable {
    let summary: String
    let detail: String
    let requestWasRejected: Bool
    let httpStatusCode: Int?
    let transportFailure: Bool

    init(summary: String, detail: String, requestWasRejected: Bool = false, httpStatusCode: Int? = nil, transportFailure: Bool = false) {
        self.summary = summary
        self.detail = detail
        self.requestWasRejected = requestWasRejected
        self.httpStatusCode = httpStatusCode
        self.transportFailure = transportFailure
    }

    var isRetryableConnectionFailure: Bool {
        transportFailure || httpStatusCode == 408 || httpStatusCode == 429
            || (httpStatusCode.map { (500..<600).contains($0) } ?? false)
    }
}

enum PushMessageShareAction: String, Sendable {
    case lookup = "GET"
    case create = "POST"
    case revoke = "DELETE"
}

private struct PushMessageShareResponse: Decodable, Sendable {
    let code: Int
    let token: String?
}

private struct FileLinkOriginResponse: Decodable, Sendable {
    let origin: String

    enum CodingKeys: String, CodingKey {
        case origin = "file_link_origin"
    }
}

private struct PushMessageReadResponse: Decodable, Sendable {
    let code: Int
    let readAt: Int64
}

private struct StatusResponse: Decodable, Sendable {
    let status: String?
    let code: Int?
}

private struct TaskPushRevocation: Encodable, Sendable { let token: String }

private struct JobTitleRequest: Encodable, Sendable { let title: String }
private struct JobTitleResponse: Decodable, Sendable { let title: String }
private struct JobPinRequest: Encodable, Sendable { let pinned: Bool }
private struct JobPinResponse: Decodable, Sendable { let pinned: Bool; let pinnedAt: Int64; let updatedAt: Int64 }
private struct ReadFileRequest: Encodable, Sendable { let path: String }
private struct WriteFileRequest: Encodable, Sendable { let path: String; let content: String }
private struct WriteFileResponse: Decodable, Sendable { let code: Int }
private struct EmptyRequest: Encodable, Sendable {}
