import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

/// 仅供测试目标在每次新建的私有目录中操作普通文件。提交前可取消，不覆盖同名文件。
final class ProbeFiles {
    enum Failure: Error { case invalidName, notRegular, io }
    let directory: URL
    private let chunkSize = 4096

    init() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            "QyWorkProbe-" + UUID().uuidString, isDirectory: true
        )
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
    }

    deinit { try? FileManager.default.removeItem(at: directory) }

    private func resolve(_ name: String) throws -> URL {
        guard !name.isEmpty, !name.hasPrefix("."), !name.contains(".."),
              name.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\:\0")) == nil
        else { throw Failure.invalidName }
        return directory.appendingPathComponent(name, isDirectory: false)
    }

    func create(_ name: String, data: Data, progress: (Int) -> Void = { _ in }) throws {
        let target = try resolve(name)
        try Task.checkCancellation()
        let staging = directory.appendingPathComponent("." + UUID().uuidString)
        let descriptor = open(staging.path, O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY, 0o600)
        guard descriptor >= 0 else { throw Failure.io }
        defer { try? FileManager.default.removeItem(at: staging) }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var offset = data.startIndex
        while offset < data.endIndex {
            try Task.checkCancellation()
            let end = min(data.endIndex, offset + chunkSize)
            try file.write(contentsOf: data[offset..<end])
            offset = end
            progress(offset - data.startIndex)
        }
        try file.close()
        try Task.checkCancellation()
        // link 在目的路径已存在时失败，包括符号链接。暂存文件与成品位于同一文件系统。
        guard link(staging.path, target.path) == 0 else { throw Failure.io }
    }

    func read(_ name: String, progress: (Int) -> Void = { _ in }) throws -> Data {
        let target = try resolve(name)
        try Task.checkCancellation()
        let descriptor = open(target.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else { throw Failure.io }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1
        else { throw Failure.notRegular }
        var data = Data()
        while let part = try file.read(upToCount: chunkSize), !part.isEmpty {
            data.append(part)
            progress(data.count)
            try Task.checkCancellation()
        }
        return data
    }
}
