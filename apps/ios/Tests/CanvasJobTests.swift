// 覆盖本机文件、multipart、原任务回执、下载重名、越界、取消和按版本清理。替换传输，不连接网关。
import Foundation
import XCTest
@testable import QyWork

final class CanvasJobTests: XCTestCase {
    typealias Object = [String: Any]
    private let taskId = "mj_0123456789abcdef"
    private let path = "原件/素材.png"

    private func project() throws -> (ProjectFiles, String, Data) {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        addTeardownBlock { try FileManager.default.removeItem(at: base) }
        let files = try ProjectFiles(base: base, verifiedScope: "canvas-job")
        let root = try files.createRoot()
        let png = try XCTUnwrap(Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAAEUlEQVR4nGP8z4ACmFC5GHwAL5EBBdDJ+bEAAAAASUVORK5CYII="))
        try files.write(root, path, data: png)
        return (files, root, png)
    }

    private func offline(_ input: Object, files: ProjectFiles) async throws -> Object {
        try await CanvasJob.run(input, files: files) { _, _, _, _, _ in
            XCTFail("请求不应离开本机")
            throw LocalFailure("unexpected", "意外的请求")
        }
    }

    private func submission(_ root: String, version: String) -> Object {
        let request: Object = ["id": taskId, "model": "example-image", "operation": "edit", "prompt": "晴天",
                               "params": ["n": 1], "mimes": ["image/png"]]
        return ["root": root, "action": "submit", "request": request,
                "inputs": [["role": "reference", "path": path, "version": version]]]
    }

    func testOnlyGatewayNotFoundConfirmsMissingTask() {
        XCTAssertFalse(GatewayTransport.jobMissing(Data("<html>404</html>".utf8)))
        XCTAssertFalse(GatewayTransport.jobMissing(Data(#"{"type":"error","error":{"code":"route_missing"}}"#.utf8)))
        XCTAssertTrue(GatewayTransport.jobMissing(Data(#"{"type":"error","error":{"code":"not_found"}}"#.utf8)))
    }

    func testSubmissionUsesInspectedBytesAndOnlyTheOriginalTaskId() async throws {
        let (files, root, png) = try project()
        let info = try await offline(["root": root, "action": "inspect", "path": path], files: files)
        XCTAssertEqual(info["mime"] as? String, "image/png")
        XCTAssertEqual(info["bytes"] as? Int, png.count)
        XCTAssertEqual(info["version"] as? String, localDigest(png))
        let input = submission(root, version: localDigest(png))
        let ack = try await CanvasJob.run(input, files: files) { action, id, index, body, type in
            XCTAssertEqual(action, "submit")
            XCTAssertEqual(id, self.taskId)
            XCTAssertNil(index)
            let boundary = try XCTUnwrap(type?.components(separatedBy: "boundary=").last)
            let bytes = try XCTUnwrap(body)
            let first = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"request\"\r\n\r\n".utf8)
            let part = Data("\r\n--\(boundary)\r\nContent-Disposition: form-data; name=\"input.reference\"; filename=\"blob\"\r\nContent-Type: image/png\r\n\r\n".utf8)
            let mark = try XCTUnwrap(bytes.range(of: part))
            XCTAssertTrue(bytes.starts(with: first))
            let sent = try JSONSerialization.jsonObject(with: bytes.subdata(in: first.count..<mark.lowerBound))
            XCTAssertEqual(sent as? NSDictionary, input["request"] as? NSDictionary)
            XCTAssertEqual(bytes.subdata(in: mark.upperBound..<bytes.count), png + Data("\r\n--\(boundary)--\r\n".utf8))
            return (try JSONSerialization.data(withJSONObject: ["id": id]), "application/json")
        }
        XCTAssertEqual(ack["id"] as? String, taskId)
        var changed = png
        changed[changed.count - 1] ^= 1
        try files.write(root, path, data: changed, expected: localDigest(png))
        do { _ = try await offline(input, files: files); XCTFail("不应提交已更换的原件") }
        catch let error as LocalFailure { XCTAssertEqual(error.code, "ESTALE") }
    }

    func testUntrustedAddressesRolesAndPathsCannotStartRequests() async throws {
        let (files, root, png) = try project()
        let original = submission(root, version: localDigest(png))
        var url = original
        var request = try XCTUnwrap(url["request"] as? Object)
        request["params"] = ["source_url": "https://example.invalid/source"]
        url["request"] = request
        var role = original
        role["inputs"] = [["role": "reference\r\nX: a", "path": path, "version": localDigest(png)]]
        let bad: [Object] = [url, role,
            ["action": "inspect", "root": root, "path": "../outside.png"],
            ["action": "cancel", "root": root, "taskId": "mj_0123456789abcde/"],
            ["action": "status", "root": root, "taskId": taskId, "url": "https://example.invalid/"],
            ["action": "download", "root": root, "taskId": taskId, "output": "generated/../outside", "index": 0],
            ["action": "download", "root": root, "taskId": taskId, "output": "generated/a", "index": -1],
            ["action": "remove", "root": root, "path": path, "expected": localDigest(png)]]
        for input in bad {
            do { _ = try await offline(input, files: files); XCTFail("参数不应被接受") }
            catch let error as LocalFailure { XCTAssertTrue(["EACCES", "invalid"].contains(error.code)) }
        }
        XCTAssertEqual(try files.read(root, path), png)
    }

    func testTerminalStatusHasNoDownloadAddressAndIsNotInferredFromHTTP() async throws {
        let (files, root, _) = try project()
        for op in ["status", "cancel"] {
            let input: Object = ["root": root, "action": op, "taskId": taskId]
            let state = try await CanvasJob.run(input, files: files) { action, id, index, body, _ in
                XCTAssertEqual(action, op)
                XCTAssertEqual(id, self.taskId)
                XCTAssertNil(index)
                XCTAssertNil(body)
                let job: Object = ["status": "succeeded", "files": 1, "credits": 0.125, "url": "https://example.invalid/"]
                return (try JSONSerialization.data(withJSONObject: job), "application/json")
            }
            XCTAssertEqual(state["status"] as? String, "succeeded")
            XCTAssertEqual(state["credits"] as? Double, 0.125)
            XCTAssertNil(state["url"])
            do {
                _ = try await CanvasJob.run(input, files: files) { _, _, _, _, _ in
                    (Data(#"{"id":"mj_1111111111111111","status":"cancelled"}"#.utf8), "application/json")
                }
                XCTFail("不能接受其他任务的答复")
            } catch let error as LocalFailure { XCTAssertEqual(error.code, "unknown") }
        }
    }

    func testDownloadIsExclusiveAndOnlyOriginalRecordCanBeRemoved() async throws {
        let (files, root, png) = try project()
        let target = "generated/" + taskId
        let record = target + ".task.json"
        let first = try files.write(root, record, data: Data("原记录".utf8))
        try files.write(root, target + ".png", data: Data("同名".utf8))
        let input: Object = ["root": root, "action": "download", "taskId": taskId, "index": 0, "output": target]
        let saved = try await CanvasJob.run(input, files: files) { action, id, index, _, _ in
            XCTAssertEqual(action, "download")
            XCTAssertEqual(id, self.taskId)
            XCTAssertEqual(index, 0)
            return (png, "image/png")
        }
        XCTAssertEqual(saved["path"] as? String, target + "-2.png")
        XCTAssertEqual(saved["version"] as? String, localDigest(png))
        XCTAssertEqual(saved["width"] as? Int, 5)
        XCTAssertEqual(saved["height"] as? Int, 3)
        XCTAssertEqual(try files.read(root, target + ".png"), Data("同名".utf8))
        XCTAssertEqual(try files.read(root, target + "-2.png"), png)
        var remove: Object = ["root": root, "action": "remove", "path": record, "expected": first]
        let second = try files.write(root, record, data: Data("新记录".utf8), expected: first)
        do { _ = try await offline(remove, files: files); XCTFail("过期记录不能删除") }
        catch let error as LocalFailure { XCTAssertEqual(error.code, "ESTALE") }
        remove["expected"] = second
        let receipt = try await offline(remove, files: files)
        XCTAssertEqual(receipt["removed"] as? Bool, true)
        XCTAssertThrowsError(try files.read(root, record))
    }

    func testTruncatedMovieNotPublishedAndOriginalCanBeRetrieved() async throws {
        let (files, root, _) = try project()
        let movie = try XCTUnwrap(Data(base64Encoded: VideoCodecTests.movie, options: .ignoreUnknownCharacters))
        let input: Object = ["root": root, "action": "download", "taskId": taskId, "index": 1, "output": "generated/视频"]
        do {
            _ = try await CanvasJob.run(input, files: files) { _, _, _, _, _ in
                (Data(movie.dropLast(100)), "video/mp4")
            }
            XCTFail("不能交付仅有索引完整的截断视频")
        } catch let error as LocalFailure { XCTAssertEqual(error.code, "unknown") }
        XCTAssertThrowsError(try files.list(root, "generated"))
        let saved = try await CanvasJob.run(input, files: files) { action, id, index, _, _ in
            XCTAssertEqual(action, "download")
            XCTAssertEqual(id, self.taskId)
            XCTAssertEqual(index, 1)
            return (movie, "video/mp4")
        }
        XCTAssertEqual(saved["path"] as? String, "generated/视频.mp4")
        XCTAssertEqual(try files.read(root, "generated/视频.mp4"), movie)
    }

    func testCancelledOrInvalidResponseDoesNotPublish() async throws {
        let (files, root, png) = try project()
        let input: Object = ["root": root, "action": "download", "taskId": taskId, "index": 0, "output": "generated/成片"]
        let cancelled = Task {
            _ = try await CanvasJob.run(input, files: files) { _, _, _, _, _ in
                withUnsafeCurrentTask { $0?.cancel() }
                return (png, "image/png")
            }
        }
        do { try await cancelled.value; XCTFail("取消后不能写入") } catch is CancellationError {}
        do {
            _ = try await CanvasJob.run(input, files: files) { _, _, _, _, _ in
                (Data(#"{"url":"https://example.invalid/"}"#.utf8), "video/mp4")
            }
            XCTFail("不能接受仅给出网址的响应")
        } catch let error as LocalFailure { XCTAssertEqual(error.code, "unknown") }
        XCTAssertThrowsError(try files.list(root, "generated"))
    }
}
