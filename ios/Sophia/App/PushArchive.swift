import Combine
import Foundation

@MainActor
final class PushArchive: ObservableObject {
    @Published private(set) var account: PushArchiveAccount?
    @Published private(set) var snapshot: PushArchiveSnapshot?
    @Published private(set) var canSync = false
    @Published private(set) var isSyncing = false
    @Published private(set) var syncError: PresentedError?

    private let store: PushArchiveStore
    private var client: APIClient?
    private var hasNetwork = true
    private var isForeground = true
    private var connectionRevision: UInt64 = 0
    private var syncRevision: UInt64 = 0
    private var syncTask: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?
    private var refreshRequested = false

    init(directoryName: String) {
        store = PushArchiveStore(directoryName: directoryName)
    }

    func useAccount(_ account: PushArchiveAccount?, client: APIClient? = nil) {
        connectionRevision &+= 1
        stopWork()
        if self.account != account {
            self.account = account
            snapshot = nil
            syncError = nil
        }
        self.client = client
        updateConnectivity()
        refresh()
    }

    func setNetworkAvailable(_ available: Bool) {
        hasNetwork = available
        updateConnectivity()
    }

    func setForeground(_ foreground: Bool) {
        isForeground = foreground
        updateConnectivity()
    }

    @discardableResult
    func refresh(afterCurrent: Bool = false) -> Task<Void, Never>? {
        guard let account, snapshot == nil || canSync else { return nil }
        if let syncTask {
            refreshRequested = refreshRequested || afterCurrent
            return syncTask
        }
        retryTask?.cancel()
        retryTask = nil
        syncRevision &+= 1
        let revision = syncRevision
        let task = Task { await runSync(account: account, revision: revision) }
        syncTask = task
        return task
    }

    func article(id: String, account: PushArchiveAccount) async throws -> PushMessage {
        let revision = connectionRevision
        guard self.account == account else { throw CancellationError() }
        if let cached = try await store.article(id: id, account: account) {
            guard self.account == account, !Task.isCancelled else { throw CancellationError() }
            return cached
        }
        guard revision == connectionRevision, self.account == account, !Task.isCancelled else { throw CancellationError() }
        guard canSync, let client else {
            throw APIError(summary: "正文尚未下载", detail: "联网后即可下载这条推送消息。".localizedForApp)
        }
        let article = try await client.pushMessage(id: id)
        guard revision == connectionRevision, !Task.isCancelled else { throw CancellationError() }
        let updated = try await store.saveArticle(article, body: .text, account: account)
        guard revision == connectionRevision, !Task.isCancelled else { throw CancellationError() }
        apply(updated, account: account)
        return article
    }

    func source(for message: PushMessage, account: PushArchiveAccount) async throws -> String {
        let revision = connectionRevision
        guard self.account == account, snapshot?.messages[message.id]?.createdAt == message.createdAt else {
            throw CancellationError()
        }
        let cached = try await store.article(message.summary, account: account)
        guard revision == connectionRevision, snapshot?.messages[message.id]?.createdAt == message.createdAt,
              !Task.isCancelled else { throw CancellationError() }
        if let source = cached?.markdownSource { return source }
        guard canSync, let client else {
            throw APIError(summary: "原文尚未下载", detail: "联网后即可下载这条推送的 Markdown 原文。".localizedForApp)
        }
        let original = try await client.pushMessage(id: message.id, renderHTML: false)
        guard revision == connectionRevision, !Task.isCancelled else { throw CancellationError() }
        guard original.createdAt == message.createdAt else {
            throw APIError(summary: "原文加载失败", detail: "The push message changed while its source was loading. Expected creation timestamp \(message.createdAt), got \(original.createdAt).")
        }
        try await store.saveSource(original.content, for: message.summary, account: account)
        guard revision == connectionRevision, !Task.isCancelled else { throw CancellationError() }
        return original.content
    }

    func messageShare(id: String, createdAt: Int64, account: PushArchiveAccount,
                      action: PushMessageShareAction) async throws -> String? {
        let revision = connectionRevision
        guard self.account == account, canSync, let client else { throw CancellationError() }
        let token = try await client.pushMessageShare(id: id, createdAt: createdAt, action: action)
        guard revision == connectionRevision, !Task.isCancelled else { throw CancellationError() }
        return token
    }

    func shareURL(token: String, account: PushArchiveAccount) async throws -> URL {
        let revision = connectionRevision
        guard self.account == account, canSync, let client else { throw CancellationError() }
        let url = try await client.fileShareURL(token: token)
        guard revision == connectionRevision, !Task.isCancelled else { throw CancellationError() }
        return url
    }

    func markRead(_ message: PushMessage, account: PushArchiveAccount) async throws {
        guard self.account == account else { return }
        let readAt = Int64(Date().timeIntervalSince1970 * 1_000)
        let updated = try await store.markRead(message.summary, readAt: readAt, account: account)
        guard self.account == account else { return }
        apply(updated, account: account)
        refresh(afterCurrent: true)
    }

    private func updateConnectivity() {
        let available = client != nil && hasNetwork && isForeground
        guard available != canSync else { return }
        canSync = available
        if !available { stopWork() }
        refresh()
    }

    private func stopWork() {
        syncRevision &+= 1
        syncTask?.cancel()
        retryTask?.cancel()
        syncTask = nil
        retryTask = nil
        refreshRequested = false
        isSyncing = false
    }

    private func runSync(account: PushArchiveAccount, revision: UInt64) async {
        var shouldRetry = false
        defer {
            if syncRevision == revision {
                syncTask = nil
                isSyncing = false
                if refreshRequested {
                    refreshRequested = false
                    refresh()
                } else if shouldRetry {
                    retryTask = Task {
                        do { try await Task.sleep(for: .seconds(30)) } catch { return }
                        retryTask = nil
                        refresh()
                    }
                }
            }
        }

        syncError = nil
        do {
            let local = try await store.snapshot(for: account)
            try Task.checkCancellation()
            apply(local, account: account)
            guard canSync, let client else { return }
            isSyncing = true
            try await synchronize(client: client, account: account, local: local)
        } catch {
            guard syncRevision == revision, !Task.isCancelled else { return }
            let apiError = error as? APIError
            syncError = PresentedError(title: apiError?.summary ?? "推送同步失败",
                                       detail: apiError?.detail ?? String(reflecting: error))
            shouldRetry = apiError?.isRetryableConnectionFailure == true
        }
    }

    private func synchronize(client: APIClient, account: PushArchiveAccount, local: PushArchiveSnapshot) async throws {
        var failure: Error?
        do {
            try await flushReads(local.pendingReads, client: client, account: account)
        } catch {
            try Task.checkCancellation()
            if (error as? APIError)?.transportFailure == true { throw error }
            failure = error
        }

        var messages: [PushMessageSummary] = []
        var remote: [String: Int64] = [:]
        var cursor: String?
        repeat {
            let page = try await client.pushMessages(cursor: cursor)
            let merged = try await store.merge(page.messages, account: account)
            apply(merged, account: account)
            messages.append(contentsOf: page.messages)
            for message in page.messages { remote[message.id] = message.createdAt }
            cursor = page.nextCursor
        } while cursor != nil

        let updated = try await store.finishList(account: account, startedWith: local.messages, remote: remote)
        apply(updated, account: account)
        for message in messages {
            try Task.checkCancellation()
            if updated.bodies[message.id] == .complete,
               await store.containsArticle(message, account: account) { continue }
            do {
                let imageFailure = try await download(message, client: client, account: account)
                if failure == nil { failure = imageFailure }
            } catch {
                try Task.checkCancellation()
                if (error as? APIError)?.transportFailure == true { throw error }
                if failure == nil { failure = error }
            }
        }
        if let failure { throw failure }
    }

    private func flushReads(_ pending: [String: PushMessageReadRequest], client: APIClient, account: PushArchiveAccount) async throws {
        for (id, receipt) in pending {
            try Task.checkCancellation()
            let readAt: Int64?
            do {
                readAt = try await client.markPushMessageRead(id: id, receipt: receipt)
            } catch let error as APIError where error.httpStatusCode == 410 {
                readAt = nil
            }
            let updated = try await store.settleRead(id: id, receipt: receipt, readAt: readAt, account: account)
            apply(updated, account: account)
        }
    }

    private func download(_ message: PushMessageSummary, client: APIClient, account: PushArchiveAccount) async throws -> APIError? {
        try Task.checkCancellation()
        let cached = try await store.article(message, account: account)
        var article: PushMessage
        if let cached {
            article = cached
        } else {
            do {
                article = try await client.pushMessage(id: message.id)
            } catch let error as APIError where error.httpStatusCode == 404 {
                let updated = try await store.removeArticle(message, account: account)
                apply(updated, account: account)
                return nil
            }
        }
        let images = PushArchiveImages.sources(in: article.content, baseURL: client.baseURL)
        if cached == nil, !images.isEmpty {
            apply(try await store.saveArticle(article, body: .text, account: account), account: account)
        }
        let (html, failure) = try await PushArchiveImages.embed(images, in: article.content, client: client)
        article.content = html
        let updated = try await store.saveArticle(article, body: failure == nil ? .complete : .text, account: account)
        apply(updated, account: account)
        return failure
    }

    private func apply(_ updated: PushArchiveSnapshot, account: PushArchiveAccount) {
        guard self.account == account, !Task.isCancelled,
              snapshot == nil || updated.revision > (snapshot?.revision ?? 0) else { return }
        snapshot = updated
    }
}

private enum PushArchiveImages {
    // This is the canonical <img> emitted by the backend's Markdown renderer.
    private static let source = try! NSRegularExpression(pattern: #"<img src="([^"]+)""#)

    static func sources(in html: String, baseURL: URL) -> [(range: NSRange, url: URL)] {
        let base = baseURL.appending(path: "", directoryHint: .isDirectory)
        return source.matches(in: html, range: NSRange(html.startIndex..., in: html)).compactMap { match in
            let sourceRange = match.range(at: 1)
            guard let range = Range(sourceRange, in: html) else { return nil }
            let src = html[range].replacingOccurrences(of: "&amp;", with: "&")
            guard let url = URL(string: src, relativeTo: base)?.absoluteURL,
                  let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
                  url.host != nil, url.user == nil, url.password == nil else { return nil }
            return (sourceRange, url)
        }
    }

    static func embed(_ images: [(range: NSRange, url: URL)], in html: String, client: APIClient) async throws -> (String, APIError?) {
        var content = html
        var failure: APIError?
        for image in images.reversed() {
            try Task.checkCancellation()
            guard let range = Range(image.range, in: content) else { continue }
            do {
                let dataURL = try await client.pushMessageImage(at: image.url)
                content.replaceSubrange(range, with: dataURL)
            } catch let error as APIError {
                try Task.checkCancellation()
                if failure == nil { failure = error }
            }
        }
        return (content, failure)
    }
}
