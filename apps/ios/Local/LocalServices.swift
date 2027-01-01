import UIKit

/// 手动添加的服务只在当前本机会话有效，发出工具参数之前逐次确认。
@MainActor
final class LocalServices {
    private var services: [ApprovedMcp] = []
    private var workspace: String?
    private weak var presenter: UIViewController?
    private weak var question: UIAlertController?
    private var pending: (id: UUID, answer: CheckedContinuation<Bool, Never>)?

    var port: McpHTTP {
        McpHTTP(approved: { [weak self] project in await self?.list(project) ?? [] },
                consent: { [weak self] project, server, body in
                    guard let self else { return false }
                    return await self.confirm(project, server, body)
                })
    }

    func bind(_ id: String, presenter: UIViewController) {
        guard !(presenter is WorkspaceController) else { return }
        workspace = id
        self.presenter = presenter
    }

    func revoke() {
        cancel()
        services.removeAll()
        workspace = nil
        presenter = nil
    }

    func cancel() {
        if let pending { answer(pending.id, false) }
        question?.dismiss(animated: false)
        question = nil
    }

    private func list(_ id: String) -> [ApprovedMcp] {
        guard workspace == id, UIApplication.shared.isProtectedDataAvailable,
              presenter?.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive else { return [] }
        return services
    }

    func configure(source: UIView, report: @escaping (LocalActionResult) -> Void) {
        guard let presenter, let workspace, presenter.viewIfLoaded?.window === source.window else { return }
        let panel = UIAlertController(title: "本次会话的 MCP 服务", message: nil, preferredStyle: .actionSheet)
        panel.popoverPresentationController?.sourceView = source
        panel.popoverPresentationController?.sourceRect = source.bounds
        for item in list(workspace) {
            panel.addAction(UIAlertAction(title: "移除 \(item.name) · \(item.url.host ?? "")", style: .destructive) { [weak self] _ in
                self?.services.removeAll { $0.revision == item.revision }
            })
        }
        panel.addAction(UIAlertAction(title: "添加 HTTPS 服务", style: .default) { [weak self] _ in
            guard let self, let presenter = self.presenter else { return }
            let form = UIAlertController(title: "本次会话允许连接", message: nil, preferredStyle: .alert)
            form.addTextField { $0.placeholder = "名称" }
            form.addTextField { $0.placeholder = "https://"; $0.keyboardType = .URL; $0.autocapitalizationType = .none }
            form.addAction(UIAlertAction(title: "取消", style: .cancel))
            form.addAction(UIAlertAction(title: "允许", style: .default) { [weak self, weak form] _ in
                guard let self, let fields = form?.textFields, self.workspace == workspace,
                      let name = fields[0].text?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty,
                      !self.services.contains(where: { $0.name == name }),
                      let url = URL(string: fields[1].text ?? ""), url.scheme?.lowercased() == "https",
                      url.host?.isEmpty == false, url.fragment == nil, url.user == nil, url.password == nil else {
                    return report(.failed("请核对服务名称与 HTTPS 地址"))
                }
                self.services.append(ApprovedMcp(name: name, revision: UUID().uuidString, url: url, headers: [:]))
                report(.delivered(name))
            })
            presenter.present(form, animated: true)
        })
        panel.addAction(UIAlertAction(title: "取消", style: .cancel))
        presenter.present(panel, animated: true)
    }

    private func answer(_ id: UUID, _ accepted: Bool) {
        guard let item = pending, item.id == id else { return }
        pending = nil
        item.answer.resume(returning: accepted)
    }

    private func confirm(_ project: String, _ server: ApprovedMcp, _ data: Data) async -> Bool {
        guard let presenter, presenter.presentedViewController == nil, pending == nil,
              list(project).contains(where: { $0.revision == server.revision }),
              let body = String(data: data, encoding: .utf8) else { return false }
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                guard !Task.isCancelled else { return continuation.resume(returning: false) }
                let form = UIAlertController(title: "允许发送至 \(server.name)？", message: "\(server.url.host ?? "")\n\n\(body)", preferredStyle: .alert)
                pending = (id, continuation)
                question = form
                form.addAction(UIAlertAction(title: "拒绝", style: .cancel) { [weak self] _ in self?.answer(id, false) })
                form.addAction(UIAlertAction(title: "允许本次", style: .default) { [weak self] _ in self?.answer(id, true) })
                presenter.present(form, animated: true)
            }
        } onCancel: {
            Task { @MainActor in if self.pending?.id == id { self.cancel() } }
        }
    }
}
