import UIKit

/// 只展示当前目录和会话的回执。离开本机页面停止采集，返回项目列表时关闭执行上下文。
@MainActor
final class LocalChat: UIViewController {
    typealias Object = LocalEngine.Object
    private let account: LocalAccount
    private let project: LocalConversation.Project
    private let model: Object?
    private let effort: String?
    private var conversation: LocalConversation?
    private var opening: Task<Void, Never>?
    private let transcript = UITextView()
    private let input = UITextView()
    private let toolbar = UIStackView()
    private let status = UILabel()
    private let send = UIButton(type: .system)
    private let files = UIButton(type: .system)
    private let more = UIButton(type: .system)
    private var cursor: String?

    init(account: LocalAccount, project: LocalConversation.Project, model: Object?, effort: String?) {
        self.account = account
        self.project = project
        self.model = model
        self.effort = effort
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        transcript.isEditable = false
        transcript.font = .preferredFont(forTextStyle: .body)
        transcript.adjustsFontForContentSizeCategory = true
        transcript.keyboardDismissMode = .interactive
        status.font = .preferredFont(forTextStyle: .footnote)
        status.textColor = .secondaryLabel
        status.numberOfLines = 2
        status.text = "正在打开项目"
        more.isHidden = true
        more.setTitle("更早记录", for: .normal)
        more.addTarget(self, action: #selector(earlier), for: .touchUpInside)
        input.font = .preferredFont(forTextStyle: .body)
        input.backgroundColor = .secondarySystemBackground
        input.layer.cornerRadius = 12
        input.accessibilityLabel = "消息"
        input.heightAnchor.constraint(equalToConstant: 72).isActive = true
        input.isHidden = model == nil
        send.isHidden = model == nil
        send.addTarget(self, action: #selector(submit), for: .touchUpInside)
        files.setTitle("文件", for: .normal)
        files.addTarget(self, action: #selector(chooseFile), for: .touchUpInside)
        let row = UIStackView(arrangedSubviews: [files, input, send])
        row.spacing = 10
        row.alignment = .center
        for button in [files, send] { button.setContentCompressionResistancePriority(.required, for: .horizontal) }
        toolbar.axis = .vertical
        toolbar.spacing = 5
        let stack = UIStackView(arrangedSubviews: [more, transcript, status, toolbar, row])
        stack.axis = .vertical
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: safe.topAnchor),
            stack.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor, constant: -8),
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 14),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -14),
        ])
        update()
    }

    private var modelLabel: String {
        guard let name = model?["displayName"] as? String else { return "仅查看历史" }
        return [name, effort].compactMap { $0 }.joined(separator: " · ")
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if let conversation { conversation.updateVisibility(true); return }
        guard opening == nil else { return }
        opening = Task {
            defer { opening = nil }
            do {
                let chat = try await LocalConversation.open(account: account, project: project,
                    model: model?["id"] as? String, effort: effort, presenter: self, input: input, bar: toolbar,
                    report: { [weak self] in self?.report($0) }, display: { [weak self] in self?.display($0) })
                guard !Task.isCancelled, navigationController != nil else { try await chat.close(); return }
                conversation = chat
                title = chat.name
                status.text = modelLabel
                chat.onBackground = { [weak self] in self?.navigationController?.popToRootViewController(animated: false) }
                chat.onChange = { [weak self] in self?.update() }
                chat.updateVisibility(view.window != nil)
                update()
            } catch { status.text = error.localizedDescription }
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        conversation?.updateVisibility(false)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        guard isMovingFromParent || navigationController == nil else { return }
        opening?.cancel()
        if let conversation {
            self.conversation = nil
            Task { [account] in
                do { try await conversation.close() } catch { account.onFailure?(error) }
            }
        }
    }

    private func update() {
        let busy = conversation?.running == true
        send.setTitle(busy ? "停止" : "发送", for: .normal)
        send.isEnabled = busy || conversation?.canSend == true
        files.isEnabled = conversation != nil && !busy
    }

    @objc private func submit() {
        guard let conversation else { return }
        if conversation.running {
            Task {
                do { _ = try await conversation.stop() } catch { status.text = error.localizedDescription }
            }
        } else if !conversation.submit() { status.text = "当前无法发送消息" }
    }

    private func append(_ text: String) {
        transcript.textStorage.append(NSAttributedString(string: text, attributes: [.font: UIFont.preferredFont(forTextStyle: .body), .foregroundColor: UIColor.label]))
        transcript.scrollRangeToVisible(NSRange(location: transcript.textStorage.length, length: 0))
    }

    private func display(_ event: Object) {
        switch event["type"] as? String {
        case "workspace.opened":
            if let row = event["workspace"] as? Object, let page = row["history"] as? Object { append(render(page)) }
        case "run.started":
            let message = (event["userMessage"] as? Object)?["content"] as? String ?? ""
            append("\n\n你：\(message)\n\n")
            status.text = modelLabel
        case "text.delta": append(event["delta"] as? String ?? "")
        case "tool.started": append("\n" + (event["toolName"] as? String ?? "工具") + " · ")
        case "tool.finished": append(((event["outcome"] as? Object)?["message"] as? String ?? "") + "\n")
        case "run.error", "mcp.failed": status.text = event["message"] as? String
        case "run.finished":
            if event["status"] as? String == "interrupted" { status.text = "已停止" }
            if let text = Self.charges(event["usage"] as? Object) { append("\n" + text) }
        default: break
        }
    }

    static func charges(_ usage: Object?) -> String? {
        guard let usage, usage["currency"] as? String == "CREDIT" else { return nil }
        guard let model = usage["cost"] as? Double else { return "正在核对" }
        let tools = (usage["media"] as? [Object] ?? []).filter { $0["currency"] as? String == "CREDIT" }
        let total = tools.reduce(model) { $0 + ($1["cost"] as? Double ?? 0) }
        return String(format: "%.6f 积分", total)
    }

    private func render(_ page: Object) -> String {
        cursor = page["nextCursor"] as? String
        more.isHidden = cursor == nil
        let messages = page["messages"] as? [Object] ?? []
        let steps = page["steps"] as? [Object] ?? []
        var lines: [String] = []
        for run in page["runs"] as? [Object] ?? [] {
            if let id = run["userMessageId"] as? String,
               let text = messages.first(where: { $0["id"] as? String == id })?["content"] as? String {
                lines.append("你：" + text)
            }
            for step in steps where step["runId"] as? String == run["id"] as? String {
                if step["kind"] as? String == "text", let text = step["content"] as? String { lines.append(text) }
                if let name = step["toolName"] as? String {
                    let result = (step["payload"] as? Object)?["outcome"] as? Object
                    lines.append(name + " · " + (result?["message"] as? String ?? ""))
                }
            }
            if let message = run["errorMessage"] as? String { lines.append(message) }
            if run["status"] as? String == "interrupted" { lines.append("已停止") }
            if let text = Self.charges(run["usage"] as? Object) { lines.append(text) }
        }
        return lines.joined(separator: "\n\n")
    }

    @objc private func earlier() {
        guard let cursor, let conversation else { return }
        more.isEnabled = false
        Task {
            defer { more.isEnabled = true }
            do {
                let history = try await conversation.history(before: cursor)
                transcript.text = render(history) + "\n\n" + transcript.text
            } catch { status.text = error.localizedDescription }
        }
    }

    private func report(_ result: LocalActionResult) {
        switch result {
        case .presented: return
        case .cancelled: status.text = "已取消"
        case .failed(let message): status.text = message
        case .delivered(let name): status.text = "已完成 · " + name
        case .unknown: status.text = "交付结果未确认"
        }
    }

    private func sheet(_ title: String) -> UIAlertController {
        let menu = UIAlertController(title: title, message: nil, preferredStyle: .actionSheet)
        menu.popoverPresentationController?.sourceView = files
        menu.popoverPresentationController?.sourceRect = files.bounds
        menu.addAction(UIAlertAction(title: "取消", style: .cancel))
        return menu
    }

    @objc private func chooseFile() { browse(".") }

    private func browse(_ directory: String) {
        guard let chat = conversation else { return }
        Task {
            do {
                let items = try await chat.files(in: directory)
                let menu = sheet(directory == "." ? chat.name : directory)
                if directory == "." {
                    menu.addAction(UIAlertAction(title: "导入副本", style: .default) { _ in chat.importCopy() })
                    menu.addAction(UIAlertAction(title: "打开网页", style: .default) { [weak self] _ in self?.openPage() })
                    if model != nil {
                        menu.addAction(UIAlertAction(title: "MCP 服务", style: .default) { [weak self] _ in
                            guard let self else { return }
                            chat.configureServices(source: self.files)
                        })
                    }
                    if let text = input.text, !text.isEmpty {
                        menu.addAction(UIAlertAction(title: "分享草稿", style: .default) { [weak self] _ in
                            guard let self else { return }
                            chat.shareText(text, source: self.files)
                        })
                    }
                }
                for item in items {
                    guard let name = item["name"] else { continue }
                    let path = directory == "." ? name : directory + "/" + name
                    let folder = item["kind"] == "dir"
                    menu.addAction(UIAlertAction(title: folder ? name + "/" : name, style: .default) { [weak self] _ in
                        guard let self else { return }
                        if folder { self.browse(path) } else { self.showFile(path, chat) }
                    })
                }
                present(menu, animated: true)
            } catch { status.text = error.localizedDescription }
        }
    }

    private func showFile(_ path: String, _ chat: LocalConversation) {
        let menu = sheet(path)
        if path.lowercased().hasSuffix(".canvas.json") {
            menu.addAction(UIAlertAction(title: "取帧或导出时间线", style: .default) { [weak self] _ in
                guard let self else { return }
                chat.openCanvas(path: path, source: self.files)
            })
        }
        menu.addAction(UIAlertAction(title: "打开或分享副本", style: .default) { [weak self] _ in
            guard let self else { return }
            chat.shareCopy(path: path, source: self.files)
        })
        present(menu, animated: true)
    }

    private func openPage() {
        let panel = UIAlertController(title: "打开网页", message: nil, preferredStyle: .alert)
        panel.addTextField { $0.keyboardType = .URL; $0.placeholder = "https://"; $0.autocapitalizationType = .none }
        panel.addAction(UIAlertAction(title: "取消", style: .cancel))
        panel.addAction(UIAlertAction(title: "打开", style: .default) { [weak panel, weak self] _ in
            guard let self, let chat = self.conversation, let url = URL(string: panel?.textFields?.first?.text ?? "") else { return }
            Task { self.report(await chat.showConfirmedPage(url)) }
        })
        present(panel, animated: true)
    }
}
