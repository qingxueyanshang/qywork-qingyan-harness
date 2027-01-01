import CryptoKit
import Darwin
import Foundation

struct LocalFailure: LocalizedError {
    let code: String
    let message: String
    var errorDescription: String? { message }

    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }

    static func check(_ status: Int32) throws {
        switch status {
        case 0: return
        case EEXIST: throw LocalFailure("EEXIST", "文件已存在")
        case ENOENT: throw LocalFailure("ENOENT", "目录或文件不存在")
        case ESTALE: throw LocalFailure("ESTALE", "文件版本已变化")
        case ECANCELED: throw LocalFailure("ECANCELED", "操作已取消")
        case EACCES, EPERM, ELOOP, ENOTDIR: throw LocalFailure("EACCES", "不允许访问此路径")
        case ENOSPC: throw LocalFailure("ENOSPC", "存储空间不足")
        case EINPROGRESS: throw LocalFailure("EINPROGRESS", "文件已提交，持久化结果未确认")
        default: throw LocalFailure("EIO", "本机存储操作失败（\(status)）")
        }
    }
}

func localDigest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

private func cancelled(_: UnsafeMutableRawPointer?) -> Int32 { Task.isCancelled ? 1 : 0 }

/// 账号目录和项目标识均由宿主确定，物理路径不进入工具回执。
final class ProjectFiles: @unchecked Sendable {
    let directory: URL
    private let projects: Int32
    private let lock = NSLock()
    private let prefix = "/projects/"

    init(base: URL, verifiedScope: String) throws {
        guard !verifiedScope.isEmpty else { throw LocalFailure("EACCES", "未验证账号") }
        let manager = FileManager.default
        let folder = base.appendingPathComponent(localDigest(Data(verifiedScope.utf8)), isDirectory: true)
        try manager.createDirectory(at: folder, withIntermediateDirectories: true,
                                    attributes: [.posixPermissions: 0o700, .protectionKey: FileProtectionType.complete])
        let account = open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard account >= 0 else { throw LocalFailure("EACCES", "无法打开账号目录") }
        defer { close(account) }
        if mkdirat(account, "projects", 0o700) != 0 && errno != EEXIST { try LocalFailure.check(errno) }
        let fd = QYOpenFolder(account, "projects")
        guard fd >= 0 else { throw LocalFailure("EACCES", "无法打开项目目录") }
        directory = folder
        projects = fd
    }

    deinit { close(projects) }

    func createRoot() throws -> String {
        let id = UUID().uuidString.lowercased()
        guard mkdirat(projects, id, 0o700) == 0 else { throw LocalFailure("EIO", "无法创建项目目录") }
        return prefix + id
    }

    private func identifier(_ root: String) throws -> String {
        let id = String(root.dropFirst(prefix.count))
        guard root.hasPrefix(prefix), UUID(uuidString: id)?.uuidString.lowercased() == id else {
            throw LocalFailure("EACCES", "无效的项目标识")
        }
        return id
    }

    func removeEmptyRoot(_ root: String) throws {
        let id = try identifier(root)
        lock.lock()
        defer { lock.unlock() }
        if unlinkat(projects, id, AT_REMOVEDIR) != 0 { try LocalFailure.check(errno) }
    }

    /// 文件描述符只在持锁期间有效，供同项目内的原件与画布提交使用。
    func access<T>(_ root: String, _ path: String, _ body: (Int32) throws -> T) throws -> T {
        guard !path.utf8.contains(0) else { throw LocalFailure("EACCES", "无效的文件名") }
        let id = try identifier(root)
        lock.lock()
        defer { lock.unlock() }
        try Task.checkCancellation()
        let fd = QYOpenFolder(projects, id)
        guard fd >= 0 else { throw LocalFailure("ENOENT", "本机项目不可用") }
        defer { close(fd) }
        return try body(fd)
    }

    func read(_ root: String, _ path: String) throws -> Data {
        try access(root, path) { fd in
            var size = 0
            var bytes: UnsafeMutablePointer<UInt8>?
            try LocalFailure.check(QYReadFile(fd, path, &bytes, &size, cancelled, nil))
            guard let bytes else { throw LocalFailure("EIO", "文件读取失败") }
            return Data(bytesNoCopy: bytes, count: size, deallocator: .free)
        }
    }

    @discardableResult
    func write(_ root: String, _ path: String, data: Data, expected: String? = nil) throws -> String {
        if let expected, expected.utf8.count != 64 || !expected.allSatisfy(\.isHexDigit) {
            throw LocalFailure("ESTALE", "文件版本无效")
        }
        let version = localDigest(data)
        try access(root, path) { fd in
            try data.withUnsafeBytes { bytes in
                func commit(_ hash: UnsafePointer<CChar>?) throws {
                    try LocalFailure.check(QYWriteFile(fd, path, bytes.bindMemory(to: UInt8.self).baseAddress,
                                                       bytes.count, hash, cancelled, nil))
                }
                if let expected { try expected.withCString { try commit($0) } }
                else { try commit(nil) }
            }
        }
        return version
    }

    func removeMemory(_ root: String, _ path: String, expected: String) throws {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == ".agents", parts[1] == "memory", parts[2].hasSuffix(".md"),
              expected.utf8.count == 64 else { throw LocalFailure("EACCES", "只允许删除已核对的项目记忆") }
        try access(root, path) { fd in
            try LocalFailure.check(QYRemoveFile(fd, path, expected, cancelled, nil))
        }
    }

    func list(_ root: String, _ path: String) throws -> [[String: String]] {
        try access(root, path) { fd in
            let folder = QYOpenFolder(fd, path)
            guard folder >= 0 else { throw LocalFailure("EACCES", "无法读取目录") }
            guard let stream = fdopendir(folder) else {
                close(folder)
                throw LocalFailure("EIO", "无法列出目录内容")
            }
            defer { closedir(stream) }
            var entries = [[String: String]]()
            while true {
                try Task.checkCancellation()
                errno = 0
                guard var entry = readdir(stream)?.pointee else { try LocalFailure.check(errno); break }
                let name = withUnsafeBytes(of: &entry.d_name) { bytes in
                    String(decoding: bytes.prefix { $0 != 0 }, as: UTF8.self)
                }
                let kind = QYEntryKind(folder, name)
                if kind > 0 { entries.append(["name": name, "kind": kind == 1 ? "file" : "dir"]) }
            }
            return entries.sorted { $0["name"]! < $1["name"]! }
        }
    }
}
