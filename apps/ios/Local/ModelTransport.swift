import Foundation

/// 会话只能提交已经序列化的请求体和协议字段。授权由原生会话按账号核实，不接收脚本提供的地址。
protocol ModelTransport: Sendable {
    func send(body: Data, headers: [String: String], receive: @escaping @Sendable (ModelFrame) -> Void) async throws
}

protocol ChargeTransport: Sendable {
    func charges(_ body: Data) async throws -> Data
}

protocol WebToolTransport: Sendable {
    func web(_ operation: String, body: Data) async throws -> Data
}

enum ModelFrame: Sendable {
    case response(Int, [String: String])
    case bytes(Data)
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct GatewayTransport: ModelTransport, ChargeTransport, WebToolTransport {
    let credential: @Sendable () async throws -> String
    let denied: @Sendable () async -> Void

    private func post(_ path: String, body: Data, headers: [String: String]) async throws -> URLRequest {
        let token = try await credential()
        guard !token.isEmpty else { throw LocalFailure("unauthorized", "本机登录已失效") }
        let endpoint = WorkspaceOrigin.entry.deletingLastPathComponent().appendingPathComponent(path)
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.httpBody = body
        request.httpShouldHandleCookies = false
        let fields: Set<String> = ["x-qywork-attempt", "x-qywork-request-group", "x-qywork-user-input",
                                   "x-qywork-client-version", "content-type", "accept"]
        for (key, value) in headers where fields.contains(key.lowercased()) {
            request.setValue(value, forHTTPHeaderField: key)
        }
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        return request
    }

    static func session(timeout: TimeInterval) -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = timeout
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }

    /// 网关和任务路径固定。提交未收到明确的拒绝时，只允许按原编号查询。
    func media(_ action: String, taskId: String, index: Int? = nil, body: Data? = nil,
               contentType: String? = nil) async throws -> (Data, String) {
        let invalid = LocalFailure("invalid", "生成任务参数无效")
        guard taskId.utf8.count == 19, taskId.range(of: #"^mj_[0-9a-f]{16}$"#, options: .regularExpression) != nil else { throw invalid }
        let jobs = "v1/media/jobs"
        let path: String
        switch action {
        case "submit":
            guard body != nil, let contentType, contentType.hasPrefix("multipart/form-data; boundary="),
                  contentType.rangeOfCharacter(from: .controlCharacters) == nil else { throw invalid }
            path = jobs
        case "status": path = "\(jobs)/\(taskId)"
        case "cancel": path = "\(jobs)/\(taskId)/cancel"
        case "download":
            guard let index, index >= 0 else { throw invalid }
            path = "\(jobs)/\(taskId)/files/\(index)"
        default: throw invalid
        }
        var request = try await post(path, body: body ?? Data(), headers: [:])
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        if action == "status" || action == "download" {
            request.httpBody = nil
            request.httpMethod = "GET"
        }
        let session = Self.session(timeout: 120)
        defer { session.invalidateAndCancel() }
        try Task.checkCancellation()
        let (data, raw) = try await session.data(for: request)
        guard let response = raw as? HTTPURLResponse, response.url == request.url else {
            throw LocalFailure("unknown", "生成任务响应无效")
        }
        let status = response.statusCode
        if status == 401 { await denied() }
        if status == 404 && action == "status" && Self.jobMissing(data) {
            throw LocalFailure("not_found", "未找到原生成任务")
        }
        guard status == 200 || (action == "submit" && status == 201) else {
            let rejected = action == "submit" && [400, 401, 402, 403, 413, 422].contains(status)
            throw LocalFailure(rejected ? "rejected" : "unknown", "生成任务请求失败：HTTP \(status)")
        }
        return (data, response.mimeType ?? "")
    }

    /// 代理返回的错误页面不是任务不存在的证据，必须保留原编号。
    static func jobMissing(_ data: Data) -> Bool {
        guard let envelope = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              envelope["type"] as? String == "error", let error = envelope["error"] as? [String: Any] else { return false }
        return error["code"] as? String == "not_found"
    }

    func web(_ operation: String, body: Data) async throws -> Data {
        let path: String
        switch operation {
        case "web.search": path = "v1/tools/search"
        case "web.fetch": path = "v1/tools/fetch"
        default: throw LocalFailure("invalid", "未知的联网工具")
        }
        let request = try await post(path, body: body, headers: [:])
        let session = Self.session(timeout: 120)
        defer { session.invalidateAndCancel() }
        try Task.checkCancellation()
        let (data, raw) = try await session.data(for: request)
        guard let response = raw as? HTTPURLResponse, response.url == request.url else {
            throw LocalFailure("invalid_response", "联网工具响应无效")
        }
        if response.statusCode == 401 { await denied() }
        guard response.statusCode == 200 else {
            throw LocalFailure("http_\(response.statusCode)", "联网工具请求失败：HTTP \(response.statusCode)")
        }
        return data
    }

    func charges(_ body: Data) async throws -> Data {
        let request = try await post("v1/requests/charges", body: body, headers: [:])
        let session = Self.session(timeout: 5)
        defer { session.invalidateAndCancel() }
        try Task.checkCancellation()
        let (data, response) = try await session.data(for: request)
        if (response as? HTTPURLResponse)?.statusCode == 401 { await denied() }
        guard response.url == request.url, (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw LocalFailure("invalid_response", "未取得结算记录")
        }
        return data
    }

    func send(body: Data, headers: [String: String], receive: @escaping @Sendable (ModelFrame) -> Void) async throws {
        let request = try await post("v1/chat/completions", body: body, headers: headers)
        let session = Self.session(timeout: .greatestFiniteMagnitude)
        defer { session.invalidateAndCancel() }
        try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            try await consume(request, session: session, receive: receive)
        }, onCancel: { session.invalidateAndCancel() })
    }

    private func consume(_ request: URLRequest, session: URLSession,
                         receive: @escaping @Sendable (ModelFrame) -> Void) async throws {
        let (bytes, raw) = try await session.bytes(for: request)
        guard let response = raw as? HTTPURLResponse, response.url == request.url else {
            throw LocalFailure("invalid_response", "模型服务响应无效")
        }
        if response.statusCode == 401 { await denied() }
        var received = [String: String]()
        for name in ["x-qywork-request-id", "retry-after", "content-type"] {
            received[name] = response.value(forHTTPHeaderField: name)
        }
        receive(.response(response.statusCode, received))
        var chunk = Data()
        for try await byte in bytes {
            chunk.append(byte)
            if byte == 10 || chunk.count >= 16384 {
                try Task.checkCancellation()
                receive(.bytes(chunk))
                chunk.removeAll(keepingCapacity: true)
            }
        }
        if !chunk.isEmpty { receive(.bytes(chunk)) }
    }
}
