import UIKit

/// 本机项目只从当前账号的项目登记和会话历史读取，不依赖远程设备目录。
@MainActor
final class LocalProjects: UITableViewController {
    typealias Object = LocalEngine.Object
    let account = LocalAccount()
    private var projects: [Object] = []
    private var loading = false
    private let notice = UILabel()
    private let add = UIBarButtonItem(systemItem: .add)

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "本机项目"
        notice.textColor = .secondaryLabel
        notice.textAlignment = .center
        notice.font = .preferredFont(forTextStyle: .footnote)
        notice.adjustsFontSizeToFitWidth = true
        notice.frame.size.height = 42
        tableView.tableHeaderView = notice
        refreshControl = UIRefreshControl()
        refreshControl?.addTarget(self, action: #selector(reload), for: .valueChanged)
        add.target = self
        add.action = #selector(createProject)
        add.accessibilityLabel = "新建项目"
        account.onRevoke = { [weak self] in
            guard let self else { return }
            self.projects = []
            self.navigationController?.dismiss(animated: false)
            self.navigationController?.popToRootViewController(animated: false)
            self.update()
        }
        account.onFailure = { [weak self] error in self?.notice.text = error.localizedDescription }
        NotificationCenter.default.addObserver(self, selector: #selector(reload), name: UIApplication.didBecomeActiveNotification, object: nil)
        update()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        reload()
    }

    private func update() {
        let signed = account.accountId != nil
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: signed ? "退出登录" : "登录", style: .plain, target: self,
                                                          action: signed ? #selector(logout) : #selector(login))
        navigationItem.leftBarButtonItem?.isEnabled = !loading
        navigationItem.rightBarButtonItem = signed ? add : nil
        add.isEnabled = !loading && !account.models.isEmpty
        notice.text = loading ? "读取中" : account.email
        if signed && !loading && account.models.isEmpty { notice.text = "本机只读 · 暂无可用型号" }
        tableView.allowsSelection = !loading
        tableView.reloadData()
    }

    @objc private func reload() {
        guard viewIfLoaded?.window != nil, navigationController?.topViewController === self else { return }
        perform { try await self.account.refresh() }
    }

    private func perform(_ action: @escaping () async throws -> Void) {
        guard !loading else { return }
        loading = true
        update()
        Task {
            var message: String?
            do {
                try await action()
                if account.accountId != nil { projects = try await account.projects() }
            } catch { message = error.localizedDescription }
            loading = false
            refreshControl?.endRefreshing()
            update()
            if let message { notice.text = message }
        }
    }

    @objc private func login() {
        let sheet = UIAlertController(title: "登录本机", message: nil, preferredStyle: .alert)
        sheet.addTextField { field in
            field.placeholder = "邮箱"
            field.textContentType = .username
            field.keyboardType = .emailAddress
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
        }
        sheet.addTextField { field in
            field.placeholder = "密码"
            field.textContentType = .password
            field.isSecureTextEntry = true
        }
        sheet.addAction(UIAlertAction(title: "取消", style: .cancel))
        sheet.addAction(UIAlertAction(title: "登录", style: .default) { [weak self, weak sheet] _ in
            guard let self, let fields = sheet?.textFields, let email = fields[0].text, let password = fields[1].text else { return }
            fields[1].text = nil
            self.perform {
                try await self.account.login(email: email, password: password)
                try await self.account.refresh()
            }
        })
        present(sheet, animated: true)
    }

    @objc private func logout() {
        let sheet = UIAlertController(title: "退出本机账号？", message: nil, preferredStyle: .alert)
        sheet.addAction(UIAlertAction(title: "取消", style: .cancel))
        sheet.addAction(UIAlertAction(title: "退出登录", style: .destructive) { [weak self] _ in
            guard let self else { return }
            self.perform { try await self.account.logout() }
        })
        present(sheet, animated: true)
    }

    @objc private func createProject() {
        let sheet = UIAlertController(title: "新建项目", message: nil, preferredStyle: .alert)
        sheet.addTextField { $0.placeholder = "项目名称" }
        sheet.addAction(UIAlertAction(title: "取消", style: .cancel))
        sheet.addAction(UIAlertAction(title: "选择型号", style: .default) { [weak self, weak sheet] _ in
            let name = sheet?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !name.isEmpty else { self?.notice.text = "项目名称不能为空"; return }
            self?.choose(.create(name: name))
        })
        present(sheet, animated: true)
    }

    private func choose(_ project: LocalConversation.Project) {
        let sheet = UIAlertController(title: "选择型号", message: nil, preferredStyle: .actionSheet)
        sheet.popoverPresentationController?.barButtonItem = add
        for model in account.models {
            sheet.addAction(UIAlertAction(title: model["displayName"] as? String, style: .default) { [weak self] _ in
                self?.open(project, model: model)
            })
        }
        sheet.addAction(UIAlertAction(title: "取消", style: .cancel))
        present(sheet, animated: true)
    }

    private func open(_ project: LocalConversation.Project, model: Object?) {
        guard !loading, account.accountId != nil else { return }
        let show: (String?) -> Void = { [weak self] effort in
            guard let self, self.viewIfLoaded?.window != nil else { return }
            let page = LocalChat(account: self.account, project: project, model: model, effort: effort)
            self.navigationController?.pushViewController(page, animated: true)
        }
        guard let levels = model?["levels"] as? [String], !levels.isEmpty else { return show(nil) }
        let sheet = UIAlertController(title: "思考强度", message: nil, preferredStyle: .actionSheet)
        sheet.popoverPresentationController?.barButtonItem = add
        sheet.addAction(UIAlertAction(title: "型号默认", style: .default) { _ in show(nil) })
        for value in levels { sheet.addAction(UIAlertAction(title: value, style: .default) { _ in show(value) }) }
        sheet.addAction(UIAlertAction(title: "取消", style: .cancel))
        present(sheet, animated: true)
    }

    override func numberOfSections(in tableView: UITableView) -> Int { projects.count }

    private func conversations(_ section: Int) -> [Object] { projects[section]["conversations"] as? [Object] ?? [] }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        projects[section]["name"] as? String
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        conversations(section).count + (account.models.isEmpty ? 0 : 1)
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "conversation") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "conversation")
        var content = cell.defaultContentConfiguration()
        let rows = conversations(indexPath.section)
        if indexPath.row == rows.count {
            content.text = "新建会话"
            content.image = UIImage(systemName: "plus.bubble")
        } else {
            let row = rows[indexPath.row]
            content.text = (row["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "新会话"
            content.secondaryText = model(of: row)?["displayName"] as? String ?? "仅查看历史"
            content.image = UIImage(systemName: "bubble.left")
        }
        cell.contentConfiguration = content
        cell.accessoryType = .disclosureIndicator
        return cell
    }

    private func model(of row: Object) -> Object? {
        account.models.first { $0["id"] as? String == row["model"] as? String }
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        guard let workspace = projects[indexPath.section]["workspaceId"] as? String else { return }
        let rows = conversations(indexPath.section)
        if indexPath.row == rows.count { return choose(.newConversation(workspace: workspace)) }
        let row = rows[indexPath.row]
        guard let id = row["conversationId"] as? String else { return }
        open(.open(workspace: workspace, conversation: id), model: model(of: row))
    }
}
