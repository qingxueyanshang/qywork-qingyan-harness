import Darwin
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers

/// 面板已经展示不表示用户已经交付；失去归属后不再确认结果。
enum LocalActionResult: Equatable {
    case presented, cancelled, delivered(String), failed(String), unknown

    static func importError(_ error: Error) -> Self {
        if error is CancellationError { return .cancelled }
        guard let local = error as? LocalFailure else { return .failed("导入失败") }
        switch local.code {
        case "EINPROGRESS": return .unknown
        case "ECANCELED": return .cancelled
        default: return .failed(local.message)
        }
    }

    static func share(completed: Bool, activity: String?, error: Error?) -> Self {
        if error != nil { return .failed("分享失败") }
        if !completed { return .cancelled }
        guard let activity, !activity.isEmpty else { return .unknown }
        return .delivered(activity)
    }
}

/// 待选择时可明确取消。开始写文件或展示系统分享面板后，撤权不能证明未交付。
struct LocalActionTicket {
    private(set) var id: UUID?
    private var handedOff = false

    mutating func begin() -> UUID? {
        guard id == nil else { return nil }
        let request = UUID()
        id = request
        handedOff = false
        return request
    }

    mutating func dispatch(_ request: UUID) -> Bool {
        guard id == request, !handedOff else { return false }
        handedOff = true
        return true
    }

    mutating func finish(_ request: UUID) -> Bool {
        guard id == request else { return false }
        id = nil
        return true
    }

    mutating func revoke() -> LocalActionResult? {
        guard id != nil else { return nil }
        id = nil
        return handedOff ? .unknown : .cancelled
    }
}

/// 只读取系统选择器交付的单个副本。项目写入接收完整 Data，读取前限制单件大小。
struct LocalImport: Sendable {
    static let maximumBytes: Int64 = 128 * 1024 * 1024
    private static let extensions = ["docx", "xlsx", "pptx", "md", "csv", "tsv", "log", "webp", "heic", "avif",
                                     "mp4", "mov", "webm", "mkv", "m4a", "mp3", "wav", "flac", "ogg", "opus"]
    static let types: [UTType] = [.plainText, .json, .pdf, .image, .audio, .movie] +
        extensions.compactMap { UTType(filenameExtension: $0) }

    let name: String
    private let base: URL
    private let folder: String

    init(_ url: URL) throws {
        let denied = LocalFailure("EACCES", "不允许导入此文件")
        guard url.isFileURL, url.host?.isEmpty != false, url.query == nil, url.fragment == nil,
              !url.path(percentEncoded: true).lowercased().contains("%2f") else { throw denied }
        let path = url.path(percentEncoded: false)
        let manager = FileManager.default
        var roots = [manager.temporaryDirectory]
        if let documents = manager.urls(for: .documentDirectory, in: .userDomainMask).first {
            roots.append(documents.appendingPathComponent("Inbox", isDirectory: true))
        }
        // 仅规范化系统管理的根目录，不解析用户选择的路径中的链接。
        let bases = roots + roots.map { $0.resolvingSymlinksInPath() }
        guard path.utf8.count < Int(PATH_MAX), !path.utf8.contains(0),
              let root = bases.first(where: { path.hasPrefix($0.path + "/") }) else { throw denied }
        let parts = path.dropFirst(root.path.count + 1).split(separator: "/", omittingEmptySubsequences: false)
        guard let leaf = parts.last, !parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }),
              !leaf.hasPrefix("."), leaf.utf8.count <= Int(NAME_MAX),
              leaf.rangeOfCharacter(from: .controlCharacters.union(CharacterSet(charactersIn: "\\:"))) == nil else { throw denied }
        let name = String(leaf)
        let ext = (name as NSString).pathExtension.lowercased()
        guard name.lowercased().hasSuffix(".canvas.json") || Self.extensions.contains(ext) ||
              UTType(filenameExtension: ext).map({ type in Self.types.contains { type.conforms(to: $0) } }) == true else {
            throw LocalFailure("unsupported", "不支持此文件类型")
        }
        self.name = name
        self.base = root
        self.folder = parts.dropLast().joined(separator: "/")
    }

    static func checkSize(_ count: Int64) throws {
        guard count >= 0, count <= maximumBytes else { throw LocalFailure("EFBIG", "导入文件不能超过 128 MiB") }
    }

    func read() throws -> Data {
        try Task.checkCancellation()
        let denied = LocalFailure("EACCES", "请选择普通文件，不支持链接")
        let changed = LocalFailure("ESTALE", "导入期间文件已变化")
        let root = open(base.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        guard root >= 0 else { throw denied }
        defer { close(root) }
        let parent = QYOpenFolder(root, folder)
        guard parent >= 0 else { throw denied }
        defer { close(parent) }
        guard QYEntryKind(parent, name) == 1 else { throw denied }
        let fd = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw denied }
        let reader = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? reader.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { throw denied }
        try Self.checkSize(info.st_size)
        var bytes = Data(capacity: Int(info.st_size))
        while let chunk = try reader.read(upToCount: 256 * 1024), !chunk.isEmpty {
            try Task.checkCancellation()
            guard bytes.count + chunk.count <= info.st_size else { throw changed }
            bytes.append(chunk)
        }
        var current = stat()
        guard bytes.count == info.st_size, fstatat(parent, name, &current, AT_SYMLINK_NOFOLLOW) == 0,
              current.st_dev == info.st_dev, current.st_ino == info.st_ino, current.st_nlink == 1,
              current.st_size == info.st_size, current.st_mtimespec.tv_sec == info.st_mtimespec.tv_sec,
              current.st_mtimespec.tv_nsec == info.st_mtimespec.tv_nsec else { throw changed }
        return bytes
    }
}

/// 仅允许当前本机页面使用系统选择器和分享面板。选取的文件为副本，不取得原目录授权。
@MainActor
final class LocalActions: NSObject, UIDocumentPickerDelegate {
    private weak var presenter: UIViewController?
    private weak var panel: UIViewController?
    private let files: ProjectFiles
    private let root: String
    private let receive: (LocalActionResult) -> Void
    private var ticket = LocalActionTicket()
    private var transfer: Task<Void, Never>?

    init(presenter: UIViewController, files: ProjectFiles, root: String, receive: @escaping (LocalActionResult) -> Void) {
        self.presenter = presenter
        self.files = files
        self.root = root
        self.receive = receive
    }

    private var active: Bool {
        !(presenter is WorkspaceController) && UIApplication.shared.isProtectedDataAvailable &&
            presenter?.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive
    }

    func revoke() {
        guard let result = ticket.revoke() else { return }
        transfer?.cancel()
        transfer = nil
        panel?.dismiss(animated: false)
        panel = nil
        receive(result)
    }

    private func finish(_ id: UUID, _ result: LocalActionResult) {
        guard ticket.finish(id) else { return }
        panel = nil
        transfer = nil
        receive(result)
    }

    func chooseCopy() {
        guard active, let presenter, presenter.presentedViewController == nil, let id = ticket.begin() else {
            return receive(.failed("当前无法选择文件"))
        }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: LocalImport.types, asCopy: true)
        panel = picker
        picker.delegate = self
        presenter.present(picker, animated: true) { [weak self] in
            if self?.ticket.id == id { self?.receive(.presented) }
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if panel === controller, let id = ticket.id { finish(id, .cancelled) }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard panel === controller, let id = ticket.id else { return }
        guard active, urls.count == 1, let url = urls.first else { return finish(id, .failed("文件不可用")) }
        panel = nil
        do {
            let copy = try LocalImport(url)
            write(id, name: copy.name) { try copy.read() }
        } catch {
            finish(id, .importError(error))
        }
    }

    /// 只接收本机确认页重新编码的图像，不自动发送或分享。
    func saveImage(_ data: Data) {
        guard active, let id = ticket.begin() else { return receive(.failed("当前无法保存画面")) }
        write(id, name: "画面-\(UUID().uuidString).png") {
            guard let source = CGImageSourceCreateWithData(data as CFData, nil),
                  let type = CGImageSourceGetType(source), type as String == UTType.png.identifier,
                  CGImageSourceGetCount(source) == 1, CGImageSourceCreateImageAtIndex(source, 0, nil) != nil else {
                throw LocalFailure("invalid_image", "画面无法读取")
            }
            return data
        }
    }

    private func write(_ id: UUID, name: String, data: @escaping @Sendable () throws -> Data) {
        transfer = Task { [weak self, files, root] in
            guard self?.ticket.id == id else { return }
            do {
                let read = Task.detached { try data() }
                let bytes = try await withTaskCancellationHandler(operation: { try await read.value }, onCancel: { read.cancel() })
                guard let self, self.ticket.id == id else { return }
                guard self.active, !Task.isCancelled else { return self.finish(id, .cancelled) }
                guard self.ticket.dispatch(id) else { return }
                let job = Task.detached {
                    try Task.checkCancellation()
                    try files.write(root, name, data: bytes)
                }
                try await withTaskCancellationHandler(operation: { try await job.value }, onCancel: { job.cancel() })
                self.finish(id, .delivered(name))
            } catch {
                self?.finish(id, .importError(error))
            }
        }
    }

    func shareText(_ text: String, source: UIView) {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return receive(.failed("没有可分享的文字"))
        }
        guard active, presenter?.presentedViewController == nil, let id = ticket.begin() else {
            return receive(.failed("当前无法分享文字"))
        }
        share(id, content: text, source: source)
    }

    func shareCopy(path: String, source: UIView) {
        guard active, presenter?.presentedViewController == nil, let id = ticket.begin() else {
            return receive(.failed("当前无法分享文件"))
        }
        transfer = Task { [weak self, weak source, files, root] in
            guard self?.ticket.id == id else { return }
            do {
                let item = try await Task.detached {
                    let bytes = try files.read(root, path)
                    let temp = try DownloadFile(suggestedName: (path as NSString).lastPathComponent)
                    try bytes.write(to: temp.url, options: [.withoutOverwriting, .completeFileProtection])
                    return temp
                }.value
                self?.share(id, content: item.url, source: source, retaining: item)
            } catch { self?.finish(id, .failed("无法导出文件")) }
        }
    }

    private func share(_ id: UUID, content: Any, source: UIView?, retaining item: DownloadFile? = nil) {
        guard active, let source, let presenter, presenter.presentedViewController == nil,
              source.window === presenter.view.window else { return finish(id, .cancelled) }
        guard ticket.dispatch(id) else { return }
        let sheet = UIActivityViewController(activityItems: [content], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = source
        sheet.popoverPresentationController?.sourceRect = source.bounds
        sheet.completionWithItemsHandler = { [weak self] activity, completed, _, error in
            withExtendedLifetime(item) {
                self?.finish(id, .share(completed: completed, activity: activity?.rawValue, error: error))
            }
        }
        panel = sheet
        presenter.present(sheet, animated: true) { [weak self] in
            if self?.ticket.id == id { self?.receive(.presented) }
        }
    }
}

/// 仅显示该代画面的指引。标记坐标不会触发触摸事件。
struct ScreenGuide {
    private(set) var frame: UUID?
    private var size: CGSize = .zero

    mutating func accept(size: CGSize, active: Bool, protected: Bool) -> UUID? {
        stop()
        guard active, !protected, size.width > 0, size.height > 0 else { return nil }
        self.size = size
        frame = UUID()
        return frame
    }

    func point(_ normalized: CGPoint, on id: UUID, in size: CGSize) -> CGPoint? {
        guard frame == id, self.size == size,
              (0...1).contains(normalized.x), (0...1).contains(normalized.y) else { return nil }
        return CGPoint(x: normalized.x * size.width, y: normalized.y * size.height)
    }

    mutating func stop() { frame = nil }
}
