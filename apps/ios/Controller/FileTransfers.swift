import UIKit
import UniformTypeIdentifiers
import WebKit

/// 文件仅经 WebKit 的表单和下载委托传递，不注册脚本消息处理器。
@MainActor
final class FileTransfers: NSObject, WKUIDelegate, UIDocumentPickerDelegate, WKDownloadDelegate {
    private weak var presenter: UIViewController?
    private weak var picker: UIDocumentPickerViewController?
    private var picked: (([URL]?) -> Void)?
    private var download: WKDownload?
    private var destination: DownloadFile?
    private var downloadFailed = false
    private weak var confirmation: UIAlertController?
    private var proposed: (@MainActor @Sendable (URL?) -> Void)?

    init(presenter: UIViewController) {
        self.presenter = presenter
    }

    private var available: Bool {
        presenter?.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive &&
            presenter?.presentedViewController == nil
    }

    private func source(_ frame: WKFrameInfo, in webView: WKWebView) -> URL? {
        guard frame.webView === webView else { return nil }
        let origin = frame.securityOrigin
        return WorkspaceOrigin.fileSource(page: webView.url, mainFrame: frame.isMainFrame,
                                          scheme: origin.protocol, host: origin.host, port: origin.port)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        guard available, picked == nil, download == nil, !parameters.allowsDirectories,
              let origin = source(frame, in: webView), let page = webView.url
        else { return completionHandler(nil) }

        let panel = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: true)
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.delegate = self
        picker = panel
        picked = { [weak self, weak webView] urls in
            guard let webView, webView.url == page, self?.source(frame, in: webView) == origin,
                  let urls, !urls.isEmpty, urls.allSatisfy(DownloadFile.regular)
            else { return completionHandler(nil) }
            completionHandler(urls)
        }
        presenter?.present(panel, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if controller === picker { finishPicking(urls) }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === picker { finishPicking(nil) }
    }

    private func finishPicking(_ urls: [URL]?) {
        let completion = picked
        picked = nil
        picker = nil
        completion?(urls)
    }

    func permits(_ frame: WKFrameInfo, in webView: WKWebView, destination: URL) -> Bool {
        guard let origin = source(frame, in: webView) else { return false }
        return WorkspaceOrigin.permitsDownload(from: origin, to: destination)
    }

    func accept(_ task: WKDownload, in webView: WKWebView) {
        guard available, download == nil, destination == nil, task.webView === webView,
              let request = task.originalRequest, request.httpMethod == "GET",
              let url = request.url, permits(task.originatingFrame, in: webView, destination: url)
        else { return task.cancel(nil) }
        download = task
        task.delegate = self
    }

    func download(_ task: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest,
                  decisionHandler: @escaping @MainActor @Sendable (WKDownload.RedirectPolicy) -> Void) {
        // 文件接口与对象网址均不需要重定向。
        decisionHandler(.cancel)
        if task === download { failDownload() }
    }

    func download(_ task: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
        guard task === download else { return completionHandler(nil) }
        guard let webView = task.webView, let url = response.url, url == task.originalRequest?.url,
              let origin = source(task.originatingFrame, in: webView),
              url.scheme == "blob" || (response as? HTTPURLResponse)?.statusCode == 200 else {
            completionHandler(nil)
            return failDownload()
        }
        let decision = WorkspaceOrigin.downloadDecision(from: origin, to: url, userInitiated: task.isUserInitiated)
        guard decision != .deny, decision != .confirm || available else {
            download = nil
            return completionHandler(nil)
        }
        guard let file = try? DownloadFile(suggestedName: suggestedFilename) else {
            completionHandler(nil)
            return failDownload()
        }
        destination = file
        if decision == .allow { return completionHandler(file.url) }
        proposed = completionHandler
        let alert = UIAlertController(title: "下载文件？", message: file.url.lastPathComponent, preferredStyle: .alert)
        confirmation = alert
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { [weak self] _ in self?.resolve(false) })
        alert.addAction(UIAlertAction(title: "下载", style: .default) { [weak self] _ in self?.resolve(true) })
        presenter?.present(alert, animated: true)
    }

    private func resolve(_ allowed: Bool) {
        guard let completion = proposed else { return }
        proposed = nil
        confirmation?.dismiss(animated: false)
        confirmation = nil
        if !allowed {
            download = nil
            destination = nil
        }
        completion(destination?.url)
    }

    func download(_ task: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if task === download { failDownload() }
    }

    private func failDownload() {
        resolve(false)
        download = nil
        destination = nil
        downloadFailed = true
        presentCompletedDownload()
    }

    func downloadDidFinish(_ task: WKDownload) {
        guard task === download else { return }
        guard let destination, DownloadFile.regular(destination.url) else { return failDownload() }
        download = nil
        presentCompletedDownload()
    }

    func presentCompletedDownload() {
        guard available, let presenter, download == nil else { return }
        if downloadFailed {
            downloadFailed = false
            let alert = UIAlertController(title: "下载失败", message: nil, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "确定", style: .default))
            return presenter.present(alert, animated: true)
        }
        guard let file = destination else { return }
        destination = nil
        let share = UIActivityViewController(activityItems: [file.url], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = presenter.view
        share.popoverPresentationController?.sourceRect = CGRect(
            x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1
        )
        share.completionWithItemsHandler = { _, _, _, _ in withExtendedLifetime(file) {} }
        presenter.present(share, animated: true)
    }

    func invalidate() {
        picker?.dismiss(animated: false)
        finishPicking(nil)
        resolve(false)
        let task = download
        download = nil
        task?.cancel(nil)
        destination = nil
        downloadFailed = false
    }
}
