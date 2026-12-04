import CryptoKit
import Foundation

actor MessagePresetCacheStore {
    struct Account: Equatable, Sendable {
        let serverAddress: String
        let userID: String
    }

    private let directory = URL.applicationSupportDirectory
        .appending(path: "Quartet", directoryHint: .isDirectory)
        .appending(path: "message-presets", directoryHint: .isDirectory)

    func load(for account: Account, workspaceID: String? = nil) throws -> [MessagePreset]? {
        let url = fileURL(for: account, workspaceID: workspaceID)
        do {
            return try JSONDecoder().decode([MessagePreset].self, from: Data(contentsOf: url))
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return nil
        }
    }

    func save(_ messages: [MessagePreset], for account: Account, workspaceID: String? = nil) throws {
        try Task.checkCancellation()
        let url = fileURL(for: account, workspaceID: workspaceID)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var cacheDirectory = directory
        var resources = URLResourceValues()
        resources.isExcludedFromBackup = true
        try cacheDirectory.setResourceValues(resources)
        try JSONEncoder().encode(messages).write(
            to: url,
            options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        )
    }

    func remove(for account: Account, workspaceID: String? = nil) throws {
        try Task.checkCancellation()
        let url = fileURL(for: account, workspaceID: workspaceID)
        do {
            try FileManager.default.removeItem(at: url)
        } catch let error as CocoaError where error.code == .fileNoSuchFile {
            return
        }
    }

    private func fileURL(for account: Account, workspaceID: String?) -> URL {
        let scope = workspaceID.map { "workspace:\($0)" } ?? "global"
        let digest = SHA256.hash(data: Data("\(account.serverAddress)\u{0}\(account.userID)\u{0}\(scope)".utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        return directory.appending(path: "\(name).json")
    }
}
