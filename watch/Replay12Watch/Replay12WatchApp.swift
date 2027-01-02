import SwiftUI

@main
struct Replay12WatchApp: App {
    init() {
        // Pick up the Jellyfin session the iPhone app shares over WatchConnectivity.
        Task { @MainActor in WatchSession.shared.activate() }
    }

    var body: some Scene {
        WindowGroup {
            RootView()
        }
    }
}
