import SwiftUI
import UniformTypeIdentifiers
import UIKit
import QuickLook

enum ChatAttachmentProcessor {
    @MainActor
    static func readDocumentUpload(_ url: URL, isLocalCopy: Bool = false) async throws -> PendingUpload {
        let data = try await Task.detached(priority: .userInitiated) {
            try IncomingChatFiles.readFile(at: url) { source in
                if isLocalCopy { return try Data(contentsOf: source, options: .mappedIfSafe) }
                // Snapshot a file opened in place before the source app can change it.
                let fileManager = FileManager.default
                let copy = fileManager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
                try fileManager.copyItem(at: source, to: copy)
                defer { try? fileManager.removeItem(at: copy) }
                return try Data(contentsOf: copy, options: .mappedIfSafe)
            }
        }.value
        return try prepareFileUpload(data: data, suggestedFilename: url.lastPathComponent)
    }

    @MainActor
    static func prepareFileUpload(
        data: Data,
        suggestedFilename: String,
        contentType: UTType? = nil
    ) throws -> PendingUpload {
        let type = contentType ?? inferredType(from: suggestedFilename)
        if type?.conforms(to: .image) == true, UIImage(data: data) != nil {
            return try prepareImageUpload(data: data, suggestedFilename: suggestedFilename, contentType: type)
        }
        guard !data.isEmpty else {
            throw APIError(summary: "文件为空", detail: "未读取到有效文件数据。")
        }
        let filename = URL(fileURLWithPath: suggestedFilename).lastPathComponent
        return PendingUpload(
            data: data,
            filename: filename.isEmpty ? "ios-\(UUID().uuidString)" : filename,
            mimeType: type?.preferredMIMEType ?? "application/octet-stream",
            isImage: false
        )
    }

    @MainActor
    static func prepareImageUpload(
        data: Data,
        suggestedFilename: String? = nil,
        contentType: UTType? = nil
    ) throws -> PendingUpload {
        guard !data.isEmpty else {
            throw APIError(summary: "图片为空", detail: "未读取到有效图片数据。")
        }

        let baseName = sanitizedBaseName(from: suggestedFilename)
        let type = contentType ?? inferredType(from: suggestedFilename) ?? .jpeg
        if UIImage(data: data) != nil {
            return PendingUpload(
                data: data,
                filename: "\(baseName).\(type.preferredFilenameExtension ?? "jpg")",
                mimeType: type.preferredMIMEType ?? "image/jpeg",
                isImage: true
            )
        }

        guard let image = UIImage(data: data) else {
            throw APIError(
                summary: "图片数据无效",
                detail: "无法解析所选文件，当前仅支持可解码的图片文件。"
            )
        }
        return try prepareImageUpload(image: image, suggestedFilename: suggestedFilename)
    }

    @MainActor
    static func prepareImageUpload(image: UIImage, suggestedFilename: String? = nil) throws -> PendingUpload {
        let normalized = normalizedImage(image)
        let baseName = sanitizedBaseName(from: suggestedFilename)
        let candidate = resizedImage(normalized, maxDimension: 2304)
        guard let data = candidate.jpegData(compressionQuality: 0.9) else {
            throw APIError(summary: "图片编码失败", detail: "无法将所选图片编码为 JPEG。".localizedForApp)
        }
        return PendingUpload(
            data: data,
            filename: "\(baseName).jpg",
            mimeType: "image/jpeg",
            isImage: true
        )
    }

    private static func inferredType(from filename: String?) -> UTType? {
        guard let filename else { return nil }
        let fileExtension = (filename as NSString).pathExtension
        return fileExtension.isEmpty ? nil : UTType(filenameExtension: fileExtension)
    }

    private static func sanitizedBaseName(from filename: String?) -> String {
        let raw = filename?
            .split(separator: ".")
            .dropLast()
            .joined(separator: ".")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let raw, !raw.isEmpty {
            return raw.replacingOccurrences(of: "/", with: "-")
        }
        return "ios-\(UUID().uuidString)"
    }

    @MainActor
    private static func normalizedImage(_ image: UIImage) -> UIImage {
        guard image.imageOrientation != .up else { return image }
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        return UIGraphicsImageRenderer(size: image.size, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: image.size))
        }
    }

    @MainActor
    private static func resizedImage(_ image: UIImage, maxDimension: CGFloat) -> UIImage {
        let size = image.size
        let longestEdge = max(size.width, size.height)
        guard longestEdge > maxDimension else { return image }
        let scale = maxDimension / longestEdge
        let targetSize = CGSize(width: max(1, floor(size.width * scale)), height: max(1, floor(size.height * scale)))
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        return UIGraphicsImageRenderer(size: targetSize, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
    }
}

struct ChatAttachmentPreview: View {
    let upload: PendingUpload

    private var image: UIImage? {
        UIImage(data: upload.data)
    }

    private var sizeDescription: String {
        ByteCountFormatter.string(fromByteCount: Int64(upload.data.count), countStyle: .file)
    }

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Group {
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                } else {
                    Image(systemName: upload.isImage ? "photo" : "doc.fill")
                        .font(.chat(.large))
                        .foregroundStyle(QuartetTheme.secondaryText)
                }
            }
            .frame(width: 48, height: 48)
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(QuartetTheme.divider, lineWidth: 1))

            VStack(alignment: .leading, spacing: 4) {
                Text(upload.filename)
                    .font(.chat(.control, weight: .semibold))
                    .lineLimit(1)
                Text("\(upload.mimeType) · \(sizeDescription)")
                    .font(.chat(.detail))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }

            Spacer(minLength: 0)
        }
        .padding(12)
        .background(QuartetTheme.surface, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(QuartetTheme.divider, lineWidth: 1))
    }
}

@MainActor
struct ChatDraftAttachments {
    @Binding var local: [PendingUpload]
    let model: AppModel

    var all: [PendingUpload] { local + model.importedChatAttachments }

    @discardableResult
    func replace(id: UUID, with replacement: PendingUpload? = nil) -> Bool {
        if let index = local.firstIndex(where: { $0.id == id }) {
            if let replacement {
                local[index] = replacement
            } else {
                local.remove(at: index)
            }
            return true
        }
        return model.replaceImportedChatAttachment(id: id, with: replacement)
    }
}

private struct ChatComposerVisibility: ViewModifier {
    @EnvironmentObject private var model: AppModel
    @State private var id = UUID()

    func body(content: Content) -> some View {
        content
            .onAppear { _ = model.visibleChatComposers.insert(id) }
            .onDisappear { _ = model.visibleChatComposers.remove(id) }
    }
}

extension View {
    func tracksChatComposerVisibility() -> some View {
        modifier(ChatComposerVisibility())
    }
}

struct ChatPendingAttachmentStrip: View {
    let uploads: [PendingUpload]
    var onEdit: ((PendingUpload) -> Void)? = nil
    let onRemove: (PendingUpload.ID) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(uploads) { upload in
                    ZStack(alignment: .topTrailing) {
                        Group {
                            if upload.isImage, let onEdit {
                                Button { onEdit(upload) } label: {
                                    editableImagePreview(upload)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("编辑图片".localizedForApp)
                                .accessibilityHint(upload.filename)
                            } else {
                                ChatAttachmentPreview(upload: upload)
                                    .frame(width: 260)
                            }
                        }

                        Button {
                            onRemove(upload.id)
                        } label: {
                            Image(systemName: "xmark")
                                .font(.chat(.compact, weight: .bold))
                                .foregroundStyle(QuartetTheme.primaryText)
                                .frame(width: 28, height: 28)
                                .background(.thinMaterial, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("移除附件")
                        .accessibilityHint(upload.filename)
                        .padding(8)
                    }
                }
            }
        }
    }

    private func editableImagePreview(_ upload: PendingUpload) -> some View {
        ZStack(alignment: .bottom) {
            if let image = UIImage(data: upload.data) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                QuartetTheme.elevated
                Image(systemName: "photo")
                    .font(.chat(.large))
                    .foregroundStyle(QuartetTheme.secondaryText)
            }

            Text("编辑".localizedForApp)
                .font(.chat(.detail, weight: .semibold))
                .foregroundStyle(Color.white)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
                .background(Color.black.opacity(0.66))
        }
        .frame(width: 104, height: 104)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(QuartetTheme.divider, lineWidth: 1)
        )
    }
}

struct CameraImagePicker: UIViewControllerRepresentable {
    let onImagePicked: @MainActor (UIImage) -> Void
    let onCancel: @MainActor () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onImagePicked: onImagePicked, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.cameraCaptureMode = .photo
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private let onImagePicked: @MainActor (UIImage) -> Void
        private let onCancel: @MainActor () -> Void

        init(
            onImagePicked: @escaping @MainActor (UIImage) -> Void,
            onCancel: @escaping @MainActor () -> Void
        ) {
            self.onImagePicked = onImagePicked
            self.onCancel = onCancel
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            Task { @MainActor in
                onCancel()
            }
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            guard let image = info[.originalImage] as? UIImage else {
                Task { @MainActor in
                    onCancel()
                }
                return
            }
            Task { @MainActor in
                onImagePicked(image)
            }
        }
    }
}

struct DocumentAttachmentPicker: UIViewControllerRepresentable {
    let onDocumentsPicked: @MainActor ([URL]) -> Void
    let onCancel: @MainActor () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onDocumentsPicked: onDocumentsPicked, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(
            forOpeningContentTypes: [.item],
            asCopy: true
        )
        picker.delegate = context.coordinator
        picker.allowsMultipleSelection = true
        return picker
    }

    func updateUIViewController(_ uiViewController: UIDocumentPickerViewController, context: Context) {}

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        private let onDocumentsPicked: @MainActor ([URL]) -> Void
        private let onCancel: @MainActor () -> Void

        init(
            onDocumentsPicked: @escaping @MainActor ([URL]) -> Void,
            onCancel: @escaping @MainActor () -> Void
        ) {
            self.onDocumentsPicked = onDocumentsPicked
            self.onCancel = onCancel
        }

        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
            Task { @MainActor in
                onCancel()
            }
        }

        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            guard !urls.isEmpty else {
                Task { @MainActor in
                    onCancel()
                }
                return
            }
            Task { @MainActor in
                onDocumentsPicked(urls)
            }
        }
    }
}

struct LocalFilePreview: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: QLPreviewController, context: Context) {
        context.coordinator.url = url
        uiViewController.reloadData()
    }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL

        init(url: URL) { self.url = url }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }

        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            url as NSURL
        }
    }
}
