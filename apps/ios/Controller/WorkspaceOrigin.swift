import Foundation

/// 顶层只承载工作区和账号页面。设备页面不享有主站权限。
enum WorkspaceOrigin {
    static let entry = URL(string: "https://qywork.io/cloud")!

    static func isSite(_ url: URL?) -> Bool {
        guard let url, let parts = secureComponents(url) else { return false }
        return parts.host?.lowercased() == entry.host
    }

    static func isWorkspace(_ url: URL?) -> Bool {
        guard let url, isSite(url), let path = cleanPath(url) else { return false }
        return path == "/cloud" || path.hasPrefix("/cloud/")
    }

    static func isPage(_ url: URL?) -> Bool {
        guard let url, isSite(url) else { return false }
        return isWorkspace(url) || ["/login", "/account"].contains(cleanPath(url) ?? "")
    }

    static func isPublicLink(_ url: URL) -> Bool {
        isSite(url) && ["/", "/terms", "/privacy"].contains(cleanPath(url) ?? "")
    }

    static func isDevice(_ url: URL) -> Bool {
        guard let host = secureComponents(url)?.host?.lowercased() else { return false }
        let suffix = "." + entry.host!
        let slug = host.dropLast(suffix.count)
        return host.hasSuffix(suffix) && slug.utf8.count == 16 && slug.utf8.allSatisfy {
            (97...122).contains($0) || (50...55).contains($0)
        }
    }

    static func isFrame(_ url: URL) -> Bool {
        isDevice(url) || url.absoluteString == "about:blank" || url.absoluteString == "about:srcdoc"
    }

    /// 子框架只可向自身来源传输用户明确选择的文件，不能借用主站身份。
    static func fileSource(page: URL?, mainFrame: Bool, scheme: String, host: String, port: Int) -> URL? {
        guard isWorkspace(page), scheme == "https", port == 0 || port == 443 else { return nil }
        var parts = URLComponents()
        parts.scheme = scheme
        parts.host = host
        guard let source = parts.url, mainFrame ? isSite(source) : isDevice(source) else { return nil }
        return source
    }

    static func isFileEndpoint(_ url: URL) -> Bool {
        guard isDevice(url) || isSite(url), let path = cleanPath(url) else { return false }
        if path == "/api/files/raw" || path == "/api/attachments/raw" { return true }
        let parts = path.split(separator: "/")
        return parts.count == 4 && parts[0] == "api" && parts[1] == "conversations" && parts[3] == "export"
    }

    static func permitsDownload(from origin: URL, to url: URL) -> Bool {
        if url.scheme == "blob" {
            guard let inner = URL(string: String(url.absoluteString.dropFirst(5))),
                  secureComponents(inner) != nil, inner.host == origin.host,
                  UUID(uuidString: String(inner.path.dropFirst())) != nil else { return false }
            return isSite(origin) || isDevice(origin)
        }
        guard isFileEndpoint(url) else { return false }
        return origin.host == url.host || (isSite(origin) && isDevice(url))
    }

    enum DownloadDecision { case allow, confirm, deny }

    static func downloadDecision(from origin: URL, to url: URL, userInitiated: Bool) -> DownloadDecision {
        guard permitsDownload(from: origin, to: url) else { return .deny }
        if userInitiated { return .allow }
        // 网页异步读取附件后创建的对象网址可能已失去点击手势。只接受主站请求并再次确认。
        return isSite(origin) && url.scheme == "blob" ? .confirm : .deny
    }

    private static func secureComponents(_ url: URL) -> URLComponents? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme?.lowercased() == "https", parts.user == nil, parts.password == nil,
              parts.port == nil || parts.port == 443,
              parts.percentEncodedHost?.contains("%") == false else { return nil }
        return parts
    }

    private static func cleanPath(_ url: URL) -> String? {
        guard let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath,
              !path.contains("%"), !path.contains("\\"), !path.contains("//"),
              !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) else { return nil }
        return path
    }
}
