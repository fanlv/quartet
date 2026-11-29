import SwiftUI

@main
struct QuartetApp: App {
    @Environment(\.locale) private var systemLocale
    @StateObject private var model = AppModel()
    @UIApplicationDelegateAdaptor(TaskPushDelegate.self) private var taskPushDelegate

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .environment(\.locale, model.appLanguage.resolvedLocale(systemLocale: systemLocale))
                .onReceive(taskPushDelegate.$registration.compactMap { $0 }) { model.taskPush.receivedRegistration($0) }
                .onReceive(taskPushDelegate.$opened.compactMap { $0 }) { model.openTaskPush($0) }
                .onReceive(taskPushDelegate.$received.compactMap { $0 }) { model.receiveTaskPush($0) }
                // Keep the fallback outside RootView so sheets, popovers and every future page
                // inherit the bundled typeface even when they do not set a more specific role.
                .font(.quartet(.regular))
        }
    }
}
