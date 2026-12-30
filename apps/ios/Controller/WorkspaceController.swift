import Network
import SafariServices
import UIKit
import WebKit

@MainActor
final class WorkspaceController: UIViewController, WKNavigationDelegate {
    private let network = NWPathMonitor()
    private var recovery = PageRecovery()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let status = UILabel()
    private let retry = UIButton(type: .system)
    private lazy var transfers = FileTransfers(presenter: self)
    private let browser = WKWebView(frame: .zero, configuration: WorkspaceController.configuration())

    static func configuration() -> WKWebViewConfiguration {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        return configuration
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        browser.navigationDelegate = self
        browser.uiDelegate = transfers
        browser.allowsLinkPreview = false
        browser.scrollView.contentInsetAdjustmentBehavior = .never
        browser.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(browser)

        status.textColor = .secondaryLabel
        status.font = .preferredFont(forTextStyle: .body)
        status.adjustsFontForContentSizeCategory = true
        retry.setTitle("重试", for: .normal)
        retry.addTarget(self, action: #selector(reopen), for: .touchUpInside)
        let panel = UIStackView(arrangedSubviews: [spinner, status, retry])
        panel.translatesAutoresizingMaskIntoConstraints = false
        panel.axis = .vertical
        panel.alignment = .center
        panel.spacing = 12
        view.addSubview(panel)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            browser.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            browser.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            browser.topAnchor.constraint(equalTo: safe.topAnchor),
            browser.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            panel.centerXAnchor.constraint(equalTo: safe.centerXAnchor),
            panel.centerYAnchor.constraint(equalTo: safe.centerYAnchor),
            retry.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
        network.pathUpdateHandler = { [weak self] path in
            let offline = path.status == .unsatisfied
            Task { @MainActor in
                self?.recovery.setOffline(offline)
                self?.updatePage()
            }
        }
        network.start(queue: DispatchQueue(label: "dev.qywork.ios.path"))
    }

    deinit { network.cancel() }

    func setActive(_ active: Bool) {
        recovery.setActive(active)
        if active {
            updatePage()
            transfers.presentCompletedDownload()
        }
    }

    @objc private func reopen() {
        recovery.requestEntry()
        updatePage()
    }

    private func updatePage() {
        if recovery.beginIfNeeded() {
            browser.load(URLRequest(url: WorkspaceOrigin.entry, cachePolicy: .reloadIgnoringLocalCacheData))
        }
        let visible = recovery.state == .visible
        let waitingForNetwork = !visible && recovery.offline
        let failed = recovery.state == .failed
        browser.isHidden = !visible
        status.isHidden = visible || (!waitingForNetwork && !failed)
        status.text = waitingForNetwork ? "网络未连接" : "无法打开工作区"
        retry.isHidden = !failed || waitingForNetwork
        if visible || failed || waitingForNetwork { spinner.stopAnimating() }
        else { spinner.startAnimating() }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if action.shouldPerformDownload || WorkspaceOrigin.isFileEndpoint(url) {
            let allowed = transfers.permits(action.sourceFrame, in: webView, destination: url)
            return decisionHandler(allowed ? .download : .cancel)
        }
        if action.navigationType == .linkActivated, action.sourceFrame.isMainFrame,
           WorkspaceOrigin.isPage(webView.url), WorkspaceOrigin.isPublicLink(url),
           recovery.active, presentedViewController == nil {
            present(SFSafariViewController(url: url), animated: true)
            return decisionHandler(.cancel)
        }
        guard let target = action.targetFrame else { return decisionHandler(.cancel) }
        if !target.isMainFrame {
            let embedded = WorkspaceOrigin.isWorkspace(webView.url) && WorkspaceOrigin.isFrame(url)
            return decisionHandler(embedded ? .allow : .cancel)
        }
        decisionHandler(action.sourceFrame.isMainFrame && WorkspaceOrigin.isPage(url) ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigation: WKNavigationResponse,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
        guard let url = navigation.response.url else { return decisionHandler(.cancel) }
        let http = navigation.response as? HTTPURLResponse
        let disposition = http?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased()
        if disposition?.hasPrefix("attachment") == true || !navigation.canShowMIMEType {
            if WorkspaceOrigin.isFileEndpoint(url) { return decisionHandler(.download) }
            if navigation.isForMainFrame { failPage() }
            return decisionHandler(.cancel)
        }
        guard navigation.isForMainFrame else {
            return decisionHandler(WorkspaceOrigin.isFrame(url) ? .allow : .cancel)
        }
        guard WorkspaceOrigin.isPage(url), let http, (200...299).contains(http.statusCode),
              http.mimeType == "text/html" else {
            failPage()
            return decisionHandler(.cancel)
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        transfers.accept(download, in: webView)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        transfers.accept(download, in: webView)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        transfers.invalidate()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard WorkspaceOrigin.isPage(webView.url) else { return failPage() }
        recovery.loaded()
        updatePage()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as? URLError)?.code != .cancelled { failPage() }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as? URLError)?.code != .cancelled { failPage() }
    }

    private func failPage() {
        recovery.failed()
        updatePage()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        transfers.invalidate()
        // 内容进程已退出，不重放表单、上传或业务请求。
        if recovery.state == .visible { reopen() } else { failPage() }
    }
}
