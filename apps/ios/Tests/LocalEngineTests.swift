// 覆盖主目标资源、共享循环、模型分片回执、本机文件、同号去重和关闭重开。
import Foundation
import UIKit
import XCTest
@testable import QyWork

private actor ResponseFixture: ModelTransport, ChargeTransport {
    private(set) var requests = 0
    private(set) var lookups = 0

    func charges(_ body: Data) async throws -> Data {
        let ids = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String])
        XCTAssertEqual(ids.sorted(), ["rq_ios0", "rq_ios1", "rq_ios2"])
        lookups += 1
        let rows = ids.map { ["id": $0, "micro": 1234] as [String: Any] }
        return try JSONSerialization.data(withJSONObject: rows + [rows[0]])
    }
    let marker: String
    init(_ marker: String) { self.marker = marker }

    func send(body: Data, headers: [String: String], receive: @escaping @Sendable (ModelFrame) -> Void) async throws {
        typealias Object = [String: Any]
        let request = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? Object)
        let messages = try XCTUnwrap(request["messages"] as? [Object])
        let last = try XCTUnwrap(messages.last)
        let n = requests
        XCTAssertNotNil(headers["x-qywork-attempt"])
        XCTAssertNotNil(headers["x-qywork-request-group"])
        XCTAssertNotNil(headers["x-qywork-user-input"])
        XCTAssertNil(headers["authorization"])
        let tools = try XCTUnwrap(request["tools"] as? [Object])
        XCTAssertFalse(tools.contains { (($0["function"] as? Object)?["name"] as? String) == "browser_tabs" })
        requests += 1
        func call(_ tool: String, _ input: Object) throws -> Object {
            let args = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
            return ["tool_calls": [["index": 0, "id": "call_\(n)", "type": "function",
                                    "function": ["name": tool, "arguments": args]]]]
        }
        let delta: Object
        switch n {
        case 0:
            XCTAssertFalse(String(decoding: body, as: UTF8.self).contains(marker))
            delta = try call("read_file", ["path": "清单.txt"])
        case 1:
            XCTAssertEqual(last["tool_call_id"] as? String, "call_0")
            let content = try XCTUnwrap(last["content"] as? String)
            guard content.contains(marker) else { throw LocalFailure("receipt", "未收到手机原件内容") }
            delta = try call("write_file", ["mode": "create", "path": "核对单.txt", "content": marker])
        case 2:
            XCTAssertEqual(last["tool_call_id"] as? String, "call_1")
            XCTAssertTrue((last["content"] as? String)?.contains("核对单.txt") == true)
            delta = ["content": "完成"]
        default: throw LocalFailure("duplicate", "重复发送")
        }
        let frame: Object = ["choices": [["index": 0, "delta": delta, "finish_reason": n == 2 ? "stop" : "tool_calls"]],
                             "usage": ["prompt_tokens": 1000, "completion_tokens": 10, "total_tokens": 1010]]
        let json = String(decoding: try JSONSerialization.data(withJSONObject: frame), as: UTF8.self)
        let bytes = Data("data: \(json)\r\n\r\ndata: [DONE]\n\n".utf8)
        receive(.response(200, ["x-qywork-request-id": "rq_ios\(n)"]))
        for start in stride(from: 0, to: bytes.count, by: 7) {
            try Task.checkCancellation()
            receive(.bytes(bytes.subdata(in: start..<min(bytes.count, start + 7))))
        }
    }
}

private actor DocumentFixture: ModelTransport {
    typealias Object = [String: Any]
    private(set) var requests = 0

    func send(body: Data, headers: [String: String], receive: @escaping @Sendable (ModelFrame) -> Void) async throws {
        let request = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? Object)
        let messages = try XCTUnwrap(request["messages"] as? [Object])
        let last = try XCTUnwrap(messages.last)
        let n = requests
        requests += 1
        if n == 0 {
            let tools = try XCTUnwrap(request["tools"] as? [Object])
            let names = Set(tools.compactMap { ($0["function"] as? Object)?["name"] as? String })
            XCTAssertEqual(names.filter { $0.hasPrefix("browser_") }.count, 7)
            XCTAssertTrue(names.isSuperset(of: ["read_office_guide", "read_office", "write_office"]))
            XCTAssertFalse(names.contains("run_command"))
        }
        let rows: [[Any]] = [[2, 3, ["formula": "A1*B1"]]]
        let sheet: Object = ["name": "统计", "rows": rows]
        let calls: [(String, Object, String)] = [
            ("browser_tabs", ["action": "list"], "0 个标签页"),
            ("read_office_guide", ["format": "docx"], "paragraphs"),
            ("write_office", ["path": "原件.docx", "paragraphs": ["门店报告"]], "原件.docx"),
            ("read_office", ["path": "原件.docx"], "门店报告"),
            ("read_office_guide", ["format": "pptx"], "slides"),
            ("write_office", ["path": "说明.pptx", "slides": [["title": "进货明细"]]], "说明.pptx"),
            ("read_office", ["path": "说明.pptx"], "进货明细"),
            ("read_office_guide", ["format": "xlsx"], "sheets"),
            ("write_office", ["path": "明细.xlsx", "sheets": [sheet]], "明细.xlsx"),
            ("read_office", ["path": "明细.xlsx"], "缓存：6"),
            ("write_office", ["path": "明细.xlsx", "edits": [["target": "统计!B1", "value": 5] as Object]], "明细.xlsx"),
            ("read_office", ["path": "明细.xlsx"], "缓存：10"),
        ]
        guard n <= calls.count else { throw LocalFailure("duplicate", "重复请求") }
        if n > 0 {
            XCTAssertEqual(last["tool_call_id"] as? String, "op_\(n - 1)")
            let content = try XCTUnwrap(last["content"] as? String)
            XCTAssertTrue(content.contains(calls[n - 1].2), "第 \(n) 项工具回执：\(content.prefix(450))")
        }
        let delta: Object
        if n < calls.count {
            let (name, input, _) = calls[n]
            let args = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
            delta = ["tool_calls": [["index": 0, "id": "op_\(n)", "type": "function",
                                      "function": ["name": name, "arguments": args]]]]
        } else { delta = ["content": "已核对"] }
        let finish = n == calls.count ? "stop" : "tool_calls"
        let frame: Object = ["choices": [["index": 0, "delta": delta, "finish_reason": finish]],
                             "usage": ["prompt_tokens": 2000, "completion_tokens": 30, "total_tokens": 2030]]
        let data = try JSONSerialization.data(withJSONObject: frame)
        receive(.response(200, ["x-qywork-request-id": "rq_tools\(n)"]))
        receive(.bytes(Data("data: ".utf8) + data + Data("\n\ndata: [DONE]\n\n".utf8)))
    }
}

private struct PendingTransport: ModelTransport {
    let started: XCTestExpectation
    let cancelled: XCTestExpectation

    func send(body: Data, headers: [String: String], receive: @escaping @Sendable (ModelFrame) -> Void) async throws {
        started.fulfill()
        do { try await Task.sleep(nanoseconds: 60_000_000_000) }
        catch is CancellationError { cancelled.fulfill(); throw CancellationError() }
        throw LocalFailure("timeout", "未收到中止信号")
    }
}

private final class EventRecord: @unchecked Sendable {
    private let lock = NSLock()
    private var names: [String] = []
    func record(_ event: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        if let name = event["type"] as? String { names.append(name) }
    }
    func count(_ name: String) -> Int {
        lock.lock()
        defer { lock.unlock() }
        return names.filter { $0 == name }.count
    }
}

final class LocalEngineTests: XCTestCase {
    @MainActor
    func testBrowserAndDocumentsThroughMainRuntime() async throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: base) }
        let files = try ProjectFiles(base: base, verifiedScope: UUID().uuidString)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let window = UIWindow(windowScene: scene)
        let presenter = UIViewController()
        window.rootViewController = presenter
        window.isHidden = false
        var scope: BrowserScope?
        let page = try LocalBrowser(files: files, presenter: presenter) { workspace, conversation in
            guard let scope, scope.workspace == workspace, scope.conversation == conversation else { return nil }
            return scope.root
        }
        defer { page.invalidate(); window.isHidden = true }
        let mock = DocumentFixture()
        let model = ["id": "example-text", "protocol": "openai_chat_completions"]
        let engine = try await LocalEngine.open(files: files, selection: model, transport: mock, browser: { page }) { _ in }
        let created = try await engine.dispatch(["type": "workspace.create", "name": "文档", "model": model["id"]!])
        let project = try XCTUnwrap(created as? LocalEngine.Object)
        let root = try XCTUnwrap(project["rootPath"] as? String)
        let conversation = try XCTUnwrap(project["conversationId"] as? String)
        scope = BrowserScope(workspace: try XCTUnwrap(project["workspaceId"] as? String), conversation: conversation, root: root)
        let reply = try await engine.dispatch(["type": "message.send", "conversationId": conversation,
                                               "clientRequestId": UUID().uuidString, "content": "核对标签页与门店资料。"])
        try await engine.close()
        let count = await mock.requests
        XCTAssertEqual(count, 13)
        XCTAssertEqual((reply as? LocalEngine.Object)?["status"] as? String, "done")
        for path in ["原件.docx", "说明.pptx", "明细.xlsx"] {
            XCTAssertEqual(try files.read(root, path).prefix(4), Data([80, 75, 3, 4]))
        }
    }

    func testInterruptReachesPendingTransport() async throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: base) }
        let files = try ProjectFiles(base: base, verifiedScope: "fixture")
        let start = expectation(description: "模型请求等待响应")
        let stop = expectation(description: "原生传输已取消")
        let transport = PendingTransport(started: start, cancelled: stop)
        let model = ["id": "example-text", "protocol": "openai_chat_completions"]
        let engine = try await LocalEngine.open(files: files, selection: model, transport: transport) { _ in }
        let created = try await engine.dispatch(["type": "workspace.create", "name": "取消测试", "model": model["id"]!])
        let project = try XCTUnwrap(created as? [String: Any])
        let conversation = try XCTUnwrap(project["conversationId"] as? String)
        let task = Task {
            try await engine.dispatch(["type": "message.send", "conversationId": conversation,
                                       "clientRequestId": UUID().uuidString, "content": "核对清单"]) as? [String: Any]
        }
        await fulfillment(of: [start], timeout: 10)
        let result = try await engine.dispatch(["type": "conversation.interrupt", "conversationId": conversation])
        XCTAssertEqual((result as? [String: Any])?["interrupted"] as? Bool, true)
        await fulfillment(of: [stop], timeout: 10)
        let run = try await task.value
        XCTAssertEqual(run?["status"] as? String, "interrupted")
        XCTAssertEqual(run?["stopReason"] as? String, "user_interrupt")
        try await engine.close()
    }

    func testRealLoopReceiptsAndRecovery() async throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: base) }
        let files = try ProjectFiles(base: base, verifiedScope: "fixture")
        let marker = UUID().uuidString
        let mock = ResponseFixture(marker)
        let events = EventRecord()
        let model = ["id": "example-text", "protocol": "openai_chat_completions"]
        let engine = try await LocalEngine.open(files: files, selection: model, transport: mock) { events.record($0) }
        let created = try await engine.dispatch(["type": "workspace.create", "name": "本机", "model": model["id"]!])
        let project = try XCTUnwrap(created as? [String: Any])
        let root = try XCTUnwrap(project["rootPath"] as? String)
        let conversation = try XCTUnwrap(project["conversationId"] as? String)
        try files.write(root, "清单.txt", data: Data(marker.utf8))
        let request = UUID().uuidString
        let command = ["type": "message.send", "conversationId": conversation,
                       "clientRequestId": request, "content": "根据清单生成核对单，保留原件。"]
        let reply = try await engine.dispatch(command) as? [String: Any]
        XCTAssertEqual(reply?["status"] as? String, "done")
        let run = try XCTUnwrap(reply?["runId"] as? String)
        XCTAssertEqual(events.count("tool.finished"), 2)
        XCTAssertEqual(events.count("run.finished"), 1)
        try await engine.close()
        let reopened = try await LocalEngine.open(files: files, selection: model, transport: mock) { events.record($0) }
        let lookup = try await reopened.dispatch(["type": "run.lookup", "conversationId": conversation,
                                                  "clientRequestId": request]) as? [String: Any]
        XCTAssertEqual(lookup?["runId"] as? String, run)
        XCTAssertEqual(lookup?["stopReason"] as? String, "completed")
        let list = try await reopened.dispatch(["type": "workspace.list"]) as? LocalEngine.Object
        let projects = try XCTUnwrap(list?["workspaces"] as? [LocalEngine.Object])
        XCTAssertEqual(projects.count, 1)
        let workspace = try XCTUnwrap(projects.first?["workspaceId"] as? String)
        let snapshot = try await reopened.dispatch(["type": "workspace.open", "workspaceId": workspace,
                                                     "conversationId": conversation]) as? LocalEngine.Object
        XCTAssertEqual(snapshot?["rootPath"] as? String, root)
        let history = try XCTUnwrap(snapshot?["history"] as? LocalEngine.Object)
        let runs = try XCTUnwrap(history["runs"] as? [LocalEngine.Object])
        XCTAssertEqual(runs.first?["id"] as? String, run)
        let usage = try XCTUnwrap(runs.first?["usage"] as? LocalEngine.Object)
        XCTAssertEqual(usage["currency"] as? String, "CREDIT")
        XCTAssertEqual(try XCTUnwrap(usage["cost"] as? Double), 0.003702, accuracy: 0.0000001)
        let duplicate = try await reopened.dispatch(command) as? [String: Any]
        XCTAssertEqual(duplicate?["runId"] as? String, run)
        let count = await mock.requests
        XCTAssertEqual(count, 3)
        let lookups = await mock.lookups
        XCTAssertEqual(lookups, 1)
        XCTAssertEqual(try files.read(root, "清单.txt"), Data(marker.utf8))
        XCTAssertEqual(try files.read(root, "核对单.txt"), Data(marker.utf8))
        try await reopened.close()
    }
}
