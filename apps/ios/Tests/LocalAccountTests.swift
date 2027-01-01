// 覆盖原生登录、钥匙串、账号目录、两库重开、离线读取与设备撤销。
import XCTest
@testable import QyWork

private actor AccountSite {
    var offline = false
    var removed = false
    var device = 0
    var owner = ""
    var revoked: [String] = []

    func disconnect(_ value: Bool) { offline = value }
    func removeDevice() { removed = true }

    func reply(_ request: URLRequest) throws -> (Data, Int) {
        XCTAssertFalse(request.httpShouldHandleCookies)
        XCTAssertEqual(request.url?.host, "qywork.io")
        XCTAssertEqual(request.url?.scheme, "https")
        if offline { throw URLError(.notConnectedToInternet) }
        func ok(_ fields: [String: Any]) throws -> (Data, Int) {
            (try JSONSerialization.data(withJSONObject: fields), 200)
        }
        let header = request.value(forHTTPHeaderField: "Authorization")
        if request.url?.path == "/v1/login" {
            XCTAssertNil(header)
            let data = try XCTUnwrap(request.httpBody)
            let input = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: String])
            XCTAssertNil(input["control"])
            XCTAssertEqual(input["platform"], "ios")
            owner = input["email"] == "b@example.com" ? "person-b" : "person-a"
            device += 1
            removed = false
            return try ok(["key": "fixture-\(device)", "accountId": owner, "deviceId": "dv_\(device)"])
        }
        guard header == "Bearer fixture-\(device)", !removed else { return (Data(), 401) }
        switch request.url?.path {
        case "/v1/me":
            return try ok(["accountId": owner, "email": "same@example.com", "deviceId": "dv_\(device)", "platform": "ios"])
        case "/v1/catalog":
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-qywork-protocols"), "openai_chat_completions")
            return try ok(["models": [["displayName": "样本", "protocol": "openai_chat_completions", "id": "text"],
                                      ["displayName": "其他", "protocol": "unsupported", "id": "other"]]])
        case "/v1/device/revoke":
            revoked.append(owner)
            removed = true
            return (Data(), 204)
        default: throw LocalFailure("invalid", "未请求指定接口")
        }
    }
}

final class LocalAccountTests: XCTestCase {
    @MainActor
    func testChargesShowSettledToolsOnlyOnceAndPendingAmountIsNotFree() {
        let media: [[String: Any]] = [["currency": "CREDIT", "cost": 0.002], ["currency": "USD", "cost": 2]]
        XCTAssertEqual(LocalChat.charges(["currency": "CREDIT", "cost": 0.00135, "media": media]), "0.003350 积分")
        XCTAssertEqual(LocalChat.charges(["currency": "CREDIT", "cost": NSNull(), "media": media]), "正在核对")
        XCTAssertNil(LocalChat.charges(["currency": "USD", "cost": 5]))
    }

    @MainActor
    func testSameAccountReopensAfterDeviceChangeAndOtherAccountCannotAccessFiles() async throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: base) }
        let keys = DeviceKeychain(service: "test.\(UUID().uuidString)")
        defer { try? keys.save(nil) }
        let site = AccountSite()
        func session() -> LocalAccount {
            LocalAccount(keychain: keys, base: base, send: { request in try await site.reply(request) })
        }
        let a = session()
        try await a.login(email: "a@example.com", password: "test")
        try await a.refresh()
        XCTAssertEqual(a.models.count, 1)
        let device = try XCTUnwrap(keys.read()?.deviceId)
        let engine = try await a.openEngine(model: "text")
        let project = try await engine.dispatch(["type": "workspace.create", "name": "报价", "model": "text"]) as? LocalEngine.Object
        let root = try XCTUnwrap(project?["rootPath"] as? String)
        let workspace = try XCTUnwrap(project?["workspaceId"] as? String)
        let conversation = try XCTUnwrap(project?["conversationId"] as? String)
        let open = ["type": "workspace.open", "workspaceId": workspace, "conversationId": conversation]
        let marker = Data(UUID().uuidString.utf8)
        _ = try engine.files.write(root, "原件.txt", data: marker)
        try await a.logout()
        XCTAssertNil(try keys.read())
        do { _ = try await engine.dispatch(open); XCTFail("已退出仍可访问") } catch {}
        try await a.login(email: "b@example.com", password: "test")
        try await a.refresh()
        let other = try await a.projects()
        XCTAssertTrue(other.isEmpty)
        let second = try await a.openEngine(model: nil)
        do { _ = try await second.dispatch(open); XCTFail("跨账号打开成功") } catch {}
        XCTAssertThrowsError(try second.files.read(root, "原件.txt"))
        try await a.logout()
        let revoked = await site.revoked
        XCTAssertEqual(revoked, ["person-a", "person-b"])
        try await a.login(email: "changed@example.com", password: "test")
        XCTAssertNotEqual(try keys.read()?.deviceId, device)
        let reopened = session()
        await site.disconnect(true)
        try await reopened.refresh()
        XCTAssertTrue(reopened.models.isEmpty)
        let rows = try await reopened.projects()
        XCTAssertEqual(rows.first?["workspaceId"] as? String, workspace)
        let reader = try await reopened.openEngine(model: nil)
        let info = try await reader.dispatch(open) as? LocalEngine.Object
        XCTAssertEqual(info?["rootPath"] as? String, root)
        XCTAssertEqual(try reader.files.read(root, "原件.txt"), marker)
        do {
            _ = try await reader.dispatch(["type": "message.send", "conversationId": conversation,
                                           "content": "离线", "clientRequestId": UUID().uuidString])
            XCTFail("离线不应推理")
        } catch {}
        await site.disconnect(false)
        await site.removeDevice()
        do { try await reopened.refresh(); XCTFail("撤权后仍可访问") } catch {}
        XCTAssertNil(reopened.accountId)
        XCTAssertNil(try keys.read())
        try await reopened.close(reader)
        do { _ = try await reader.dispatch(open); XCTFail("旧宿主未关闭") } catch {}
    }

    @MainActor
    func testUnconfirmedIdentityDoesNotCreateLocalProfile() async throws {
        let keys = DeviceKeychain(service: "test.\(UUID().uuidString)")
        defer { try? keys.save(nil) }
        for result in ["{\"key\":\"test\"}", "{\"key\":\"test\",\"accountId\":\"a\",\"deviceId\":\"d\"}"] {
            let account = LocalAccount(keychain: keys) { request in
                switch request.url?.path {
                case "/v1/login": return (Data(result.utf8), 200)
                case "/v1/me": return (Data(#"{"accountId":"b","deviceId":"d","platform":"ios","email":"x@example.com"}"#.utf8), 200)
                default: return (Data(), 204)
                }
            }
            do { try await account.login(email: "x@example.com", password: "test"); XCTFail("未拒绝错误归属") } catch {}
            XCTAssertNil(try keys.read())
            XCTAssertNil(account.accountId)
        }
    }
}
