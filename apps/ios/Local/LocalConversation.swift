import Network
import UIKit

/// 仅由原生本机入口持有，不向控制网页提供宿主接口。
@MainActor
final class LocalConversation: NSObject {
    private let engine: LocalEngine
    private let account: LocalAccount
    private let services: LocalServices
    private let model: String?
    var name: String { target.label }
    var running: Bool { requestID != nil }
    var canSend: Bool { model != nil && online && active }
    var onChange: (() -> Void)?
    var onBackground: (() -> Void)?
    private let target: PhoneVoice.Target
    private let root: String
    private var browser: LocalBrowser?
    private var canvas: LocalCanvasMenu?
    private let voice = PhoneVoice()
    private let network = NWPathMonitor()
    private let pointer = UIView()
    private var guide = ScreenGuide()
    private weak var input: UITextView?
    private weak var presenter: UIViewController?
    private var requestID: String?
    private var runID: String?
    private var scheduleDriver: Task<Void, Never>?
    private var checkingDue = false
    private var answer = ""
    private var online = false
    private var closed = false
    private var actions: LocalActions!
    private let report: (LocalActionResult) -> Void
    private let display: (LocalEngine.Object) -> Void
    private var screen: ((UUID, Data) -> Void)?
    private var sensitive = true

    private final class Relay: @unchecked Sendable {
        @MainActor weak var owner: LocalConversation?
        func send(_ value: LocalEngine.Object) {
            DispatchQueue.main.async { self.owner?.receive(value) }
        }
    }

    /// 账号和凭证提供者来自已验证的原生会话，不使用 WebKit 的账号状态。
    enum Project {
        case create(name: String)
        case newConversation(workspace: String)
        case open(workspace: String, conversation: String)
    }

    static func open(account: LocalAccount, project: Project, model: String?, effort: String?,
                       presenter: UIViewController, input: UITextView, bar: UIStackView,
                       report: @escaping (LocalActionResult) -> Void,
                       display: @escaping (LocalEngine.Object) -> Void) async throws -> LocalConversation {
        guard !(presenter is WorkspaceController) else {
            throw LocalFailure("EACCES", "远程控制页不能承载本机会话")
        }
        guard let scope = account.accountId else { throw LocalFailure("unauthorized", "请先登录") }
        let relay = Relay()
        let services = LocalServices()
        let engine = try await account.openEngine(model: model, effort: effort, browser: {
            guard let owner = relay.owner else { throw BrowserFailure.unavailable }
            return try owner.localBrowser()
        }, mcp: services.port) { relay.send($0) }
        do {
            let command: LocalEngine.Object
            switch project {
            case .create(let name):
                command = ["type": "workspace.create", "name": name, "model": model ?? ""]
            case .newConversation(let workspace):
                command = ["type": "conversation.create", "workspaceId": workspace, "model": model ?? ""]
            case .open(let workspace, let conversation):
                command = ["type": "workspace.open", "workspaceId": workspace, "conversationId": conversation]
            }
            let reply = try await engine.dispatch(command)
            guard let result = reply as? LocalEngine.Object, let workspace = result["workspaceId"] as? String,
                  let conversation = result["conversationId"] as? String, let root = result["rootPath"] as? String else {
                throw LocalFailure("missing_workspace", "项目登记失败")
            }
            guard let name = (result["name"] ?? command["name"]) as? String else {
                throw LocalFailure("missing_workspace", "项目名称无效")
            }
            guard account.accountId == scope, !Task.isCancelled else { throw CancellationError() }
            if let saved = result["model"] as? String, let model, saved != model {
                throw LocalFailure("model", "当前会话与所选型号不一致")
            }
            let target = PhoneVoice.Target(account: scope, workspace: workspace, conversation: conversation, label: name)
            services.bind(workspace, presenter: presenter)
            let instance = LocalConversation(account: account, services: services, model: model, engine: engine, target: target, root: root, presenter: presenter,
                                             input: input, bar: bar, report: report, display: display)
            relay.owner = instance
            if case .open = project { display(["type": "workspace.opened", "workspace": result]) }
            return instance
        } catch {
            try await account.close(engine)
            throw error
        }
    }

    private init(account: LocalAccount, services: LocalServices, model: String?, engine: LocalEngine, target: PhoneVoice.Target, root: String, presenter: UIViewController,
                 input: UITextView, bar: UIStackView, report: @escaping (LocalActionResult) -> Void,
                 display: @escaping (LocalEngine.Object) -> Void) {
        self.account = account
        self.services = services
        self.model = model
        self.engine = engine
        self.target = target
        self.root = root
        self.input = input
        self.presenter = presenter
        self.report = report
        self.display = display
        super.init()
        actions = LocalActions(presenter: presenter, files: engine.files, root: root) { [weak self] result in
            guard let self else { return }
            self.report(result)
            if !self.closed && result != .presented { self.bind() }
        }
        voice.presenter = presenter
        voice.onImage = { [weak self] data, target in
            guard let self, self.active, self.target == target else { return }
            self.actions.saveImage(data)
        }
        bar.addArrangedSubview(voice.controls)
        pointer.isUserInteractionEnabled = false
        pointer.layer.borderColor = UIColor.systemOrange.cgColor
        pointer.layer.borderWidth = 3
        pointer.layer.cornerRadius = 15
        voice.onTakeOver = { [weak self] in
            self?.stopGuide()
            self?.browser?.suspend()
            self?.services.cancel()
            self?.actions.revoke()
        }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(deactivate), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(background), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(background), name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
        center.addObserver(self, selector: #selector(bind), name: UIApplication.didBecomeActiveNotification, object: nil)
        network.pathUpdateHandler = { [weak self] state in
            let connected = state.status == .satisfied
            DispatchQueue.main.async {
                self?.online = connected
                self?.bind()
            }
        }
        network.start(queue: DispatchQueue(label: "dev.qywork.ios.local.network"))
    }

    deinit { network.cancel(); scheduleDriver?.cancel() }

    private var active: Bool {
        !closed && account.accountId == target.account && input?.window?.windowScene?.activationState == .foregroundActive &&
            presenter?.viewIfLoaded?.window === input?.window
    }

    @objc private func bind() {
        onChange?()
        guard canSend, presenter?.presentedViewController == nil else { return deactivate() }
        if scheduleDriver == nil {
            scheduleDriver = Task { [weak self] in
                while !Task.isCancelled {
                    await self?.checkDue()
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                }
            }
        }
        voice.bind(target: target, draft: { [weak self] in self?.input?.text ?? "" },
                   setDraft: { [weak self] in self?.input?.text = $0 },
                   send: { [weak self] text, id in self?.send(text, request: id) ?? false })
    }

    private func checkDue() async {
        guard !Task.isCancelled, canSend, !running, !checkingDue,
              presenter?.presentedViewController == nil else { return }
        checkingDue = true
        defer {
            checkingDue = false
            if requestID?.hasPrefix("schedule:") == true { requestID = nil; runID = nil; onChange?() }
        }
        do { _ = try await engine.dispatch(["type": "schedule.tick", "conversationId": target.conversation]) }
        catch { if !closed { report(.failed(error.localizedDescription)) } }
    }

    @objc private func deactivate() {
        scheduleDriver?.cancel()
        scheduleDriver = nil
        voice.unbind()
        services.cancel()
        stopGuide()
    }

    @objc private func background() {
        guard !closed else { return }
        revoke()
        onBackground?()
        Task {
            do { try await account.close(engine) } catch { report(.failed(error.localizedDescription)) }
        }
    }

    private func revoke() {
        closed = true
        network.cancel()
        NotificationCenter.default.removeObserver(self)
        deactivate()
        services.revoke()
        voice.onImage = nil
        canvas?.revoke()
        canvas = nil
        actions.revoke()
        browser?.invalidate()
        browser = nil
        voice.controls.removeFromSuperview()
    }

    func close() async throws {
        if !closed { revoke() }
        try await account.close(engine)
    }

    func updateVisibility(_ visible: Bool) {
        if visible { bind() } else { deactivate(); browser?.suspend() }
    }

    func files(in folder: String = ".") async throws -> [[String: String]] {
        guard active else { throw CancellationError() }
        let entries = try await Task.detached { [files = engine.files, root] in try files.list(root, folder) }.value
        guard active else { throw CancellationError() }
        return entries
    }

    func history(before: String) async throws -> LocalEngine.Object {
        let result = try await engine.dispatch(["type": "workspace.open", "workspaceId": target.workspace,
                                                "conversationId": target.conversation, "before": before])
        guard active, let page = (result as? LocalEngine.Object)?["history"] as? LocalEngine.Object else {
            throw LocalFailure("history", "无法读取会话历史")
        }
        return page
    }

    func submit() -> Bool {
        voice.stopForSubmit()
        guard let input, send(input.text, request: UUID().uuidString) else { return false }
        input.text = ""
        return true
    }

    private func send(_ text: String, request: String) -> Bool {
        guard canSend, requestID == nil, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        requestID = request
        onChange?()
        answer = ""
        runID = nil
        let command = ["type": "message.send", "content": text, "conversationId": target.conversation,
                       "clientRequestId": request]
        Task {
            defer { if requestID == request { requestID = nil; runID = nil; onChange?() } }
            guard !closed else { return }
            do {
                let outcome = try await engine.dispatch(command) as? LocalEngine.Object
                guard !closed else { return }
                if outcome?["status"] as? String == "done", outcome?["runId"] as? String == runID {
                    voice.reply(requestID: request, text: answer)
                }
            } catch {
                guard !closed else { return }
                if runID == nil { voice.reject(requestID: request) }
                report(.failed(error.localizedDescription))
            }
        }
        return true
    }

    private func receive(_ event: LocalEngine.Object) {
        guard !closed, let type = event["type"] as? String else { return }
        if let conversation = event["conversationId"] as? String, conversation != target.conversation { return }
        if type == "run.started", let request = event["clientRequestId"] as? String {
            if checkingDue && request.hasPrefix("schedule:") {
                requestID = request
                answer = ""
                onChange?()
            }
            guard requestID == request else { return }
            runID = event["runId"] as? String
        }
        if let id = event["runId"] as? String, id != runID { return }
        if type == "text.delta", let text = event["delta"] as? String { answer += text }
        if type == "tool.started" { answer = "" }
        display(event)
    }

    func stop() async throws -> Bool {
        let result = try await engine.dispatch(["type": "conversation.interrupt", "conversationId": target.conversation])
        return (result as? LocalEngine.Object)?["interrupted"] as? Bool == true
    }

    func importCopy() {
        guard active else { return }
        deactivate()
        actions.chooseCopy()
    }

    func configureServices(source: UIView) {
        guard active, !running else { return }
        services.configure(source: source, report: report)
    }

    func openCanvas(path: String, source: UIView) {
        guard active, !running, let presenter else { return }
        deactivate()
        canvas = LocalCanvasMenu.present(path: path, root: root, engine: engine, from: presenter, source: source) { [weak self] result in
            guard let self, !self.closed else { return }
            self.canvas = nil
            self.report(result)
            self.bind()
        }
    }

    func shareText(_ text: String, source: UIView) {
        guard active else { return }
        deactivate()
        actions.shareText(text, source: source)
    }

    func shareCopy(path: String, source: UIView) {
        guard active else { return }
        deactivate()
        actions.shareCopy(path: path, source: source)
    }

    private func localBrowser() throws -> LocalBrowser {
        guard !closed, online, let presenter else { throw BrowserFailure.unavailable }
        if let browser, browser.foreground { return browser }
        guard active, presenter.presentedViewController == nil else { throw BrowserFailure.unavailable }
        let page = try LocalBrowser(files: engine.files, presenter: presenter) { [weak self] workspace, conversation in
            guard let self, !self.closed, self.online, self.target.workspace == workspace,
                  self.target.conversation == conversation else { return nil }
            return self.root
        }
        page.panel.onDismiss = { [weak self] in self?.bind() }
        browser = page
        return page
    }

    /// 调用方必须先取得用户对该网址的明确确认。只打开手动页，不交给模型控制。
    func showConfirmedPage(_ url: URL) async -> LocalActionResult {
        guard active, online, let presenter, presenter.presentedViewController == nil,
              BrowserOrigin.external(url) else { return .failed("不能打开此网页") }
        deactivate()
        defer { if !closed && presenter.presentedViewController == nil { bind() } }
        guard let browser = try? localBrowser() else { return .failed("本机浏览器不可用") }
        let ready = await browser.request(["op": "ready", "requestId": UUID().uuidString])
        guard active, !Task.isCancelled, let data = ready["data"] as? BrowserObject,
              data["ready"] as? Bool == true, data["isolated"] as? Bool == true,
              let epoch = data["epoch"] as? String else { return .cancelled }
        let id = UUID().uuidString
        let reply = await browser.request(["op": "show", "requestId": id, "epoch": epoch,
                                           "workspaceId": target.workspace, "conversationId": target.conversation,
                                           "owner": UUID().uuidString, "url": url.absoluteString])
        guard !closed, reply["requestId"] as? String == id else { return .unknown }
        if reply["ok"] as? Bool == true { return .presented }
        return reply["executed"] as? Bool == true ? .unknown : .failed("网页未打开")
    }

    /// 有明确的本机观察者且内容允许共享时才向用户提供系统共享操作。
    func observe(protected: Bool, receive: ((UUID, Data) -> Void)?) {
        stopGuide()
        sensitive = protected
        guard !protected, active, let receive else { return }
        screen = receive
        voice.screen.onFrame = { [weak self] bytes in
            guard let self, self.active, !self.sensitive, self.voice.screen.active,
                  let host = self.presenter, host.presentedViewController == nil,
                  let id = self.guide.accept(size: host.view.bounds.size, active: self.active, protected: self.sensitive)
            else { self?.stopGuide(); return }
            self.screen?(id, bytes)
        }
        bind()
    }

    func indicate(frame: UUID, location: CGPoint) {
        guard active, !sensitive, voice.screen.active, voice.screen.latest != nil,
              let host = presenter, host.presentedViewController == nil,
              let point = guide.point(location, on: frame, in: host.view.bounds.size) else { return }
        pointer.bounds.size = CGSize(width: 30, height: 30)
        pointer.center = point
        host.view.addSubview(pointer)
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.pointer.removeFromSuperview() }
    }

    private func stopGuide() {
        sensitive = true
        guide.stop()
        voice.screen.onFrame = nil
        screen = nil
        voice.screen.stop()
        pointer.removeFromSuperview()
    }
}
