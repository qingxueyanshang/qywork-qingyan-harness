import UIKit

/// 本机项目文件菜单的画布操作。面板只持有本次读取的版本和卡片标识，媒体由原会话操作。
@MainActor
final class LocalCanvasMenu: UITableViewController {
    private struct Card {
        let id: String
        let name: String
        let timeline: Bool

        init?(_ fields: [String: String]) {
            guard let id = fields["id"], let name = fields["name"], let kind = fields["kind"],
                  kind == "video" || kind == "timeline" else { return nil }
            self.id = id
            self.name = name.isEmpty ? id : name
            timeline = kind == "timeline"
        }
    }

    private let engine: LocalEngine
    private let path: String
    private let root: String
    private var report: ((LocalActionResult) -> Void)?
    private var cards: [Card] = []
    private var version: String?
    private var requestID: String?
    private var stopping = false

    private init(path: String, root: String, engine: LocalEngine, report: @escaping (LocalActionResult) -> Void) {
        self.path = path
        self.root = root
        self.engine = engine
        self.report = report
        super.init(style: .insetGrouped)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { return nil }

    @discardableResult
    static func present(path: String, root: String, engine: LocalEngine, from presenter: UIViewController,
                        source: UIView, report: @escaping (LocalActionResult) -> Void) -> LocalCanvasMenu {
        let menu = LocalCanvasMenu(path: path, root: root, engine: engine, report: report)
        func show() {
            guard menu.report != nil else { return }
            guard !(presenter is WorkspaceController), presenter.presentedViewController == nil,
                  let window = source.window, window === presenter.viewIfLoaded?.window,
                  window.windowScene?.activationState == .foregroundActive, UIApplication.shared.isProtectedDataAvailable else {
                menu.finish(.failed("当前无法打开本机画布"))
                return
            }
            let panel = UINavigationController(rootViewController: menu)
            panel.modalPresentationStyle = .formSheet
            panel.isModalInPresentation = true
            presenter.present(panel, animated: true) { menu.loadCards() }
        }
        if let sheet = presenter.presentedViewController as? UIAlertController, sheet.isBeingDismissed,
           let transition = sheet.transitionCoordinator, transition.animate(alongsideTransition: nil, completion: { _ in show() }) {
            return menu
        }
        show()
        return menu
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "读取画布…"
        navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(stop))
    }

    private func loadCards() {
        run(["action": "read_canvas"]) { [weak self] receipt in
            guard let self else { return }
            guard let version = receipt["version"] as? String, let list = receipt["cards"] as? [[String: String]] else {
                return finish(.failed("无法读取画布"))
            }
            self.version = version
            cards = list.compactMap(Card.init)
            guard !cards.isEmpty else { return finish(.failed("画布中没有可取帧的视频或可导出的时间线")) }
            title = (path as NSString).lastPathComponent
            tableView.reloadData()
        }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { cards.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let card = cards[indexPath.row]
        let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
        var content = cell.defaultContentConfiguration()
        content.text = card.name
        content.secondaryText = card.timeline ? "导出时间线 · MP4" : "选取时刻并取帧 · PNG"
        content.image = UIImage(systemName: card.timeline ? "film" : "photo")
        cell.contentConfiguration = content
        cell.accessoryType = .disclosureIndicator
        cell.accessibilityTraits.insert(.button)
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        guard requestID == nil, let version, report != nil else { return }
        let card = cards[indexPath.row]
        let prompt = UIAlertController(title: card.name,
                                       message: card.timeline ? "按原有片段和声音设置导出 MP4 并添加到画布？" : "取帧时刻（秒）",
                                       preferredStyle: .alert)
        if !card.timeline {
            prompt.addTextField { field in
                field.keyboardType = .decimalPad
                field.placeholder = "0"
                field.text = "0"
            }
        }
        prompt.addAction(UIAlertAction(title: "取消", style: .cancel))
        prompt.addAction(UIAlertAction(title: card.timeline ? "导出" : "取帧", style: .default) { [weak self, weak prompt] _ in
            guard let self, self.report != nil else { return }
            var command: LocalEngine.Object = ["version": version, "node": card.id,
                                               "action": card.timeline ? "export_timeline" : "capture_canvas_frame"]
            if !card.timeline {
                let text = prompt?.textFields?.first?.text ?? ""
                guard let at = Double(text.replacingOccurrences(of: ",", with: ".")), at.isFinite, at >= 0 else {
                    return self.finish(.failed("请输入非负秒数"))
                }
                command["at"] = at
            }
            self.title = card.timeline ? "正在导出…" : "正在取帧…"
            self.run(command) { [weak self] receipt in
                guard let saved = receipt["path"] as? String else { self?.finish(.unknown); return }
                self?.finish(.delivered(saved))
            }
        })
        present(prompt, animated: true)
    }

    private func run(_ fields: LocalEngine.Object, success: @escaping (LocalEngine.Object) -> Void) {
        guard report != nil, requestID == nil else { return }
        guard viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive,
              UIApplication.shared.isProtectedDataAvailable else { return finish(.cancelled) }
        let id = UUID().uuidString
        requestID = id
        tableView.isUserInteractionEnabled = false
        var command = fields
        command["type"] = "canvas"
        command["requestId"] = id
        command["path"] = path
        command["root"] = root
        Task {
            guard requestID == id else { return }
            if stopping { return finish(.cancelled) }
            do {
                let value = try await engine.dispatch(command)
                guard requestID == id else { return }
                requestID = nil
                if stopping && version == nil { return finish(.cancelled) }
                guard let receipt = value as? LocalEngine.Object else { return finish(.unknown) }
                tableView.isUserInteractionEnabled = true
                success(receipt)
            } catch {
                guard requestID == id else { return }
                if let failure = error as? LocalFailure {
                    switch failure.code {
                    case "ECANCELED": finish(.cancelled)
                    case "EINPROGRESS", "closed": finish(.unknown)
                    default: finish(.failed(failure.message))
                    }
                } else { finish(.unknown) }
            }
        }
    }

    /// 停止请求不等于没有写入，仍等待该次操作的最终回执。
    @objc private func stop() {
        guard let requestID else { return finish(.cancelled) }
        guard !stopping else { return }
        stopping = true
        title = "正在停止…"
        navigationItem.leftBarButtonItem?.isEnabled = false
        let command = ["type": "canvas", "action": "cancel", "root": root, "requestId": requestID]
        Task { [engine] in _ = try? await engine.dispatch(command) }
    }

    func revoke() {
        report = nil
        if requestID != nil { stop() }
        requestID = nil
        navigationController?.dismiss(animated: false)
    }

    private func finish(_ result: LocalActionResult) {
        requestID = nil
        let send = { [self] in
            let callback = report
            report = nil
            callback?(result)
        }
        if let panel = navigationController { panel.dismiss(animated: true, completion: send) }
        else { send() }
    }
}
