import Foundation
import WatchConnectivity

/// Receives the Jellyfin session (server + token) pushed by the Replay 12 iPhone
/// app over WatchConnectivity, so the watch does not need its own server setup.
@MainActor
final class WatchSession: NSObject, ObservableObject {
    static let shared = WatchSession()

    @Published var phoneReachable = false

    private override init() { super.init() }

    func activate() {
        guard WCSession.isSupported() else { return }
        let s = WCSession.default
        s.delegate = self
        s.activate()
    }

    /// Asks the phone for the session when the watch has none yet.
    func requestSessionFromPhone() {
        guard WCSession.isSupported() else { return }
        let s = WCSession.default
        guard s.activationState == .activated, s.isReachable else { return }
        s.sendMessage(["request": "session"], replyHandler: { reply in
            Task { @MainActor in WatchSession.shared.apply(reply) }
        }, errorHandler: { _ in })
    }

    func apply(_ context: [String: Any]) {
        let server = (context["server"] as? String) ?? ""
        let token = (context["token"] as? String) ?? ""
        guard !server.isEmpty, !token.isEmpty else { return }
        let userId = (context["userId"] as? String) ?? ""
        let userName = (context["userName"] as? String) ?? ""
        Jellyfin.shared.applyPhoneSession(server: server, token: token, userId: userId, userName: userName)
    }
}

extension WatchSession: WCSessionDelegate {
    nonisolated public func session(
        _ session: WCSession,
        activationDidCompleteWith activationState: WCSessionActivationState,
        error: Error?
    ) {
        let reachable = session.isReachable
        Task { @MainActor in
            WatchSession.shared.phoneReachable = reachable
            if !Jellyfin.shared.isSignedIn { WatchSession.shared.requestSessionFromPhone() }
        }
    }

    nonisolated public func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        let ctx = applicationContext
        Task { @MainActor in WatchSession.shared.apply(ctx) }
    }

    nonisolated public func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        let msg = message
        Task { @MainActor in WatchSession.shared.apply(msg) }
    }

    nonisolated public func sessionReachabilityDidChange(_ session: WCSession) {
        let reachable = session.isReachable
        Task { @MainActor in
            WatchSession.shared.phoneReachable = reachable
            if reachable && !Jellyfin.shared.isSignedIn { WatchSession.shared.requestSessionFromPhone() }
        }
    }
}
