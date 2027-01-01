// 覆盖 Browser 下的本机请求、WebKit 隔离、受控页回收、选择器和项目字节交接。
import UIKit
import WebKit
import XCTest
@testable import QyWork

/// 共用测试页由 WebKit 从内存载入，不访问正式站点。
@MainActor
private final class BrowserFixture: NSObject, WKNavigationDelegate {
    let done = XCTestExpectation(description: "共用页面加载完成")
    let tab: BrowserTab
    var beforeLoad: (() -> Void)?

    init(_ tab: BrowserTab) { self.tab = tab }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let beforeLoad else { return decisionHandler(.allow) }
        beforeLoad()
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        tab.webView(webView, didStartProvisionalNavigation: navigation)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        tab.webView(webView, didCommit: navigation)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        tab.webView(webView, didFinish: navigation)
        done.fulfill()
    }
}

@MainActor
private final class BrowserReplies {
    var values: [[URL]?] = []
}

final class LocalBrowserTests: XCTestCase {
    private func account() throws -> ProjectFiles {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        addTeardownBlock { try FileManager.default.removeItem(at: directory) }
        return try ProjectFiles(base: directory, verifiedScope: UUID().uuidString)
    }

    @MainActor
    private func host() throws -> (UIWindow, LocalBrowser, BrowserScope) {
        let files = try account()
        let scope = BrowserScope(workspace: "ws", conversation: "cv", root: try files.createRoot())
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let window = UIWindow(windowScene: scene)
        let presenter = UIViewController()
        window.rootViewController = presenter
        window.isHidden = false
        let browser = try LocalBrowser(files: files, presenter: presenter) { workspace, conversation in
            workspace == scope.workspace && conversation == scope.conversation ? scope.root : nil
        }
        return (window, browser, scope)
    }

    func testOnlyExternalNavigationAndNoCredentialsInTabOrigin() {
        for value in ["file:///etc/hosts", "content://sample/file", "javascript:void(0)", "https://user:pass@example.org/",
                      "http://127.1/", "http://2130706433/", "http://[::1]/", "http://[::ffff:127.0.0.1]/",
                      "http://localhost./", "http://a.localhost/", "http://192.168.1.8/", "http://10.1.2.3/",
                      WorkspaceOrigin.entry.absoluteString, "https://sub.\(WorkspaceOrigin.entry.host!)./api"] {
            XCTAssertFalse(BrowserOrigin.external(URL(string: value)), value)
        }
        XCTAssertTrue(BrowserOrigin.external(URL(string: "https://example.org/")))
        XCTAssertEqual(BrowserOrigin.origin(URL(string: "https://example.org/sign/token?code=abc#secret")), "https://example.org/")
    }

    @MainActor
    func testPersistentProfileIsNotTheAppOrAnotherAccount() async throws {
        let first = try account(), other = try account(), presenter = UIViewController()
        let a = try LocalBrowser(files: first, presenter: presenter) { _, _ in nil }
        let b = try LocalBrowser(files: other, presenter: presenter) { _, _ in nil }
        let again = try LocalBrowser(files: first, presenter: presenter) { _, _ in nil }
        defer { a.invalidate(); b.invalidate(); again.invalidate() }
        XCTAssertTrue(a.store.isPersistent)
        XCTAssertNotEqual(a.store.identifier, b.store.identifier)
        XCTAssertNotEqual(a.store.identifier, WKWebsiteDataStore.default().identifier)
        let marker = try XCTUnwrap(HTTPCookie(properties: [
            .domain: "local-browser.invalid", .name: UUID().uuidString, .value: "fixture", .path: "/",
            .secure: "TRUE", .expires: Date().addingTimeInterval(60)
        ]))
        await a.store.httpCookieStore.setCookie(marker)
        let same = await again.store.httpCookieStore.allCookies()
        let different = await b.store.httpCookieStore.allCookies()
        XCTAssertTrue(same.contains { $0.name == marker.name })
        XCTAssertFalse(different.contains { $0.name == marker.name })
        await a.store.httpCookieStore.deleteCookie(marker)
        let probe = await a.request(["op": "ready", "requestId": "r"])
        XCTAssertEqual((probe["data"] as? BrowserObject)?["ready"] as? Bool, false)
    }

    @MainActor
    func testRequestScopeReleaseAndEngineReplacement() async throws {
        let (window, browser, scope) = try host()
        defer { browser.invalidate(); window.isHidden = true }
        let ready = await browser.request(["op": "ready", "requestId": "r"])
        let data = try XCTUnwrap(ready["data"] as? BrowserObject)
        XCTAssertEqual(data["ready"] as? Bool, true)
        let epoch = try XCTUnwrap(data["epoch"] as? String)
        func send(_ op: String, _ extra: BrowserObject = [:]) async -> BrowserObject {
            let command: BrowserObject = ["requestId": UUID().uuidString, "op": op, "epoch": epoch,
                                          "workspaceId": scope.workspace, "conversationId": scope.conversation, "owner": "a"]
            return await browser.request(command.merging(extra) { _, value in value })
        }
        let first = await send("tabs")
        XCTAssertEqual(first["ok"] as? Bool, true)
        for key in ["workspaceId", "conversationId"] {
            let denied = await send("tabs", [key: "unrelated"])
            XCTAssertEqual(denied["ok"] as? Bool, false)
        }
        let app = await send("open", ["url": WorkspaceOrigin.entry.absoluteString])
        XCTAssertEqual(app["errorKind"] as? String, "unsupported")
        XCTAssertEqual(app["executed"] as? Bool, false)
        _ = await send("release")
        let late = await send("tabs")
        XCTAssertEqual(late["errorKind"] as? String, "browser_unavailable")
        let other = await send("tabs", ["owner": "b"])
        XCTAssertEqual(other["ok"] as? Bool, true)
        let page = BrowserTab(browser: browser, scope: scope, owner: "b")
        page.webViewWebContentProcessDidTerminate(page.webView)
        let expired = await send("tabs", ["owner": "b"])
        XCTAssertEqual(expired["errorKind"] as? String, "browser_disconnected")
        let replacement = await browser.request(["op": "ready", "requestId": "next"])
        XCTAssertNotEqual((replacement["data"] as? BrowserObject)?["epoch"] as? String, epoch)
    }

    @MainActor
    func testManualPanelNotifiesOnceAfterDismissal() async throws {
        let (window, browser, scope) = try host()
        defer { browser.invalidate(); window.isHidden = true }
        let presenter = try XCTUnwrap(window.rootViewController)
        let ready = await browser.request(["op": "ready", "requestId": "probe"])
        let data = try XCTUnwrap(ready["data"] as? BrowserObject)
        let epoch = try XCTUnwrap(data["epoch"] as? String)
        let reply = await browser.request(["op": "show", "requestId": "manual", "epoch": epoch,
                                           "workspaceId": scope.workspace, "conversationId": scope.conversation,
                                           "owner": "person"])
        XCTAssertEqual(reply["ok"] as? Bool, true)
        XCTAssertTrue(presenter.presentedViewController === browser.panel)
        let restored = expectation(description: "面板关闭后恢复原会话绑定")
        browser.panel.onDismiss = { [weak presenter] in
            XCTAssertNil(presenter?.presentedViewController)
            restored.fulfill()
        }
        browser.panel.closePanel(animated: false)
        await fulfillment(of: [restored], timeout: 5)
        browser.panel.closePanel(animated: false)
    }

    @MainActor
    func testShowRejectsLocalHTMLAndUnownedTabsBeforePresentation() async throws {
        let (window, browser, scope) = try host()
        defer { browser.invalidate(); window.isHidden = true }
        let ready = await browser.request(["op": "ready", "requestId": "probe"])
        let data = try XCTUnwrap(ready["data"] as? BrowserObject)
        let epoch = try XCTUnwrap(data["epoch"] as? String)
        let link = "https://example.org/detail"
        let cases: [(BrowserObject, BrowserFailure)] = [
            (["url": "file:///projects/sample/page.html"], .unsupported),
            (["url": "http://127.0.0.1/api/files/raw?path=page.html"], .unsupported),
            (["url": WorkspaceOrigin.entry.absoluteString], .unsupported),
            (["tabId": "bt_external"], .invalid),
            (["tabId": "bt_external", "url": link], .invalid),
            (["workspaceId": "remote", "url": link], .unavailable),
            (["conversationId": "other", "url": link], .unavailable)
        ]
        for (target, reason) in cases {
            let id = UUID().uuidString
            let command: BrowserObject = ["op": "show", "requestId": id, "epoch": epoch,
                                          "workspaceId": scope.workspace, "conversationId": scope.conversation,
                                          "owner": UUID().uuidString]
            let result = await browser.request(command.merging(target) { _, value in value })
            XCTAssertEqual(result["requestId"] as? String, id)
            XCTAssertEqual(result["ok"] as? Bool, false)
            XCTAssertEqual(result["errorKind"] as? String, reason.rawValue)
            XCTAssertEqual(result["executed"] as? Bool, false)
            XCTAssertNil(window.rootViewController?.presentedViewController)
        }
        let listed = await browser.request(["op": "tabs", "requestId": "list", "epoch": epoch,
                                            "workspaceId": scope.workspace, "conversationId": scope.conversation,
                                            "owner": UUID().uuidString])
        let listing = try XCTUnwrap(listed["data"] as? BrowserObject)
        XCTAssertEqual((listing["tabs"] as? [BrowserObject])?.count, 0)
    }

    @MainActor
    func testPendingNavigationCancelsOnlyTheMatchingRequest() async throws {
        let (window, browser, scope) = try host()
        let page = BrowserTab(browser: browser, scope: scope, owner: "first")
        defer { page.dispose(); browser.invalidate(); window.isHidden = true }
        let fixture = BrowserFixture(page)
        let call = BrowserCall(id: "pending")
        fixture.beforeLoad = {
            page.cancel("another")
            XCTAssertTrue(page.pending === call)
            page.cancel(call.id)
        }
        page.webView.navigationDelegate = fixture
        do {
            _ = try await page.run("navigate", ["action": "goto", "url": "https://example.org/"], call)
            XCTFail("已取消的导航不得报告成功")
        } catch { XCTAssertEqual(error as? BrowserFailure, .aborted) }
        XCTAssertTrue(call.sent)
        XCTAssertNil(page.pending)
        page.webView(page.webView, didFinish: call.navigation)
        XCTAssertNil(page.pending)
        XCTAssertEqual(page.owner, "first")
        withExtendedLifetime(fixture) {}
    }

    @MainActor
    func testWebKitContentWorldTakeoverAndReplacedDocument() async throws {
        let (window, browser, scope) = try host()
        let page = BrowserTab(browser: browser, scope: scope, owner: "first")
        defer { page.dispose(); browser.invalidate(); window.isHidden = true }
        let resource = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "fixture", withExtension: "html"))
        let html = try String(contentsOf: resource, encoding: .utf8)
        let view = page.webView
        XCTAssertTrue(view.configuration.userContentController.userScripts.isEmpty)
        XCTAssertFalse(view.isInspectable)
        XCTAssertThrowsError(try page.claim("another")) { XCTAssertEqual($0 as? BrowserFailure, .busy) }
        let document = page.document
        let fixture = BrowserFixture(page)
        view.navigationDelegate = fixture
        view.loadSimulatedRequest(URLRequest(url: URL(string: "https://example.org/fixture.html")!), responseHTML: html)
        await fulfillment(of: [fixture.done], timeout: 10)
        view.navigationDelegate = page
        XCTAssertNotEqual(page.document, document)
        let observe = """
        JSON.stringify({title:document.title,url:location.href,
            files:document.querySelectorAll('input[type=file]').length,
            multiple:document.querySelector('#hidden').multiple,
            isolated:typeof window.__fixture === 'undefined' && typeof window.webkit?.messageHandlers === 'undefined'})
        """
        _ = try await view.evaluateJavaScript("window.__fixture = 'page'")
        let reply = try await page.run("page", ["script": observe], BrowserCall(id: "observe"))
        let result = try XCTUnwrap(reply["result"] as? BrowserObject)
        XCTAssertEqual(result["title"] as? String, "项目明细")
        XCTAssertEqual(result["files"] as? Int, 2)
        XCTAssertEqual(result["multiple"] as? Bool, true)
        XCTAssertEqual(result["isolated"] as? Bool, true)
        let generation = page.document
        page.takeOver()
        XCTAssertFalse(page.controlled)
        XCTAssertEqual(page.info["title"] as? String, "")
        XCTAssertThrowsError(try page.claim("another"))
        page.handBack()
        XCTAssertThrowsError(try page.claim("first"))
        try page.claim("another")
        for op in ["tap", "upload", "download"] {
            do {
                _ = try await page.run(op, ["documentId": generation, "chooserId": "discarded"], BrowserCall(id: op))
                XCTFail("不允许使用接管前的文档")
            } catch { XCTAssertEqual(error as? BrowserFailure, .stale) }
        }
        do {
            _ = try await page.run("upload", ["documentId": page.document, "chooserId": "missing", "files": [["id": "a"]]],
                                   BrowserCall(id: "unbound"))
            XCTFail("未核实选择请求不得交付文件")
        } catch { XCTAssertEqual(error as? BrowserFailure, .stale) }
        do {
            _ = try await page.run("page", ["script": "JSON.stringify({private:true,value:'secret'})"], BrowserCall(id: "private"))
            XCTFail("私密页面不得返回表单内容")
        } catch { XCTAssertEqual(error as? BrowserFailure, .login) }
        XCTAssertFalse(page.controlled)
        XCTAssertThrowsError(try page.claim("third")) { XCTAssertEqual($0 as? BrowserFailure, .login) }
    }

    @MainActor
    func testLoginFieldsInsertedAfterObservationRequireHandoff() async throws {
        let (window, browser, scope) = try host()
        let page = BrowserTab(browser: browser, scope: scope, owner: "first")
        defer { page.dispose(); browser.invalidate(); window.isHidden = true }
        let view = page.webView
        let hostView = try XCTUnwrap(window.rootViewController?.view)
        view.frame = hostView.bounds
        hostView.addSubview(view)
        let fixture = BrowserFixture(page)
        view.navigationDelegate = fixture
        let resource = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "fixture", withExtension: "html"))
        let html = try String(contentsOf: resource, encoding: .utf8)
        view.loadSimulatedRequest(URLRequest(url: URL(string: "https://example.org/fixture.html")!), responseHTML: html)
        await fulfillment(of: [fixture.done], timeout: 10)
        view.navigationDelegate = page
        let location = """
        (() => {
            const node = document.getElementById('submit')
            const rect = node.getBoundingClientRect()
            document.__qyMobileNodes.nodes.set(node, {ref:'button'})
            return JSON.stringify({x:rect.left+rect.width/2, y:rect.top+rect.height/2})
        })()
        """
        for field in ["placeholder='验证码'", "name='otp'", "autocomplete='username'"] {
            _ = try await view.evaluateJavaScript("document.getElementById('batch').outerHTML = '<input id=batch>'")
            _ = try await view.evaluateJavaScript(browserPageCheck, in: nil, contentWorld: page.world)
            let point = try await page.run("page", ["script": location], BrowserCall(id: UUID().uuidString))
            let args = try XCTUnwrap(point["result"] as? BrowserObject)
            let normal = try await view.callAsyncJavaScript(BrowserActivation.prepare, arguments: args, in: nil, contentWorld: page.world)
            XCTAssertNotNil((normal as? BrowserObject)?["width"])
            _ = try await page.run("page", ["script": location], BrowserCall(id: UUID().uuidString))
            _ = try await view.evaluateJavaScript("document.getElementById('batch').outerHTML = \"<input id='batch' \(field)>\"")
            let before = try await view.callAsyncJavaScript(BrowserActivation.prepare, arguments: args, in: nil, contentWorld: page.world)
            XCTAssertEqual((before as? BrowserObject)?["private"] as? Bool, true)
            let after = try await view.callAsyncJavaScript(BrowserActivation.proof,
                arguments: ["file": true, "multiple": false], in: nil, contentWorld: page.world)
            XCTAssertEqual(after as? String, "private")
        }
    }

    @MainActor
    func testSyntheticFileChangeCannotConfirmWebKitDelivery() async throws {
        let (window, browser, scope) = try host()
        let page = BrowserTab(browser: browser, scope: scope, owner: "owner")
        defer { page.dispose(); browser.invalidate(); window.isHidden = true }
        let view = page.webView
        let fixture = BrowserFixture(page)
        view.navigationDelegate = fixture
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "fixture", withExtension: "html"))
        let html = try String(contentsOf: url, encoding: .utf8)
        view.loadSimulatedRequest(URLRequest(url: URL(string: "https://example.org/fixture.html")!), responseHTML: html)
        await fulfillment(of: [fixture.done], timeout: 10)
        view.navigationDelegate = page
        // 仅隔离核对文件变更，不将预设的点击状态作为可信激活证据。
        _ = try await view.evaluateJavaScript("""
        (() => {
            const input = document.getElementById('file')
            document.__qyActivation = {input, id:input.id, name:input.name, trusted:true, stop(){}}
        })()
        """, in: nil, contentWorld: page.world)
        let armed = try await view.callAsyncJavaScript(BrowserActivation.proof,
            arguments: ["file": true, "multiple": false, "watch": true], in: nil, contentWorld: page.world)
        XCTAssertEqual(armed as? Bool, true)
        _ = try await view.evaluateJavaScript("document.getElementById('file').dispatchEvent(new Event('change'))")
        let accepted = try await view.callAsyncJavaScript("""
        const state = document.__qyActivation
        const result = await Promise.race([state.received, Promise.resolve('pending')])
        state.cancel()
        return result
        """, arguments: [:], in: nil, contentWorld: page.world)
        XCTAssertEqual(accepted as? String, "pending")
        let cancelled = try await view.callAsyncJavaScript(BrowserActivation.receipt, arguments: [:], in: nil, contentWorld: page.world)
        XCTAssertEqual(cancelled as? Bool, false)
    }

    @MainActor
    func testChooserAnswersOnceAndRejectsWholeBatch() throws {
        let files = try account(), recorder = BrowserReplies()
        let url = files.directory.appendingPathComponent("test.txt")
        try Data([0, 255]).write(to: url)
        let selection = BrowserChoice(source: "r", document: "d", owner: "owner", multiple: true) { urls in
            recorder.values.append(urls)
        }
        XCTAssertFalse(selection.finish([url, files.directory]))
        XCTAssertFalse(selection.finish([url]))
        XCTAssertEqual(recorder.values.count, 1)
        XCTAssertNil(recorder.values[0])
        let single = BrowserChoice(source: "r2", document: "d", owner: "owner", multiple: false) { urls in
            recorder.values.append(urls)
        }
        XCTAssertFalse(single.finish([url, url]))
        XCTAssertNil(recorder.values[1])
        let allowed = BrowserChoice(source: "r3", document: "d", owner: "owner", multiple: false) { urls in
            recorder.values.append(urls)
        }
        XCTAssertTrue(allowed.finish([url]))
        XCTAssertEqual(recorder.values[2], [url])
    }

    @MainActor
    func testUploadRechecksAllOriginalsAndRetainsCopies() async throws {
        let files = try account(), root = try files.createRoot()
        let scope = BrowserScope(workspace: "w", conversation: "c", root: root)
        let transfers = try BrowserTransfer(files: files)
        try files.write(root, "a.bin", data: Data([0, 255]))
        let version = try files.write(root, "b.bin", data: Data([1]))
        let stage: BrowserObject = ["op": "stage", "paths": [root + "/a.bin", root + "/b.bin"]]
        let initial = try await transfers.perform(stage, scope: scope) { true }
        let batch = try XCTUnwrap(initial as? [BrowserObject])
        try files.write(root, "b.bin", data: Data([2]), expected: version)
        do {
            _ = try await transfers.consume(batch, scope: scope)
            XCTFail("原件已更换，不得交付整批文件")
        } catch { XCTAssertEqual(error as? BrowserFailure, .stale) }
        let renewed = try await transfers.perform(stage, scope: scope) { true }
        let valid = try XCTUnwrap(renewed as? [BrowserObject])
        do {
            _ = try await transfers.consume([valid[0]], scope: scope)
            XCTFail("不得截取已授权批次的一部分")
        } catch { XCTAssertEqual(error as? BrowserFailure, .stale) }
        transfers.discard(try valid[1].browserID("id"))
        do {
            _ = try await transfers.consume(valid, scope: scope)
            XCTFail("一项已失效，不得交付其余文件")
        } catch { XCTAssertEqual(error as? BrowserFailure, .stale) }
        let staged = try await transfers.perform(stage, scope: scope) { true }
        let ready = try XCTUnwrap(staged as? [BrowserObject])
        let copies = try await transfers.consume(ready, scope: scope)
        for item in ready { transfers.discard(try item.browserID("id")) }
        XCTAssertEqual(try copies.map { try $0.read() }, [Data([0, 255]), Data([2])])
        do {
            _ = try await transfers.consume(ready, scope: scope)
            XCTFail("同批暂存文件不得重复交付")
        } catch { XCTAssertEqual(error as? BrowserFailure, .stale) }
        let outside: BrowserObject = ["op": "stage", "paths": [root + "/a.bin", root + "/../b.bin"]]
        do {
            _ = try await transfers.perform(outside, scope: scope) { true }
            XCTFail("不允许跨项目路径")
        } catch { XCTAssertEqual(error as? BrowserFailure, .invalid) }
    }

    @MainActor
    func testDiscardCannotRevokeAnotherConversationsTransfer() async throws {
        let (window, browser, scope) = try host()
        defer { browser.invalidate(); window.isHidden = true }
        let id = UUID().uuidString.lowercased()
        let file = try browser.transfers.destination(id)
        let bytes = Data([0, 127, 255])
        try bytes.write(to: file.url, options: .withoutOverwriting)
        _ = try await browser.transfers.completed(file, scope: scope) { true }
        for key in ["workspaceId", "conversationId"] {
            var command = ["op": "discard", "id": id, "workspaceId": scope.workspace, "conversationId": scope.conversation]
            command[key] = "other"
            do {
                _ = try await browser.transfer(command)
                XCTFail("其他会话不得撤销已完成的下载")
            } catch { XCTAssertEqual(error as? BrowserFailure, .stale) }
        }
        let saved = try await browser.transfer(["op": "save", "id": id, "workspaceId": scope.workspace,
                                                "conversationId": scope.conversation, "bytes": bytes.count,
                                                "path": scope.root + "/copy.bin"])
        XCTAssertEqual(saved as? Int, bytes.count)
        let staged = try await browser.transfer(["op": "stage", "paths": [scope.root + "/copy.bin"],
                                                 "workspaceId": scope.workspace, "conversationId": scope.conversation])
        let batch = try XCTUnwrap(staged as? [BrowserObject])
        let copies = try await browser.transfers.consume(batch, scope: scope)
        XCTAssertEqual(try copies.first?.read(), bytes)
    }

    @MainActor
    func testDownloadChecksIdentityBytesAndExclusiveDestination() async throws {
        let files = try account(), root = try files.createRoot(), payload = Data([0, 255, 3, 2])
        let scope = BrowserScope(workspace: "w", conversation: "c", root: root)
        let transfers = try BrowserTransfer(files: files)
        XCTAssertThrowsError(try transfers.destination("../a"))
        let path = root + "/out.bin"
        for mode in ["revoked", "wrong-id", "tampered", "length", "valid", "exists"] {
            let id = UUID().uuidString.lowercased()
            let copy = try transfers.destination(id)
            try payload.write(to: copy.url, options: .withoutOverwriting)
            let count = try await transfers.completed(copy, scope: scope) { true }
            XCTAssertEqual(count, payload.count)
            if mode == "revoked" { transfers.clear(conversation: scope.conversation) }
            if mode == "tampered" { try Data([1, 1, 1, 1]).write(to: copy.url) }
            let command: BrowserObject = ["op": "save", "id": mode == "wrong-id" ? "other" : id,
                                          "path": path, "bytes": mode == "length" ? 7 : count]
            do {
                let saved = try await transfers.perform(command, scope: scope) { true }
                XCTAssertEqual(mode, "valid")
                XCTAssertEqual(saved as? Int, payload.count)
            } catch {
                XCTAssertNotEqual(mode, "valid", String(describing: error))
                if mode != "exists" { XCTAssertThrowsError(try files.read(root, "out.bin")) }
            }
            transfers.discard(id)
        }
        XCTAssertEqual(try files.read(root, "out.bin"), payload)
    }
}
