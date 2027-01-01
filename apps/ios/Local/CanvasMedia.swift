import CryptoKit
import Darwin
import Foundation

/// 画布只传项目相对路径和新卡模板。视频字节留在本机，不经过脚本或模型。
final class CanvasMedia {
    private typealias Source = (url: URL, digest: SHA256.Digest)
    private let files: ProjectFiles
    private let root: String
    private let path: String
    private let expected: String
    private let template: String
    private let placeholder: String
    private let name: String
    private let folder: URL
    private let output: URL
    private let operation: Operation
    private var sources: [String: Source] = [:]
    private var result: [String: Any] = [:]

    private enum Operation {
        case frame(String, Double, String)
        case timeline([Segment], Bool)
    }

    private struct Segment {
        let path: String
        let start: Double
        let end: Double
    }

    private static let invalid = LocalFailure("invalid", "画布媒体参数无效")
    private static let stale = LocalFailure("ESTALE", "画布或视频已变化，请重新读取画布")
    private static let denied = LocalFailure("EACCES", "只允许使用当前项目内的普通文件")

    static func perform(_ input: [String: Any], files: ProjectFiles) async throws -> [String: Any] {
        try Task.checkCancellation()
        let job = try CanvasMedia(input, files: files)
        do {
            try await job.render()
            return try job.publish()
        } catch let failure as LocalFailure {
            throw failure
        } catch {
            try Task.checkCancellation()
            throw LocalFailure("EIO", "无法读取或合成视频，请检查视频格式、音轨和剪辑区间")
        }
    }

    private static func relative(_ value: Any?) throws -> String {
        guard let path = value as? String, !path.isEmpty, !path.utf8.contains(0),
              !path.contains("\\"), !path.contains(":"),
              path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
                  !$0.isEmpty && $0 != "." && $0 != ".." && $0.lowercased() != ".qy" && !$0.lowercased().hasPrefix(".qy-stage-")
              }) else { throw denied }
        return path
    }

    private static func seconds(_ raw: Any?) throws -> Double {
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              number.doubleValue.isFinite, number.doubleValue >= 0 else { throw invalid }
        return number.doubleValue
    }

    init(_ input: [String: Any], files: ProjectFiles) throws {
        let path = try Self.relative(input["path"])
        guard path.lowercased().hasSuffix(".canvas.json"), let root = input["root"] as? String,
              let expected = input["expected"] as? String,
              let token = input["token"] as? String, UUID(uuidString: token) != nil,
              let text = input["text"] as? String,
              let name = input["name"] as? String, !name.isEmpty,
              name.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\:\"").union(.controlCharacters)) == nil,
              !name.lowercased().hasPrefix(".qy-stage-") else { throw Self.invalid }
        let ext: String
        switch input["action"] as? String {
        case "capture_canvas_frame":
            let at = try Self.seconds(input["at"])
            guard let label = input["label"] as? String, label == "首帧" ||
                  (label.hasSuffix("s") && Double(label.dropLast())?.isFinite == true) else { throw Self.invalid }
            operation = .frame(try Self.relative(input["source"]), at, label)
            ext = "png"
        case "export_timeline":
            guard let clips = input["clips"] as? [[String: Any]], !clips.isEmpty,
                  let muted = input["muted"] as? NSNumber, CFGetTypeID(muted) == CFBooleanGetTypeID() else { throw Self.invalid }
            let segments = try clips.map { clip -> Segment in
                let start = try Self.seconds(clip["in"])
                let end = try Self.seconds(clip["out"])
                guard end > start else { throw Self.invalid }
                return Segment(path: try Self.relative(clip["path"]), start: start, end: end)
            }
            operation = .timeline(segments, muted.boolValue)
            ext = "mp4"
        default: throw Self.invalid
        }
        let marker = "\"generated/\(token).\(ext)\""
        guard let range = text.range(of: marker), !text[range.upperBound...].contains(marker) else { throw Self.invalid }
        guard localDigest(try files.read(root, path)) == expected else { throw Self.stale }
        self.files = files
        self.root = root
        self.path = path
        self.expected = expected
        self.name = name
        template = text
        placeholder = marker
        let work = files.directory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: work, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700, .protectionKey: FileProtectionType.complete])
        folder = work
        output = work.appendingPathComponent("output.\(ext)")
    }

    deinit { try? FileManager.default.removeItem(at: folder) }

    /// 逐级固定父目录，拒绝链接；采集和提交核对都只分块读取，不把整段视频载入内存。
    private static func digest(_ project: Int32, path: String, copy: FileHandle? = nil) throws -> SHA256.Digest {
        let parts = path.split(separator: "/")
        guard let last = parts.last else { throw denied }
        let parent = QYOpenFolder(project, parts.dropLast().joined(separator: "/"))
        guard parent >= 0 else { throw denied }
        defer { close(parent) }
        let leaf = String(last)
        guard QYEntryKind(parent, leaf) == 1 else { throw denied }
        let fd = openat(parent, leaf, O_RDONLY | O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW)
        guard fd >= 0 else { throw denied }
        let reader = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? reader.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { throw denied }
        var hash = SHA256()
        var count: Int64 = 0
        while let data = try reader.read(upToCount: 256 * 1024), !data.isEmpty {
            try Task.checkCancellation()
            hash.update(data: data)
            try copy?.write(contentsOf: data)
            count += Int64(data.count)
        }
        guard count == info.st_size else { throw stale }
        return hash.finalize()
    }

    private func snapshot(_ path: String) throws -> URL {
        if let source = sources[path] { return source.url }
        let ext = (path as NSString).pathExtension.lowercased()
        guard ["mp4", "mov", "webm", "mkv"].contains(ext) else { throw Self.invalid }
        let url = folder.appendingPathComponent("\(sources.count).\(ext)")
        let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw LocalFailure("EIO", "无法暂存视频") }
        let copy = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        let digest = try files.access(root, path) { try Self.digest($0, path: path, copy: copy) }
        try copy.close()
        sources[path] = (url, digest)
        return url
    }

    func render() async throws {
        try Task.checkCancellation()
        switch operation {
        case let .frame(source, at, label):
            let frame = try await VideoCodec.frame(from: snapshot(source), at: at)
            try frame.png.write(to: output, options: [.withoutOverwriting, .completeFileProtection])
            result = ["time": frame.time, "width": frame.width, "height": frame.height,
                      "label": at >= frame.duration ? "尾帧" : label]
        case let .timeline(segments, muted):
            let clips = try segments.map { segment in
                VideoCodec.Clip(url: try snapshot(segment.path), start: segment.start, end: segment.end)
            }
            try await VideoCodec.export(clips: clips, muted: muted, to: output)
        }
    }

    /// 媒体和画布在同一个项目锁内发布。只有画布确实未提交时才撤回本次新增的媒体。
    func publish() throws -> [String: Any] {
        let fd = open(output.path, O_RDWR | O_CLOEXEC | O_NOFOLLOW)
        guard fd >= 0 else { throw Self.invalid }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_size > 0, fsync(fd) == 0 else { throw LocalFailure("EIO", "媒体未完整写入") }
        let label = result.removeValue(forKey: "label") as? String
        let stem = name + (label.map { "_\($0)" } ?? "")
        return try files.access(root, path) { project in
            for (path, source) in sources {
                guard try Self.digest(project, path: path) == source.digest else { throw Self.stale }
            }
            try Task.checkCancellation()
            if mkdirat(project, "generated", 0o700) != 0 && errno != EEXIST { try LocalFailure.check(errno) }
            let dir = QYOpenFolder(project, "generated")
            guard dir >= 0 else { throw Self.denied }
            defer { close(dir) }
            var number = 1
            var leaf: String
            while true {
                try Task.checkCancellation()
                let suffix = number == 1 ? "" : "-\(number)"
                leaf = "\(stem)\(suffix).\(output.pathExtension)"
                if renameatx_np(AT_FDCWD, output.path, dir, leaf, UInt32(RENAME_EXCL)) == 0 { break }
                guard errno == EEXIST else { throw LocalFailure("EIO", "无法在项目中保存媒体") }
                number += 1
            }
            let saved = "generated/\(leaf)"
            let canvas = Data(template.replacingOccurrences(of: placeholder, with: "\"\(saved)\"").utf8)
            do {
                if fsync(dir) != 0 && errno != EINVAL { throw LocalFailure("EIO", "媒体保存失败") }
                let status = canvas.withUnsafeBytes { bytes in
                    QYWriteFile(project, path, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count,
                                expected, { _ in Task.isCancelled ? 1 : 0 }, nil)
                }
                try LocalFailure.check(status)
            } catch {
                if (error as? LocalFailure)?.code == "EINPROGRESS" { throw error }
                var current = stat()
                guard fstatat(dir, leaf, &current, AT_SYMLINK_NOFOLLOW) == 0,
                      info.st_dev == current.st_dev, info.st_ino == current.st_ino,
                      unlinkat(dir, leaf, 0) == 0 else { throw LocalFailure("EINPROGRESS", "请核对画布及媒体文件：\(saved)") }
                throw error
            }
            result["path"] = saved
            result["version"] = localDigest(canvas)
            return result
        }
    }
}
