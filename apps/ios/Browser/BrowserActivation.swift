import UIKit
import UniformTypeIdentifiers
import WebKit

/// 每个选择请求只向 WebKit 答复一次，不把用户选择器的结果交给任务。
@MainActor
final class BrowserChoice {
    typealias Reply = @MainActor @Sendable ([URL]?) -> Void
    let id = UUID().uuidString
    let source: String
    let document: String
    let owner: String?
    let multiple: Bool
    private var reply: Reply?

    init(source: String, document: String, owner: String?, multiple: Bool, reply: @escaping Reply) {
        self.source = source
        self.document = document
        self.owner = owner
        self.multiple = multiple
        self.reply = reply
    }

    @discardableResult
    func finish(_ urls: [URL]? = nil) -> Bool {
        guard let completion = reply else { return false }
        reply = nil
        guard let urls, !urls.isEmpty, multiple || urls.count == 1, urls.allSatisfy(DownloadFile.regular) else {
            completion(nil)
            return false
        }
        completion(urls)
        return true
    }
}

/// 只使用当前任务页公开的可激活元素。DOM 只记录命中关系和可信事件，不合成点击、不读取文件。
@MainActor
final class BrowserActivation: NSObject, UIDocumentPickerDelegate {
    private weak var tab: BrowserTab?
    private var choice: BrowserChoice?
    private weak var picker: UIDocumentPickerViewController?
    private var delivered: [BrowserCopy] = []
    private var clicking: BrowserCall?
    private var download: BrowserDownload?
    private var saved: [String: String] = [:]

    init(tab: BrowserTab) { self.tab = tab }

    // 共用脚本返回的是 JSON 字符串，落点与目标节点必须来自同一次求值。
    static let track = #"""
    (run => {
        const raw = run(), result = JSON.parse(raw)
        delete document.__qyPoint
        if (Number.isFinite(result.x) && Number.isFinite(result.y)) {
            const {x,y} = result, hit = document.elementFromPoint(x,y)
            const node = hit?.closest('a[href],button,input,[role=button],[role=link]')
            if (node && document.__qyMobileNodes?.nodes.has(node)) {
                document.__qyPoint = {x,y,hit,node,href:node.href,type:node.type,id:node.id,name:node.name}
            }
        }
        return raw
    })
    """#

    static func tracked(_ script: String) -> String { "(\(track))(() => (\(script)))" }

    static let prepare = #"""
    const p = document.__qyPoint
    delete document.__qyPoint
    if (!p || p.x !== x || p.y !== y || !p.node.isConnected || p.node.disabled ||
        p.node.id !== p.id || p.node.name !== p.name || p.node.type !== p.type || p.node.href !== p.href ||
        document.elementFromPoint(x,y) !== p.hit ||
        !p.node.contains(p.hit) || p.node.matches('input[type=password]')) return null
    if (JSON.parse(\#(browserPageCheck)).ok !== true) return {private:true}
    const box = p.node.getBoundingClientRect(), view = window.visualViewport
    const fragment = Array.from(p.node.getClientRects()).sort((a,b)=>b.width*b.height-a.width*a.height)[0]
    if (!view || !view.width || !view.height || !fragment || fragment.width <= 0 || fragment.height <= 0 ||
        x !== fragment.left + fragment.width/2 || y !== fragment.top + fragment.height/2) return null
    document.__qyActivation?.stop()
    const state = {trusted:false, input:null, stop:()=>window.removeEventListener('click',capture,true)}
    function capture(event) {
        if (event.isTrusted && event.composedPath().includes(p.node)) state.trusted = true
        if (state.trusted && event.target.matches?.('input[type=file]')) {
            state.input = event.target
            state.id = state.input.id
            state.name = state.input.name
        }
    }
    document.__qyActivation = state
    window.addEventListener('click',capture,true)
    return {left:(box.left-view.offsetLeft)/view.width, top:(box.top-view.offsetTop)/view.height,
            width:box.width/view.width, height:box.height/view.height,
            file:p.node.matches('input[type=file]'), href:p.node.matches('a[download]') ? p.href : ''}
    """#

    static let proof = #"""
    const state = document.__qyActivation
    if (!state) return false
    state.stop()
    if (JSON.parse(\#(browserPageCheck)).ok !== true) return 'private'
    const current = () => !!state.input?.isConnected && state.input.type === 'file' &&
        state.input.id === state.id && state.input.name === state.name && state.input.ownerDocument === document &&
        !state.input.disabled && state.input.multiple === multiple
    if (!state.trusted || (file && !current())) return false
    if (file && typeof watch !== 'undefined' && watch) {
        const input = state.input
        state.received = new Promise(resolve => {
            const finish = value => {
                input.removeEventListener('change', changed, true)
                input.removeEventListener('cancel', changed, true)
                resolve(value)
            }
            const changed = event => {
                if (!event.isTrusted || event.target !== input) return
                finish(event.type === 'change' && current() ? input.files.length : false)
            }
            state.cancel = () => finish(false)
            input.addEventListener('change', changed, true)
            input.addEventListener('cancel', changed, true)
        })
    }
    return true
    """#

    // 选择回调只提交候选文件。仅确认本次原控件的变更，不提取文件内容。
    static let receipt = #"""
    const state = document.__qyActivation
    if (!state?.received) return false
    const result = await state.received
    if (state !== document.__qyActivation) return false
    delete document.__qyActivation
    return result
    """#

    private func element(_ webView: WKWebView, _ info: BrowserObject) throws -> NSObject {
        guard let left = info["left"] as? Double, let top = info["top"] as? Double,
              let width = info["width"] as? Double, let height = info["height"] as? Double,
              let window = webView.window, window.isKeyWindow, tab?.browser?.panel.activePage === tab else {
            throw BrowserFailure.blocked
        }
        let size = webView.bounds.size
        let rect = CGRect(x: left * size.width, y: top * size.height, width: width * size.width, height: height * size.height)
        let center = CGPoint(x: rect.midX, y: rect.midY)
        guard webView.bounds.contains(center), let view = window.hitTest(webView.convert(center, to: window), with: nil),
              view.isDescendant(of: webView) else { throw BrowserFailure.blocked }
        let screen = UIAccessibility.convertToScreenCoordinates(rect, in: webView)
        var seen = Set<ObjectIdentifier>()
        var matches: [NSObject] = []
        func visit(_ object: NSObject) {
            guard seen.insert(ObjectIdentifier(object)).inserted, !object.accessibilityElementsHidden else { return }
            if object.isAccessibilityElement {
                let frame = object.accessibilityFrame
                if !object.accessibilityTraits.contains(.notEnabled),
                   screen.insetBy(dx: -1, dy: -1).contains(frame), frame.insetBy(dx: -1, dy: -1).contains(screen) {
                    matches.append(object)
                }
                return
            }
            let count = object.accessibilityElementCount()
            if count > 0 && count != NSNotFound {
                for index in 0..<count {
                    if let child = object.accessibilityElement(at: index) as? NSObject { visit(child) }
                }
            } else if let container = object as? UIView {
                for child in container.subviews where !child.isHidden { visit(child) }
            }
        }
        visit(webView)
        guard matches.count == 1 else { throw BrowserFailure.unsupported }
        return matches[0]
    }

    private func verified(_ tab: BrowserTab, _ selection: BrowserChoice?, watch: Bool = false) async throws -> Bool {
        let args: BrowserObject = ["file": selection != nil, "multiple": selection?.multiple ?? false, "watch": watch]
        let document = tab.document
        let result = try await tab.webView.callAsyncJavaScript(Self.proof, arguments: args, in: nil, contentWorld: tab.world)
        guard tab.document == document, !Task.isCancelled else { throw BrowserFailure.stale }
        if result as? String == "private" { tab.takeOver(login: true); return false }
        return result as? Bool == true
    }

    func perform(_ op: String, _ input: BrowserObject, _ call: BrowserCall) async throws {
        guard let tab, let browser = tab.browser, let owner = tab.owner else { throw BrowserFailure.unavailable }
        let document = tab.document
        let descriptors = input["files"] as? [BrowserObject]
        if op == "upload" && descriptors?.isEmpty != false { throw BrowserFailure.invalid }
        if let id = input["chooserId"] as? String {
            guard op == "upload", input["x"] == nil, input["y"] == nil, let choice,
                  choice.id == id, choice.document == document, choice.owner == owner else { throw BrowserFailure.stale }
        } else {
            guard let x = input["x"] as? Double, let y = input["y"] as? Double,
                  x.isFinite, y.isFinite, x >= 0, y >= 0 else { throw BrowserFailure.invalid }
            endChoice()
            if op == "download" {
                guard let idle = input["idleMs"] as? Int, idle > 0 else { throw BrowserFailure.invalid }
                let destination = try browser.transfers.destination(input.browserID("downloadId"))
                download = BrowserDownload(tab: tab, call: call, file: destination, idle: idle)
            }
            clicking = call
            let raw = try await tab.webView.callAsyncJavaScript(Self.prepare, arguments: ["x": x, "y": y],
                                                               in: nil, contentWorld: tab.world)
            guard tab.pending === call, tab.available, let info = raw as? BrowserObject else { throw BrowserFailure.blocked }
            if info["private"] as? Bool == true { return tab.takeOver(login: true) }
            let file = info["file"] as? Bool == true
            if op == "upload" && !file { throw BrowserFailure.invalid }
            if op == "download" {
                guard let raw = info["href"] as? String, let url = URL(string: raw), BrowserOrigin.external(url) else {
                    throw BrowserFailure.unsupported
                }
                download?.endpoint = url
            } else if let href = info["href"] as? String, !href.isEmpty { throw BrowserFailure.unsupported }
            let target = try element(tab.webView, info)
            guard target.accessibilityActivate() else { throw BrowserFailure.unsupported }
            call.sent = true
            guard try await verified(tab, nil), tab.pending === call, clicking === call, tab.available else {
                throw BrowserFailure.unsupported
            }
            clicking = nil
            if let download {
                download.confirm()
                return
            }
            if file && choice == nil { throw BrowserFailure.unsupported }
            if op == "tap" {
                if let choice {
                    guard try await verified(tab, choice), self.choice === choice else { throw BrowserFailure.stale }
                    tab.succeed(call, ["chooserId": choice.id, "multiple": choice.multiple])
                } else { tab.succeed(call, [:]) }
                return
            }
        }
        guard let choice, choice.owner == owner, choice.document == document, let descriptors,
              choice.multiple || descriptors.count == 1 else { throw BrowserFailure.stale }
        do {
            let copies = try await browser.transfers.consume(descriptors, scope: tab.scope)
            guard try await verified(tab, choice, watch: true), tab.pending === call, self.choice === choice,
                  tab.available, tab.owner == owner, tab.document == document else { throw BrowserFailure.stale }
            guard choice.finish(copies.map(\.url)) else { throw BrowserFailure.stale }
            delivered += copies
            call.sent = true
            let count = try await tab.webView.callAsyncJavaScript(Self.receipt, arguments: [:], in: nil, contentWorld: tab.world)
            guard tab.pending === call, self.choice === choice, tab.available, tab.owner == owner,
                  tab.document == document else { throw BrowserFailure.stale }
            self.choice = nil
            guard count as? Int == copies.count else { throw BrowserFailure.unsupported }
            tab.succeed(call, ["count": copies.count])
        } catch {
            if self.choice === choice { endChoice() }
            throw (error as? BrowserFailure) ?? .stale
        }
    }

    func choose(multiple: Bool, reply: @escaping BrowserChoice.Reply) {
        guard let tab, let panel = tab.browser?.panel, panel.activePage === tab, tab.webView.window != nil,
              panel.presentedViewController == nil else { return reply(nil) }
        if choice != nil { endChoice(); return reply(nil) }
        if tab.controlled {
            guard let clicking, clicking.sent, clicking === tab.pending, download == nil else { return reply(nil) }
            choice = BrowserChoice(source: clicking.id, document: tab.document, owner: tab.owner, multiple: multiple, reply: reply)
        } else {
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: true)
            picker.allowsMultipleSelection = multiple
            picker.delegate = self
            choice = BrowserChoice(source: UUID().uuidString, document: tab.document, owner: nil, multiple: multiple, reply: reply)
            self.picker = picker
            panel.present(picker, animated: true)
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard controller === picker else { return }
        guard let tab, !tab.controlled, tab.available, choice?.document == tab.document else { return endChoice() }
        picker = nil
        choice?.finish(urls)
        choice = nil
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === picker { endChoice() }
    }

    private func endChoice() {
        picker?.dismiss(animated: false)
        picker = nil
        let previous = choice
        if previous?.owner != nil { clearActivation() }
        choice = nil
        previous?.finish()
    }

    func authorize(_ action: WKNavigationAction) -> Bool { download?.authorize(action) == true }

    func receive(_ task: WKDownload, action: WKNavigationAction) {
        guard let download else { return task.cancel(nil) }
        download.receive(task, action: action)
    }

    func completed(_ request: String, id: String) {
        saved[request] = id
        download = nil
    }

    func cancel(_ request: String) {
        if clicking?.id == request { clicking = nil; clearActivation() }
        if choice?.source == request { endChoice() }
        if download?.call.id == request { download?.stop(); download = nil }
        if let id = saved.removeValue(forKey: request) { tab?.browser?.transfers.discard(id) }
    }

    // 只撤销已激活的控件，不删除下一笔请求刚定位的目标。
    private func clearActivation() {
        guard let tab else { return }
        let cleanup = """
        document.__qyActivation?.stop(); document.__qyActivation?.cancel?.()
        delete document.__qyActivation
        """
        tab.webView.evaluateJavaScript(cleanup, in: nil, in: tab.world, completionHandler: nil)
    }

    func invalidate() {
        if clicking != nil && choice == nil { clearActivation() }
        endChoice()
        clicking = nil
        download?.stop()
        download = nil
        for id in saved.values { tab?.browser?.transfers.discard(id) }
        saved.removeAll()
        delivered.removeAll()
    }
}
