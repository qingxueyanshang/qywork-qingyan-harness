import CryptoKit
import Darwin
import Foundation
import ImageIO

/// 本机仅处理项目文件和网关任务编号。网络、会话鉴权与重定向策略归 GatewayTransport。
enum CanvasJob {
    typealias Object = [String: Any]
    typealias Send = (String, String, Int?, Data?, String?) async throws -> (Data, String)
    private static let invalid = LocalFailure("invalid", "画布生成参数无效")
    private static let unknown = LocalFailure("unknown", "无法确认网关回执，请按原任务编号取回")
    private static let denied = LocalFailure("EACCES", "只允许当前项目内的普通文件")
    private static let changed = LocalFailure("ESTALE", "素材或任务记录已变化，请重新读取画布")
    private static let inputLimit = 200 * 1024 * 1024
    private static let formats = [
        "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
        "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv",
        "audio/mpeg": "mp3", "audio/wav": "wav", "audio/mp4": "m4a", "audio/flac": "flac",
        "audio/aac": "aac", "audio/ogg": "ogg"
    ]

    static func perform(_ input: [String: Any], files: ProjectFiles, transport: GatewayTransport) async throws -> [String: Any] {
        try await run(input, files: files) { action, id, index, body, contentType in
            try await transport.media(action, taskId: id, index: index, body: body, contentType: contentType)
        }
    }

    static func run(_ input: Object, files: ProjectFiles, send: Send) async throws -> Object {
        try Task.checkCancellation()
        guard let root = input["root"] as? String, let action = input["action"] as? String else { throw invalid }
        let keys = Set(input.keys).subtracting(["op", "id", "root", "action"])
        switch action {
        case "inspect":
            guard keys == ["path"] else { throw invalid }
            let path = try relative(input["path"])
            return try files.access(root, path) { project in
                let meta = try read(project, path, limit: nil) { _ in }
                return ["mime": meta.mime, "bytes": meta.bytes, "version": meta.version]
            }
        case "remove":
            guard keys == ["path", "expected"], let expected = input["expected"] as? String,
                  expected.utf8.count == 64, expected.allSatisfy(\.isHexDigit) else { throw invalid }
            let path = try generated(input["path"])
            guard path.hasSuffix(".task.json") else { throw denied }
            try files.access(root, path) { project in
                try LocalFailure.check(QYRemoveFile(project, path, expected, { _ in Task.isCancelled ? 1 : 0 }, nil))
            }
            return ["removed": true]
        case "submit":
            guard keys == ["request", "inputs"], let request = input["request"] as? Object,
                  let inputs = input["inputs"] as? [Object] else { throw invalid }
            let id = try task(request["id"])
            let boundary = "qy-" + UUID().uuidString
            let body = try files.access(root, "") { project in
                try multipart(project, request, inputs, boundary)
            }
            try Task.checkCancellation()
            let (data, _) = try await send(action, id, nil, body, "multipart/form-data; boundary=\(boundary)")
            guard let reply = try? JSONSerialization.jsonObject(with: data) as? Object,
                  reply["id"] as? String == id else { throw unknown }
            return ["id": id]
        case "status", "cancel":
            guard keys == ["taskId"] else { throw invalid }
            let id = try task(input["taskId"])
            try files.access(root, "") { _ in () }
            let (data, _) = try await send(action, id, nil, nil, nil)
            return try state(data, id)
        case "download":
            guard keys == ["taskId", "output", "index"], let number = input["index"] as? NSNumber,
                  CFGetTypeID(number) != CFBooleanGetTypeID(), let index = Int(exactly: number.doubleValue), index >= 0 else { throw invalid }
            let id = try task(input["taskId"])
            let output = try generated(input["output"])
            guard !output.hasSuffix(".task.json") else { throw invalid }
            try files.access(root, output) { _ in () }
            let (data, type) = try await send(action, id, index, nil, nil)
            try Task.checkCancellation()
            return try save(data, mime: type, root: root, output: output, files: files)
        default: throw invalid
        }
    }

    private static func task(_ value: Any?) throws -> String {
        guard let id = value as? String, id.utf8.count == 19, id.hasPrefix("mj_"),
              id.dropFirst(3).allSatisfy({ "0123456789abcdef".contains($0) }) else { throw invalid }
        return id
    }

    private static func relative(_ value: Any?) throws -> String {
        guard let path = value as? String, !path.isEmpty, !path.contains(":"), !path.contains("\\"),
              path.rangeOfCharacter(from: .controlCharacters) == nil,
              path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
                  !$0.isEmpty && $0 != "." && $0 != ".." && $0.lowercased() != ".qy" && !$0.lowercased().hasPrefix(".qy-stage-")
              }) else { throw denied }
        return path
    }

    private static func generated(_ value: Any?) throws -> String {
        let path = try relative(value)
        guard path.hasPrefix("generated/"), path.split(separator: "/").count == 2 else { throw denied }
        return path
    }

    private static func mimeOf(_ path: String) throws -> String {
        let ext = (path as NSString).pathExtension.lowercased()
        if ext == "jpeg" { return "image/jpeg" }
        if ext == "opus" { return "audio/ogg" }
        guard let mime = formats.first(where: { $0.value == ext })?.key else { throw invalid }
        return mime
    }

    private static func matches(_ data: Data, _ mime: String) -> Bool {
        let head = [UInt8](data.prefix(16))
        guard head.count >= 12 else { return false }
        switch mime {
        case "image/png": return head.starts(with: [137, 80, 78, 71, 13, 10, 26, 10])
        case "image/jpeg": return head.starts(with: [255, 216, 255])
        case "image/gif": return head.starts(with: "GIF8".utf8)
        case "image/webp": return head.starts(with: "RIFF".utf8) && head[8..<12].elementsEqual("WEBP".utf8)
        case "video/mp4", "video/quicktime", "audio/mp4": return head[4..<8].elementsEqual("ftyp".utf8)
        case "video/webm", "video/x-matroska": return head.starts(with: [0x1a, 0x45, 0xdf, 0xa3])
        case "audio/wav": return head.starts(with: "RIFF".utf8) && head[8..<12].elementsEqual("WAVE".utf8)
        case "audio/ogg": return head.starts(with: "OggS".utf8)
        case "audio/flac": return head.starts(with: "fLaC".utf8)
        case "audio/mpeg": return head.starts(with: "ID3".utf8) || (head[0] == 255 && head[1] & 0xe0 == 0xe0)
        case "audio/aac": return head[0] == 255 && head[1] & 0xf6 == 0xf0
        default: return false
        }
    }

    /// 预检与上传都从授权目录描述符逐层打开；分块计算实际上传字节的版本。
    private static func read(_ project: Int32, _ path: String, limit: Int?, append: (Data) -> Void) throws
        -> (mime: String, bytes: Int, version: String) {
        let mime = try mimeOf(path)
        let parts = path.split(separator: "/")
        guard let leaf = parts.last else { throw denied }
        let dir = QYOpenFolder(project, parts.dropLast().joined(separator: "/"))
        guard dir >= 0 else { throw denied }
        defer { close(dir) }
        guard QYEntryKind(dir, String(leaf)) == 1 else { throw denied }
        let fd = openat(dir, String(leaf), O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw denied }
        let reader = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? reader.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_nlink == 1, info.st_mode & S_IFMT == S_IFREG else { throw denied }
        if let limit, info.st_size > Int64(limit) { throw LocalFailure("EFBIG", "参考素材合计超过 200 MiB") }
        var hash = SHA256()
        var count = 0
        while let data = try reader.read(upToCount: 256 * 1024), !data.isEmpty {
            try Task.checkCancellation()
            if count == 0 && !matches(data, mime) { throw invalid }
            count += data.count
            guard Int64(count) <= info.st_size else { throw changed }
            hash.update(data: data)
            append(data)
        }
        guard count > 0, Int64(count) == info.st_size else { throw changed }
        return (mime, count, hash.finalize().map { String(format: "%02x", $0) }.joined())
    }

    private static func multipart(_ project: Int32, _ request: Object, _ inputs: [Object], _ boundary: String) throws -> Data {
        guard Set(request.keys) == ["id", "model", "operation", "prompt", "params", "mimes"],
              let model = request["model"] as? String, !model.isEmpty, !model.contains("://"),
              let operation = request["operation"] as? String,
              ["generate", "edit", "text_to_video", "image_to_video", "first_last_frame", "reference_to_video",
               "video_to_video", "speech"].contains(operation), request["prompt"] is String,
              let params = request["params"] as? Object, let mimes = request["mimes"] as? [String],
              mimes.count == inputs.count, JSONSerialization.isValidJSONObject(request) else { throw invalid }
        for (key, value) in params {
            guard !key.lowercased().contains("url"), value is NSNumber || value is String else { throw invalid }
            if let text = value as? String, text.contains("://") || text.lowercased().hasPrefix("data:") { throw invalid }
        }
        let json = try JSONSerialization.data(withJSONObject: request)
        var body = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"request\"\r\n\r\n".utf8)
        body.append(json)
        var remaining = inputLimit
        for (i, input) in inputs.enumerated() {
            try Task.checkCancellation()
            guard Set(input.keys) == ["role", "path", "version"], let role = input["role"] as? String,
                  ["reference", "first_frame", "last_frame", "audio", "video"].contains(role),
                  let version = input["version"] as? String else { throw invalid }
            let path = try relative(input["path"])
            let mime = try mimeOf(path)
            let category = role == "audio" || role == "video" ? role : "image"
            guard mime == mimes[i], mime.hasPrefix(category + "/") else { throw invalid }
            body.append(Data("\r\n--\(boundary)\r\nContent-Disposition: form-data; name=\"input.\(role)\"; filename=\"blob\"\r\nContent-Type: \(mime)\r\n\r\n".utf8))
            let meta = try read(project, path, limit: remaining) { body.append($0) }
            guard meta.version == version else { throw changed }
            remaining -= meta.bytes
        }
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        return body
    }

    private static func state(_ data: Data, _ id: String) throws -> Object {
        guard let job = try? JSONSerialization.jsonObject(with: data) as? Object,
              job["id"] == nil || job["id"] as? String == id, let status = job["status"] as? String,
              ["queued", "running", "succeeded", "cancelled", "failed", "unknown"].contains(status) else { throw unknown }
        var reply: Object = ["status": status, "id": id]
        if status == "succeeded" {
            guard let cost = job["credits"] as? NSNumber, CFGetTypeID(cost) != CFBooleanGetTypeID(),
                  cost.doubleValue.isFinite, cost.doubleValue >= 0,
                  let count = job["files"] as? NSNumber, CFGetTypeID(count) != CFBooleanGetTypeID(),
                  let files = Int(exactly: count.doubleValue), files > 0 else { throw unknown }
            reply["credits"] = cost
            reply["files"] = files
        }
        if let error = job["error"] as? String { reply["error"] = error }
        if let refunded = job["refunded"] as? Bool { reply["refunded"] = refunded }
        return reply
    }

    /// 起始处的索引在传输中断时仍然可读，必须核对声明的媒体块长度。
    private static func checkContainer(_ data: Data) throws {
        var offset = data.startIndex
        var metadata = false
        var media = false
        while offset < data.endIndex {
            try Task.checkCancellation()
            let left = data.endIndex - offset
            guard left >= 8 else { throw unknown }
            let size = data[offset..<(offset + 4)].reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
            let header = size == 1 ? 16 : 8
            guard left >= header else { throw unknown }
            let length: UInt64
            if size == 1 {
                length = data[(offset + 8)..<(offset + 16)].reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
            } else { length = size == 0 ? UInt64(left) : size }
            guard length >= UInt64(header), length <= UInt64(left) else { throw unknown }
            let kind = data[(offset + 4)..<(offset + 8)]
            if kind.elementsEqual("moov".utf8), length > UInt64(header) { metadata = true }
            if kind.elementsEqual("mdat".utf8), length > UInt64(header) { media = true }
            offset += Int(length)
        }
        guard media && metadata else { throw unknown }
    }

    /// 只接受网关文件响应，按实际格式确定后缀，不解释 JSON 网址或服务器给出的文件名。
    private static func save(_ data: Data, mime: String, root: String, output: String, files: ProjectFiles) throws -> Object {
        let aliases = ["audio/mp3": "audio/mpeg", "audio/x-wav": "audio/wav", "image/jpg": "image/jpeg"]
        let type = aliases[mime.lowercased()] ?? mime.lowercased()
        guard let ext = formats[type], matches(data, type) else { throw unknown }
        if ["video/mp4", "video/quicktime", "audio/mp4"].contains(type) { try checkContainer(data) }
        var result: Object = ["mime": type, "bytes": data.count]
        if type.hasPrefix("image/") {
            guard let src = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetStatus(src).rawValue == 0,
                  let properties = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [String: Any],
                  let width = properties[kCGImagePropertyPixelWidth as String] as? Int, width > 0,
                  let height = properties[kCGImagePropertyPixelHeight as String] as? Int, height > 0 else { throw unknown }
            result["width"] = width
            result["height"] = height
        }
        var n = 1
        while true {
            try Task.checkCancellation()
            let suffix = n == 1 ? "" : "-\(n)"
            let path = "\(output)\(suffix).\(ext)"
            do {
                let version = try files.write(root, path, data: data)
                result["path"] = path
                result["version"] = version
                return result
            } catch let error as LocalFailure where error.code == "EEXIST" { n += 1 }
        }
    }
}
