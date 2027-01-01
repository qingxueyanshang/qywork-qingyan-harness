import Foundation
import Security
import UIKit

/// 只有设备凭证和它所绑定的账号资料进入本机钥匙串，不与网页或其他设备同步。
struct DeviceCredential: Codable, Equatable, Sendable {
    let accountId: String
    let deviceId: String
    let email: String
    let key: String
}

struct DeviceKeychain {
    let service: String

    private var item: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
         kSecAttrAccount as String: "device", kSecAttrSynchronizable as String: false]
    }

    func read() throws -> DeviceCredential? {
        var query = item
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw LocalFailure("locked", "无法读取本机登录资料")
        }
        return try JSONDecoder().decode(DeviceCredential.self, from: data)
    }

    func save(_ credential: DeviceCredential?) throws {
        if let credential {
            var fields = item
            fields[kSecValueData as String] = try JSONEncoder().encode(credential)
            fields[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            guard SecItemAdd(fields as CFDictionary, nil) == errSecSuccess else {
                throw LocalFailure("keychain", "无法保存本机登录资料")
            }
        } else {
            let status = SecItemDelete(item as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                throw LocalFailure("keychain", "无法移除本机登录资料")
            }
        }
    }
}

/// 登录、换号、撤权和项目打开均由同一原生会话裁决。目录只使用服务器核实的账号编号。
@MainActor
final class LocalAccount {
    typealias Object = LocalEngine.Object
    typealias Send = @Sendable (URLRequest) async throws -> (Data, Int)
    private let keychain: DeviceKeychain
    private let send: Send
    private let base: URL?
    private var credential: DeviceCredential?
    private var revision = UUID()
    private var opening = false
    private var engine: LocalEngine?
    private var closing: Task<Void, Error>?
    private(set) var models: [Object] = []
    private var media: [Object]?
    var email: String? { credential?.email }
    var accountId: String? { credential?.accountId }
    var onRevoke: (() -> Void)?

    init(keychain: DeviceKeychain = DeviceKeychain(service: "dev.qywork.ios.local"), base: URL? = nil,
         send: @escaping Send = { request in
             let session = GatewayTransport.session(timeout: 20)
             defer { session.invalidateAndCancel() }
             let (data, raw) = try await session.data(for: request)
             guard let response = raw as? HTTPURLResponse, response.url == request.url else {
                 throw LocalFailure("invalid_response", "账号服务响应无效")
             }
             return (data, response.statusCode)
         }) {
        self.keychain = keychain
        self.base = base
        self.send = send
    }

    private func request(_ path: String, key: String? = nil, post: Object? = nil) async throws -> Object {
        let url = WorkspaceOrigin.entry.deletingLastPathComponent().appendingPathComponent(path)
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if let key { request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization") }
        if let post {
            request.httpMethod = "POST"
            request.httpBody = try JSONSerialization.data(withJSONObject: post)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if path == "v1/catalog" {
            request.setValue("openai_chat_completions", forHTTPHeaderField: "x-qywork-protocols")
        }
        let (data, status) = try await send(request)
        if status == 204 && path == "v1/device/revoke" { return [:] }
        if status == 401 || status == 403 {
            throw LocalFailure("unauthorized", key == nil ? "登录失败，请核对账号和密码" : "本机登录已失效")
        }
        guard status == 200, path != "v1/device/revoke",
              let value = try JSONSerialization.jsonObject(with: data) as? Object else {
            throw LocalFailure("invalid_response", "账号服务暂时不可用")
        }
        return value
    }

    private func verify(_ identity: DeviceCredential) async throws -> DeviceCredential {
        let info = try await request("v1/me", key: identity.key)
        guard !identity.accountId.isEmpty, !identity.deviceId.isEmpty, !identity.key.isEmpty,
              info["accountId"] as? String == identity.accountId,
              info["deviceId"] as? String == identity.deviceId, info["platform"] as? String == "ios",
              let email = info["email"] as? String, !email.isEmpty else {
            throw LocalFailure("unauthorized", "本机账号与设备登记不一致")
        }
        return DeviceCredential(accountId: identity.accountId, deviceId: identity.deviceId, email: email, key: identity.key)
    }

    func login(email: String, password: String) async throws {
        guard credential == nil, try keychain.read() == nil else { throw LocalFailure("busy", "请先退出当前账号") }
        let ticket = UUID()
        revision = ticket
        let result = try await request("v1/login", post: ["email": email.trimmingCharacters(in: .whitespacesAndNewlines),
            "password": password, "name": UIDevice.current.model, "platform": "ios"])
        guard let key = result["key"] as? String, !key.isEmpty else { throw LocalFailure("invalid", "未取得设备凭证") }
        do {
            guard let id = result["accountId"] as? String, !id.isEmpty, let device = result["deviceId"] as? String else {
                throw LocalFailure("identity", "账号服务未返回设备归属")
            }
            let checked = try await verify(DeviceCredential(accountId: id, deviceId: device, email: email, key: key))
            try Task.checkCancellation()
            guard ticket == revision else { throw CancellationError() }
            try keychain.save(checked)
            credential = checked
        } catch {
            _ = try? await request("v1/device/revoke", key: key, post: [:])
            throw error
        }
    }

    /// 离线保留已验证的本机资料，但不授予模型调用权限。
    func refresh() async throws {
        guard let saved = try keychain.read() else { return }
        let ticket = revision
        models = []
        media = nil
        do {
            let verified = try await verify(saved)
            guard ticket == revision else { throw CancellationError() }
            credential = verified
            let catalog = try await request("v1/catalog", key: saved.key)
            guard ticket == revision else { throw CancellationError() }
            guard let list = catalog["models"] as? [Object] else { throw LocalFailure("catalog", "型号目录无效") }
            media = catalog["media"] as? [Object]
            models = list.filter { $0["protocol"] as? String == "openai_chat_completions" &&
                ($0["id"] as? String)?.isEmpty == false && ($0["displayName"] as? String)?.isEmpty == false }
        } catch let issue as URLError where [.notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotFindHost, .cannotConnectToHost].contains(issue.code) {
            guard ticket == revision else { throw CancellationError() }
            credential = saved
        } catch let issue as LocalFailure where issue.code == "unauthorized" {
            if ticket == revision { try invalidate() }
            throw issue
        }
    }

    private func invalidate() throws {
        revision = UUID()
        credential = nil
        models = []
        media = nil
        onRevoke?()
        if let engine { beginClose(engine) }
        try keychain.save(nil)
    }

    func logout() async throws {
        let previous = try keychain.read()
        try invalidate()
        try await closing?.value
        guard let previous else { return }
        do { _ = try await request("v1/device/revoke", key: previous.key, post: [:]) }
        catch { throw LocalFailure("unknown", "本机已退出，云端撤销未确认") }
    }

    private func token(_ ticket: UUID, model: String?) throws -> String {
        guard ticket == revision, let credential, let model, models.contains(where: { $0["id"] as? String == model }) else {
            throw LocalFailure("unauthorized", "请联网核实本机账号与型号")
        }
        return credential.key
    }

    private func denied(_ ticket: UUID) {
        guard ticket == revision else { return }
        do { try invalidate() } catch { onFailure?(error) }
    }
    var onFailure: ((Error) -> Void)?

    func openEngine(model: String?, effort: String? = nil, browser: LocalEngine.BrowserProvider? = nil,
                    mcp: McpHTTP? = nil,
                    event: @escaping @Sendable (Object) -> Void = { _ in }) async throws -> LocalEngine {
        guard !opening, engine == nil, let accountId else { throw LocalFailure("busy", "本机账号未就绪或项目正在使用") }
        opening = true
        defer { opening = false }
        let ticket = revision
        try await closing?.value
        guard ticket == revision else { throw CancellationError() }
        let directory = try base ?? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                             appropriateFor: nil, create: true).appendingPathComponent("Local")
        let files = try ProjectFiles(base: directory, verifiedScope: accountId)
        var selection: Object = [:]
        if let model {
            guard let item = models.first(where: { $0["id"] as? String == model }) else {
                throw LocalFailure("model", "所选型号不可用")
            }
            selection = item
            selection["media"] = media
            if let effort { selection["effort"] = effort }
        }
        let transport = GatewayTransport(credential: { [weak self] in
            guard let self else { throw CancellationError() }
            return try await self.token(ticket, model: model)
        }, denied: { [weak self] in await self?.denied(ticket) })
        let opened = try await LocalEngine.open(files: files, selection: selection, transport: transport,
                                                browser: browser, mcp: mcp, event: event)
        guard ticket == revision, !Task.isCancelled else {
            try await opened.close()
            throw CancellationError()
        }
        engine = opened
        return opened
    }

    private func beginClose(_ instance: LocalEngine) {
        guard engine === instance else { return }
        engine = nil
        closing = Task { try await instance.close() }
    }

    func close(_ instance: LocalEngine) async throws {
        beginClose(instance)
        try await closing?.value
    }

    func projects() async throws -> [Object] {
        let ticket = revision
        let catalog = try await openEngine(model: nil)
        let value: Object?
        var listed = models
        do {
            value = try await catalog.dispatch(["type": "workspace.list"]) as? Object
            for index in listed.indices {
                listed[index]["levels"] = try await catalog.effortLevels(for: listed[index])
            }
        } catch { try await close(catalog); throw error }
        try await close(catalog)
        guard ticket == revision, credential != nil, let rows = value?["workspaces"] as? [Object] else {
            throw LocalFailure("projects", "项目列表不可用")
        }
        models = listed
        return rows
    }
}
