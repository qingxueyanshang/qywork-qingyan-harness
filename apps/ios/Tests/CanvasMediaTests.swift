// 同一项目上运行真实本机工具和菜单命令。仅替代模型传输，不依赖账号、网络或相册。
import AVFoundation
import Foundation
import XCTest
@testable import QyWork

private actor CanvasTransport: ModelTransport {
    typealias Object = [String: Any]
    private var step = 0
    private let actions = ["create_canvas", "edit_canvas", "read_canvas", "capture_canvas_frame", "export_timeline"]

    func send(body: Data, headers: [String: String], receive: @escaping @Sendable (ModelFrame) -> Void) async throws {
        let request = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? Object)
        let messages = try XCTUnwrap(request["messages"] as? [Object])
        let last = try XCTUnwrap(messages.last)
        guard step <= actions.count else { throw LocalFailure("duplicate", "重复发送") }
        if step == 0 {
            let tools = try XCTUnwrap(request["tools"] as? [Object])
            let names = tools.compactMap { ($0["function"] as? Object)?["name"] as? String }
            XCTAssertTrue(Set(actions).isSubset(of: Set(names)))
        } else {
            XCTAssertEqual(last["tool_call_id"] as? String, "canvas_\(step - 1)")
            let text = try XCTUnwrap(last["content"] as? String)
            XCTAssertFalse(text.contains("/projects/"))
            let reply = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? Object)
            XCTAssertEqual(reply["tool"] as? String, actions[step - 1])
            XCTAssertEqual(reply["status"] as? String, "success", text)
            if step == 3 { XCTAssertTrue(text.contains("成片")) }
        }
        let done = step == actions.count
        let delta: Object
        if done {
            delta = ["content": "画布已保存。"]
        } else {
            var args: Object = ["path": "分镜/镜头.canvas.json"]
            switch step {
            case 1:
                let clips: [Object] = [["path": "素材/镜头.mp4", "in": 1, "out": 2],
                                       ["path": "素材/镜头.mp4", "in": 0, "out": 1]]
                let ops: [Object] = [["op": "add_file", "path": "素材/镜头.mp4"],
                                     ["op": "add_timeline", "name": "成片", "clips": clips]]
                args["ops"] = ops
            case 3: args["node"] = "镜头"; args["at"] = 1
            case 4: args["node"] = "成片"
            default: break
            }
            let json = String(decoding: try JSONSerialization.data(withJSONObject: args), as: UTF8.self)
            delta = ["tool_calls": [["index": 0, "id": "canvas_\(step)", "type": "function",
                                      "function": ["name": actions[step], "arguments": json]]]]
        }
        let frame: Object = ["choices": [["index": 0, "delta": delta, "finish_reason": done ? "stop" : "tool_calls"]],
                             "usage": ["prompt_tokens": 2000, "completion_tokens": 30, "total_tokens": 2030]]
        let data = try JSONSerialization.data(withJSONObject: frame)
        receive(.response(200, ["x-qywork-request-id": "rq_canvas_\(step)"]))
        step += 1
        receive(.bytes(Data("data: ".utf8) + data + Data("\n\ndata: [DONE]\n\n".utf8)))
    }
}

final class CanvasMediaTests: XCTestCase {
    typealias Object = [String: Any]
    private let path = "分镜/镜头.canvas.json"
    private let source = "素材/镜头.mp4"

    private func projectFiles() throws -> ProjectFiles {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        addTeardownBlock { try FileManager.default.removeItem(at: base) }
        return try ProjectFiles(base: base, verifiedScope: "canvas-tests")
    }

    private func movie() throws -> Data {
        try XCTUnwrap(Data(base64Encoded: VideoCodecTests.movie, options: .ignoreUnknownCharacters))
    }

    func testAgentAndMenuShareOriginalCanvasAndPlayableMedia() async throws {
        let files = try projectFiles()
        let model = ["id": "example-text", "protocol": "openai_chat_completions"]
        let engine = try await LocalEngine.open(files: files, selection: model, transport: CanvasTransport()) { _ in }
        let created = try await engine.dispatch(["type": "workspace.create", "name": "剪辑", "model": "example-text"])
        let project = try XCTUnwrap(created as? Object)
        let root = try XCTUnwrap(project["rootPath"] as? String)
        let conversation = try XCTUnwrap(project["conversationId"] as? String)
        let original = try movie()
        try files.write(root, source, data: original)
        let reply = try await engine.dispatch(["type": "message.send", "conversationId": conversation,
                                               "clientRequestId": UUID().uuidString, "content": "将两个片段倒序剪辑后保存画布和成片。"])
        XCTAssertEqual((reply as? Object)?["status"] as? String, "done")
        func menu(_ action: String, node: String = "", version: String = "") async throws -> Object {
            let receipt = try await engine.dispatch(["type": "canvas", "action": action, "requestId": UUID().uuidString,
                                                     "root": root, "path": path, "node": node, "version": version, "at": 1])
            return try XCTUnwrap(receipt as? Object)
        }
        let first = try await menu("read_canvas")
        let cards = try XCTUnwrap(first["cards"] as? [Object])
        XCTAssertEqual(cards.count, 4)
        let video = try XCTUnwrap(cards.first { $0["name"] as? String == "镜头" }?["id"] as? String)
        let timeline = try XCTUnwrap(cards.first { $0["kind"] as? String == "timeline" }?["id"] as? String)
        let version = try XCTUnwrap(first["version"] as? String)
        XCTAssertEqual(version, localDigest(try files.read(root, path)))
        let frame = try await menu("capture_canvas_frame", node: video, version: version)
        XCTAssertEqual(frame["path"] as? String, "generated/镜头_1s-2.png")
        XCTAssertEqual(frame["width"] as? Int, 160)
        XCTAssertEqual(frame["height"] as? Int, 96)
        let png = try files.read(root, "generated/镜头_1s.png")
        XCTAssertTrue(png.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]))
        XCTAssertEqual(try files.read(root, "generated/镜头_1s-2.png"), png)
        do {
            _ = try await menu("export_timeline", node: timeline, version: version)
            XCTFail("不允许使用取帧前的画布版本导出")
        } catch let failure as LocalFailure { XCTAssertEqual(failure.code, "ESTALE") }
        let second = try await menu("export_timeline", node: timeline, version: try XCTUnwrap(frame["version"] as? String))
        XCTAssertEqual(second["path"] as? String, "generated/成片-2.mp4")
        let final = try await menu("read_canvas")
        XCTAssertEqual((final["cards"] as? [Object])?.count, 6)
        try await engine.close()
        let data = try files.read(root, path)
        XCTAssertEqual(second["version"] as? String, localDigest(data))
        let board = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? Object)
        let nodes = try XCTUnwrap(board["nodes"] as? [Object])
        let paths = Set(nodes.compactMap { $0["path"] as? String })
        XCTAssertEqual(paths, [source, "generated/镜头_1s.png", "generated/镜头_1s-2.png", "generated/成片.mp4", "generated/成片-2.mp4"])
        XCTAssertEqual(try files.read(root, source), original)
        let directory = files.directory.appendingPathComponent(String(root.dropFirst()))
        for name in ["成片.mp4", "成片-2.mp4"] {
            let clip = directory.appendingPathComponent("generated/\(name)")
            let tracks = try await AVURLAsset(url: clip).loadTracks(withMediaType: .audio)
            XCTAssertEqual(tracks.count, 1)
            let decoded = try await VideoCodec.frame(from: clip, at: 1.5)
            XCTAssertEqual(decoded.duration, 2, accuracy: 1.0 / 30)
        }
    }

    private func fixture(_ files: ProjectFiles) throws -> (String, Object) {
        let root = try files.createRoot()
        try files.write(root, source, data: movie())
        let token = UUID().uuidString
        let video = #"{"id":"v","type":"file","path":"素材/镜头.mp4","x":0,"y":0,"w":300,"h":169}"#
        let frame = #"{"id":"f","type":"file","path":"generated/\#(token).png","x":348,"y":0,"w":300,"h":169}"#
        let old = #"{"version":1,"nodes":[\#(video)],"edges":[]}"#
        let new = #"{"version":1,"nodes":[\#(video),\#(frame)],"edges":[]}"#
        let version = try files.write(root, path, data: Data(old.utf8))
        return (root, ["root": root, "path": path, "expected": version, "text": new, "token": token,
                       "action": "capture_canvas_frame", "source": source, "at": 1, "label": "1s", "name": "镜头"])
    }

    func testDifferentVideoOrCanvasDuringRenderDoesNotPublish() async throws {
        let files = try projectFiles()
        for changed in [source, path] {
            let (root, command) = try fixture(files)
            let old = try files.read(root, path)
            let other = Data("保留原件".utf8)
            try files.write(root, "generated/镜头_1s.png", data: other)
            let job = try CanvasMedia(command, files: files)
            try await job.render()
            let bytes = try files.read(root, changed)
            var replacement = bytes
            replacement[replacement.count - 1] ^= 1
            try files.write(root, changed, data: replacement, expected: localDigest(bytes))
            XCTAssertThrowsError(try job.publish()) { error in
                XCTAssertEqual((error as? LocalFailure)?.code, "ESTALE")
            }
            XCTAssertEqual(try files.read(root, path), changed == path ? replacement : old)
            XCTAssertEqual(try files.list(root, "generated").count, 1)
            XCTAssertEqual(try files.read(root, "generated/镜头_1s.png"), other)
        }
    }

    func testCancellationBeforePublicationCleansPrivateCopy() async throws {
        let files = try projectFiles()
        let (root, command) = try fixture(files)
        let old = try files.read(root, path)
        let before = try FileManager.default.contentsOfDirectory(atPath: files.directory.path)
        let task = Task {
            let job = try CanvasMedia(command, files: files)
            try await job.render()
            withUnsafeCurrentTask { $0?.cancel() }
            _ = try job.publish()
        }
        do { try await task.value; XCTFail("取消后不能提交") } catch is CancellationError {}
        XCTAssertEqual(try files.read(root, path), old)
        XCTAssertThrowsError(try files.list(root, "generated"))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: files.directory.path), before)
    }

    func testRejectTraversalAndLinksAtInputAndDestination() async throws {
        let files = try projectFiles()
        let (root, command) = try fixture(files)
        let project = files.directory.appendingPathComponent(String(root.dropFirst()))
        let dir = project.appendingPathComponent("素材")
        let manager = FileManager.default
        try manager.createSymbolicLink(at: project.appendingPathComponent("alias"), withDestinationURL: dir)
        try manager.createSymbolicLink(at: project.appendingPathComponent("链接.mp4"),
                                       withDestinationURL: project.appendingPathComponent(source))
        let old = try files.read(root, path)
        for bad in ["/镜头.mp4", "../镜头.mp4", "素材/../镜头.mp4", "a\\b.mp4", ".qy/a.mp4", "alias/镜头.mp4", "链接.mp4"] {
            var input = command
            input["source"] = bad
            do {
                _ = try await CanvasMedia.perform(input, files: files)
                XCTFail("不应读取 \(bad)")
            } catch let failure as LocalFailure { XCTAssertEqual(failure.code, "EACCES") }
        }
        try manager.createSymbolicLink(at: project.appendingPathComponent("generated"), withDestinationURL: dir)
        do {
            _ = try await CanvasMedia.perform(command, files: files)
            XCTFail("不能通过链接提交成片")
        } catch let failure as LocalFailure { XCTAssertEqual(failure.code, "EACCES") }
        XCTAssertEqual(try files.read(root, path), old)
        XCTAssertEqual(try files.list(root, "素材").count, 1)
    }
}
