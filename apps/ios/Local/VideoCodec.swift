import Foundation
import AVFoundation
import ImageIO
import UniformTypeIdentifiers

/// 宿主须先按本次项目授权解析所有输入。输出仅供宿主核对后提交，不接收网络地址。
enum VideoCodec {
    struct Frame {
        let png: Data
        let time: Double
        let duration: Double
        let width: Int
        let height: Int
    }

    struct Clip {
        let url: URL
        let start: Double
        let end: Double
    }

    enum Failure: Error {
        case invalidInput, missingVideo, invalidRange, encodeFailed, incompleteOutput
    }

    private static func source(_ url: URL) throws -> AVURLAsset {
        guard url.isFileURL else { throw Failure.invalidInput }
        // 即便主文件来自本机，也不能让容器中的引用再打开其他目录或远程资源。
        return AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true,
                                              AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue])
    }

    private static func seconds(_ value: Double) -> CMTime {
        CMTime(seconds: value, preferredTimescale: 1_000_000)
    }

    static func frame(from url: URL, at: Double) async throws -> Frame {
        try Task.checkCancellation()
        guard at.isFinite, at >= 0 else { throw Failure.invalidRange }
        let asset = try source(url)
        guard let track = try await asset.loadTracks(withMediaType: .video).first else {
            throw Failure.missingVideo
        }
        let range = try await track.load(.timeRange)
        let duration = try await asset.load(.duration).seconds
        guard duration.isFinite, duration > 0, range.duration.seconds > 0 else { throw Failure.invalidRange }
        let time = max(range.start.seconds, min(at, range.end.seconds - 0.000001))
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        let result = try await generator.image(at: seconds(time))
        try Task.checkCancellation()
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
            throw Failure.encodeFailed
        }
        CGImageDestinationAddImage(destination, result.image, nil)
        guard CGImageDestinationFinalize(destination) else { throw Failure.encodeFailed }
        try Task.checkCancellation()
        return Frame(png: data as Data, time: result.actualTime.seconds, duration: duration,
                     width: result.image.width, height: result.image.height)
    }

    /// 显示方向由每段素材的旋转矩阵决定，第一段确定画布，后续片段等比居中。
    private static func outputSize(_ size: CGSize) -> CGSize {
        let scale = min(1, 3840 / max(size.width, size.height), 2160 / min(size.width, size.height))
        func even(_ value: CGFloat) -> CGFloat { max(2, floor(value * scale / 2) * 2) }
        return CGSize(width: even(size.width), height: even(size.height))
    }

    static func export(clips: [Clip], muted: Bool, to output: URL) async throws {
        try Task.checkCancellation()
        guard !clips.isEmpty, output.isFileURL else { throw Failure.invalidInput }
        let movie = AVMutableComposition()
        guard let picture = movie.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else {
            throw Failure.encodeFailed
        }
        var sound: AVMutableCompositionTrack?
        let layout = AVMutableVideoComposition()
        layout.frameDuration = CMTime(value: 1, timescale: 30)
        var instructions: [AVMutableVideoCompositionInstruction] = []
        var cursor = CMTime.zero
        for clip in clips {
            try Task.checkCancellation()
            let asset = try source(clip.url)
            let duration = try await asset.load(.duration)
            guard clip.start.isFinite, clip.end.isFinite, clip.start >= 0, clip.end > clip.start,
                  duration.isNumeric, clip.end <= duration.seconds else { throw Failure.invalidRange }
            guard let video = try await asset.loadTracks(withMediaType: .video).first else {
                throw Failure.missingVideo
            }
            let range = CMTimeRange(start: seconds(clip.start), end: seconds(clip.end))
            try picture.insertTimeRange(range, of: video, at: cursor)
            let transform = try await video.load(.preferredTransform)
            let size = try await video.load(.naturalSize)
            let bounds = CGRect(origin: .zero, size: size).applying(transform)
            guard bounds.width > 0, bounds.height > 0 else { throw Failure.missingVideo }
            if instructions.isEmpty { layout.renderSize = outputSize(bounds.size) }
            let box = layout.renderSize
            let scale = min(box.width / bounds.width, box.height / bounds.height)
            let offset = CGAffineTransform(translationX: box.width / 2 - scale * bounds.midX,
                                           y: box.height / 2 - scale * bounds.midY)
            let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: picture)
            layer.setTransform(transform.concatenating(CGAffineTransform(scaleX: scale, y: scale))
                .concatenating(offset), at: cursor)
            let instruction = AVMutableVideoCompositionInstruction()
            instruction.timeRange = CMTimeRange(start: cursor, duration: range.duration)
            instruction.layerInstructions = [layer]
            instructions.append(instruction)

            // 首段无声或音轨比画面短时，后续音轨仍按画面位置对齐。
            if !muted, let audio = try await asset.loadTracks(withMediaType: .audio).first {
                let overlap = CMTimeRangeGetIntersection(range, otherRange: try await audio.load(.timeRange))
                if overlap.isValid && !overlap.isEmpty {
                    if sound == nil {
                        sound = movie.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid)
                    }
                    guard let sound else { throw Failure.encodeFailed }
                    try sound.insertTimeRange(overlap, of: audio, at: cursor + (overlap.start - range.start))
                }
            }
            cursor = cursor + range.duration
        }
        // 将最后一个输出帧的起点标作合成边界，避免低帧率源的末个样本覆盖剩余帧。
        if let last = instructions.last {
            let tick = layout.frameDuration
            let end = CMTimeConvertScale(cursor, timescale: tick.timescale, method: .roundTowardPositiveInfinity)
            let start = end - tick
            if start > last.timeRange.start {
                let finalFrame = AVMutableVideoCompositionInstruction()
                finalFrame.timeRange = CMTimeRange(start: start, end: cursor)
                finalFrame.layerInstructions = last.layerInstructions
                last.timeRange = CMTimeRange(start: last.timeRange.start, end: start)
                instructions.append(finalFrame)
            }
        }
        layout.instructions = instructions
        guard let session = AVAssetExportSession(asset: movie, presetName: AVAssetExportPresetHighestQuality),
              session.supportedFileTypes.contains(.mp4) else { throw Failure.encodeFailed }
        session.videoComposition = layout
        session.shouldOptimizeForNetworkUse = true
        try await stageExport(to: output, duration: cursor, hasAudio: sound != nil) { part in
            try await session.export(to: part, as: .mp4)
        }
    }

    /// 只有本次导出的文件通过完整性校验后才能以目标名称出现。取消与失败只清理本次临时目录。
    static func stageExport(to output: URL, duration: CMTime, hasAudio: Bool,
                            write: (URL) async throws -> Void) async throws {
        try Task.checkCancellation()
        guard output.isFileURL else { throw Failure.invalidInput }
        let files = FileManager.default
        let folder = output.deletingLastPathComponent().appendingPathComponent(UUID().uuidString)
        try files.createDirectory(at: folder, withIntermediateDirectories: false)
        let part = folder.appendingPathComponent("clip.mp4")
        defer {
            try? files.removeItem(at: part)
            try? files.removeItem(at: folder)
        }
        try await write(part)
        try Task.checkCancellation()
        try checkMediaData(at: part)
        let saved = try source(part)
        let length = try await saved.load(.duration).seconds
        let audioTracks = try await saved.loadTracks(withMediaType: .audio)
        let videoTracks = try await saved.loadTracks(withMediaType: .video)
        guard abs(length - duration.seconds) <= 1.0 / 30,
              audioTracks.isEmpty != hasAudio, !videoTracks.isEmpty else {
            throw Failure.incompleteOutput
        }
        try Task.checkCancellation()
        try files.linkItem(at: part, to: output)
    }

    /// 快速启动的 MP4 即使尾部被截断也能读出时长和轨道。按顶层块的声明长度跳转，不载入整个成片。
    private static func checkMediaData(at url: URL) throws {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        let end = try file.seekToEnd()
        var offset: UInt64 = 0
        var hasMedia = false
        while offset < end {
            try Task.checkCancellation()
            try file.seek(toOffset: offset)
            guard let header = try file.read(upToCount: 16), header.count >= 8 else {
                throw Failure.incompleteOutput
            }
            let extended = header.prefix(4).elementsEqual([0, 0, 0, 1])
            let headerLength = extended ? 16 : 8
            guard header.count >= headerLength else { throw Failure.incompleteOutput }
            let bytes = extended ? header[8..<16] : header[0..<4]
            let size = bytes.reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
            guard size >= UInt64(headerLength), size <= end - offset else { throw Failure.incompleteOutput }
            if header[4..<8].elementsEqual("mdat".utf8), size > UInt64(headerLength) { hasMedia = true }
            offset += size
        }
        guard hasMedia else { throw Failure.incompleteOutput }
    }
}
