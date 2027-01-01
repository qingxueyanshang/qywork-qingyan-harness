import Foundation
import ImageIO
import PDFKit
import WebKit

/// 一次调用独占一份文档快照和一个离线页面。页面只能返回数据，不能选择文件或提交路径。
enum OfficeRenderer {
    typealias Object = [String: Any]

    static func run(files: ProjectFiles, input: Object) async throws -> Object {
        try Task.checkCancellation()
        guard let root = input["root"] as? String, let path = input["path"] as? String,
              let action = input["action"] as? String, action == "view" || action == "pdf" else {
            throw LocalFailure("invalid", "文档请求无效")
        }
        let format = (path as NSString).pathExtension.lowercased()
        guard ["docx", "pptx", "xlsx"].contains(format) else { throw LocalFailure("invalid", "文档格式无效") }
        let output = input["output"] as? String
        let save = input["save_to"] as? String
        let keys = input["pages"] as? [String] ?? []
        let region = input["region"] as? [String: Double]
        if action == "pdf" {
            guard let output, output.lowercased().hasSuffix(".pdf"), keys.isEmpty, region == nil, save == nil else {
                throw LocalFailure("invalid", "PDF 输出参数无效")
            }
        } else if output != nil || (save?.lowercased().hasSuffix(".png") == true && keys.count > 1) {
            throw LocalFailure("invalid", "保存多页时请指定目录")
        }
        let data = try files.read(root, path)
        let version = localDigest(data)
        if let expected = input["expected"] as? String, expected != version {
            throw LocalFailure("ESTALE", "原件已变化，请重新读取")
        }
        var job: Object = ["format": format, "action": action, "pages": keys,
                           "save": save != nil, "data": data.base64EncodedString()]
        if let region { job["region"] = region }
        let result = try await OfficePage.render(job)
        func verify() throws {
            try Task.checkCancellation()
            guard localDigest(try files.read(root, path)) == version else {
                throw LocalFailure("ESTALE", "渲染期间原件已变化，请重新读取")
            }
        }
        try verify()
        guard let total = result["totalPages"] as? Int, total > 0 else {
            throw LocalFailure("render", "未取得文档页面")
        }
        var receipt: Object = ["version": version, "totalPages": total,
                               "missingFonts": result["missingFonts"] as? [String] ?? []]
        if let note = result["unsupported"] as? String { receipt["unsupported"] = note }
        if let output {
            guard receipt["unsupported"] == nil, let raw = result["pdf"] as? String,
                  let pdf = Data(base64Encoded: raw), PDFDocument(data: pdf)?.pageCount == total else {
                throw LocalFailure("render", "PDF 数据或页数不符，未写入文件")
            }
            try verify()
            let digest = try files.write(root, output, data: pdf)
            receipt["output"] = output
            receipt["sha256"] = digest
            receipt["bytes"] = pdf.count
            return receipt
        }
        guard var images = result["images"] as? [Object], images.count == max(1, keys.count) else {
            throw LocalFailure("render", "指定页面未全部渲染")
        }
        var saved: [String] = []
        for index in images.indices {
            guard let key = images[index]["key"] as? String, keys.isEmpty || key == keys[index],
                  let raw = images[index]["data"] as? String, validPNG(raw) != nil else {
                throw LocalFailure("render", "页面图或页码不符")
            }
            guard let save else { continue }
            guard let original = images[index].removeValue(forKey: "original") as? String,
                  let png = validPNG(original) else { throw LocalFailure("render", "缺少原始页面图") }
            var target = save
            if !save.lowercased().hasSuffix(".png") {
                let stem = ((path as NSString).lastPathComponent as NSString).deletingPathExtension
                let tag = format == "xlsx" ? key.replacingOccurrences(of: #"[\\/:*?"<>|\s]+"#, with: "-", options: .regularExpression) : "p\(key)"
                target = "\(save)/\(stem)-\(tag)\(region == nil ? "" : "-region").png"
            }
            var suffix = 1
            while true {
                try verify()
                let name = suffix == 1 ? target : "\(target.dropLast(4))-\(suffix).png"
                do {
                    try files.write(root, name, data: png)
                    saved.append(name)
                    break
                } catch let error as LocalFailure where error.code == "EEXIST" { suffix += 1 }
            }
        }
        try verify()
        receipt["images"] = images
        receipt["saved"] = saved
        return receipt
    }

    private static func validPNG(_ raw: String) -> Data? {
        guard let data = Data(base64Encoded: raw), data.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetStatus(source) == .statusComplete else { return nil }
        return data
    }
}

@MainActor
private final class OfficePage: NSObject, WKNavigationDelegate {
    typealias Object = OfficeRenderer.Object
    private let world = WKContentWorld.world(name: UUID().uuidString)
    private let fonts = OfficeFonts()
    private var view: WKWebView?
    private var job: Object = [:]
    private var continuation: CheckedContinuation<Object, Error>?
    private var rendering: Task<Void, Never>?
    private var loading = false

    static func render(_ job: Object) async throws -> Object {
        let page = OfficePage()
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await page.start(job)
        } onCancel: {
            Task { @MainActor in page.finish(.failure(CancellationError())) }
        }
    }

    private func start(_ input: Object) async throws -> Object {
        let rules: WKContentRuleList = try await withCheckedThrowingContinuation { pending in
            let json = #"[{"trigger":{"url-filter":"^https?:"},"action":{"type":"block"}},{"trigger":{"url-filter":"^wss?:"},"action":{"type":"block"}}]"#
            WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "OfficeOffline", encodedContentRuleList: json) { list, error in
                if let list { pending.resume(returning: list) }
                else { pending.resume(throwing: error ?? LocalFailure("offline", "无法禁止渲染页联网")) }
            }
        }
        try Task.checkCancellation()
        return try await withCheckedThrowingContinuation { pending in
            continuation = pending
            job = input
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            config.preferences.javaScriptCanOpenWindowsAutomatically = false
            config.defaultWebpagePreferences.allowsContentJavaScript = false
            config.userContentController.add(rules)
            config.userContentController.addScriptMessageHandler(fonts, contentWorld: world, name: "officeFonts")
            let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: config)
            view = web
            fonts.owner = web
            web.navigationDelegate = self
            loading = true
            let html = #"<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; img-src data: blob:; font-src data: blob:; base-uri 'none'; form-action 'none'"><body></body>"#
            if web.loadHTMLString(html, baseURL: nil) == nil {
                finish(.failure(LocalFailure("render", "无法启动离线渲染页")))
            }
        }
    }

    private func finish(_ result: Result<Object, Error>) {
        guard let pending = continuation else { return }
        continuation = nil
        rendering?.cancel()
        rendering = nil
        loading = false
        job.removeAll()
        fonts.owner = nil
        view?.navigationDelegate = nil
        view?.configuration.userContentController.removeScriptMessageHandler(forName: "officeFonts", contentWorld: world)
        view?.stopLoading()
        view = nil
        pending.resume(with: result)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        let allow = webView === view && loading && action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank"
        decisionHandler(allow ? .allow : .cancel)
        if !allow { finish(.failure(LocalFailure("offline", "离线渲染页禁止导航"))) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === view, loading else { return }
        loading = false
        let arguments: Object = ["job": job]
        job.removeAll()
        rendering = Task { @MainActor [weak self, weak webView] in
            guard let self, let webView, self.continuation != nil else { return }
            do {
                try Task.checkCancellation()
                let raw = try await webView.callAsyncJavaScript(officePageScript, arguments: arguments,
                                                                in: nil, contentWorld: self.world)
                try Task.checkCancellation()
                guard let value = raw as? Object else { throw LocalFailure("render", "离线渲染结果无效") }
                self.finish(.success(value))
            } catch is CancellationError {
                self.finish(.failure(CancellationError()))
            } catch {
                self.finish(.failure(LocalFailure("render", error.localizedDescription)))
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(.failure(error))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish(.failure(error))
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        finish(.failure(LocalFailure("render", "离线渲染进程已终止")))
    }
}
