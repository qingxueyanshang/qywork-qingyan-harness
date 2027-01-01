// 覆盖本机视频取帧、旋转、剪辑、音画同步、取消和独占提交。测试不依赖项目入口或模型。
import AVFoundation
import Foundation
import ImageIO
import XCTest
@testable import QyWork

final class VideoCodecTests: XCTestCase {
    private func directory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
        addTeardownBlock { try FileManager.default.removeItem(at: url) }
        return url
    }

    private func source(in folder: URL, rotated: Bool = false) throws -> URL {
        var data = try XCTUnwrap(Data(base64Encoded: Self.movie, options: .ignoreUnknownCharacters))
        if rotated {
            // 仅修改首条视频轨的显示矩阵，编码像素不变。顺时针旋转后白块在右上角。
            let header = try XCTUnwrap(data.range(of: Data("tkhd".utf8))).upperBound
            XCTAssertEqual(data[header], 0)
            let matrix: [Int32] = [0, 65536, 0, -65536, 0, 0, 96 << 16, 0, 1 << 30]
            let words = matrix.map { $0.bigEndian }
            words.withUnsafeBytes { data.replaceSubrange((header + 40)..<(header + 76), with: $0) }
        }
        let url = folder.appendingPathComponent(rotated ? "旋转.mp4" : "原片.mp4")
        try data.write(to: url, options: .withoutOverwriting)
        return url
    }

    private func image(_ frame: VideoCodec.Frame) throws -> CGImage {
        XCTAssertEqual(Array(frame.png.prefix(8)), [137, 80, 78, 71, 13, 10, 26, 10])
        let decoder = try XCTUnwrap(CGImageSourceCreateWithData(frame.png as CFData, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(decoder, 0, nil))
        XCTAssertEqual(image.width, frame.width)
        XCTAssertEqual(image.height, frame.height)
        return image
    }

    private func rgb(_ image: CGImage, _ x: Int, _ y: Int) throws -> [UInt8] {
        let rect = CGRect(x: CGFloat(x), y: CGFloat(y), width: 1, height: 1)
        let region = try XCTUnwrap(image.cropping(to: rect))
        let context = try XCTUnwrap(CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8,
                                             bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(),
                                             bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(region, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        let pixels = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
        return [pixels[0], pixels[1], pixels[2]]
    }

    func testFrameAtTimeAndDisplayRotation() async throws {
        let folder = try directory()
        for rotated in [false, true] {
            let url = try source(in: folder, rotated: rotated)
            let first = try await VideoCodec.frame(from: url, at: 0)
            let selected = try await VideoCodec.frame(from: url, at: 1.2)
            let last = try await VideoCodec.frame(from: url, at: 10)
            XCTAssertEqual(first.time, 0, accuracy: 0.001)
            XCTAssertEqual(selected.time, 1.2, accuracy: 0.001)
            XCTAssertEqual(last.duration, 2, accuracy: 0.001)
            XCTAssertGreaterThanOrEqual(last.time, 1.89)
            XCTAssertLessThan(last.time, 2)
            for (index, frame) in [first, selected, last].enumerated() {
                let pixels = try image(frame)
                XCTAssertEqual(pixels.width, rotated ? 96 : 160)
                XCTAssertEqual(pixels.height, rotated ? 160 : 96)
                let center = try rgb(pixels, pixels.width / 2, pixels.height / 2)
                XCTAssertGreaterThan(center[index == 0 ? 0 : 2], 150)
                let marker = try rgb(pixels, rotated ? 86 : 9, 9)
                XCTAssertTrue(marker.allSatisfy { $0 > 190 })
            }
        }
    }

    // 解码为单声道 PCM，以真实时间戳核对测试音起止，不能只检查是否有音轨。
    private func pulse(in url: URL) async throws -> ClosedRange<Double> {
        let asset = AVURLAsset(url: url)
        let tracks = try await asset.loadTracks(withMediaType: .audio)
        let track = try XCTUnwrap(tracks.first)
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVNumberOfChannelsKey: 1,
            AVSampleRateKey: 48000, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false,
        ])
        reader.add(output)
        XCTAssertTrue(reader.startReading())
        var first: Double?
        var last: Double?
        while let sample = output.copyNextSampleBuffer() {
            let block = try XCTUnwrap(CMSampleBufferGetDataBuffer(sample))
            let start = CMSampleBufferGetPresentationTimeStamp(sample).seconds
            var samples = [Int16](repeating: 0, count: CMBlockBufferGetDataLength(block) / 2)
            try samples.withUnsafeMutableBytes { bytes in
                let address = try XCTUnwrap(bytes.baseAddress)
                XCTAssertEqual(CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: bytes.count,
                                                          destination: address), noErr)
            }
            for (index, value) in samples.enumerated() where abs(Int(value)) > 3000 {
                let time = start + Double(index) / 48000
                if first == nil { first = time }
                last = time
            }
        }
        XCTAssertEqual(reader.status, .completed)
        let lower = try XCTUnwrap(first)
        let upper = try XCTUnwrap(last)
        return lower...upper
    }

    // 逐帧读取直至结束，防止只有容器索引完整的输出通过断言。
    private func checkPlayback(_ url: URL, expectedFrames: Int) async throws {
        let asset = AVURLAsset(url: url)
        let tracks = try await asset.loadTracks(withMediaType: .video)
        let track = try XCTUnwrap(tracks.first)
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        ])
        reader.add(output)
        XCTAssertTrue(reader.startReading())
        var frames = 0
        while let sample = output.copyNextSampleBuffer() {
            XCTAssertNotNil(CMSampleBufferGetImageBuffer(sample))
            let time = CMSampleBufferGetPresentationTimeStamp(sample).seconds
            XCTAssertEqual(time, Double(frames) / 30, accuracy: 0.001)
            frames += 1
        }
        XCTAssertEqual(reader.status, .completed)
        XCTAssertEqual(frames, expectedFrames)
    }

    func testReorderedClipsReopenWithSoundAndCaptions() async throws {
        let folder = try directory()
        let original = try source(in: folder)
        let bytes = try Data(contentsOf: original)
        let output = folder.appendingPathComponent("剪辑.mp4")
        let clips = [VideoCodec.Clip(url: original, start: 1, end: 2),
                     VideoCodec.Clip(url: original, start: 0, end: 1)]
        try await VideoCodec.export(clips: clips, muted: false, to: output)
        try await checkPlayback(output, expectedFrames: 60)
        let blue = try await VideoCodec.frame(from: output, at: 0.5)
        let red = try await VideoCodec.frame(from: output, at: 1.5)
        XCTAssertEqual(blue.duration, 2, accuracy: 1.0 / 30)
        let first = try image(blue)
        let second = try image(red)
        XCTAssertEqual(first.width, 160)
        XCTAssertEqual(first.height, 96)
        XCTAssertGreaterThan(try rgb(first, 80, 48)[2], 150)
        XCTAssertGreaterThan(try rgb(second, 80, 48)[0], 150)
        // 字幕 2 的底横位于此处，字幕 1 的左侧为空白。
        XCTAssertGreaterThan(try rgb(first, 75, 85)[1], 150)
        XCTAssertLessThan(try rgb(second, 75, 85)[1], 90)
        let tone = try await pulse(in: output)
        XCTAssertEqual(tone.lowerBound, 0.125, accuracy: 1.0 / 30)
        XCTAssertEqual(tone.upperBound, 0.375, accuracy: 1.0 / 30)
        XCTAssertEqual(try Data(contentsOf: original), bytes)
    }

    func testRotatedMutedExportAndDelayedSound() async throws {
        let folder = try directory()
        let original = try source(in: folder, rotated: true)
        let silent = folder.appendingPathComponent("静音.mp4")
        try await VideoCodec.export(clips: [.init(url: original, start: 1, end: 2)], muted: true, to: silent)
        try await checkPlayback(silent, expectedFrames: 30)
        let tracks = try await AVURLAsset(url: silent).loadTracks(withMediaType: .audio)
        XCTAssertTrue(tracks.isEmpty)
        let output = folder.appendingPathComponent("混合.mp4")
        try await VideoCodec.export(clips: [.init(url: silent, start: 0, end: 0.5),
                                           .init(url: original, start: 1, end: 2)], muted: false, to: output)
        try await checkPlayback(output, expectedFrames: 45)
        let tone = try await pulse(in: output)
        XCTAssertEqual(tone.lowerBound, 0.625, accuracy: 1.0 / 30)
        XCTAssertEqual(tone.upperBound, 0.875, accuracy: 1.0 / 30)
        for time in [0.25, 1.25] {
            let frame = try await VideoCodec.frame(from: output, at: time)
            let pixels = try image(frame)
            XCTAssertEqual(pixels.width, 96)
            XCTAssertEqual(pixels.height, 160)
            XCTAssertTrue(try rgb(pixels, 86, 9).allSatisfy { $0 > 190 })
        }
    }

    func testCancelledFrameAndExportDoNotPublish() async throws {
        let folder = try directory()
        let original = try source(in: folder)
        let output = folder.appendingPathComponent("取消.mp4")
        let frame = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await VideoCodec.frame(from: original, at: 0)
        }
        do {
            _ = try await frame.value
            XCTFail("已取消的取帧不应交付图片")
        } catch is CancellationError {}
        let export = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            try await VideoCodec.export(clips: [.init(url: original, start: 0, end: 1)], muted: false, to: output)
        }
        do {
            try await export.value
            XCTFail("已取消的导出不应创建成片")
        } catch is CancellationError {}
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path), [original.lastPathComponent])
    }

    func testTruncatedMediaWithIntactIndexIsRejected() async throws {
        let folder = try directory()
        let original = try source(in: folder)
        let data = try Data(contentsOf: original)
        let output = folder.appendingPathComponent("截断.mp4")
        let truncated = data.prefix(data.count * 3 / 4)
        XCTAssertNotNil(truncated.range(of: Data("moov".utf8)))
        XCTAssertNotNil(truncated.range(of: Data("mdat".utf8)))
        do {
            try await VideoCodec.stageExport(to: output, duration: CMTime(value: 2, timescale: 1), hasAudio: true) { part in
                try truncated.write(to: part)
                XCTAssertFalse(FileManager.default.fileExists(atPath: output.path))
            }
            XCTFail("被截断的媒体数据不能提交")
        } catch VideoCodec.Failure.incompleteOutput {}
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path), [original.lastPathComponent])
    }

    func testInterruptedWriteAndCancellationAfterWritingRemoveOnlyTemporaryOutput() async throws {
        enum Interrupted: Error { case disk }
        let folder = try directory()
        let original = try source(in: folder)
        let output = folder.appendingPathComponent("待提交.mp4")
        let data = try Data(contentsOf: original)
        let duration = CMTime(value: 2, timescale: 1)
        for cancel in [false, true] {
            let task = Task {
                try await VideoCodec.stageExport(to: output, duration: duration, hasAudio: true) { part in
                    try data.prefix(cancel ? data.count : data.count / 2).write(to: part)
                    XCTAssertFalse(FileManager.default.fileExists(atPath: output.path))
                    if !cancel { throw Interrupted.disk }
                    withUnsafeCurrentTask { $0?.cancel() }
                }
            }
            do {
                try await task.value
                XCTFail("写入中断或取消后不允许提交")
            } catch Interrupted.disk {
                XCTAssertFalse(cancel)
            } catch is CancellationError {
                XCTAssertTrue(cancel)
            }
            XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path), [original.lastPathComponent])
            XCTAssertEqual(try Data(contentsOf: original), data)
        }
    }

    func testExistingOutputAndInvalidRangePreserveOriginal() async throws {
        let folder = try directory()
        let input = try source(in: folder)
        let output = folder.appendingPathComponent("已有.mp4")
        let previous = Data("保留原件".utf8)
        try previous.write(to: output)
        do {
            try await VideoCodec.export(clips: [.init(url: input, start: 0, end: 1)], muted: false, to: output)
            XCTFail("同名文件不允许覆盖")
        } catch let error as CocoaError {
            XCTAssertEqual(error.code, .fileWriteFileExists)
        }
        do {
            try await VideoCodec.export(clips: [.init(url: input, start: 1, end: 3)], muted: true, to: output)
            XCTFail("出点超过原片时长")
        } catch VideoCodec.Failure.invalidRange {}
        XCTAssertEqual(try Data(contentsOf: output), previous)
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: folder.path)),
                       Set([input.lastPathComponent, output.lastPathComponent]))
    }

    // 自制 160×96、10 帧/秒 H.264 与 48 kHz AAC。前一秒红底数字 1，后一秒蓝底数字 2。
    // 左上白块标记方向，1.125 至 1.375 秒含测试音。内嵌原始字节，不依赖网络、相册或额外工程资源。
    static let movie = """
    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
    """
}
