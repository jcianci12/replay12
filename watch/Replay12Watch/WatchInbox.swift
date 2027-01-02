import Foundation

/// Tracks sent from the iPhone app ("Send to watch"): the phone uploads the audio
/// to the sync relay, the watch polls the inbox, downloads the file, stores it in
/// Documents/Audio (plus a small JSON sidecar) and acks it.
@MainActor
final class WatchInbox: ObservableObject {
    static let shared = WatchInbox()

    struct Item: Identifiable, Hashable {
        let id: String
        let title: String
        let artist: String
        let album: String
        let durationMs: Int
        let size: Int
    }

    @Published var inbox: [Item] = []
    @Published var local: [Item] = []
    @Published var busyId: String = ""
    @Published var errorText: String = ""

    private let base = "https://sync.tekonline.com.au/watch"
    private let token = "r12w-9f3c7a2e5b1d4c6f"

    private var audioDir: URL {
        let fm = FileManager.default
        let d = fm.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("Audio", isDirectory: true)
        if !fm.fileExists(atPath: d.path) { try? fm.createDirectory(at: d, withIntermediateDirectories: true) }
        return d
    }

    private func audioFile(_ id: String) -> URL { audioDir.appendingPathComponent("\(id).mp3") }
    private func metaFile(_ id: String) -> URL { audioDir.appendingPathComponent("\(id).json") }

    func localURL(_ id: String) -> URL? {
        let f = audioFile(id)
        return FileManager.default.fileExists(atPath: f.path) ? f : nil
    }

    func hasLocal(_ id: String) -> Bool { localURL(id) != nil }

    private func url(_ path: String) -> URL? {
        URL(string: "\(base)\(path)\(path.contains("?") ? "&" : "?")token=\(token)")
    }

    func refresh() async {
        guard let u = url("/list") else { return }
        do {
            let (data, _) = try await URLSession.shared.data(from: u)
            let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
            let raw = obj["items"] as? [[String: Any]] ?? []
            inbox = raw.compactMap { it in
                guard let id = it["id"] as? String, !id.isEmpty else { return nil }
                return Item(
                    id: id,
                    title: it["title"] as? String ?? "Track",
                    artist: it["artist"] as? String ?? "",
                    album: it["album"] as? String ?? "",
                    durationMs: it["durationMs"] as? Int ?? 0,
                    size: it["size"] as? Int ?? 0
                )
            }
            errorText = ""
        } catch {
            errorText = "Inbox: \(error.localizedDescription)"
        }
        loadLocal()
    }

    func loadLocal() {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: audioDir, includingPropertiesForKeys: nil) else {
            local = []
            return
        }
        local = files.filter { $0.pathExtension == "mp3" }.map { f in
            let id = f.deletingPathExtension().lastPathComponent
            if let m = fm.contents(atPath: metaFile(id).path),
               let obj = try? JSONSerialization.jsonObject(with: m) as? [String: Any] {
                return Item(
                    id: id,
                    title: obj["title"] as? String ?? "Track",
                    artist: obj["artist"] as? String ?? "",
                    album: obj["album"] as? String ?? "",
                    durationMs: obj["durationMs"] as? Int ?? 0,
                    size: (try? fm.attributesOfItem(atPath: f.path)[.size] as? Int) ?? 0
                )
            }
            return Item(id: id, title: "Track", artist: "", album: "", durationMs: 0, size: 0)
        }.sorted { $0.title < $1.title }
    }

    func download(_ item: Item) async {
        guard let u = url("/audio/\(item.id)") else { return }
        busyId = item.id
        defer { busyId = "" }
        do {
            let (data, _) = try await URLSession.shared.data(from: u)
            try data.write(to: audioFile(item.id), options: .atomic)
            let meta: [String: Any] = [
                "title": item.title, "artist": item.artist, "album": item.album, "durationMs": item.durationMs,
            ]
            if let m = try? JSONSerialization.data(withJSONObject: meta) {
                try? m.write(to: metaFile(item.id))
            }
            if let ack = url("/ack/\(item.id)") {
                _ = try? await URLSession.shared.data(from: ack)
            }
            inbox.removeAll { $0.id == item.id }
            loadLocal()
            errorText = ""
        } catch {
            errorText = "Download failed: \(error.localizedDescription)"
        }
    }

    func delete(_ item: Item) {
        try? FileManager.default.removeItem(at: audioFile(item.id))
        try? FileManager.default.removeItem(at: metaFile(item.id))
        loadLocal()
    }

    /// Local tracks as JFTrack values for the player queue.
    func localTracks() -> [JFTrack] {
        local.map { JFTrack(id: $0.id, name: $0.title, artist: $0.artist, album: $0.album, durationMs: $0.durationMs, albumId: nil) }
    }
}
