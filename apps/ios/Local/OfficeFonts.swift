import CoreText
import UIKit
import WebKit

/// 渲染上下文只允许按已安装的字体族名读取排版表。没有文件路径、联网下载或项目访问接口。
@MainActor
final class OfficeFonts: NSObject, WKScriptMessageHandlerWithReply {
    private let families: [String]
    private var cache: [String: [[String: Any]]] = [:]
    weak var owner: WKWebView?

    override init() {
        var names = Set(UIFont.familyNames)
        if let face = UIFont(name: "PingFangSC-Regular", size: 12) { names.insert(face.familyName) }
        families = names.sorted()
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard let owner, message.webView === owner, message.frameInfo.isMainFrame,
              message.name == "officeFonts", let body = message.body as? [String: Any] else {
            replyHandler(nil, "文档字体请求已失效")
            return
        }
        if body.isEmpty {
            replyHandler(["local": families, "names": families.map { $0.lowercased() }, "language": 0x804], nil)
            return
        }
        guard body.count == 1, let requested = body["family"] as? String,
              let family = families.first(where: { $0.caseInsensitiveCompare(requested) == .orderedSame }) else {
            replyHandler([], nil)
            return
        }
        if cache[family] == nil { cache[family] = faces(family) }
        replyHandler(cache[family], nil)
    }

    private func faces(_ family: String) -> [[String: Any]] {
        var variants: [Int: UIFont] = [:]
        var distances: [Int: Double] = [:]
        for name in UIFont.fontNames(forFamilyName: family) {
            guard let face = UIFont(name: name, size: 12) else { continue }
            let descriptor = face.fontDescriptor
            let bold = descriptor.symbolicTraits.contains(.traitBold)
            let key = (bold ? 1 : 0) + (descriptor.symbolicTraits.contains(.traitItalic) ? 2 : 0)
            let traits = descriptor.object(forKey: .traits) as? [UIFontDescriptor.TraitKey: Any]
            let weight = (traits?[.weight] as? NSNumber)?.doubleValue ?? 0
            let distance = abs(weight - (bold ? Double(UIFont.Weight.bold.rawValue) : 0))
            if distance < (distances[key] ?? .infinity) {
                distances[key] = distance
                variants[key] = face
            }
        }
        return variants.keys.sorted().compactMap { key -> [String: Any]? in
            guard let font = variants[key] else { return nil }
            let face = CTFontCreateWithName(font.fontName as CFString, 12, nil)
            var tables: [String: String] = [:]
            // 实际字形由 WebKit 使用同名系统字体绘制，不复制整个字体集合。
            let required = ["head", "cmap", "maxp", "hmtx", "hhea", "OS/2"]
            for name in required + ["post", "kern", "vhea", "vmtx", "gasp", "name", "GSUB", "GPOS"] {
                let tag = name.utf8.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
                if let bytes = CTFontCopyTable(face, tag, CTFontTableOptions(rawValue: 0)) {
                    tables[name] = (bytes as Data).base64EncodedString()
                }
            }
            guard required.allSatisfy({ tables[$0] != nil }) else { return nil }
            return ["bold": key & 1 != 0, "italic": key & 2 != 0, "tables": tables]
        }
    }
}
