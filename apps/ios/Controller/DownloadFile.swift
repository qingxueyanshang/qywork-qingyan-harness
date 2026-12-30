import Foundation

/// 独占临时目录，分享完成或传输终止时释放。文件名不能指定目录或隐藏扩展名。
final class DownloadFile {
    let url: URL
    private let directory: URL

    init(suggestedName: String) throws {
        let name = suggestedName.trimmingCharacters(in: .whitespacesAndNewlines)
        let forbidden = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "/\\:"))
        let safe = !name.isEmpty && !name.hasPrefix(".") && !name.contains("..") &&
            name.utf8.count <= 240 && name.rangeOfCharacter(from: forbidden) == nil
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(
            "QyWork-" + UUID().uuidString, isDirectory: true
        )
        url = directory.appendingPathComponent(safe ? name : "QyWork.bin", isDirectory: false)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    }

    static func regular(_ url: URL) -> Bool {
        guard url.isFileURL,
              let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        else { return false }
        return values.isRegularFile == true && values.isSymbolicLink == false
    }

    deinit { try? FileManager.default.removeItem(at: directory) }
}
