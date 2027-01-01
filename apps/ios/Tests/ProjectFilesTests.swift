// 覆盖正式项目目录、账号隔离、链接、版本冲突、重开及取消。
import Foundation
import XCTest
@testable import QyWork

final class ProjectFilesTests: XCTestCase {
    private func temporaryDirectory() throws -> URL {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        addTeardownBlock { try FileManager.default.removeItem(at: base) }
        return base
    }

    func testPersistentAccountAndWorkspaceIsolation() throws {
        let base = try temporaryDirectory()
        let first = try ProjectFiles(base: base, verifiedScope: "first")
        let second = try ProjectFiles(base: base, verifiedScope: "second")
        let root = try first.createRoot()
        let other = try first.createRoot()
        let input = Data("清单🍎".utf8)
        let name = "资料/清单.txt"
        let version = try first.write(root, name, data: input)
        try first.write(other, name, data: Data())
        XCTAssertThrowsError(try second.read(root, name))
        XCTAssertThrowsError(try first.write(root, name, data: Data()))
        XCTAssertThrowsError(try first.write(root, name, data: Data(), expected: localDigest(Data())))
        XCTAssertThrowsError(try first.removeEmptyRoot(root))
        let reopened = try ProjectFiles(base: base, verifiedScope: "first")
        XCTAssertEqual(try reopened.read(root, name), input)
        XCTAssertEqual(try first.read(other, name), Data())
        try reopened.write(root, name, data: Data(), expected: version)
        XCTAssertEqual(try first.read(root, name), Data())
        XCTAssertEqual(try first.list(root, "资料"), [["name": "清单.txt", "kind": "file"]])
    }

    func testOnlyVerifiedProjectMemoryCanBeRemoved() throws {
        let files = try ProjectFiles(base: temporaryDirectory(), verifiedScope: "scope")
        let root = try files.createRoot()
        let path = ".agents/memory/units.md"
        let initial = try files.write(root, path, data: Data("单位".utf8))
        let saved = try files.write(root, path, data: Data("单位：箱".utf8), expected: initial)
        let other = try files.write(root, "其他.md", data: Data("保留".utf8))
        XCTAssertThrowsError(try files.removeMemory(root, "其他.md", expected: other))
        XCTAssertThrowsError(try files.removeMemory(root, path, expected: initial))
        XCTAssertEqual(try files.read(root, path), Data("单位：箱".utf8))
        try files.removeMemory(root, path, expected: saved)
        XCTAssertThrowsError(try files.read(root, path))
        XCTAssertEqual(try files.read(root, "其他.md"), Data("保留".utf8))
    }

    func testNoOutsideRootOrSymlink() throws {
        let files = try ProjectFiles(base: temporaryDirectory(), verifiedScope: "scope")
        let root = try files.createRoot()
        let dir = files.directory.appendingPathComponent(String(root.dropFirst()))
        try FileManager.default.createSymbolicLink(at: dir.appendingPathComponent("alias"),
                                                   withDestinationURL: files.directory)
        for path in ["a\0b", "../other", "/a", "alias/data", "test/../../other", ".qy/a", "a\\b"] {
            XCTAssertThrowsError(try files.write(root, path, data: Data()))
            XCTAssertThrowsError(try files.read(root, path))
        }
        XCTAssertThrowsError(try files.list(root, "alias"))
        XCTAssertThrowsError(try files.list("/projects/..", "."))
    }

    func testCancelBeforeCommit() async throws {
        let files = try ProjectFiles(base: temporaryDirectory(), verifiedScope: "scope")
        let root = try files.createRoot()
        let task = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            try files.write(root, "result", data: Data([1]))
        }
        do { _ = try await task.value; XCTFail("取消后不允许提交") } catch is CancellationError {}
        XCTAssertTrue(try files.list(root, "").isEmpty)
    }
}
