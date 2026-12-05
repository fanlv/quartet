import AVFoundation
import Speech
import SwiftUI
import UIKit

struct ChatVoiceInputButton: View {
    @Environment(\.locale) private var locale
    @State private var presentsRecorder = false

    @Binding var draft: String
    let dismissKeyboard: () -> Void

    var body: some View {
        Button {
            dismissKeyboard()
            quartetDismissKeyboard()
            presentsRecorder = true
        } label: {
            ChatComposerActionIcon(icon: "mic")
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("开始录音")
        .accessibilityIdentifier("chat-voice-input")
        .sheet(isPresented: $presentsRecorder) {
            let language = locale.language.languageCode?.identifier == "zh" ? "zh-CN" : "en-US"
            ChatVoiceRecordingSheet(locale: Locale(identifier: language)) { transcript in
                let separator = draft.last.map { $0.isWhitespace ? "" : "\n" } ?? ""
                draft += separator + transcript
            }
            .presentationDetents([.medium, .large])
            .quartetSheetStyle()
        }
    }
}

private struct ChatVoiceRecordingSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var recording = ChatVoiceRecording()
    @State private var recordingAttempt = 0
    @State private var transcriptionRequest: UUID?
    @State private var errorDetails: PresentedError?

    let locale: Locale
    let onTranscript: (String) -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 12) {
                    recordingControls
                }
                .frame(maxWidth: .infinity)
                .padding(20)
            }
            .scrollBounceBehavior(.basedOnSize)
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle("语音输入")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") {
                        recording.discard()
                        dismiss()
                    }
                    .accessibilityIdentifier("voice-recording-cancel")
                }
                .sharedBackgroundVisibility(.hidden)
            }
            .sheet(item: $errorDetails) { ErrorDetailView(error: $0) }
        }
        .task(id: recordingAttempt) {
#if DEBUG
            if let transcript = model.voiceInputUITestTranscript {
                recording.startPreview(transcript: transcript)
                return
            }
#endif
            await recording.start(locale: locale)
            if scenePhase == .background { recording.stop() }
        }
        .task(id: transcriptionRequest) {
            guard transcriptionRequest != nil, let text = await recording.transcribe(), !Task.isCancelled else { return }
            onTranscript(text)
            dismiss()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { recording.stop() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { notification in
            if notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                recording.stop()
            }
        }
        .onDisappear { recording.discard() }
    }

    @ViewBuilder
    private var recordingControls: some View {
        switch recording.state {
        case .preparing:
            ProgressView("正在准备录音…")
        case .recording(let start):
            Label("正在录音", systemImage: "mic.fill")
                .font(.quartet(.regular, weight: .semibold))
                .foregroundStyle(QuartetTheme.failed)
            Text(start, style: .timer)
                .font(.quartet(.large, design: .monospaced))
                .foregroundStyle(QuartetTheme.primaryText)
                .accessibilityIdentifier("voice-recording-timer")
            actionButton("结束并转写", icon: "stop.fill", identifier: "voice-recording-stop") {
                recording.stop()
                transcriptionRequest = UUID()
            }
        case .recorded:
            Text("录音已结束")
                .font(.quartet(.regular))
            actionButton("转写录音", icon: "text.alignleft", identifier: "voice-transcription-start") {
                transcriptionRequest = UUID()
            }
        case .downloading:
            ProgressView("正在下载语音模型…")
        case .transcribing:
            ProgressView("正在转写录音…")
        case .failed(let error, let recovery):
            Label(error.title.localizedForApp, systemImage: "exclamationmark.circle")
                .font(.quartet(.regular, weight: .semibold))
                .foregroundStyle(QuartetTheme.failed)
            Button("详情") { errorDetails = error }
                .frame(minHeight: 44)
                .accessibilityIdentifier("voice-recording-error")
            switch recovery {
            case .openSettings:
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    actionButton("打开系统设置", icon: "gear", identifier: "voice-recording-settings") { openURL(url) }
                }
            case .recordAgain:
                actionButton("重新录音", icon: "mic", identifier: "voice-recording-retry") {
                    recordingAttempt += 1
                }
            case .transcribeAgain:
                actionButton("重试转写", icon: "arrow.clockwise", identifier: "voice-transcription-retry") {
                    transcriptionRequest = UUID()
                }
            case .none:
                EmptyView()
            }
        }
    }

    private func actionButton(
        _ title: LocalizedStringKey,
        icon: String,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
                .font(.quartet(.control, weight: .semibold))
                .frame(minHeight: 44)
        }
        .buttonStyle(.borderedProminent)
        .accessibilityIdentifier(identifier)
    }
}

@MainActor
private final class ChatVoiceRecording: NSObject, ObservableObject, AVAudioRecorderDelegate {
    enum Recovery {
        case openSettings, recordAgain, transcribeAgain, none
    }

    enum State {
        case preparing
        case recording(Date)
        case recorded
        case downloading
        case transcribing
        case failed(PresentedError, Recovery)
    }

    @Published private(set) var state: State = .preparing
    private var recorder: AVAudioRecorder?
    private var recordingURL: URL?
    private var transcriber: OnDeviceVoiceTranscriber?
    private var previousAudioSession: (category: AVAudioSession.Category, mode: AVAudioSession.Mode, options: AVAudioSession.CategoryOptions)?
    private var recordingGeneration = 0
#if DEBUG
    private var previewTranscript: String?
    private var previewFailedOnce = false

    func startPreview(transcript: String) {
        discard()
        previewTranscript = transcript
        previewFailedOnce = false
        state = .recording(Date())
    }
#endif

    func start(locale: Locale) async {
        discard()
        state = .preparing
        let generation = recordingGeneration
        guard let transcriber = await OnDeviceVoiceTranscriber.available(for: locale) else {
            guard !Task.isCancelled, generation == recordingGeneration else { return }
            state = .failed(PresentedError(
                title: "设备不支持此语言的端侧转写",
                detail: AppLanguage.localizedFormat("Apple 端侧转写在这台设备上不支持 %@。", locale.identifier)
            ), .none)
            return
        }
        guard !Task.isCancelled, generation == recordingGeneration else { return }
        let granted = await AVAudioApplication.requestRecordPermission()
        guard !Task.isCancelled, generation == recordingGeneration else { return }
        guard granted else {
            state = .failed(PresentedError(
                title: "没有麦克风权限",
                detail: "请在系统设置中允许 Sophia 使用麦克风，然后重新开始录音。".localizedForApp
            ), .openSettings)
            return
        }

        do {
            let session = AVAudioSession.sharedInstance()
            previousAudioSession = (session.category, session.mode, session.categoryOptions)
            try session.setCategory(.record, mode: .default, options: [.allowBluetoothHFP])
            try session.setActive(true)

            let url = FileManager.default.temporaryDirectory.appendingPathComponent("quartet-voice-\(UUID().uuidString).caf")
            recordingURL = url
            let recorder = try AVAudioRecorder(url: url, settings: [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16
            ])
            self.recorder = recorder
            self.transcriber = transcriber
            recorder.delegate = self
            guard recorder.record() else {
                throw APIError(
                    summary: "无法开始录音",
                    detail: "AVAudioRecorder.record() 返回 false。".localizedForApp
                )
            }
            state = .recording(Date())
        } catch {
            discard()
            fail(error, title: "无法开始录音", recovery: .recordAgain)
        }
    }

    func stop() {
        guard case .recording = state else { return }
        recorder?.delegate = nil
        recorder?.stop()
        self.recorder = nil
        releaseAudioSession()
        state = .recorded
    }

    func discard() {
        recordingGeneration &+= 1
        stop()
        recorder = nil
        if let recordingURL { try? FileManager.default.removeItem(at: recordingURL) }
        recordingURL = nil
        transcriber = nil
#if DEBUG
        previewTranscript = nil
#endif
        releaseAudioSession()
    }

    func transcribe() async -> String? {
        switch state {
        case .recorded, .failed(_, .transcribeAgain): break
        default: return nil
        }
#if DEBUG
        if let previewTranscript {
            if !previewFailedOnce {
                previewFailedOnce = true
                fail(APIError(summary: "语音转写失败", detail: "Synthetic transcription failure."), title: "语音转写失败", recovery: .transcribeAgain)
                return nil
            }
            discard()
            return previewTranscript
        }
#endif
        guard let recordingURL, let transcriber else { return nil }
        state = .transcribing
        do {
            let text = try await transcriber.transcribe(file: recordingURL) { [weak self] needsDownload in
                guard let self, !Task.isCancelled, self.recordingURL == recordingURL else { return }
                self.state = needsDownload ? .downloading : .transcribing
            }
            guard !Task.isCancelled, self.recordingURL == recordingURL else { return nil }
            discard()
            return text
        } catch {
            guard !Task.isCancelled, self.recordingURL == recordingURL else { return nil }
            fail(error, title: "语音转写失败", recovery: .transcribeAgain)
            return nil
        }
    }

    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        let url = recorder.url
        Task { @MainActor [weak self] in
            guard let self, self.recorder?.url == url else { return }
            if flag {
                self.stop()
            } else {
                self.recordingFailed(nil)
            }
        }
    }

    nonisolated func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        let url = recorder.url
        Task { @MainActor [weak self] in
            guard let self, self.recorder?.url == url else { return }
            self.recordingFailed(error)
        }
    }

    private func recordingFailed(_ error: Error?) {
        discard()
        fail(error ?? APIError(
            summary: "录音失败",
            detail: "录音设备未能保存本次录音。".localizedForApp
        ), title: "录音失败", recovery: .recordAgain)
    }

    private func fail(_ error: Error, title: String, recovery: Recovery) {
        if let apiError = error as? APIError {
            state = .failed(PresentedError(title: apiError.summary, detail: apiError.detail), recovery)
        } else {
            state = .failed(PresentedError(title: title, detail: String(describing: error)), recovery)
        }
    }

    private func releaseAudioSession() {
        guard let previousAudioSession else { return }
        self.previousAudioSession = nil
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        try? session.setCategory(previousAudioSession.category, mode: previousAudioSession.mode, options: previousAudioSession.options)
    }
}

private enum OnDeviceVoiceTranscriber: Sendable {
    case speech(Locale)
    case dictation(Locale)

    static func available(for locale: Locale) async -> Self? {
        if SpeechTranscriber.isAvailable,
           let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
            let module = SpeechTranscriber(locale: supported, preset: .transcription)
            if await AssetInventory.status(forModules: [module]) != .unsupported { return .speech(supported) }
        }
        if let supported = await DictationTranscriber.supportedLocale(equivalentTo: locale) {
            let module = DictationTranscriber(locale: supported, preset: .longDictation)
            if await AssetInventory.status(forModules: [module]) != .unsupported { return .dictation(supported) }
        }
        return nil
    }

    func transcribe(file: URL, onDownload: @MainActor @Sendable (Bool) -> Void) async throws -> String {
        switch self {
        case .speech(let locale):
            let module = SpeechTranscriber(locale: locale, preset: .transcription)
            return try await Self.transcribe(file, module: module, results: module.results, text: { $0.text }, onDownload: onDownload)
        case .dictation(let locale):
            let module = DictationTranscriber(locale: locale, preset: .longDictation)
            return try await Self.transcribe(file, module: module, results: module.results, text: { $0.text }, onDownload: onDownload)
        }
    }

    private static func transcribe<Results: AsyncSequence & Sendable>(
        _ file: URL,
        module: any SpeechModule,
        results: Results,
        text: @Sendable (Results.Element) -> AttributedString,
        onDownload: @MainActor @Sendable (Bool) -> Void
    ) async throws -> String where Results.Element: SpeechModuleResult {
        let audio = try AVAudioFile(forReading: file)
        guard audio.length > 0 else { throw emptyRecording }

        if await AssetInventory.status(forModules: [module]) != .installed {
            await onDownload(true)
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
                try await request.downloadAndInstall()
            }
        }
        try Task.checkCancellation()
        await onDownload(false)

        let analyzer = SpeechAnalyzer(modules: [module])
        let transcript = try await withTaskCancellationHandler {
            do {
                try Task.checkCancellation()
                try await analyzer.start(inputAudioFile: audio, finishAfterFile: true)
                var output = ""
                for try await result in results where result.isFinal {
                    try Task.checkCancellation()
                    output.append(contentsOf: text(result).characters)
                }
                return output.trimmingCharacters(in: .whitespacesAndNewlines)
            } catch {
                await analyzer.cancelAndFinishNow()
                throw error
            }
        } onCancel: {
            Task { await analyzer.cancelAndFinishNow() }
        }

        guard !transcript.isEmpty else { throw emptyRecording }
        return transcript
    }

    private static var emptyRecording: APIError {
        APIError(summary: "没有识别到语音", detail: "这段录音没有转写出文字，可以重试转写或取消后重新录音。".localizedForApp)
    }
}
