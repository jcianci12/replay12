import Foundation
import AVFoundation
import MediaPlayer

/// AVPlayer wrapper for the watch: streams from Jellyfin, keeps playing in the
/// background (UIBackgroundModes audio), publishes Now Playing info and handles
/// the remote play/pause/next/prev commands.
@MainActor
final class Player: NSObject, ObservableObject {
    static let shared = Player()

    @Published var current: JFTrack?
    @Published var queue: [JFTrack] = []
    @Published var index: Int = -1
    @Published var isPlaying = false
    @Published var position: Double = 0
    @Published var duration: Double = 0
    @Published var errorText: String?

    private let av = AVPlayer()
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?

    private override init() {
        super.init()
        configureAudioSession()
        addTimeObserver()
        addRemoteCommands()
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: nil, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.next(auto: true) }
        }
    }

    private func configureAudioSession() {
        do {
            let s = AVAudioSession.sharedInstance()
            try s.setCategory(.playback, mode: .default, options: [])
            try s.setActive(true)
        } catch {
            errorText = "Audio session: \(error.localizedDescription)"
        }
    }

    private func addTimeObserver() {
        let interval = CMTime(seconds: 0.5, preferredTimescale: 600)
        timeObserver = av.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] t in
            Task { @MainActor in
                guard let self else { return }
                self.position = t.seconds.isFinite ? t.seconds : 0
                if let d = self.av.currentItem?.duration.seconds, d.isFinite, d > 0 { self.duration = d }
                self.updateNowPlaying()
            }
        }
    }

    private func addRemoteCommands() {
        let c = MPRemoteCommandCenter.shared()
        c.playCommand.addTarget { [weak self] _ in Task { @MainActor in self?.resume() }; return .success }
        c.pauseCommand.addTarget { [weak self] _ in Task { @MainActor in self?.pause() }; return .success }
        c.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                if self.isPlaying { self.pause() } else { self.resume() }
            }
            return .success
        }
        c.nextTrackCommand.addTarget { [weak self] _ in Task { @MainActor in self?.next(auto: false) }; return .success }
        c.previousTrackCommand.addTarget { [weak self] _ in Task { @MainActor in self?.previous() }; return .success }
    }

    private func updateNowPlaying() {
        guard let t = current else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: t.name,
            MPMediaItemPropertyArtist: t.artist.isEmpty ? "Replay 12" : t.artist,
            MPMediaItemPropertyAlbumTitle: t.album,
            MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
        ]
        if !t.durationMs.isMultiple(of: 0) { info[MPMediaItemPropertyPlaybackDuration] = max(duration, Double(t.durationMs) / 1000) }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    func play(_ tracks: [JFTrack], at startIndex: Int) {
        guard tracks.indices.contains(startIndex) else { return }
        queue = tracks
        index = startIndex
        loadCurrent(autoplay: true)
    }

    private func loadCurrent(autoplay: Bool) {
        guard queue.indices.contains(index) else { return }
        let t = queue[index]
        let url = WatchInbox.shared.localURL(t.id) ?? Jellyfin.shared.streamURL(t.id)
        guard let url else {
            errorText = "Not signed in"
            return
        }
        errorText = nil
        current = t
        position = 0
        duration = Double(t.durationMs) / 1000
        av.replaceCurrentItem(with: AVPlayerItem(url: url))
        if autoplay { av.play(); isPlaying = true } else { isPlaying = false }
        updateNowPlaying()
    }

    func resume() {
        av.play()
        isPlaying = true
        updateNowPlaying()
    }

    func pause() {
        av.pause()
        isPlaying = false
        updateNowPlaying()
    }

    func toggle() { isPlaying ? pause() : resume() }

    func next(auto: Bool) {
        if index + 1 < queue.count {
            index += 1
            loadCurrent(autoplay: true)
        } else if auto {
            pause()
        }
    }

    func previous() {
        if position > 3 {
            av.seek(to: .zero)
            position = 0
            return
        }
        if index > 0 {
            index -= 1
            loadCurrent(autoplay: true)
        } else {
            av.seek(to: .zero)
        }
    }

    func seek(to seconds: Double) {
        let t = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        av.seek(to: t)
        position = max(0, seconds)
        updateNowPlaying()
    }
}
