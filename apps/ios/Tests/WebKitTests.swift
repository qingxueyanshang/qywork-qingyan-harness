// 在 iOS 上核对 WebKit 的持久存储和原生接口隔离。测试页面不访问正式账号。
import WebKit
import XCTest
@testable import QyWork

final class WebKitTests: XCTestCase {
    @MainActor
    func testPersistentWebLoginAndNoScriptBridge() async throws {
        let first = WorkspaceController.configuration()
        XCTAssertTrue(first.websiteDataStore.isPersistent)
        let marker = try XCTUnwrap(HTTPCookie(properties: [
            .domain: "probe.invalid", .name: UUID().uuidString, .value: "test", .path: "/",
            .secure: "TRUE", .expires: Date().addingTimeInterval(60)
        ]))
        let store = first.websiteDataStore.httpCookieStore
        await store.setCookie(marker)
        let second = WorkspaceController.configuration()
        let shared = await second.websiteDataStore.httpCookieStore.allCookies()
        XCTAssertTrue(shared.contains { $0.name == marker.name && $0.value == marker.value })
        await store.deleteCookie(marker)
        let remaining = await second.websiteDataStore.httpCookieStore.allCookies()
        XCTAssertFalse(remaining.contains { $0.name == marker.name })
        XCTAssertFalse(first.preferences.javaScriptCanOpenWindowsAutomatically)
        XCTAssertTrue(first.userContentController.userScripts.isEmpty)
        let webView = WKWebView(frame: .zero, configuration: first)
        let result = try await webView.evaluateJavaScript("""
        typeof globalThis.webkit?.messageHandlers === 'undefined' &&
        typeof globalThis.qyLocal === 'undefined' && typeof globalThis.__qyNative === 'undefined' &&
        typeof globalThis.__qySQL === 'undefined' &&
        typeof globalThis.require === 'undefined' && typeof globalThis.process === 'undefined'
        """)
        XCTAssertEqual(result as? Bool, true)
    }
}
