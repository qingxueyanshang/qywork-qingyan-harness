// 覆盖主应用 LocalEngine、Local/browser.ts、七项共用工具、WebKit 委托及项目原件。
import UIKit
import WebKit
import XCTest
@testable import QyWork

/// 仅代替模型服务。后续调用必须使用上一笔模型请求中的真实回执，不能从宿主取得元素编号。
@MainActor
private final class BrowserRunTransport: ModelTransport {
    typealias Call = (name: String, args: BrowserObject)
    let browser: LocalBrowser
    let address: String
    let live: Bool
    let source = "资料/原件 #%.bin"
    let destination = "资料/下载.html"
    let marker = UUID().uuidString
    let secret = UUID().uuidString
    private var tab = ""
    private var batch = ""
    private var select = ""
    private var upload = ""
    private var download = ""
    private var submit = ""
    private var previous = ""
    private var originalDocument = ""
    private var step = 0
    private(set) var completed = Set<String>()
    private(set) var uploaded = false
    private(set) var saved = false
    private(set) var finishedTurns = 0

    init(browser: LocalBrowser, address: String, live: Bool) {
        self.browser = browser
        self.address = address
        self.live = live
    }

    func send(body: Data, headers: [String: String], receive: @escaping @Sendable (ModelFrame) -> Void) async throws {
        let request = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? BrowserObject)
        let messages = try XCTUnwrap(request["messages"] as? [BrowserObject])
        let last = try XCTUnwrap(messages.last)
        var receipt: BrowserObject = [:]
        if last["role"] as? String == "user" {
            XCTAssertTrue(step == 0 || step == 13)
            let tools = try XCTUnwrap(request["tools"] as? [BrowserObject])
            let names = tools.compactMap { ($0["function"] as? BrowserObject)?["name"] as? String }
            XCTAssertEqual(Set(names.filter { $0.hasPrefix("browser_") }), BrowserRunTests.names)
        } else {
            XCTAssertEqual(last["role"] as? String, "tool")
            XCTAssertEqual(last["tool_call_id"] as? String, "web_\(step - 1)")
            let text = try XCTUnwrap(last["content"] as? String)
            XCTAssertFalse(text.contains("/projects/"))
            XCTAssertFalse(text.contains("browser-transfer"))
            XCTAssertFalse(text.contains(secret))
            receipt = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? BrowserObject)
            XCTAssertEqual(receipt["tool"] as? String, previous)
            completed.insert(previous)
        }
        let next = try await advance(receipt)
        let delta: BrowserObject
        if let next {
            previous = next.name
            let args = String(decoding: try JSONSerialization.data(withJSONObject: next.args), as: UTF8.self)
            delta = ["tool_calls": [["index": 0, "id": "web_\(step)", "type": "function",
                                      "function": ["name": next.name, "arguments": args]]]]
        } else {
            finishedTurns += 1
            delta = ["content": "网页检查结束。"]
        }
        let finish = next == nil ? "stop" : "tool_calls"
        let frame: BrowserObject = ["choices": [["index": 0, "delta": delta, "finish_reason": finish]],
                                    "usage": ["prompt_tokens": 2000, "completion_tokens": 30, "total_tokens": 2030]]
        let data = try JSONSerialization.data(withJSONObject: frame)
        receive(.response(200, ["x-qywork-request-id": "rq_web_\(step)"]))
        step += 1
        receive(.bytes(Data("data: ".utf8) + data + Data("\n\ndata: [DONE]\n\n".utf8)))
    }

    private func advance(_ reply: BrowserObject) async throws -> Call? {
        let result = reply["result"] as? BrowserObject ?? [:]
        let summary = reply["summary"] as? String ?? ""
        func success() {
            XCTAssertEqual(reply["status"] as? String, "success", "\(previous)：\(summary.prefix(180))")
        }
        func refusal(_ kind: String) {
            XCTAssertEqual(reply["status"] as? String, "failure")
            XCTAssertEqual(reply["error_kind"] as? String, kind, "\(previous)：\(summary.prefix(180))")
            XCTAssertEqual(reply["executed"] as? Bool, false)
        }
        func ref(_ tag: String, _ name: String) throws -> String {
            let elements = try XCTUnwrap(result["elements"] as? [BrowserObject])
            let match = elements.first { $0["tag"] as? String == tag && $0["name"] as? String == name }
            return try XCTUnwrap(match?["ref"] as? String, "未取得 \(tag) \(name)")
        }
        if step == 0 { return ("browser_tabs", ["action": "create", "url": address + "?first=1"]) }
        if step == 13 { return ("browser_tabs", ["action": "list"]) }
        let page = try XCTUnwrap(browser.panel.activePage)
        let web = page.webView
        switch step {
        case 1:
            success()
            tab = try XCTUnwrap(result["tabId"] as? String)
            XCTAssertEqual(tab, page.id)
            XCTAssertEqual(result["title"] as? String, "项目明细")
            originalDocument = page.document
            batch = try ref("input", "批号")
            return ("browser_navigate", ["action": "goto", "tabId": tab, "url": address])
        case 2:
            success()
            XCTAssertEqual(result["url"] as? String, address)
            XCTAssertNotEqual(originalDocument, page.document)
            XCTAssertNotEqual(try ref("input", "批号"), batch)
            return ("browser_act", ["tabId": tab, "action": "fill", "ref": batch, "text": "过期"])
        case 3:
            refusal("stale_ref")
            let empty = try await web.evaluateJavaScript("document.querySelector('#batch').value")
            XCTAssertEqual(empty as? String, "")
            return ("browser_observe", ["tabId": tab])
        case 4:
            success()
            batch = try ref("input", "批号")
            select = try ref("select", "仓库东西关闭")
            upload = try ref("input", "单个原件")
            download = try ref("a", "下载明细")
            submit = try ref("button", "核对")
            let isolated = try await web.evaluateJavaScript("""
            typeof globalThis.__qyNative === 'undefined' && typeof globalThis.qyLocal === 'undefined' &&
            typeof window.webkit?.messageHandlers === 'undefined' && !document.__qyMobileNodes
            """)
            XCTAssertEqual(isolated as? Bool, true)
            return ("browser_act", ["tabId": tab, "action": "fill", "ref": batch, "text": marker])
        case 5:
            success()
            return ("browser_act", ["tabId": tab, "action": "select", "ref": select, "text": "西"])
        case 6:
            success()
            let value = try await web.evaluateJavaScript("document.getElementById('store').value")
            XCTAssertEqual(value as? String, "west")
            return ("browser_wait", ["tabId": tab, "selector": "#batch", "state": "value", "expected": marker, "timeoutMs": 1500])
        case 7:
            success()
            XCTAssertEqual(result["met"] as? Bool, true)
            return ("browser_upload", ["tabId": tab, "ref": upload, "paths": [source, "资料/已撤销.bin"]])
        case 8:
            refusal("invalid_argument")
            let count = try await web.evaluateJavaScript("document.getElementById('file').files.length")
            XCTAssertEqual(count as? Int, 0)
            return ("browser_download", ["tabId": tab, "ref": download, "path": source])
        case 9:
            refusal("download_blocked")
            return ("browser_upload", ["tabId": tab, "ref": upload, "paths": [source]])
        case 10:
            uploaded = reply["status"] as? String == "success"
            if uploaded {
                XCTAssertEqual(result["files"] as? [String], [source])
            } else {
                XCTAssertEqual(reply["error_kind"] as? String, "unsupported", summary)
                XCTAssertFalse(live, "授权站点必须实际交付上传文件")
            }
            let metadata = try await web.evaluateJavaScript("""
            Array.from(document.getElementById('file').files, file => [file.name, file.size])
            """)
            let files = try XCTUnwrap(metadata as? [[Any]])
            XCTAssertEqual(files.count, uploaded ? 1 : 0)
            if uploaded {
                XCTAssertEqual(files.first?.first as? String, "原件 #%.bin")
                XCTAssertEqual(files.first?.last as? Int, BrowserRunTests.payload.count)
            }
            // 离线夹具没有可下载的网络资源；非下载按钮不得被当作链接或生成文件。
            return ("browser_download", ["tabId": tab, "ref": live ? download : submit, "path": destination])
        case 11:
            if live {
                success()
                XCTAssertEqual(result["path"] as? String, destination)
                XCTAssertEqual(result["bytes"] as? Int, 866)
                saved = reply["status"] as? String == "success"
            } else { refusal("unsupported") }
            let generation = page.document
            page.takeOver()
            XCTAssertFalse(page.controlled)
            XCTAssertNil(page.owner)
            XCTAssertNotEqual(page.document, generation)
            page.handBack()
            XCTAssertTrue(page.controlled)
            return ("browser_act", ["tabId": tab, "action": "fill", "ref": batch, "text": "迟到的输入"])
        case 12:
            refusal("browser_unavailable")
            let value = try await web.evaluateJavaScript("document.getElementById('batch').value")
            XCTAssertEqual(value as? String, marker)
            XCTAssertNil(browser.panel.presentedViewController)
            return nil
        case 14:
            success()
            let tabs = try XCTUnwrap(result["tabs"] as? [BrowserObject])
            XCTAssertEqual(tabs.count, 1)
            XCTAssertEqual(tabs.first?["tabId"] as? String, tab)
            return ("browser_observe", ["tabId": tab])
        case 15:
            success()
            XCTAssertNotNil(page.owner)
            _ = try await web.callAsyncJavaScript("""
            const field = document.getElementById('batch')
            field.type = 'password'
            field.value = secret
            document.title = secret
            """, arguments: ["secret": secret], in: nil, contentWorld: .page)
            return ("browser_observe", ["tabId": tab])
        case 16:
            XCTAssertEqual(reply["status"] as? String, "failure")
            XCTAssertEqual(reply["error_kind"] as? String, "browser_login_required")
            XCTAssertFalse(page.controlled)
            XCTAssertNil(page.owner)
            return ("browser_tabs", ["action": "list"])
        case 17:
            success()
            let tabs = try XCTUnwrap(result["tabs"] as? [BrowserObject])
            XCTAssertEqual(tabs.first?["controlled"] as? Bool, false)
            XCTAssertEqual(tabs.first?["title"] as? String, "")
            XCTAssertEqual(tabs.first?["url"] as? String, BrowserOrigin.origin(web.url))
            return nil
        default: throw LocalFailure("unexpected", "发生未预期的模型请求")
        }
    }
}

final class BrowserRunTests: XCTestCase {
    static let names: Set<String> = ["browser_tabs", "browser_navigate", "browser_observe", "browser_act",
                                     "browser_wait", "browser_upload", "browser_download"]
    static let payload = Data([0, 128, 255, 49, 0, 10])

    @MainActor
    func testSevenToolsThroughMainEngine() async throws {
        let resource = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "fixture", withExtension: "html"))
        let fixture = try Data(contentsOf: resource)
        XCTAssertEqual(localDigest(fixture), "06bda2536bf10a75243d53df883f80197267d5d0b60919defa5ef7960dbfc869")
        let external = ProcessInfo.processInfo.environment["QY_BROWSER_FIXTURE_URL"]
        let address = external ?? "https://192.0.2.1/fixture.html"
        let url = try XCTUnwrap(URL(string: address))
        guard BrowserOrigin.external(url), url.scheme == "https", url.lastPathComponent == "fixture.html",
              url.query == nil, url.fragment == nil else { return XCTFail("需要隔离站点的 HTTPS 测试页") }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let files = try ProjectFiles(base: directory, verifiedScope: UUID().uuidString)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let original = scene.keyWindow
        let window = UIWindow(windowScene: scene)
        let presenter = UIViewController()
        window.rootViewController = presenter
        window.makeKeyAndVisible()
        defer { window.isHidden = true; original?.makeKey() }
        var scope: BrowserScope?
        let browser = try LocalBrowser(files: files, presenter: presenter, loadPage: { view, request in
            guard request.url == url || request.url?.absoluteString == address + "?first=1" else {
                XCTFail("不是本次隔离页面的请求")
                return nil
            }
            if external != nil { return view.load(request) }
            return view.loadSimulatedRequest(request, responseHTML: String(decoding: fixture, as: UTF8.self))
        }) { workspace, conversation in
            guard let scope, workspace == scope.workspace, conversation == scope.conversation else { return nil }
            return scope.root
        }
        defer { browser.invalidate() }
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .domain: "browser-run.invalid", .name: UUID().uuidString, .value: "fixture", .path: "/",
            .secure: "TRUE", .expires: Date().addingTimeInterval(300)
        ]))
        await browser.store.httpCookieStore.setCookie(cookie)
        let recorded = await browser.store.httpCookieStore.allCookies()
        XCTAssertTrue(recorded.contains { $0.name == cookie.name })
        let transport = BrowserRunTransport(browser: browser, address: address, live: external != nil)
        let model = ["id": "example-text", "protocol": "openai_chat_completions"]
        let engine = try await LocalEngine.open(files: files, selection: model, transport: transport, browser: { browser }) { _ in }
        do {
            let created = try await engine.dispatch(["type": "workspace.create", "name": "网页核验", "model": "example-text"])
            let project = try XCTUnwrap(created as? BrowserObject)
            let root = try XCTUnwrap(project["rootPath"] as? String)
            let conversation = try XCTUnwrap(project["conversationId"] as? String)
            scope = BrowserScope(workspace: try XCTUnwrap(project["workspaceId"] as? String), conversation: conversation, root: root)
            try files.write(root, transport.source, data: Self.payload)
            let sent = try await engine.dispatch(["type": "message.send", "conversationId": conversation,
                                                  "clientRequestId": UUID().uuidString, "content": "核对批号、仓库和已授权文件。"])
            let reply = try XCTUnwrap(sent as? BrowserObject)
            XCTAssertEqual(reply["status"] as? String, "done", reply["errorMessage"] as? String ?? "")
            XCTAssertEqual(transport.finishedTurns, 1)
            XCTAssertEqual(transport.completed, Self.names)
            let evidence = XCTAttachment(string: "网页来源：\(external == nil ? "测试包" : "HTTPS")；输入框已接收：\(transport.uploaded)；下载已保存：\(transport.saved)")
            evidence.name = "七工具交付边界"
            evidence.lifetime = .keepAlways
            add(evidence)
            XCTAssertEqual(try files.read(root, transport.source), Self.payload)
            if external != nil {
                XCTAssertTrue(transport.saved)
                XCTAssertEqual(try files.read(root, transport.destination), fixture)
            } else { XCTAssertThrowsError(try files.read(root, transport.destination)) }
            let second = try await engine.dispatch(["type": "message.send", "conversationId": conversation,
                                                    "clientRequestId": UUID().uuidString, "content": "交还控制后再检查原页。"])
            let next = try XCTUnwrap(second as? BrowserObject)
            XCTAssertEqual(next["status"] as? String, "done", next["errorMessage"] as? String ?? "")
            XCTAssertEqual(transport.finishedTurns, 2)
            XCTAssertNotEqual(reply["runId"] as? String, next["runId"] as? String)
            XCTAssertEqual(browser.panel.activePage?.controlled, false)
            let staging = files.directory.appendingPathComponent("browser-transfer")
            XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: staging.path).isEmpty)
            let identity = try XCTUnwrap(scope)
            let old = try XCTUnwrap(browser.panel.activePage?.id)
            let ready = await browser.request(["op": "ready", "requestId": "old"])
            let epoch = try XCTUnwrap((ready["data"] as? BrowserObject)?["epoch"] as? String)
            browser.invalidate()
            XCTAssertNil(browser.panel.activePage)
            let other = try ProjectFiles(base: directory, verifiedScope: UUID().uuidString)
            let different = try LocalBrowser(files: other, presenter: presenter) { _, _ in nil }
            defer { different.invalidate() }
            XCTAssertNotEqual(browser.store.identifier, different.store.identifier)
            let cookies = await different.store.httpCookieStore.allCookies()
            XCTAssertFalse(cookies.contains { $0.name == cookie.name })
            await browser.store.httpCookieStore.deleteCookie(cookie)
            let late = await different.request(["op": "bind", "requestId": "late", "epoch": epoch, "tabId": old,
                                                "conversationId": conversation, "workspaceId": identity.workspace, "owner": "old"])
            XCTAssertEqual(late["errorKind"] as? String, "browser_disconnected")
            XCTAssertEqual(late["executed"] as? Bool, false)
            XCTAssertThrowsError(try other.read(root, transport.source))
            let another = try await LocalEngine.open(files: other, selection: model, transport: transport,
                                                     browser: { different }) { _ in }
            do {
                _ = try await another.dispatch(["type": "workspace.open", "workspaceId": identity.workspace,
                                                "conversationId": conversation])
                XCTFail("另一账号不能打开原会话")
            } catch { XCTAssertTrue(error.localizedDescription.contains("本机项目不存在")) }
            try await another.close()
        } catch {
            try? await engine.close()
            throw error
        }
        try await engine.close()
    }
}
