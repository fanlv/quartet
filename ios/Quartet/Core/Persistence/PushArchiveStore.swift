import CryptoKit
import Foundation

struct PushArchiveAccount: Codable, Equatable, Sendable {
    let serverAddress: String
    let userID: String
}

struct PushArchiveSnapshot: Codable, Equatable, Sendable {
    enum Body: String, Codable, Sendable {
        case text, complete
    }

    var messages: [String: PushMessageSummary] = [:]
    var bodies: [String: Body] = [:]
    var pendingReads: [String: PushMessageReadRequest] = [:]
    var hasFullList = false
    var revision: UInt64 = 0

    func isRead(_ message: PushMessageSummary) -> Bool {
        message.readAt != nil || pendingReads[message.id]?.createdAt == message.createdAt
    }
}

actor PushArchiveStore {
    private let directory: URL
    private var loaded: (account: PushArchiveAccount, snapshot: PushArchiveSnapshot)?

    init(directoryName: String) {
        directory = URL.applicationSupportDirectory
            .appending(path: directoryName, directoryHint: .isDirectory)
            .appending(path: "push-archive", directoryHint: .isDirectory)
    }

    func snapshot(for account: PushArchiveAccount) throws -> PushArchiveSnapshot {
        if let loaded, loaded.account == account { return loaded.snapshot }
        let snapshot: PushArchiveSnapshot = try read(directory(for: account).appending(path: "index.json")) ?? .init()
        loaded = (account, snapshot)
        return snapshot
    }

    func article(id: String, account: PushArchiveAccount) throws -> PushMessage? {
        guard let message = try snapshot(for: account).messages[id] else { return nil }
        return try article(message, account: account)
    }

    func article(_ message: PushMessageSummary, account: PushArchiveAccount) throws -> PushMessage? {
        let value: PushMessage? = try read(articleURL(message, account: account))
        return value
    }

    func containsArticle(_ message: PushMessageSummary, account: PushArchiveAccount) -> Bool {
        FileManager.default.fileExists(atPath: articleURL(message, account: account).path)
    }

    func merge(_ messages: [PushMessageSummary], account: PushArchiveAccount) throws -> PushArchiveSnapshot {
        try update(account) { snapshot in
            for message in messages { merge(message, into: &snapshot) }
        }
    }

    func saveArticle(_ article: PushMessage, body: PushArchiveSnapshot.Body, account: PushArchiveAccount) throws -> PushArchiveSnapshot {
        try update(account) { snapshot in
            if let current = snapshot.messages[article.id], current.createdAt > article.createdAt { return }
            merge(article.summary, into: &snapshot)
            let url = articleURL(article.summary, account: account)
            if snapshot.bodies[article.id] == .complete, body == .text,
               FileManager.default.fileExists(atPath: url.path) { return }
            var updated = article
            if updated.markdownSource == nil {
                let previous: PushMessage? = try read(url)
                updated.markdownSource = previous?.markdownSource
            }
            try write(updated, to: url)
            snapshot.bodies[article.id] = body
        }
    }

    func saveSource(_ source: String, for message: PushMessageSummary, account: PushArchiveAccount) throws {
        try Task.checkCancellation()
        guard try snapshot(for: account).messages[message.id]?.createdAt == message.createdAt,
              var article = try article(message, account: account) else { throw CancellationError() }
        article.markdownSource = source
        try write(article, to: articleURL(message, account: account))
    }

    func markRead(_ message: PushMessageSummary, readAt: Int64, account: PushArchiveAccount) throws -> PushArchiveSnapshot {
        try update(account) { snapshot in
            guard let current = snapshot.messages[message.id], current.createdAt == message.createdAt,
                  !snapshot.isRead(current) else { return }
            snapshot.pendingReads[message.id] = PushMessageReadRequest(createdAt: message.createdAt, readAt: readAt)
        }
    }

    func settleRead(id: String, receipt: PushMessageReadRequest, readAt: Int64?, account: PushArchiveAccount) throws -> PushArchiveSnapshot {
        try update(account) { snapshot in
            guard snapshot.pendingReads[id] == receipt else { return }
            snapshot.pendingReads.removeValue(forKey: id)
            guard var current = snapshot.messages[id], current.createdAt == receipt.createdAt else { return }
            if let readAt {
                current.readAt = min(current.readAt ?? readAt, readAt)
                snapshot.messages[id] = current
            } else {
                snapshot.messages.removeValue(forKey: id)
                snapshot.bodies.removeValue(forKey: id)
            }
        }
    }

    func finishList(account: PushArchiveAccount, startedWith: [String: PushMessageSummary],
                    remote: [String: Int64]) throws -> PushArchiveSnapshot {
        let snapshot = try update(account) { snapshot in
            for (id, message) in startedWith where remote[id] != message.createdAt {
                guard snapshot.messages[id]?.createdAt == message.createdAt else { continue }
                snapshot.messages.removeValue(forKey: id)
                snapshot.bodies.removeValue(forKey: id)
            }
            snapshot.hasFullList = true
        }
        // Drop obsolete files only after the complete list has been reconciled.
        let directory = directory(for: account)
        let currentFiles = Set(snapshot.messages.values.map { articleURL($0, account: account).lastPathComponent })
        for file in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            where file.pathExtension == "article" && !currentFiles.contains(file.lastPathComponent) {
            try FileManager.default.removeItem(at: file)
        }
        return snapshot
    }

    func removeArticle(_ message: PushMessageSummary, account: PushArchiveAccount) throws -> PushArchiveSnapshot {
        try update(account) { snapshot in
            guard snapshot.messages[message.id]?.createdAt == message.createdAt else { return }
            snapshot.messages.removeValue(forKey: message.id)
            snapshot.bodies.removeValue(forKey: message.id)
        }
    }

    private func merge(_ message: PushMessageSummary, into snapshot: inout PushArchiveSnapshot) {
        var message = message
        if let current = snapshot.messages[message.id] {
            guard current.createdAt <= message.createdAt else { return }
            if current.createdAt != message.createdAt {
                snapshot.bodies.removeValue(forKey: message.id)
            } else if let readAt = current.readAt {
                message.readAt = min(message.readAt ?? readAt, readAt)
            }
        }
        snapshot.messages[message.id] = message
    }

    private func update(_ account: PushArchiveAccount,
                        change: (inout PushArchiveSnapshot) throws -> Void) throws -> PushArchiveSnapshot {
        try Task.checkCancellation()
        let previous = try snapshot(for: account)
        var updated = previous
        try change(&updated)
        guard updated != previous else { return previous }
        updated.revision &+= 1
        try write(updated, to: directory(for: account).appending(path: "index.json"))
        loaded = (account, updated)
        return updated
    }

    private func directory(for account: PushArchiveAccount) -> URL {
        let digest = SHA256.hash(data: Data("\(account.serverAddress)\u{0}\(account.userID)".utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        return directory.appending(path: name, directoryHint: .isDirectory)
    }

    private func articleURL(_ message: PushMessageSummary, account: PushArchiveAccount) -> URL {
        directory(for: account).appending(path: "\(message.id)-\(message.createdAt).article")
    }

    private func read<Value: Decodable>(_ url: URL) throws -> Value? {
        do {
            return try JSONDecoder().decode(Value.self, from: Data(contentsOf: url))
        } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
            return nil
        }
    }

    private func write<Value: Encodable>(_ value: Value, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        var directory = directory
        var resources = URLResourceValues()
        resources.isExcludedFromBackup = true
        try directory.setResourceValues(resources)
        try JSONEncoder().encode(value).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
