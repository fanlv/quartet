import Foundation

enum IncomingChatFiles {
    enum ImportError: LocalizedError {
        case containerUnavailable
        case missingFile
        case emptyFile

        var errorDescription: String? {
            switch self {
            case .containerUnavailable: String(localized: "Sophia’s shared file storage is unavailable.")
            case .missingFile: String(localized: "The source did not provide a regular file.")
            case .emptyFile: String(localized: "The file is empty.")
            }
        }
    }

    static var inbox: URL? {
        guard let identifier = Bundle.main.object(forInfoDictionaryKey: "QuartetShareAppGroup") as? String else { return nil }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)?
            .appendingPathComponent("IncomingChatFiles", isDirectory: true)
    }

    static func errorDetail(_ error: Error) -> String {
        (error as? LocalizedError)?.errorDescription ?? String(reflecting: error)
    }

    static func readyBatches() throws -> [URL] {
        guard let inbox else { return [] }
        do {
            return try FileManager.default.contentsOfDirectory(at: inbox, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return []
        }
    }

    static func files(in batch: URL) throws -> [URL] {
        let directories = try FileManager.default.contentsOfDirectory(at: batch, includingPropertiesForKeys: nil)
        return try directories.sorted { $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedAscending }
            .flatMap { try FileManager.default.contentsOfDirectory(at: $0, includingPropertiesForKeys: nil) }
    }

    static func readFile<T>(at url: URL, _ read: (URL) throws -> T) throws -> T {
        guard url.isFileURL else { throw ImportError.missingFile }
        let hasAccess = url.startAccessingSecurityScopedResource()
        defer { if hasAccess { url.stopAccessingSecurityScopedResource() } }

        var coordinationError: NSError?
        var result: Result<T, Error>?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &coordinationError) { source in
            result = Result {
                let values = try source.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
                guard values.isRegularFile == true else { throw ImportError.missingFile }
                guard values.fileSize != 0 else { throw ImportError.emptyFile }
                return try read(source)
            }
        }
        if let coordinationError { throw coordinationError }
        guard let result else { throw ImportError.missingFile }
        return try result.get()
    }
}
