import Foundation

struct JFTrack: Identifiable, Hashable {
    let id: String
    let name: String
    let artist: String
    let album: String
    let durationMs: Int
    let albumId: String?
}

struct JFPlaylist: Identifiable, Hashable {
    let id: String
    let name: String
    let count: Int
}

/// Minimal Jellyfin client for the watch: Quick Connect sign-in, playlist/recent
/// lists, search and direct-play audio URLs.
@MainActor
final class Jellyfin: ObservableObject {
    static let shared = Jellyfin()

    @Published var server: String
    @Published var token: String
    @Published var userId: String
    @Published var userName: String

    let deviceId: String

    private init() {
        let d = UserDefaults.standard
        server = d.string(forKey: "jf.server") ?? "http://192.168.6.116:8096"
        token = d.string(forKey: "jf.token") ?? ""
        userId = d.string(forKey: "jf.userId") ?? ""
        userName = d.string(forKey: "jf.userName") ?? ""
        if let id = d.string(forKey: "jf.deviceId") {
            deviceId = id
        } else {
            let id = UUID().uuidString
            d.set(id, forKey: "jf.deviceId")
            deviceId = id
        }
    }

    var isSignedIn: Bool { !token.isEmpty && !userId.isEmpty }

    func save() {
        let d = UserDefaults.standard
        d.set(server, forKey: "jf.server")
        d.set(token, forKey: "jf.token")
        d.set(userId, forKey: "jf.userId")
        d.set(userName, forKey: "jf.userName")
    }

    /// Session handed over by the iPhone app over WatchConnectivity.
    func applyPhoneSession(server: String, token: String, userId: String, userName: String) {
        if self.server == server && self.token == token && self.userId == userId { return }
        self.server = server
        self.token = token
        self.userId = userId
        self.userName = userName
        save()
    }

    func signOut() {
        token = ""
        userId = ""
        userName = ""
        save()
    }

    private func base() throws -> URL {
        guard let u = URL(string: server.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            throw NSError(domain: "Replay12", code: 1, userInfo: [NSLocalizedDescriptionKey: "Bad server URL"])
        }
        return u
    }

    private func authHeader(useToken: Bool = true) -> String {
        var h = "MediaBrowser Client=\"Replay12Watch\", Device=\"Apple Watch\", DeviceId=\"\(deviceId)\", Version=\"1.0\""
        if useToken && !token.isEmpty { h += ", Token=\"\(token)\"" }
        return h
    }

    private func request(_ path: String, method: String = "GET", useToken: Bool = true) throws -> URLRequest {
        let b = try base()
        guard let url = URL(string: path, relativeTo: b) else {
            throw NSError(domain: "Replay12", code: 2, userInfo: [NSLocalizedDescriptionKey: "Bad URL"])
        }
        var r = URLRequest(url: url)
        r.httpMethod = method
        r.setValue(authHeader(useToken: useToken), forHTTPHeaderField: "Authorization")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        return r
    }

    private func json(_ req: URLRequest) async throws -> Any {
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let code = (resp as? HTTPURLResponse)?.statusCode ?? -1
            throw NSError(domain: "Replay12", code: code, userInfo: [NSLocalizedDescriptionKey: "Server returned \(code)"])
        }
        return try JSONSerialization.jsonObject(with: data)
    }

    // MARK: - Quick Connect

    func quickConnectStart() async throws -> (secret: String, code: String) {
        var req = try request("/QuickConnect/Initiate", method: "POST", useToken: false)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let obj = try await json(req) as? [String: Any] ?? [:]
        let secret = obj["Secret"] as? String ?? ""
        let code = obj["Code"] as? String ?? ""
        if secret.isEmpty || code.isEmpty {
            throw NSError(domain: "Replay12", code: 3, userInfo: [NSLocalizedDescriptionKey: "Quick Connect disabled on the server"])
        }
        return (secret, code)
    }

    /// Returns true once the user has approved the code in Jellyfin.
    func quickConnectApproved(secret: String) async throws -> Bool {
        let req = try request("/QuickConnect/Connect?secret=\(secret)", useToken: false)
        let obj = try await json(req) as? [String: Any] ?? [:]
        return (obj["Authenticated"] as? Bool) ?? false
    }

    func quickConnectLogin(secret: String) async throws {
        var req = try request("/Users/AuthenticateWithQuickConnect", method: "POST", useToken: false)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["Secret": secret])
        let obj = try await json(req) as? [String: Any] ?? [:]
        guard let tok = obj["AccessToken"] as? String, let user = obj["User"] as? [String: Any], let uid = user["Id"] as? String else {
            throw NSError(domain: "Replay12", code: 4, userInfo: [NSLocalizedDescriptionKey: "Login failed"])
        }
        token = tok
        userId = uid
        userName = user["Name"] as? String ?? "User"
        save()
    }

    // MARK: - Library

    private func parseItems(_ obj: Any) -> [JFTrack] {
        let items = (obj as? [String: Any])?["Items"] as? [[String: Any]] ?? []
        return items.map { it in
            let artists = it["Artists"] as? [String] ?? []
            let ticks = it["RunTimeTicks"] as? Double ?? 0
            return JFTrack(
                id: it["Id"] as? String ?? "",
                name: it["Name"] as? String ?? "Unknown",
                artist: artists.joined(separator: ", "),
                album: it["Album"] as? String ?? "",
                durationMs: Int(ticks / 10000),
                albumId: it["AlbumId"] as? String
            )
        }
    }

    func playlists() async throws -> [JFPlaylist] {
        let req = try request("/Users/\(userId)/Items?IncludeItemTypes=Playlist&Recursive=true&Limit=50")
        let obj = try await json(req)
        let items = (obj as? [String: Any])?["Items"] as? [[String: Any]] ?? []
        return items.map {
            JFPlaylist(id: $0["Id"] as? String ?? "", name: $0["Name"] as? String ?? "Playlist", count: $0["ChildCount"] as? Int ?? 0)
        }
    }

    func playlistTracks(_ playlistId: String) async throws -> [JFTrack] {
        let req = try request("/Playlists/\(playlistId)/Items?userId=\(userId)&Fields=RunTimeTicks&Limit=300")
        return parseItems(try await json(req))
    }

    func recentTracks() async throws -> [JFTrack] {
        let req = try request("/Users/\(userId)/Items?Recursive=true&IncludeItemTypes=Audio&SortBy=DateCreated&SortOrder=Descending&Limit=60&Fields=RunTimeTicks")
        return parseItems(try await json(req))
    }

    func search(_ term: String) async throws -> [JFTrack] {
        let q = term.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? term
        let req = try request("/Users/\(userId)/Items?Recursive=true&IncludeItemTypes=Audio&SearchTerm=\(q)&Limit=40&Fields=RunTimeTicks")
        return parseItems(try await json(req))
    }

    // MARK: - Media URLs

    func streamURL(_ id: String) -> URL? {
        guard let b = try? base(), !token.isEmpty else { return nil }
        var c = URLComponents(url: b.appendingPathComponent("Audio/\(id)/stream"), resolvingAgainstBaseURL: false)
        c?.queryItems = [URLQueryItem(name: "static", value: "true"), URLQueryItem(name: "api_key", value: token)]
        return c?.url
    }

    func imageURL(_ albumId: String?) -> URL? {
        guard let albumId, let b = try? base(), !token.isEmpty else { return nil }
        var c = URLComponents(url: b.appendingPathComponent("Items/\(albumId)/Images/Primary"), resolvingAgainstBaseURL: false)
        c?.queryItems = [URLQueryItem(name: "fillHeight", value: "160"), URLQueryItem(name: "quality", value: "80"), URLQueryItem(name: "api_key", value: token)]
        return c?.url
    }
}
