import CryptoKit
import UIKit
import WebKit

typealias BrowserObject = [String: Any]

enum BrowserFailure: String, Error {
    case invalid = "invalid_argument"
    case stale = "stale_ref"
    case busy = "browser_busy"
    case unavailable = "browser_unavailable"
    case disconnected = "browser_disconnected"
    case login = "browser_login_required"
    case blocked = "target_blocked"
    case unsupported
    case download = "download_blocked"
    case aborted

    var message: String {
        switch self {
        case .invalid: return "浏览器请求无效"
        case .stale: return "页面或选择请求已更换，请重新观察"
        case .busy: return "标签页正在由其他任务操作"
        case .unavailable: return "本机浏览器不可用或控制已结束"
        case .disconnected: return "浏览器连接已断开，请重新观察"
        case .login: return "请由本人在原页完成验证"
        case .blocked: return "目标当前无法接收操作"
        case .unsupported: return "本机浏览器无法等效执行此操作"
        case .download: return "下载未获授权或文件校验失败"
        case .aborted: return "浏览器操作已停止"
        }
    }
}

struct BrowserScope: Equatable {
    let workspace: String
    let conversation: String
    let root: String
}

extension Dictionary where Key == String, Value == Any {
    func browserID(_ key: String) throws -> String {
        guard let value = self[key] as? String, (1...160).contains(value.utf8.count),
              value.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) ||
                  (97...122).contains($0) || [45, 46, 58, 95].contains($0) }) else { throw BrowserFailure.invalid }
        return value
    }
}

/// 仅由本机执行上下文持有。网页没有原生消息接口，也不提供账号或项目根。
@MainActor
final class LocalBrowser: NSObject {
    private weak var presenter: UIViewController?
    private let authorize: (String, String) -> String?
    typealias LoadPage = @MainActor (WKWebView, URLRequest) -> WKNavigation?
    let loadPage: LoadPage
    let store: WKWebsiteDataStore
    let transfers: BrowserTransfer
    let panel = BrowserPanel()
    private var epoch = UUID().uuidString
    private var stopped = false
    private var pages: [BrowserTab] = []
    private var retired = Set<String>()
    private var deleted = Set<String>()

    init(files: ProjectFiles, presenter: UIViewController,
         loadPage: @escaping LoadPage = { $0.load($1) }, authorize: @escaping (String, String) -> String?) throws {
        self.presenter = presenter
        self.loadPage = loadPage
        self.authorize = authorize
        store = WKWebsiteDataStore(forIdentifier: Self.profile(files.directory.lastPathComponent))
        transfers = try BrowserTransfer(files: files)
        super.init()
        panel.modalPresentationStyle = .fullScreen
        NotificationCenter.default.addObserver(self, selector: #selector(suspend),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(suspend),
                                               name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
    }

    nonisolated static func profile(_ account: String) -> UUID {
        let bytes = Array(SHA256.hash(data: Data(("browser:" + account).utf8)))
        return UUID(uuid: (bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5],
                           (bytes[6] & 15) | 0x40, bytes[7], (bytes[8] & 63) | 0x80, bytes[9],
                           bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]))
    }

    var foreground: Bool {
        let window = panel.viewIfLoaded?.window ?? presenter?.viewIfLoaded?.window
        return !stopped && presenter != nil && window?.windowScene?.activationState == .foregroundActive &&
            UIApplication.shared.isProtectedDataAvailable
    }

    func allowed(_ scope: BrowserScope) -> Bool {
        !stopped && !deleted.contains(scope.conversation) && authorize(scope.workspace, scope.conversation) == scope.root
    }

    private func scope(_ input: BrowserObject) throws -> BrowserScope {
        let workspace = try input.browserID("workspaceId"), conversation = try input.browserID("conversationId")
        guard foreground, !deleted.contains(conversation), let root = authorize(workspace, conversation),
              root.hasPrefix("/projects/"), UUID(uuidString: String(root.dropFirst(10))) != nil else {
            throw BrowserFailure.unavailable
        }
        return BrowserScope(workspace: workspace, conversation: conversation, root: root)
    }

    func transfer(_ input: BrowserObject) async throws -> Any {
        if input["op"] as? String == "discard" {
            try transfers.discard(input.browserID("id"), workspace: input.browserID("workspaceId"),
                                  conversation: input.browserID("conversationId"))
            return NSNull()
        }
        let identity = try scope(input), session = epoch
        return try await transfers.perform(input, scope: identity) { [weak self] in
            self?.epoch == session && self?.foreground == true && self?.allowed(identity) == true
        }
    }

    func request(_ command: BrowserObject) async -> BrowserObject {
        let id = command["requestId"] as? String ?? ""
        let call = BrowserCall(id: id, owner: command["owner"] as? String)
        do {
            _ = try command.browserID("requestId")
            guard let op = command["op"] as? String else { throw BrowserFailure.invalid }
            let result = try await dispatch(op, command, call)
            return ["requestId": id, "ok": true, "data": result]
        } catch {
            let reason = (error as? BrowserFailure) ?? (error is CancellationError ? .aborted : .disconnected)
            return ["requestId": id, "ok": false, "errorKind": reason.rawValue,
                    "executed": call.sent, "message": reason.message]
        }
    }

    private func dispatch(_ op: String, _ input: BrowserObject, _ call: BrowserCall) async throws -> BrowserObject {
        if op == "ready" { return ["epoch": epoch, "isolated": store.isPersistent, "ready": foreground] }
        guard !stopped, input["epoch"] as? String == epoch else { throw BrowserFailure.disconnected }
        let conversation = try input.browserID("conversationId")
        if op == "close.conversation" {
            deleted.insert(conversation)
            for page in pages where page.scope.conversation == conversation { close(page) }
            transfers.clear(conversation: conversation)
            return [:]
        }
        let owner = try input.browserID("owner"), workspace = try input.browserID("workspaceId")
        let visible = pages.filter { $0.scope.workspace == workspace && $0.scope.conversation == conversation }
        guard !pages.contains(where: { $0.owner == owner && ($0.scope.workspace != workspace || $0.scope.conversation != conversation) })
        else { throw BrowserFailure.invalid }
        if op == "release" || op == "cancel" {
            let target = op == "cancel" ? try input.browserID("targetId") : nil
            if target == nil { retired.insert(owner) }
            for page in visible where page.owner == owner || page.pending?.owner == owner { page.cancel(target) }
            return [:]
        }
        try Task.checkCancellation()
        guard !retired.contains(owner) else { throw BrowserFailure.unavailable }
        let identity = try scope(input)
        for page in visible where page.scope != identity { close(page) }
        let current = visible.filter { $0.scope == identity }
        if op == "tabs" { return ["tabs": current.map { $0.info }] }
        if op == "show" || op == "open" {
            guard input["tabId"] == nil || (op == "show" && input["url"] == nil) else { throw BrowserFailure.invalid }
            if op == "show", input["url"] == nil {
                let page: BrowserTab?
                if input["tabId"] != nil {
                    let id = try input.browserID("tabId")
                    guard let match = current.first(where: { $0.id == id }) else { throw BrowserFailure.invalid }
                    page = match
                } else { page = current.last }
                try present(page, user: true)
                page?.takeOver()
                return [:]
            }
            guard let raw = input["url"] as? String, BrowserOrigin.external(URL(string: raw)) else {
                throw BrowserFailure.unsupported
            }
            let page = BrowserTab(browser: self, scope: identity, owner: op == "show" ? nil : owner)
            try present(page, user: op == "show")
            pages.append(page)
            do {
                return try await page.run(op, input, call)
            } catch {
                if page.controlled || op == "show" || !call.sent { close(page) }
                throw error
            }
        }
        let id = try input.browserID("tabId")
        guard let page = current.first(where: { $0.id == id }) else { throw BrowserFailure.invalid }
        try page.claim(owner)
        if op == "bind" { return page.info }
        if op == "close" { close(page); return [:] }
        return try await page.run(op, input, call)
    }

    private func present(_ page: BrowserTab?, user: Bool) throws {
        guard let presenter, !panel.isBeingDismissed, panel.presentedViewController == nil else { throw BrowserFailure.busy }
        if presenter.presentedViewController !== panel {
            guard presenter.presentedViewController == nil, presenter.viewIfLoaded?.window != nil else { throw BrowserFailure.busy }
            presenter.present(panel, animated: false)
        } else if !user && panel.activePage?.controlled == false { throw BrowserFailure.busy }
        panel.display(page)
    }

    func refresh(_ page: BrowserTab) {
        if panel.activePage === page { panel.display(page) }
    }

    private func close(_ page: BrowserTab) {
        pages.removeAll { $0 === page }
        page.dispose()
        if panel.activePage === page {
            panel.display(nil)
            panel.closePanel(animated: false)
        }
    }

    func invalidate() {
        stopped = true
        suspend()
    }

    /// 内容进程失效后旧连接上的所有请求均失效，不重放导航、点击或下载。
    @objc func suspend() {
        epoch = UUID().uuidString
        for page in pages { close(page) }
        transfers.clear()
        retired.removeAll()
        panel.closePanel(animated: false)
    }
}
