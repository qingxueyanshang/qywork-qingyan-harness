// 覆盖受限文件的创建、读取、越界、取消与清理，以及进程内脚本和 SQLite 提交与回滚。
import Foundation
import XCTest

final class ProbeTests: XCTestCase {
    private let payload = Data((0..<16385).map { UInt8(truncatingIfNeeded: $0) })

    func testRoundTripAndCleanup() throws {
        let directory: URL
        do {
            let files = try ProbeFiles()
            directory = files.directory
            try files.create("样本.dat", data: payload)
            XCTAssertThrowsError(try files.create("样本.dat", data: Data()))
            XCTAssertEqual(try files.read("样本.dat"), payload)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    func testRejectsEscapeAndLinks() throws {
        let files = try ProbeFiles()
        let other = try ProbeFiles()
        try other.create("other", data: payload)
        let outside = other.directory.appendingPathComponent("other")
        for name in ["", ".", "..", "../other", "nested/name", "a\\b", "x\0y", outside.path] {
            XCTAssertThrowsError(try files.create(name, data: Data()))
            XCTAssertThrowsError(try files.read(name))
        }
        try FileManager.default.createSymbolicLink(at: files.directory.appendingPathComponent("alias"),
                                                   withDestinationURL: outside)
        XCTAssertThrowsError(try files.read("alias"))
        XCTAssertThrowsError(try files.create("alias", data: Data()))
        XCTAssertEqual(try other.read("other"), payload)
    }

    func testCancelDuringWriteLeavesNoPartialFile() async throws {
        let files = try ProbeFiles()
        let bytes = payload
        let operation = Task {
            try files.create("partial", data: bytes) { count in
                XCTAssertGreaterThan(count, 0)
                XCTAssertLessThan(count, bytes.count)
                withUnsafeCurrentTask { $0?.cancel() }
            }
        }
        do {
            try await operation.value
            XCTFail("取消后不应提交文件")
        } catch is CancellationError {}
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: files.directory.path), [])
        try files.create("partial", data: bytes)
        XCTAssertEqual(try files.read("partial"), bytes)
    }

    func testCancelDuringReadPreservesOriginal() async throws {
        let files = try ProbeFiles()
        try files.create("data", data: payload)
        let operation = Task {
            try files.read("data") { _ in withUnsafeCurrentTask { $0?.cancel() } }
        }
        do {
            _ = try await operation.value
            XCTFail("取消后不应交付部分内容")
        } catch is CancellationError {}
        XCTAssertEqual(try files.read("data"), payload)
    }

    func testScriptRunsInFreshContext() throws {
        XCTAssertEqual(try RuntimeProbe.scriptSum(), 26)
    }

    func testSQLiteReopensCommittedRowsOnly() throws {
        XCTAssertEqual(try RuntimeProbe.persistedSum(), 26)
    }
}
