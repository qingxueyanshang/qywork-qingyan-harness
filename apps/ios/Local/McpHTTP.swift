import Foundation

/// 必须由宿主从当前项目已确认的配置构造，不接受脚本提供的 URL 或认证头。
struct ApprovedMcp: Sendable {
    let name: String
    let revision: String
    let url: URL
    let headers: [String: String]
}

struct McpHTTP: Sendable {
    let approved: @Sendable (String) async throws -> [ApprovedMcp]
    let consent: @Sendable (String, ApprovedMcp, Data) async throws -> Bool

    private func valid(_ endpoint: ApprovedMcp) -> Bool {
        let url = endpoint.url
        return !endpoint.name.isEmpty && !endpoint.revision.isEmpty && url.scheme?.lowercased() == "https"
            && url.host?.isEmpty == false && url.user == nil && url.password == nil && url.fragment == nil
    }

    func perform(_ op: String, _ input: [String: Any]) async throws -> Any {
        let denied = LocalFailure("denied", "MCP 服务尚未批准或授权已撤销")
        guard let project = input["workspaceId"] as? String, !project.isEmpty else { throw denied }
        let services = try await approved(project).filter(valid)
        if op == "mcp.list" {
            return services.map { ["name": $0.name, "revision": $0.revision, "transport": "http"] }
        }
        guard op == "mcp.request", let name = input["name"] as? String,
              let revision = input["revision"] as? String,
              let endpoint = services.first(where: { $0.name == name && $0.revision == revision }),
              let method = input["method"] as? String, method == "POST" || method == "DELETE",
              let sessionID = input["session"] as? String, let version = input["version"] as? String else { throw denied }
        var request = URLRequest(url: endpoint.url)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        let reserved = ["host", "cookie", "connection", "transfer-encoding", "content-length", "mcp-session-id", "mcp-protocol-version"]
        for (key, value) in endpoint.headers {
            guard !reserved.contains(key.lowercased()), !key.contains(":"),
                  (key + value).rangeOfCharacter(from: .newlines) == nil else { throw denied }
            request.setValue(value, forHTTPHeaderField: key)
        }
        guard (sessionID + version).rangeOfCharacter(from: .newlines) == nil else { throw denied }
        if !sessionID.isEmpty { request.setValue(sessionID, forHTTPHeaderField: "Mcp-Session-Id") }
        if !version.isEmpty { request.setValue(version, forHTTPHeaderField: "Mcp-Protocol-Version") }
        var requestID: NSNumber?
        if method == "POST" {
            guard let text = input["body"] as? String else { throw denied }
            let body = Data(text.utf8)
            guard let msg = try JSONSerialization.jsonObject(with: body) as? [String: Any],
                  let action = msg["method"] as? String,
                  ["initialize", "notifications/initialized", "server/discover", "tools/list", "tools/call"].contains(action) else { throw denied }
            if action == "tools/call" {
                guard try await consent(project, endpoint, body),
                      try await approved(project).contains(where: { $0.name == name && $0.revision == revision && $0.url == endpoint.url && $0.headers == endpoint.headers }) else { throw denied }
            }
            requestID = msg["id"] as? NSNumber
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("application/json, text/event-stream", forHTTPHeaderField: "Accept")
        } else if sessionID.isEmpty { throw denied }
        try Task.checkCancellation()
        let session = GatewayTransport.session(timeout: method == "DELETE" ? 3 : 30)
        defer { session.invalidateAndCancel() }
        let (bytes, raw) = try await session.bytes(for: request)
        guard let response = raw as? HTTPURLResponse, response.url == endpoint.url else { throw denied }
        if method == "DELETE" && [404,405].contains(response.statusCode) { return [String: String]() }
        guard (200..<300).contains(response.statusCode) else {
            throw LocalFailure("http", "MCP 请求失败：HTTP \(response.statusCode)")
        }
        var result: [String: Any] = [:]
        result["session"] = response.value(forHTTPHeaderField: "Mcp-Session-Id")
        guard let requestID else { return result }
        let invalid = LocalFailure("invalid_response", "未取得对应的 MCP 响应")
        let sse = response.mimeType == "text/event-stream"
        var data = Data()
        var event = Data()
        for try await byte in bytes {
            if data.count + event.count >= 64 * 1024 * 1024 { throw invalid }
            if !sse || byte != 10 { data.append(byte); continue }
            if data.last == 13 { data.removeLast() }
            if data.starts(with: "data:".utf8) { event.append(data.dropFirst(5)); event.append(10) }
            if data.isEmpty && !event.isEmpty {
                if let message = try JSONSerialization.jsonObject(with: event) as? [String: Any],
                   message["id"] as? NSNumber == requestID, message["method"] == nil {
                    result["message"] = message
                    return result
                }
                event.removeAll(keepingCapacity: true)
            }
            data.removeAll(keepingCapacity: true)
        }
        guard !sse else { throw invalid }
        result["message"] = try JSONSerialization.jsonObject(with: data)
        return result
    }
}
