import CryptoKit
import Foundation
import JavaScriptCore
import OSLog
import Security

/// 一个已验证账号对应一个上下文和一对数据库。上下文与所有回调仅在 queue 上访问。
final class LocalEngine: @unchecked Sendable {
    typealias Object = [String: Any]
    private typealias Completion = (Result<Any, Error>) -> Void
    private let queue = DispatchQueue(label: "dev.qywork.ios.agent")
    typealias BrowserProvider = @MainActor @Sendable () throws -> LocalBrowser
    private let browser: BrowserProvider?
    private let mcp: McpHTTP?
    private let transport: ModelTransport
    let files: ProjectFiles
    private let event: @Sendable (Object) -> Void
    private var context: JSContext?
    private var submit: JSValue?
    private var delivery: JSValue?
    private var next = 0
    private var pending: [Int: Completion] = [:]
    private var operations: [Int: Task<Void, Never>] = [:]
    private var timers: [Int: DispatchSourceTimer] = [:]
    private var hashers: [Int: SHA256] = [:]
    private var closing = false
    private static let logger = Logger(subsystem: "dev.qywork.ios", category: "agent")

    private init(files: ProjectFiles, transport: ModelTransport, browser: BrowserProvider?, mcp: McpHTTP?,
                 event: @escaping @Sendable (Object) -> Void) {
        self.browser = browser
        self.mcp = mcp
        self.files = files
        self.transport = transport
        self.event = event
    }

    static func open(files: ProjectFiles, selection: Object, transport: ModelTransport,
                     browser: BrowserProvider? = nil, mcp: McpHTTP? = nil,
                     event: @escaping @Sendable (Object) -> Void) async throws -> LocalEngine {
        let engine = LocalEngine(files: files, transport: transport, browser: browser, mcp: mcp, event: event)
        var options = selection
        options["browser"] = browser != nil
        options["mcp"] = mcp != nil
        options["office"] = true
        options["charges"] = transport is ChargeTransport
        options["web"] = transport is WebToolTransport && selection["id"] != nil
        if !(transport is GatewayTransport) || selection["id"] == nil { options.removeValue(forKey: "media") }
        let model = try encode(options)
        return try await withCheckedThrowingContinuation { continuation in
            engine.queue.async {
                do {
                    try engine.load(model)
                    continuation.resume(returning: engine)
                } catch {
                    engine.releaseContext()
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private func load(_ model: String) throws {
        let bundle = Bundle.main
        guard let url = bundle.url(forResource: "Local", withExtension: "js"),
              let digest = bundle.url(forResource: "Local.js", withExtension: "sha256"),
              let version = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              let js = JSContext() else { throw LocalFailure("unavailable", "本机执行资源不可用") }
        let data = try Data(contentsOf: url)
        guard localDigest(data) == (try String(contentsOf: digest, encoding: .utf8)).trimmingCharacters(in: .whitespacesAndNewlines),
              let source = String(data: data, encoding: .utf8), source.hasPrefix("// QyWork \(version)\n") else {
            throw LocalFailure("invalid_bundle", "本机执行资源校验失败")
        }
        context = js
        try LocalFailure.check(QYInstallStorage(js.jsGlobalContextRef, files.directory.path))
        let invoke: @convention(block) (String) -> String = { [weak self] raw in
            do {
                guard let self, let input = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? Object else {
                    throw LocalFailure("invalid", "本机请求无效")
                }
                return try Self.encode(["value": try self.invoke(input)])
            } catch { return Self.failure(error) }
        }
        js.setObject(invoke, forKeyedSubscript: "__qyNative" as NSString)
        js.evaluateScript(source, withSourceURL: url)
        guard js.exception == nil, let api = js.objectForKeyedSubscript("qyLocal"), !api.isUndefined,
              let delivery = api.forProperty("deliver"), !delivery.isUndefined,
              let submit = api.invokeMethod("open", withArguments: [model]), !submit.isUndefined,
              js.exception == nil else {
            throw LocalFailure("invalid_runtime", js.exception?.toString() ?? "本机执行初始化失败")
        }
        self.delivery = delivery
        self.submit = submit
    }

    func effortLevels(for model: Object) async throws -> [String] {
        let raw = try Self.encode(model)
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard let context = self.context, !self.closing,
                      let api = context.objectForKeyedSubscript("qyLocal"),
                      let levels = api.invokeMethod("levels", withArguments: [raw])?.toArray() as? [String] else {
                    self.context?.exception = nil
                    continuation.resume(throwing: LocalFailure("model", "无法读取型号档位"))
                    return
                }
                continuation.resume(returning: levels)
            }
        }
    }

    func dispatch(_ command: Object) async throws -> Any {
        try await request(Self.encode(command))
    }

    func close() async throws { _ = try await request("") }

    private func request(_ command: String) async throws -> Any {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                guard let submit = self.submit, !self.closing else {
                    continuation.resume(throwing: LocalFailure("closed", "本机会话已关闭"))
                    return
                }
                self.next += 1
                let id = self.next
                self.closing = command.isEmpty
                self.pending[id] = { result in
                    if command.isEmpty { self.releaseContext() }
                    continuation.resume(with: result)
                }
                submit.call(withArguments: [id, command])
                if let error = self.context?.exception {
                    let failure = LocalFailure("runtime_error", error.toString() ?? "本机任务执行失败")
                    self.context?.exception = nil
                    self.pending.removeValue(forKey: id)?(.failure(failure))
                }
            }
        }
    }

    private func releaseContext() {
        closing = true
        for timer in timers.values { timer.cancel() }
        timers.removeAll()
        for task in operations.values { task.cancel() }
        operations.removeAll()
        hashers.removeAll()
        submit = nil
        delivery = nil
        if let js = context { QYCloseStorage(js.jsGlobalContextRef) }
        context = nil
        let waiting = pending
        pending.removeAll()
        for completion in waiting.values { completion(.failure(LocalFailure("closed", "执行已终止"))) }
    }

    private static func encode(_ value: Object) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self)
    }

    private static func failure(_ error: Error) -> String {
        let failure = error as? LocalFailure ?? (error is CancellationError
            ? LocalFailure("ECANCELED", "操作已取消") : LocalFailure("EIO", "本机操作失败"))
        return (try? encode(["failure": ["code": failure.code, "message": failure.message]])) ?? "{}"
    }

    private func invoke(_ input: Object) throws -> Any {
        let invalid = LocalFailure("invalid", "本机请求参数无效")
        guard let op = input["op"] as? String else { throw invalid }
        let id = input["id"] as? Int ?? 0
        switch op {
        case "parseURL":
            guard let raw = input["raw"] as? String, let url = URL(string: raw), BrowserOrigin.external(url),
                  let scheme = url.scheme?.lowercased(), let host = url.host else { throw invalid }
            return ["href": url.absoluteString, "protocol": scheme + ":", "hostname": host.lowercased(),
                    "username": "", "password": "", "origin": String(BrowserOrigin.origin(url).dropLast())]
        case "git.digest": return try gitDigest(input)
        case "uuid": return UUID().uuidString.lowercased()
        case "random":
            guard let count = input["count"] as? Int, (0...65536).contains(count) else { throw invalid }
            var bytes = [UInt8](repeating: 0, count: count)
            if count > 0 && SecRandomCopyBytes(kSecRandomDefault, count, &bytes) != errSecSuccess { throw invalid }
            return bytes
        case "decode":
            guard let bytes = input["bytes"] as? [UInt8] else { throw invalid }
            if input["fatal"] as? Bool == true {
                guard let text = String(bytes: bytes, encoding: .utf8) else { throw invalid }
                return text
            }
            return String(decoding: bytes, as: UTF8.self)
        case "sha256":
            guard let text = input["input"] as? String else { throw invalid }
            return localDigest(Data(text.utf8))
        case "hash.start":
            next += 1
            hashers[next] = SHA256()
            return next
        case "hash.update":
            guard let bytes = input["bytes"] as? [UInt8], hashers[id] != nil else { throw invalid }
            hashers[id]?.update(data: Data(bytes))
        case "hash.end":
            guard let hash = hashers.removeValue(forKey: id) else { throw invalid }
            return hash.finalize().map { String(format: "%02x", $0) }.joined()
        case "createRoot": return try files.createRoot()
        case "removeEmptyRoot":
            guard let root = input["root"] as? String else { throw invalid }
            try files.removeEmptyRoot(root)
        case "log":
            let scope = input["scope"] as? String ?? "agent"
            let level = input["level"] as? String ?? "info"
            Self.logger.info("\(scope, privacy: .private) \(level, privacy: .private)")
        case "event":
            guard let frame = input["event"] as? Object else { throw invalid }
            event(frame)
        case "result":
            let result: Result<Any, Error>
            if let error = input["failure"] as? [String: String] {
                result = .failure(LocalFailure(error["code"] ?? "error", error["message"] ?? "执行失败"))
            } else { result = .success(input["value"] ?? NSNull()) }
            // 先退出 JavaScriptCore 回调，再释放上下文。
            queue.async { self.pending.removeValue(forKey: id)?(result) }
        case "timer":
            guard let ms = input["ms"] as? Int, let repeats = input["repeat"] as? Bool else { throw invalid }
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + .milliseconds(ms), repeating: repeats ? .milliseconds(max(1, ms)) : .never)
            timer.setEventHandler { [weak self] in
                guard let self, self.timers[id] != nil else { return }
                if !repeats { self.timers.removeValue(forKey: id)?.cancel() }
                self.deliver(id, repeats ? "{}" : "{\"done\":true}")
            }
            timers[id] = timer
            timer.resume()
        case "cancel":
            timers.removeValue(forKey: id)?.cancel()
            operations[id]?.cancel()
        case "read", "write", "readBytes", "writeBytes", "list", "stream", "charges", "browser", "browser.transfer",
             "office.render", "canvas.media", "canvas.job", "mcp.list", "mcp.request", "memory.remove", "web.search", "web.fetch":
            guard operations[id] == nil, !closing else { throw LocalFailure("closed", "会话已关闭") }
            start(id, op, input)
        default: throw invalid
        }
        return NSNull()
    }

    private func deliver(_ id: Int, _ json: String) {
        delivery?.call(withArguments: [id, json])
        if context?.exception != nil { releaseContext() }
    }

    private func start(_ id: Int, _ op: String, _ input: Object) {
        operations[id] = Task.detached { [weak self, files, transport, browser, mcp] in
            let reply: String
            do {
                try Task.checkCancellation()
                let value: Any
                if op == "mcp.list" || op == "mcp.request" {
                    guard let mcp else { throw LocalFailure("denied", "MCP 服务未启用") }
                    value = try await mcp.perform(op, input)
                } else if op == "office.render" {
                    value = try await OfficeRenderer.run(files: files, input: input)
                } else if op == "canvas.job" {
                    guard let gateway = transport as? GatewayTransport else { throw LocalFailure("denied", "未启用画布生成") }
                    value = try await CanvasJob.perform(input, files: files, transport: gateway)
                } else if op == "canvas.media" {
                    value = try await CanvasMedia.perform(input, files: files)
                } else if op == "browser" || op == "browser.transfer" {
                    guard let browser, let command = input["command"] as? Object else { throw BrowserFailure.unavailable }
                    let page = try await browser()
                    if op == "browser" { value = await page.request(command) }
                    else { value = try await page.transfer(command) }
                } else if op == "web.search" || op == "web.fetch" {
                    guard let service = transport as? WebToolTransport, let body = input["body"] as? String else {
                        throw LocalFailure("invalid", "联网请求无效")
                    }
                    let data = try await service.web(op, body: Data(body.utf8))
                    guard let reply = try JSONSerialization.jsonObject(with: data) as? Object else {
                        throw LocalFailure("invalid_response", "联网工具响应无效")
                    }
                    value = reply
                } else if op == "charges" {
                    guard let billing = transport as? ChargeTransport, let body = input["body"] as? String else {
                        throw LocalFailure("invalid", "结算请求无效")
                    }
                    let data = try await billing.charges(Data(body.utf8))
                    guard let rows = try JSONSerialization.jsonObject(with: data) as? [Object] else {
                        throw LocalFailure("invalid_response", "结算记录无效")
                    }
                    value = rows
                } else if op == "stream" {
                    guard let body = input["body"] as? String, let headers = input["headers"] as? [String: String] else {
                        throw LocalFailure("invalid", "模型请求无效")
                    }
                    try await transport.send(body: Data(body.utf8), headers: headers) { [weak self] frame in
                        self?.enqueue(id, frame)
                    }
                    value = NSNull()
                } else {
                    guard let root = input["root"] as? String, let path = input["path"] as? String else {
                        throw LocalFailure("invalid", "文件参数无效")
                    }
                    if op == "memory.remove" {
                        guard let expected = input["expected"] as? String else { throw LocalFailure("ESTALE", "未读取记忆") }
                        try files.removeMemory(root, path, expected: expected)
                        value = NSNull()
                    } else if op == "readBytes" {
                        let bytes = try files.read(root, path)
                        value = ["bytes": Array(bytes), "version": localDigest(bytes)]
                    } else if op == "read" {
                        let bytes = try files.read(root, path)
                        guard let text = String(data: bytes, encoding: .utf8) else {
                            throw LocalFailure("unsupported_encoding", "仅支持 UTF-8 文本")
                        }
                        value = ["text": text, "version": localDigest(bytes)]
                    } else if op == "write" || op == "writeBytes" {
                        let data: Data
                        if op == "write", let text = input["text"] as? String { data = Data(text.utf8) }
                        else if op == "writeBytes", let bytes = input["bytes"] as? [UInt8] { data = Data(bytes) }
                        else { throw LocalFailure("invalid", "写入内容无效") }
                        guard input["expected"] is NSNull || input["expected"] is String else {
                            throw LocalFailure("invalid", "写入参数无效")
                        }
                        let version = try files.write(root, path, data: data, expected: input["expected"] as? String)
                        value = ["path": path, "version": version]
                    } else { value = try files.list(root, path) }
                }
                reply = try Self.encode(["value": value, "done": true])
            } catch let error as BrowserFailure {
                reply = Self.failure(LocalFailure(error.rawValue, error.message))
            } catch { reply = Self.failure(error) }
            guard let self else { return }
            self.queue.async {
                guard self.operations.removeValue(forKey: id) != nil else { return }
                self.deliver(id, reply)
            }
        }
    }

    private func enqueue(_ id: Int, _ frame: ModelFrame) {
        queue.async {
            guard self.operations[id]?.isCancelled == false else { return }
            let value: Object
            switch frame {
            case .response(let status, let headers): value = ["status": status, "headers": headers]
            case .bytes(let bytes): value = ["bytes": Array(bytes)]
            }
            do { self.deliver(id, try Self.encode(["value": value])) }
            catch { self.deliver(id, Self.failure(error)) }
        }
    }
}
