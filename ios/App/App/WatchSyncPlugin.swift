import Foundation
import Capacitor
import WatchConnectivity

/**
 * Hands the signed-in Jellyfin session to the companion Apple Watch app over
 * WatchConnectivity so the watch does not need its own server/Quick Connect setup.
 *
 * JS usage:
 *   WatchSync.setSession({ server, token, userId, userName, provider })
 *   WatchSync.clearSession()
 *   WatchSync.status()
 */
@objc(WatchSyncPlugin)
public class WatchSyncPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "WatchSyncPlugin"
    public let jsName = "WatchSync"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearSession", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
    ]

    private var wc: WCSession? { WCSession.isSupported() ? WCSession.default : nil }
    private var lastPayload: [String: Any] = [:]

    override public func load() {
        if WCSession.isSupported() {
            WCSession.default.delegate = self
            WCSession.default.activate()
        }
    }

    @objc func setSession(_ call: CAPPluginCall) {
        guard let wc else {
            call.reject("WatchConnectivity not supported on this device")
            return
        }
        let server = call.getString("server") ?? ""
        let token = call.getString("token") ?? ""
        guard !server.isEmpty, !token.isEmpty else {
            call.reject("server and token are required")
            return
        }
        let payload: [String: Any] = [
            "server": server,
            "token": token,
            "userId": call.getString("userId") ?? "",
            "userName": call.getString("userName") ?? "",
            "provider": call.getString("provider") ?? "jellyfin",
            "updatedAt": Date().timeIntervalSince1970,
        ]
        lastPayload = payload
        do {
            try wc.updateApplicationContext(payload)
            CAPLog.print("[WatchSync] session shared with watch: \(server) user \(payload["userName"] ?? "")")
            call.resolve(["ok": true, "activationState": wc.activationState.rawValue])
        } catch {
            CAPLog.print("[WatchSync] updateApplicationContext failed: \(error.localizedDescription)")
            call.reject("updateApplicationContext failed: \(error.localizedDescription)")
        }
    }

    @objc func clearSession(_ call: CAPPluginCall) {
        guard let wc else {
            call.resolve(["ok": false])
            return
        }
        lastPayload = [:]
        do {
            try wc.updateApplicationContext(["server": "", "token": "", "userId": "", "userName": ""])
            call.resolve(["ok": true])
        } catch {
            call.reject("updateApplicationContext failed: \(error.localizedDescription)")
        }
    }

    @objc func status(_ call: CAPPluginCall) {
        let wc = self.wc
        call.resolve([
            "supported": wc != nil,
            "paired": wc?.isPaired ?? false,
            "watchAppInstalled": wc?.isWatchAppInstalled ?? false,
            "reachable": wc?.isReachable ?? false,
            "activationState": wc?.activationState.rawValue ?? -1,
        ])
    }
}

extension WatchSyncPlugin: WCSessionDelegate {
    public func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        CAPLog.print("[WatchSync] activation state \(activationState.rawValue) error \(String(describing: error))")
    }

    public func sessionDidBecomeInactive(_ session: WCSession) {}

    public func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    /// The watch app asks for the session on launch (e.g. after a reinstall).
    public func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        if let request = message["request"] as? String, request == "session", !lastPayload.isEmpty {
            replyHandler(lastPayload)
        } else {
            replyHandler(["server": ""])
        }
    }
}
