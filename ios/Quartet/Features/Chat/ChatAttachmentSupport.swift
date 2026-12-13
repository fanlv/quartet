import AVFoundation
import PhotosUI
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

struct ChatComposerAttachmentButton: View {
    @EnvironmentObject private var model: AppModel

    let hasAttachments: Bool
    let dismissKeyboard: () -> Void
    @Binding var uploads: [PendingUpload]
    @Binding var importCount: Int
    let presentError: (Error) -> Void
    var identifier = "chat-attachment-menu"

    @State private var showsSources = false
    @State private var showsPhotoPicker = false
    @State private var showsCameraPicker = false
    @State private var showsDocumentPicker = false
    @State private var selectedPhotos: [PhotosPickerItem] = []

    var body: some View {
        Button {
            dismissKeyboard()
            showsSources = true
        } label: {
            ChatComposerActionIcon(
                icon: "plus",
                foreground: hasAttachments ? QuartetTheme.accent : QuartetTheme.secondaryText,
                weight: .bold
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel("更多附件来源")
        .accessibilityIdentifier(identifier)
        .popover(isPresented: $showsSources, attachmentAnchor: .rect(.bounds), arrowEdge: .bottom) {
            AttachmentSourcePopover(
                onPhotoLibrary: { select { showsPhotoPicker = true } },
                onCamera: { select(requestCameraAccess) },
                onFile: { select { showsDocumentPicker = true } }
            )
        }
        .photosPicker(isPresented: $showsPhotoPicker, selection: $selectedPhotos, maxSelectionCount: nil, matching: .images)
        .onChange(of: selectedPhotos) { _, items in
            guard !items.isEmpty else { return }
            selectedPhotos = []
            importAttachments(Array(items.enumerated()), label: { "第 \($0.offset + 1) 张图片" }) { item in
                guard let data = try await item.element.loadTransferable(type: Data.self) else {
                    throw APIError(summary: "图片为空", detail: "照片选择器没有返回图片数据。")
                }
                let contentType = item.element.supportedContentTypes.first
                return try ChatAttachmentProcessor.prepareImageUpload(
                    data: data,
                    suggestedFilename: "ios-\(UUID().uuidString).\(contentType?.preferredFilenameExtension ?? "jpg")",
                    contentType: contentType
                )
            }
        }
        .sheet(isPresented: $showsCameraPicker) {
            CameraImagePicker(
                onImagePicked: { image in
                    showsCameraPicker = false
                    do {
                        uploads.append(try ChatAttachmentProcessor.prepareImageUpload(
                            image: image, suggestedFilename: "camera-\(UUID().uuidString).jpg"
                        ))
                    } catch {
                        presentError(error)
                    }
                },
                onCancel: { showsCameraPicker = false }
            )
            .quartetSheetStyle()
        }
        .sheet(isPresented: $showsDocumentPicker) {
            DocumentAttachmentPicker(
                onDocumentsPicked: { urls in
                    showsDocumentPicker = false
                    importAttachments(urls, label: \.lastPathComponent) { url in
                        try await ChatAttachmentProcessor.readDocumentUpload(url, isLocalCopy: true)
                    }
                },
                onCancel: { showsDocumentPicker = false }
            )
            .quartetSheetStyle()
        }
        .onChange(of: model.currentConnectionGeneration) { _, _ in
            showsSources = false
            showsPhotoPicker = false
            showsCameraPicker = false
            showsDocumentPicker = false
            selectedPhotos = []
        }
    }

    private func select(_ action: @escaping () -> Void) {
        showsSources = false
        Task { @MainActor in
            await Task.yield()
            action()
        }
    }

    private func importAttachments<Item>(
        _ items: [Item],
        label: @escaping (Item) -> String,
        load: @escaping @MainActor (Item) async throws -> PendingUpload
    ) {
        let generation = model.currentConnectionGeneration
        importCount += 1
        Task {
            defer { importCount -= 1 }
            var imported: [PendingUpload] = []
            var failures: [String] = []
            for item in items {
                guard generation == model.currentConnectionGeneration else { return }
                do {
                    imported.append(try await load(item))
                } catch let error as APIError {
                    failures.append("\(label(item))：\(error.summary)\n\(error.detail)")
                } catch {
                    failures.append("\(label(item))：\(String(describing: error))")
                }
            }
            guard generation == model.currentConnectionGeneration else { return }
            uploads.append(contentsOf: imported)
            if !failures.isEmpty {
                presentError(APIError(summary: "部分附件读取失败", detail: failures.joined(separator: "\n\n")))
            }
        }
    }

    private func requestCameraAccess() {
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            presentError(APIError(summary: "相机不可用", detail: "当前设备没有可用相机。"))
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            showsCameraPicker = true
        case .notDetermined:
            let generation = model.currentConnectionGeneration
            Task {
                let granted = await AVCaptureDevice.requestAccess(for: .video)
                guard generation == model.currentConnectionGeneration else { return }
                if granted { showsCameraPicker = true }
                else { presentError(cameraPermissionError) }
            }
        case .denied, .restricted:
            presentError(cameraPermissionError)
        @unknown default:
            presentError(APIError(summary: "相机权限状态未知", detail: "系统返回了未知的相机权限状态。"))
        }
    }

    private var cameraPermissionError: APIError {
        APIError(summary: "没有相机权限", detail: "请在系统设置中允许 Sophia 访问相机后重试。")
    }
}

struct ChatComposerAttachmentProgress: View {
    var body: some View {
        HStack(spacing: 8) {
            ProgressView()
            Text("正在处理附件…")
        }
        .font(.chat(.detail))
        .foregroundStyle(QuartetTheme.secondaryText)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 15)
        .padding(.top, 10)
        .accessibilityElement(children: .combine)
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
    let dismissKeyboard: () -> Void
    let replaceAttachment: (PendingUpload.ID, PendingUpload?) -> Bool
    let presentError: (Error) -> Void
    var accessibilityPrefix = "chat"

    @State private var activeImageEdit: ImageAttachmentEditRequest?
    @State private var deferredImageEditError: APIError?

    var body: some View {
        VStack(spacing: 0) {
            if !uploads.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
                        ForEach(uploads) { upload in
                            ZStack(alignment: .topTrailing) {
                                attachmentPreview(upload)

                                Button {
                                    _ = replaceAttachment(upload.id, nil)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.chat(.compact, weight: .bold))
                                        .foregroundStyle(QuartetTheme.primaryText)
                                        .frame(width: 28, height: 28)
                                        .background(.thinMaterial, in: Circle())
                                        .frame(width: 44, height: 44)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("移除附件")
                                .accessibilityHint(upload.filename)
                                .accessibilityIdentifier("\(accessibilityPrefix)-remove-attachment-\(upload.id)")
                            }
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.top, 12)
            }
        }
        .fullScreenCover(item: $activeImageEdit, onDismiss: presentImageEditError) { request in
            ImageAttachmentEditor(
                request: request,
                onCancel: { activeImageEdit = nil },
                onComplete: { image, filename in
                    completeImageEditing(image, suggestedFilename: filename, attachmentID: request.id)
                }
            )
        }
    }

    @ViewBuilder
    private func attachmentPreview(_ upload: PendingUpload) -> some View {
        if upload.isImage {
            Button { editImageAttachment(upload) } label: {
                editableImagePreview(upload)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("编辑图片".localizedForApp)
            .accessibilityHint(upload.filename)
            .accessibilityIdentifier("\(accessibilityPrefix)-edit-attachment-\(upload.id)")
        } else {
            ChatAttachmentPreview(upload: upload)
                .frame(width: 260)
        }
    }

    private func editImageAttachment(_ upload: PendingUpload) {
        guard let image = UIImage(data: upload.data) else {
            presentError(APIError(
                summary: "图片数据无效".localizedForApp,
                detail: AppLanguage.localizedFormat("无法打开 %@ 进行编辑。", upload.filename)
            ))
            return
        }
        dismissKeyboard()
        activeImageEdit = ImageAttachmentEditRequest(id: upload.id, image: image, suggestedFilename: upload.filename)
    }

    private func completeImageEditing(_ image: UIImage, suggestedFilename: String, attachmentID: PendingUpload.ID) {
        defer { activeImageEdit = nil }
        do {
            let upload = try ChatAttachmentProcessor.prepareImageUpload(
                image: image,
                suggestedFilename: suggestedFilename
            )
            guard replaceAttachment(attachmentID, upload) else {
                throw APIError(
                    summary: "无法保存图片".localizedForApp,
                    detail: "原附件已不存在，请重新选择图片。".localizedForApp
                )
            }
        } catch let error as APIError {
            deferredImageEditError = error
        } catch {
            deferredImageEditError = APIError(
                summary: "图片编辑失败".localizedForApp,
                detail: String(describing: error)
            )
        }
    }

    private func presentImageEditError() {
        guard let deferredImageEditError else { return }
        self.deferredImageEditError = nil
        presentError(deferredImageEditError)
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
