import UIKit
import WebKit

@MainActor
final class BrowserCall {
    let id: String
    let owner: String?
    var sent = false
    var continuation: CheckedContinuation<BrowserObject, Error>?
    var task: Task<Void, Never>?
    var navigation: WKNavigation?
    var opening = false
    var committed = false

    init(id: String, owner: String? = nil) {
        self.id = id
        self.owner = owner
    }
}

/// 一页只允许一个在途动作。控制权、文档和回调的身份均由宿主维护。
@MainActor
final class BrowserTab: NSObject, WKNavigationDelegate, WKUIDelegate {
    let id = UUID().uuidString
    let scope: BrowserScope
    let webView: WKWebView
    let world = WKContentWorld.world(name: UUID().uuidString)
    private(set) weak var browser: LocalBrowser?
    private(set) var owner: String?
    private(set) var controlled: Bool
    private(set) var document = UUID().uuidString
    private(set) var pending: BrowserCall?
    private var refused = Set<String>()
    private var privatePage = false
    private var committed = false
    private var loading: WKNavigation?
    private var observed: (url: URL, title: String)?
    lazy var activation = BrowserActivation(tab: self)

    init(browser: LocalBrowser, scope: BrowserScope, owner: String?) {
        self.browser = browser
        self.scope = scope
        self.owner = owner
        controlled = owner != nil
        let config = WKWebViewConfiguration()
        config.websiteDataStore = browser.store
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        webView = WKWebView(frame: .zero, configuration: config)
        super.init()
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsLinkPreview = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        let input = BrowserTouch(target: nil, action: nil)
        input.cancelsTouchesInView = false
        input.delaysTouchesBegan = false
        input.delaysTouchesEnded = false
        input.takeOver = { [weak self] in self?.takeOver() }
        webView.addGestureRecognizer(input)
    }

    var info: BrowserObject {
        // 未经共用页面检查的标题和网址可能包含登录凭据。
        let visible = controlled && !privatePage && observed?.url == webView.url
        return ["tabId": id, "controlled": controlled,
                "url": visible ? observed?.url.absoluteString ?? "" : BrowserOrigin.origin(webView.url),
                "title": visible ? observed?.title ?? "" : ""]
    }

    var available: Bool { browser?.foreground == true && browser?.allowed(scope) == true }

    func claim(_ execution: String) throws {
        guard controlled, !refused.contains(execution) else { throw privatePage ? BrowserFailure.login : .unavailable }
        guard owner == nil || owner == execution else { throw BrowserFailure.busy }
        owner = execution
    }

    func takeOver(login: Bool = false) {
        guard controlled else { return }
        if let owner { refused.insert(owner) }
        controlled = false
        privatePage = login
        owner = nil
        revoke(login ? .login : .unavailable)
        browser?.refresh(self)
    }

    func handBack() {
        guard !controlled, available else { return }
        webView.endEditing(true)
        revoke(.stale)
        controlled = true
        privatePage = false
        browser?.refresh(self)
    }

    func cancel(_ target: String?) {
        if let target {
            if pending?.id == target { revoke(.aborted) }
            else { activation.cancel(target) }
        } else {
            owner = nil
            revoke(.aborted)
        }
    }

    private func revoke(_ reason: BrowserFailure) {
        if let call = pending {
            let navigation = call.navigation
            fail(call, reason)
            if navigation != nil { webView.stopLoading() }
        }
        resetDocument()
    }

    private func resetDocument() {
        document = UUID().uuidString
        observed = nil
        activation.invalidate()
    }

    func dispose() {
        webView.uiDelegate = nil
        webView.navigationDelegate = nil
        webView.stopLoading()
        revoke(.disconnected)
        browser = nil
        webView.removeFromSuperview()
    }

    func run(_ op: String, _ input: BrowserObject, _ call: BrowserCall) async throws -> BrowserObject {
        guard pending == nil else { throw BrowserFailure.busy }
        guard available else { throw BrowserFailure.unavailable }
        if let requested = input["documentId"], requested as? String != document { throw BrowserFailure.stale }
        pending = call
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                call.continuation = continuation
                call.task = Task { [weak self] in
                    guard let self, self.pending === call else { return }
                    do {
                        try Task.checkCancellation()
                        guard available else { throw BrowserFailure.unavailable }
                        switch op {
                        case "open", "show", "navigate": try navigate(op, input, call)
                        case "page": try await evaluate(input, call)
                        case "tap", "upload", "download":
                            guard committed, input["documentId"] as? String == document else { throw BrowserFailure.stale }
                            try await activation.perform(op, input, call)
                        default: throw BrowserFailure.invalid
                        }
                    } catch {
                        let kind = (error as? BrowserFailure) ?? (error is CancellationError ? .aborted : .disconnected)
                        fail(call, kind)
                    }
                }
            }
        } onCancel: { [weak self] in
            Task { @MainActor in
                if self?.pending === call { self?.revoke(.aborted) }
            }
        }
    }

    func succeed(_ call: BrowserCall, _ data: BrowserObject) {
        guard pending === call else { return }
        guard available else { return fail(call, .unavailable) }
        pending = nil
        call.continuation?.resume(returning: data)
        call.continuation = nil
    }

    func fail(_ call: BrowserCall, _ reason: BrowserFailure) {
        guard pending === call else { return }
        pending = nil
        call.task?.cancel()
        activation.cancel(call.id)
        call.continuation?.resume(throwing: reason)
        call.continuation = nil
    }

    private func evaluate(_ input: BrowserObject, _ call: BrowserCall) async throws {
        guard committed, loading == nil, controlled, BrowserOrigin.external(webView.url) else { throw BrowserFailure.stale }
        guard let script = input["script"] as? String, !script.isEmpty else { throw BrowserFailure.invalid }
        let generation = document
        call.sent = true
        let raw = try await webView.evaluateJavaScript(BrowserActivation.tracked(script), in: nil, contentWorld: world)
        guard pending === call, document == generation else { throw BrowserFailure.stale }
        guard let json = raw as? String,
              let value = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? BrowserObject else {
            throw BrowserFailure.disconnected
        }
        if value["private"] as? Bool == true { return takeOver(login: true) }
        if let title = value["title"] as? String, let address = value["url"] as? String,
           let url = URL(string: address), url == webView.url, BrowserOrigin.external(url) {
            observed = (url, title)
        }
        succeed(call, ["documentId": generation, "result": value])
    }

    private func navigate(_ op: String, _ input: BrowserObject, _ call: BrowserCall) throws {
        let action = op == "navigate" ? input["action"] as? String : "goto"
        let navigation: WKNavigation?
        switch action {
        case "goto":
            guard let raw = input["url"] as? String, let url = URL(string: raw), BrowserOrigin.external(url) else {
                throw BrowserFailure.unsupported
            }
            guard let browser else { throw BrowserFailure.disconnected }
            navigation = browser.loadPage(webView, URLRequest(url: url))
        case "back": navigation = webView.goBack()
        case "forward": navigation = webView.goForward()
        case "reload": navigation = webView.reload()
        default: throw BrowserFailure.invalid
        }
        guard let navigation else { throw BrowserFailure.invalid }
        resetDocument()
        call.sent = true
        call.opening = op == "open"
        call.navigation = navigation
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let target = action.targetFrame, let url = action.request.url, available else { return decisionHandler(.cancel) }
        if !target.isMainFrame && ["about:blank", "about:srcdoc"].contains(url.absoluteString) {
            return decisionHandler(.allow)
        }
        let generation = document, request = pending
        Task {
            guard await BrowserOrigin.permitted(url), available, document == generation else {
                decisionHandler(.cancel)
                if target.isMainFrame, let request, request.navigation != nil, generation == document { fail(request, .blocked) }
                return
            }
            if action.shouldPerformDownload {
                return decisionHandler(activation.authorize(action) ? .download : .cancel)
            }
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
        let generation = document, request = pending
        Task {
            guard response.canShowMIMEType, await BrowserOrigin.permitted(response.response.url),
                  available, generation == document else {
                decisionHandler(.cancel)
                if response.isForMainFrame, let request, request.navigation != nil, generation == document { fail(request, .blocked) }
                return
            }
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if let call = pending, call.navigation !== navigation { fail(call, .stale) }
        loading = navigation
        resetDocument()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard navigation === loading else { return }
        resetDocument()
        committed = BrowserOrigin.external(webView.url)
        if let call = pending, call.navigation === navigation { call.committed = committed }
        browser?.refresh(self)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if loading === navigation { loading = nil }
        guard let call = pending, let expected = call.navigation, expected === navigation else { return }
        guard call.committed, committed, BrowserOrigin.external(webView.url) else { return fail(call, .blocked) }
        succeed(call, call.opening ? info : [:])
    }

    private func failed(_ navigation: WKNavigation?) {
        if loading === navigation { loading = nil }
        if let call = pending, let expected = call.navigation, expected === navigation { fail(call, .blocked) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(navigation)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(navigation) }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { browser?.suspend() }

    func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping @MainActor @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            return completionHandler(.performDefaultHandling, nil)
        }
        if controlled {
            takeOver(login: true)
            completionHandler(.cancelAuthenticationChallenge, nil)
        } else { completionHandler(.performDefaultHandling, nil) }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        guard !parameters.allowsDirectories, BrowserOrigin.matches(frame, webView), available else {
            return completionHandler(nil)
        }
        activation.choose(multiple: parameters.allowsMultipleSelection, reply: completionHandler)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        activation.receive(download, action: navigationAction)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.cancel(nil)
    }
}
