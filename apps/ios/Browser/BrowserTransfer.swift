import Darwin
import Foundation
import WebKit

/// WebKit 持有表单文件期间保留独立副本，不延长原项目的读取权限。
final class BrowserCopy: @unchecked Sendable {
    let url: URL
    private let directory: URL

    init(parent: URL, name: String) throws {
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\\"),
              !name.utf8.contains(0) else { throw BrowserFailure.invalid }
        directory = parent.appendingPathComponent(UUID().uuidString, isDirectory: true)
        url = directory.appendingPathComponent(name, isDirectory: false)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                               attributes: [.posixPermissions: 0o700, .protectionKey: FileProtectionType.complete])
    }

    func read() throws -> Data {
        let folder = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard folder >= 0 else { throw BrowserFailure.stale }
        defer { close(folder) }
        var bytes: UnsafeMutablePointer<UInt8>?
        var count = 0
        guard QYReadFile(folder, url.lastPathComponent, &bytes, &count, { _ in Task.isCancelled ? 1 : 0 }, nil) == 0,
              let bytes else { throw BrowserFailure.stale }
        return Data(bytesNoCopy: bytes, count: count, deallocator: .free)
    }

    deinit { try? FileManager.default.removeItem(at: directory) }
}

/// 标识只引用本账号的待交接文件，不参与项目路径解析。
@MainActor
final class BrowserTransfer {
    private struct Upload {
        let batch: [String]
        let id: String
        let scope: BrowserScope
        let path: String
        let copy: BrowserCopy
        let digest: String
        let bytes: Int
        var descriptor: BrowserObject { ["id": id, "name": copy.url.lastPathComponent, "bytes": bytes] }
    }

    private struct Download {
        let scope: BrowserScope
        let file: BrowserCopy
        let digest: String
        let valid: () -> Bool
    }

    private let files: ProjectFiles
    private let directory: URL
    private var uploads: [String: Upload] = [:]
    private var downloads: [String: Download] = [:]
    private var saving: [String: Task<Int, Error>] = [:]

    init(files: ProjectFiles) throws {
        self.files = files
        directory = files.directory.appendingPathComponent("browser-transfer", isDirectory: true)
        guard mkdir(directory.path, 0o700) == 0 || errno == EEXIST else { throw BrowserFailure.unavailable }
        let fd = open(directory.path, O_RDONLY | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC)
        guard fd >= 0 else { throw BrowserFailure.unavailable }
        close(fd)
    }

    private static func relative(_ value: Any?, _ scope: BrowserScope) throws -> String {
        let prefix = scope.root + "/"
        guard let path = value as? String, path.hasPrefix(prefix) else { throw BrowserFailure.invalid }
        let relative = String(path.dropFirst(prefix.count))
        guard !relative.contains("\\"), !relative.utf8.contains(0), !relative.isEmpty,
              relative.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
                  !$0.isEmpty && $0 != "." && $0 != ".." && $0.lowercased() != ".qy" && !$0.lowercased().hasPrefix(".qy-stage-")
              }) else { throw BrowserFailure.invalid }
        return relative
    }

    private nonisolated static func stage(_ files: ProjectFiles, _ directory: URL, _ scope: BrowserScope,
                                          _ paths: [String]) async throws -> [Upload] {
        let ids = paths.map { _ in UUID().uuidString.lowercased() }
        return try zip(ids, paths).map { id, path in
            try Task.checkCancellation()
            let source = try files.read(scope.root, path)
            let copy = try BrowserCopy(parent: directory, name: String(path.split(separator: "/").last!))
            try source.write(to: copy.url, options: [.withoutOverwriting, .completeFileProtection])
            return Upload(batch: ids, id: id, scope: scope, path: path, copy: copy,
                          digest: localDigest(source), bytes: source.count)
        }
    }

    private nonisolated static func verify(_ files: ProjectFiles, _ batch: [Upload]) async throws {
        for entry in batch {
            let original = try files.read(entry.scope.root, entry.path)
            guard localDigest(original) == entry.digest, try entry.copy.read() == original else { throw BrowserFailure.stale }
        }
    }

    func consume(_ descriptors: [BrowserObject], scope: BrowserScope) async throws -> [BrowserCopy] {
        guard !descriptors.isEmpty else { throw BrowserFailure.invalid }
        let batch = try descriptors.map { descriptor -> Upload in
            let id = try descriptor.browserID("id")
            guard let item = uploads[id], item.scope == scope, descriptor["name"] as? String == item.copy.url.lastPathComponent,
                  descriptor["bytes"] as? Int == item.bytes else { throw BrowserFailure.stale }
            return item
        }
        guard batch.first?.batch == batch.map(\.id) else { throw BrowserFailure.stale }
        try await Self.verify(files, batch)
        try Task.checkCancellation()
        guard batch.allSatisfy({ uploads[$0.id] != nil }) else { throw BrowserFailure.stale }
        for item in batch { uploads[item.id] = nil }
        return batch.map(\.copy)
    }

    func destination(_ id: String) throws -> BrowserCopy {
        guard UUID(uuidString: id)?.uuidString.lowercased() == id, downloads[id] == nil, uploads[id] == nil else {
            throw BrowserFailure.download
        }
        return try BrowserCopy(parent: directory, name: id)
    }

    func completed(_ file: BrowserCopy, scope: BrowserScope, valid: @escaping () -> Bool) async throws -> Int {
        let id = file.url.lastPathComponent
        let (digest, count) = try await Self.fingerprint(file)
        guard valid(), downloads[id] == nil, !Task.isCancelled else { throw BrowserFailure.stale }
        downloads[id] = Download(scope: scope, file: file, digest: digest, valid: valid)
        return count
    }

    private nonisolated static func fingerprint(_ file: BrowserCopy) async throws -> (String, Int) {
        let data = try file.read()
        return (localDigest(data), data.count)
    }

    private nonisolated static func check(_ files: ProjectFiles, _ scope: BrowserScope, _ path: String) async throws {
        do {
            _ = try files.read(scope.root, path)
            throw BrowserFailure.download
        } catch let error as LocalFailure where error.code == "ENOENT" { return }
    }

    func perform(_ input: BrowserObject, scope: BrowserScope, valid: @escaping () -> Bool) async throws -> Any {
        try Task.checkCancellation()
        guard valid() else { throw BrowserFailure.unavailable }
        switch input["op"] as? String {
        case "stage":
            guard let raw = input["paths"] as? [String], !raw.isEmpty else { throw BrowserFailure.invalid }
            let paths = try raw.map { try Self.relative($0, scope) }
            let entries = try await Self.stage(files, directory, scope, paths)
            try await Self.verify(files, entries)
            guard valid(), !Task.isCancelled else { throw BrowserFailure.unavailable }
            for item in entries { uploads[item.id] = item }
            return entries.map(\.descriptor)
        case "check":
            try await Self.check(files, scope, Self.relative(input["path"], scope))
            guard valid() else { throw BrowserFailure.unavailable }
            return NSNull()
        case "save":
            let path = try Self.relative(input["path"], scope), id = try input.browserID("id")
            guard let item = downloads[id], item.scope == scope, item.valid(), saving[id] == nil,
                  let count = input["bytes"] as? Int else { throw BrowserFailure.download }
            let task = Task { [files] in
                let source = try await Self.verifiedDownload(item.file, item.digest, count)
                guard item.valid(), valid(), !Task.isCancelled else { throw BrowserFailure.stale }
                return try await Self.commit(files, scope, path, source)
            }
            saving[id] = task
            defer { discard(id) }
            let bytes = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
            guard valid(), item.valid(), !Task.isCancelled else { throw BrowserFailure.stale }
            return bytes
        default: throw BrowserFailure.invalid
        }
    }

    private nonisolated static func verifiedDownload(_ file: BrowserCopy, _ digest: String, _ count: Int) async throws -> Data {
        let data = try file.read()
        guard data.count == count, localDigest(data) == digest else { throw BrowserFailure.download }
        return data
    }

    private nonisolated static func commit(_ files: ProjectFiles, _ scope: BrowserScope, _ path: String,
                                           _ data: Data) async throws -> Int {
        try files.write(scope.root, path, data: data)
        let saved = try files.read(scope.root, path)
        guard saved == data else { throw BrowserFailure.download }
        return saved.count
    }

    // 授权撤销后仍需释放本次暂存，但不得取消其他项目或会话的交接。
    func discard(_ id: String, workspace: String, conversation: String) throws {
        guard let scope = uploads[id]?.scope ?? downloads[id]?.scope else { return }
        guard scope.workspace == workspace, scope.conversation == conversation else { throw BrowserFailure.stale }
        discard(id)
    }

    func discard(_ id: String) {
        saving.removeValue(forKey: id)?.cancel()
        uploads[id] = nil
        downloads[id] = nil
    }

    func clear(conversation: String? = nil) {
        for (id, item) in uploads where conversation == nil || item.scope.conversation == conversation { discard(id) }
        for (id, item) in downloads where conversation == nil || item.scope.conversation == conversation { discard(id) }
    }
}

/// 只接受本次激活对应的导航动作和下载对象，不用网址相同代替请求身份。
@MainActor
final class BrowserDownload: NSObject, WKDownloadDelegate {
    let call: BrowserCall
    private weak var tab: BrowserTab?
    private let document: String
    private let owner: String?
    var endpoint: URL?
    private let file: BrowserCopy
    private var action: WKNavigationAction?
    private var download: WKDownload?
    private var proposed: (@MainActor @Sendable (URL?) -> Void)?
    private var confirmed = false
    private var timer: Task<Void, Never>?

    init(tab: BrowserTab, call: BrowserCall, file: BrowserCopy, idle: Int) {
        self.tab = tab
        self.call = call
        document = tab.document
        owner = tab.owner
        self.file = file
        super.init()
        timer = Task { [weak self] in
            var count: Int64 = 0
            var last = ContinuousClock.now
            let interval = Duration.milliseconds(idle)
            while !Task.isCancelled {
                try? await Task.sleep(for: min(interval, .seconds(1)))
                guard let self, !Task.isCancelled else { return }
                guard valid else { reject(); return }
                let progress = download?.progress.completedUnitCount ?? 0
                if progress > count {
                    count = progress
                    last = .now
                } else if last.duration(to: .now) >= interval {
                    reject()
                    return
                }
            }
        }
    }

    private var valid: Bool {
        guard let tab else { return false }
        return tab.available && tab.pending === call && tab.document == document && tab.owner == owner && tab.controlled
    }

    func authorize(_ value: WKNavigationAction) -> Bool {
        guard valid, let tab, let endpoint, action == nil, value.request.url == endpoint, value.request.httpMethod == "GET",
              value.targetFrame?.isMainFrame == true, BrowserOrigin.matches(value.sourceFrame, tab.webView) else { return false }
        action = value
        return true
    }

    func receive(_ task: WKDownload, action: WKNavigationAction) {
        guard valid, let tab, action === self.action, download == nil, task.webView === tab.webView,
              task.isUserInitiated, task.originalRequest?.url == endpoint, task.originalRequest?.httpMethod == "GET",
              BrowserOrigin.matches(task.originatingFrame, tab.webView) else {
            task.cancel(nil)
            if action === self.action { reject() }
            return
        }
        download = task
        task.delegate = self
    }

    func confirm() {
        confirmed = true
        resolve()
    }

    private func resolve() {
        guard confirmed, let proposed else { return }
        self.proposed = nil
        proposed(valid ? file.url : nil)
    }

    func download(_ task: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest,
                  decisionHandler: @escaping @MainActor @Sendable (WKDownload.RedirectPolicy) -> Void) {
        decisionHandler(.cancel)
        if task === download { reject() }
    }

    func download(_ task: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
        guard task === download else { return completionHandler(nil) }
        guard valid, response.url == endpoint, (response as? HTTPURLResponse)?.statusCode == 200,
              proposed == nil, !FileManager.default.fileExists(atPath: file.url.path) else {
            completionHandler(nil)
            return reject()
        }
        proposed = completionHandler
        resolve()
    }

    func download(_ task: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if task === download { reject() }
    }

    func downloadDidFinish(_ task: WKDownload) {
        guard task === download else { return }
        guard valid, confirmed, let tab, let transfers = tab.browser?.transfers else { return reject() }
        timer?.cancel()
        download = nil
        let id = file.url.lastPathComponent
        call.task = Task { [weak self, weak tab] in
            guard let self, let tab else { return }
            guard valid else { return reject() }
            do {
                let count = try await transfers.completed(file, scope: tab.scope) { [weak tab, document, owner] in
                    guard let tab else { return false }
                    return tab.available && tab.document == document && tab.owner == owner && tab.controlled
                }
                guard valid else { transfers.discard(id); return reject() }
                tab.activation.completed(call.id, id: id)
                tab.succeed(call, ["downloadId": id, "bytes": count])
            } catch { reject() }
        }
    }

    private func reject() { tab?.fail(call, .download) }

    func stop() {
        timer?.cancel()
        proposed?(nil)
        proposed = nil
        let task = download
        download = nil
        task?.delegate = nil
        task?.cancel { [file] _ in withExtendedLifetime(file) {} }
    }
}
