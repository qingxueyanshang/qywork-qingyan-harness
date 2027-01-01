import Darwin
import Foundation
import WebKit

/// 任务页不使用工作区的导航权限。每次导航和响应均核对目标，包括子框架。
enum BrowserOrigin {
    static func external(_ url: URL?) -> Bool {
        guard let url, let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              ["http", "https"].contains(parts.scheme?.lowercased() ?? ""),
              parts.user == nil, parts.password == nil, parts.percentEncodedHost?.contains("%") == false,
              let name = url.host?.lowercased(), !name.isEmpty, let site = WorkspaceOrigin.entry.host else { return false }
        let host = name.hasSuffix(".") ? String(name.dropLast()) : name
        guard !host.isEmpty, !host.hasSuffix("."), host != site, !host.hasSuffix("." + site),
              host != "localhost", !host.hasSuffix(".localhost"), !host.hasSuffix(".local") else { return false }
        let literal = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        var ipv4 = in_addr()
        if inet_aton(literal, &ipv4) == 1 { return publicIPv4(ipv4) }
        var ipv6 = in6_addr()
        if inet_pton(AF_INET6, literal, &ipv6) == 1 { return publicIPv6(ipv6) }
        return host.contains(".") && !host.contains(":")
    }

    private static func publicIPv4(_ ip: in_addr) -> Bool {
        let address = UInt32(bigEndian: ip.s_addr)
        let a = address >> 24, b = address >> 16 & 255
        return a > 0 && a < 224 && a != 10 && a != 127 && !(a == 169 && b == 254) &&
            !(a == 172 && (16...31).contains(b)) && !(a == 192 && b == 168) && !(a == 100 && (64...127).contains(b))
    }

    private static func publicIPv6(_ ip: in6_addr) -> Bool {
        // 只接受全局单播地址，不接受映射到本机的 IPv4 地址。
        withUnsafeBytes(of: ip) { $0[0] & 0xe0 == 0x20 }
    }

    static func permitted(_ url: URL?) async -> Bool {
        guard external(url), let host = url?.host else { return false }
        return await Task.detached {
            var list: UnsafeMutablePointer<addrinfo>?
            let address = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
            guard getaddrinfo(address, nil, nil, &list) == 0, let first = list else { return false }
            defer { freeaddrinfo(first) }
            while let item = list?.pointee {
                guard let addr = item.ai_addr else { return false }
                switch item.ai_family {
                case AF_INET:
                    let ip = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                    if !publicIPv4(ip) { return false }
                case AF_INET6:
                    let ip = addr.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee.sin6_addr }
                    if !publicIPv6(ip) { return false }
                default: return false
                }
                list = item.ai_next
            }
            return true
        }.value
    }

    static func origin(_ url: URL?) -> String {
        guard external(url), let url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return "" }
        parts.path = "/"
        parts.query = nil
        parts.fragment = nil
        return parts.string ?? ""
    }

    @MainActor
    static func matches(_ frame: WKFrameInfo, _ view: WKWebView) -> Bool {
        guard frame.webView === view, frame.isMainFrame, let url = view.url, external(url) else { return false }
        let source = frame.securityOrigin
        let port = url.scheme == "https" ? 443 : 80
        return source.protocol == url.scheme && source.host == url.host &&
            (source.port == 0 ? port : source.port) == (url.port ?? port)
    }
}
