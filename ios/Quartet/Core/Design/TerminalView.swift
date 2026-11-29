import SwiftUI
import UIKit

enum TerminalTarget {
    case job(id: String)
    case workspace(id: String, workdir: String? = nil)

    func pageURL(baseURL: URL) throws -> URL {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        var query = [
            URLQueryItem(name: "view", value: "terminal"),
            URLQueryItem(name: "embedded", value: "1"),
            URLQueryItem(name: "fontSize", value: String(Double(QuartetTypeface.uiFont(.detail, design: .monospaced).pointSize))),
            URLQueryItem(name: "lang", value: AppLanguage.currentLocale.language.languageCode?.identifier ?? "en")
        ]
        if UIAccessibility.isVoiceOverRunning {
            query.append(URLQueryItem(name: "screenReader", value: "1"))
        }
        switch self {
        case let .job(id):
            query.append(URLQueryItem(name: "jobId", value: id))
        case let .workspace(id, workdir):
            query.append(URLQueryItem(name: "workspaceId", value: id))
            if let workdir { query.append(URLQueryItem(name: "workdir", value: workdir)) }
        }
        if components?.path.isEmpty == true { components?.path = "/" }
        components?.queryItems = query
        let encodedQuery = components?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        components?.percentEncodedQuery = encodedQuery
        guard let url = components?.url else {
            throw APIError(summary: "无法打开终端", detail: baseURL.absoluteString)
        }
        return url
    }
}

struct TerminalToolbarButton: View {
    @EnvironmentObject private var model: AppModel
    @State private var presentsTerminal = false

    let target: TerminalTarget
    let identifier: String

    var body: some View {
        if model.can("terminal.open") {
            Button {
                presentsTerminal = true
            } label: {
                Image(systemName: "terminal")
                    .font(.quartet(.regular, weight: .semibold))
                    .foregroundStyle(QuartetTheme.accent)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("打开终端".localizedForApp)
            .accessibilityIdentifier(identifier)
            .fullScreenCover(isPresented: $presentsTerminal) {
                TerminalView(target: target)
                    .quartetSheetStyle()
            }
        }
    }
}

private struct TerminalView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var url: URL?
    @State private var error: PresentedError?
    @State private var failed = false

    let target: TerminalTarget

    var body: some View {
        NavigationStack {
            Group {
                if let url, !failed {
                    QuartetWebView(url: url, terminalSession: true, onError: present)
                } else if failed {
                    ContentUnavailableView("无法打开终端".localizedForApp, systemImage: "terminal")
                } else {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(QuartetTheme.canvas)
            .quartetNavigationTitle("终端".localizedForApp)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭".localizedForApp) { dismiss() }
                        .accessibilityIdentifier("terminal-close")
                }
                .sharedBackgroundVisibility(.hidden)
            }
            .sheet(item: $error) { error in
                ErrorDetailView(error: error)
            }
        }
        .task {
            do {
                let client = try model.apiClient()
                _ = try await client.currentUser()
                guard !Task.isCancelled else { return }
                url = try target.pageURL(baseURL: client.baseURL)
            } catch {
                guard !Task.isCancelled else { return }
                present(error)
            }
        }
        .onChange(of: model.connectionRevision) { _, _ in dismiss() }
    }

    private func present(_ caught: Error) {
        failed = true
        if let failure = caught as? APIError {
            error = PresentedError(title: failure.summary.localizedForApp, detail: failure.detail)
        } else {
            error = PresentedError(title: "无法打开终端".localizedForApp, detail: String(reflecting: caught))
        }
    }
}
