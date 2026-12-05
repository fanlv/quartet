import SwiftUI
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let items = extensionContext?.inputItems.compactMap { $0 as? NSExtensionItem } ?? []
        let providers = items.flatMap { $0.attachments ?? [] }
        let host = UIHostingController(rootView: ShareFilesView(providers: providers) { [weak self] result in
            switch result {
            case .success:
                self?.extensionContext?.completeRequest(returningItems: nil)
            case .failure(let error):
                self?.extensionContext?.cancelRequest(withError: error)
            }
        })
        addChild(host)
        view.addSubview(host.view)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)
    }
}

private struct ShareFilesView: View {
    let providers: [NSItemProvider]
    let finish: (Result<Void, Error>) -> Void
    @State private var result: Result<Void, Error>?

    var body: some View {
        NavigationStack {
            ScrollView {
                Group {
                    switch result {
                    case .none:
                        ProgressView("Preparing attachments…")
                    case .success:
                        Text("Open Sophia to find the attachments in your conversation draft.")
                    case .failure(let error):
                        Text(IncomingChatFiles.errorDetail(error))
                            .textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
            }
            .navigationTitle(resultTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    if let result {
                        Button("Done") { finish(result) }
                            .accessibilityIdentifier("share-files-done")
                    }
                }
            }
        }
        .task {
            guard result == nil else { return }
            do {
                try await saveFiles()
                result = .success(())
            } catch is CancellationError {
                return
            } catch {
                result = .failure(error)
            }
        }
    }

    private var resultTitle: LocalizedStringKey {
        switch result {
        case .none: "Add to Sophia"
        case .success: "Attachments added"
        case .failure: "Could not add attachments"
        }
    }

    private func saveFiles() async throws {
        let files = providers.compactMap(SharedFile.init)
        guard !files.isEmpty else { throw IncomingChatFiles.ImportError.missingFile }
        guard let inbox = IncomingChatFiles.inbox else { throw IncomingChatFiles.ImportError.containerUnavailable }

        let batchID = UUID().uuidString
        let staging = inbox.appendingPathComponent(".\(batchID)", isDirectory: true)
        let fileManager = FileManager.default
        try fileManager.createDirectory(at: staging, withIntermediateDirectories: true)
        defer { try? fileManager.removeItem(at: staging) }
        for (index, file) in files.enumerated() {
            try Task.checkCancellation()
            let directory = staging.appendingPathComponent(String(index), isDirectory: true)
            try fileManager.createDirectory(at: directory, withIntermediateDirectories: false)
            try await file.copy(to: directory)
        }
        try Task.checkCancellation()
        // The app only reads batches after every provider has finished writing its file.
        try fileManager.moveItem(at: staging, to: inbox.appendingPathComponent(batchID, isDirectory: true))
    }
}

private struct SharedFile {
    let provider: NSItemProvider
    let fileTypes: [UTType]
    let hasFileURL: Bool

    init?(_ provider: NSItemProvider) {
        self.provider = provider
        fileTypes = provider.registeredTypeIdentifiers.compactMap { UTType($0) }.filter {
            $0.conforms(to: .data) && !$0.conforms(to: .url)
        }
        hasFileURL = provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
        guard hasFileURL || !fileTypes.isEmpty else { return nil }
    }

    @MainActor
    func copy(to directory: URL) async throws {
        let name = provider.suggestedName
        var failures: [String] = []
        if hasFileURL {
            do {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    _ = provider.loadObject(ofClass: NSURL.self) { source, error in
                        continuation.resume(with: Result {
                            if let error { throw error }
                            guard let source = source as? NSURL else { throw IncomingChatFiles.ImportError.missingFile }
                            try Self.copy(source as URL, to: directory, suggestedName: name)
                        })
                    }
                }
                return
            } catch {
                failures.append(IncomingChatFiles.errorDetail(error))
            }
        }
        for type in fileTypes {
            try Task.checkCancellation()
            do {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    _ = provider.loadFileRepresentation(for: type, openInPlace: true) { source, _, error in
                        continuation.resume(with: Result {
                            if let error { throw error }
                            guard let source else { throw IncomingChatFiles.ImportError.missingFile }
                            try Self.copy(source, to: directory, suggestedName: name, type: type)
                        })
                    }
                }
                return
            } catch {
                failures.append(IncomingChatFiles.errorDetail(error))
            }
            try Task.checkCancellation()
            do {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    _ = provider.loadDataRepresentation(for: type) { data, error in
                        continuation.resume(with: Result {
                            if let error { throw error }
                            guard let data else { throw IncomingChatFiles.ImportError.missingFile }
                            guard !data.isEmpty else { throw IncomingChatFiles.ImportError.emptyFile }
                            let destination = Self.destination(in: directory, suggestedName: name, fallback: "attachment", type: type)
                            try data.write(to: destination, options: .atomic)
                        })
                    }
                }
                return
            } catch {
                failures.append(IncomingChatFiles.errorDetail(error))
            }
        }
        throw FileReadFailure(details: ([name].compactMap { $0 } + failures).joined(separator: "\n\n"))
    }

    private static func copy(_ source: URL, to directory: URL, suggestedName: String?, type: UTType? = nil) throws {
        try IncomingChatFiles.readFile(at: source) { file in
            let destination = Self.destination(in: directory, suggestedName: suggestedName, fallback: file.lastPathComponent, type: type)
            try FileManager.default.copyItem(at: file, to: destination)
        }
    }

    private static func destination(in directory: URL, suggestedName: String?, fallback: String, type: UTType?) -> URL {
        let suggestedFilename = suggestedName.map { URL(fileURLWithPath: $0).lastPathComponent }
        var filename = suggestedFilename.flatMap { name in
            name.isEmpty || name == "." || name == ".." || name == "/" ? nil : name
        } ?? fallback
        if (filename as NSString).pathExtension.isEmpty {
            let fallbackExtension = (fallback as NSString).pathExtension
            let fileExtension = fallbackExtension.isEmpty ? type?.preferredFilenameExtension : fallbackExtension
            if let fileExtension { filename += ".\(fileExtension)" }
        }
        return directory.appendingPathComponent(filename, isDirectory: false)
    }

    private struct FileReadFailure: LocalizedError {
        let details: String
        var errorDescription: String? { details }
    }
}
