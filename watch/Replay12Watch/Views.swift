import SwiftUI

// MARK: - Root

struct RootView: View {
    @ObservedObject private var jf = Jellyfin.shared

    var body: some View {
        if jf.isSignedIn {
            BrowseView()
        } else {
            SetupView()
        }
    }
}

// MARK: - Setup (Quick Connect)

struct SetupView: View {
    @ObservedObject private var jf = Jellyfin.shared
    @ObservedObject private var phone = WatchSession.shared
    @State private var server = Jellyfin.shared.server
    @State private var code = ""
    @State private var status = ""
    @State private var busy = false
    @State private var polling = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text("Replay 12").font(.headline)
                Text(phone.phoneReachable ? "Open Replay 12 on your iPhone — it shares its server and sign-in automatically." : "Open Replay 12 on your iPhone to share its server and sign-in (phone not reachable right now).")
                    .font(.footnote)
                Button("Ask phone now") { WatchSession.shared.requestSessionFromPhone() }
                Text("Or use Quick Connect").font(.footnote).foregroundStyle(.secondary)
                TextField("Server URL", text: $server)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled(true)
                Button("Save server") {
                    jf.server = server.trimmingCharacters(in: .whitespacesAndNewlines)
                    jf.save()
                    status = "Saved \(jf.server)"
                }
                if code.isEmpty {
                    Button(busy ? "Starting…" : "Quick Connect") { start() }
                        .disabled(busy)
                    Text("Sign in from the Jellyfin web page: user menu → Quick Connect, then type the code shown here.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    Text("Code").font(.footnote)
                    Text(code).font(.system(size: 34, weight: .bold)).monospacedDigit()
                    Text(polling ? "Waiting for approval…" : status).font(.footnote).foregroundStyle(.secondary)
                    Button("New code") { code = ""; status = ""; start() }
                }
                if !status.isEmpty && code.isEmpty {
                    Text(status).font(.footnote).foregroundStyle(.secondary)
                }
            }
        }
    }

    private func start() {
        jf.server = server.trimmingCharacters(in: .whitespacesAndNewlines)
        jf.save()
        busy = true
        status = ""
        Task {
            do {
                let r = try await jf.quickConnectStart()
                code = r.code
                polling = true
                busy = false
                for _ in 0..<150 {
                    try await Task.sleep(nanoseconds: 2_000_000_000)
                    if try await jf.quickConnectApproved(secret: r.secret) {
                        try await jf.quickConnectLogin(secret: r.secret)
                        polling = false
                        return
                    }
                }
                polling = false
                status = "Timed out — try again"
            } catch {
                busy = false
                polling = false
                status = error.localizedDescription
            }
        }
    }
}

// MARK: - Browse

struct BrowseView: View {
    @ObservedObject private var jf = Jellyfin.shared
    @ObservedObject private var player = Player.shared
    @ObservedObject private var inbox = WatchInbox.shared
    @State private var playlists: [JFPlaylist] = []
    @State private var recent: [JFTrack] = []
    @State private var error = ""

    var body: some View {
        NavigationStack {
            List {
                if !error.isEmpty {
                    Text(error).font(.footnote).foregroundStyle(.red)
                }
                if player.current != nil {
                    NavigationLink {
                        NowPlayingView()
                    } label: {
                        Label(player.isPlaying ? "Playing: \(player.current?.name ?? "")" : "Paused: \(player.current?.name ?? "")", systemImage: "play.circle")
                            .lineLimit(2)
                    }
                }
                NavigationLink("Search") { SearchView() }
                if !inbox.inbox.isEmpty || !inbox.errorText.isEmpty {
                    Section("From iPhone") {
                        if !inbox.errorText.isEmpty {
                            Text(inbox.errorText).font(.footnote).foregroundStyle(.red)
                        }
                        ForEach(inbox.inbox) { item in
                            Button {
                                Task { await inbox.download(item) }
                            } label: {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(item.title).lineLimit(2)
                                    Text(inbox.busyId == item.id ? "Downloading…" : (item.artist.isEmpty ? item.album : item.artist))
                                        .font(.footnote)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                        }
                    }
                }
                if !inbox.local.isEmpty {
                    Section("On the watch") {
                        ForEach(Array(inbox.local.enumerated()), id: \.element.id) { i, item in
                            Button {
                                Player.shared.play(inbox.localTracks(), at: i)
                            } label: {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(item.title).lineLimit(2)
                                    Text(item.artist.isEmpty ? item.album : item.artist)
                                        .font(.footnote)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                        }
                    }
                }
                Section("Playlists") {
                    ForEach(playlists) { p in
                        NavigationLink(p.name) {
                            TrackListView(title: p.name, loader: { try await jf.playlistTracks(p.id) })
                        }
                    }
                }
                Section("Recently added") {
                    ForEach(Array(recent.enumerated()), id: \.element.id) { i, t in
                        TrackButton(track: t, index: i, list: recent)
                    }
                }
                Section {
                    Button("Sign out") { jf.signOut() }
                }
            }
            .navigationTitle("Replay 12")
            .task {
                await load()
                await inbox.refresh()
            }
        }
    }

    private func load() async {
        do {
            async let p = jf.playlists()
            async let r = jf.recentTracks()
            playlists = try await p
            recent = try await r
            error = ""
        } catch {
            self.error = "Load failed: \(error.localizedDescription)"
        }
    }
}

struct TrackButton: View {
    let track: JFTrack
    let index: Int
    let list: [JFTrack]

    var body: some View {
        Button {
            Player.shared.play(list, at: index)
        } label: {
            VStack(alignment: .leading, spacing: 1) {
                Text(track.name).lineLimit(2)
                Text(track.artist.isEmpty ? track.album : track.artist)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
    }
}

struct TrackListView: View {
    let title: String
    let loader: () async throws -> [JFTrack]
    @State private var tracks: [JFTrack] = []
    @State private var error = ""

    var body: some View {
        List {
            if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red) }
            ForEach(Array(tracks.enumerated()), id: \.element.id) { i, t in
                TrackButton(track: t, index: i, list: tracks)
            }
        }
        .navigationTitle(title)
        .task {
            do {
                tracks = try await loader()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

// MARK: - Search

struct SearchView: View {
    @ObservedObject private var jf = Jellyfin.shared
    @State private var term = ""
    @State private var results: [JFTrack] = []
    @State private var error = ""

    var body: some View {
        List {
            TextField("Search", text: $term)
                .onSubmit { runSearch() }
            if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red) }
            ForEach(Array(results.enumerated()), id: \.element.id) { i, t in
                TrackButton(track: t, index: i, list: results)
            }
        }
        .navigationTitle("Search")
    }

    private func runSearch() {
        let q = term.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { results = []; return }
        Task {
            do {
                results = try await jf.search(q)
                error = ""
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

// MARK: - Now Playing

struct NowPlayingView: View {
    @ObservedObject private var player = Player.shared
    @State private var scrub: Double = 0
    @State private var scrubbing = false

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                Text(player.current?.name ?? "Nothing playing")
                    .font(.headline)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                Text(player.current?.artist ?? "")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                if let err = player.errorText {
                    Text(err).font(.footnote).foregroundStyle(.red)
                }
                Slider(
                    value: Binding(
                        get: { scrubbing ? scrub : player.position },
                        set: { v in scrub = v; scrubbing = true }
                    ),
                    in: 0...max(1, player.duration),
                    onEditingChanged: { editing in
                        if !editing {
                            player.seek(to: scrub)
                            scrubbing = false
                        }
                    }
                )
                HStack(spacing: 14) {
                    Button { player.previous() } label: { Image(systemName: "backward.end.fill") }
                    Button { player.toggle() } label: {
                        Image(systemName: player.isPlaying ? "pause.fill" : "play.fill").font(.title3)
                    }
                    Button { player.next(auto: false) } label: { Image(systemName: "forward.end.fill") }
                }
                .buttonStyle(.plain)
                Text("\(Int(player.position)) / \(Int(player.duration)) s")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .navigationTitle("Now Playing")
    }
}
