import UIKit
import WebKit

/// 仅观察真实输入的开始，不消耗或转发手势。
@MainActor
final class BrowserTouch: UIGestureRecognizer {
    var takeOver: (() -> Void)?

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        takeOver?()
        state = .failed
    }
}

/// 任务网页独占原生容器，关闭面板不会销毁标签页。
@MainActor
final class BrowserPanel: UIViewController {
    private let toolbar = UIToolbar()
    private let content = UIView()
    private(set) weak var activePage: BrowserTab?
    var onDismiss: (() -> Void)?

    func closePanel(animated: Bool) {
        guard presentingViewController != nil, !isBeingDismissed else { return }
        dismiss(animated: animated) { [weak self] in self?.onDismiss?() }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        isModalInPresentation = true
        let safe = view.safeAreaLayoutGuide
        for part in [toolbar, content] {
            part.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(part)
        }
        NSLayoutConstraint.activate([
            toolbar.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            toolbar.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            toolbar.topAnchor.constraint(equalTo: safe.topAnchor),
            content.topAnchor.constraint(equalTo: toolbar.bottomAnchor),
            content.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            content.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            content.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
        ])
    }

    func display(_ page: BrowserTab?) {
        loadViewIfNeeded()
        if activePage !== page {
            activePage?.webView.removeFromSuperview()
            activePage = page
            if let webView = page?.webView {
                webView.frame = content.bounds
                webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                content.addSubview(webView)
            }
        }
        var buttons = [UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
            self?.closePanel(animated: true)
        }), UIBarButtonItem.flexibleSpace()]
        if let page {
            let site = UIBarButtonItem(title: page.webView.url?.host ?? "", style: .plain, target: nil, action: nil)
            site.isEnabled = false
            buttons.append(site)
            buttons.append(.flexibleSpace())
            let toggle = UIAction(title: page.controlled ? "接管" : "交还控制") { [weak page] _ in
                guard let page else { return }
                if page.controlled { page.takeOver() } else { page.handBack() }
            }
            buttons.append(UIBarButtonItem(primaryAction: toggle))
        }
        toolbar.items = buttons
    }
}
