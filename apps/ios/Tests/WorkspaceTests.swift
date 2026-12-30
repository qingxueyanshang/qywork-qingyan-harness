// 覆盖正式入口、账号回跳、设备来源、文件传输授权和临时文件生命周期。
import Foundation
import XCTest
@testable import QyWork

final class WorkspaceTests: XCTestCase {
    private let page = WorkspaceOrigin.entry
    private let device = "abcdefghijklmnop.qywork.io"

    func testWorkspaceAndLoginRoutes() {
        XCTAssertEqual(page.absoluteString, "https://qywork.io/cloud")
        for path in ["/cloud", "/cloud/", "/cloud/workspace/", "/cloud/devices/dv_abcd",
                     "/login?next=%2Fcloud%2Fworkspace%2F", "/account"] {
            XCTAssertTrue(WorkspaceOrigin.isPage(URL(string: "https://qywork.io" + path)), path)
        }
        XCTAssertTrue(WorkspaceOrigin.isPublicLink(URL(string: "https://qywork.io/privacy")!))
        XCTAssertFalse(WorkspaceOrigin.isPublicLink(URL(string: "https://example.com/terms")!))
    }

    func testDisallowedTopLevelNavigation() {
        for raw in ["http://qywork.io/cloud", "https://qywork.io.example.org/cloud", "https://qywork.io:444/cloud",
                    "https://qywork.io@evil.example/cloud", "https://bad@qywork.io/cloud", "https://qywork.io./cloud",
                    "https://\(device)/cloud", "https://qywork.io/admin", "https://qywork.io/clouds",
                    "https://qywork.io/cloud/../admin", "https://qywork.io/cloud/%2e%2e/admin",
                    "https://qywork.io/cloud/%252e%252e/admin", "https://qywork.io/cloud/%2faccount",
                    "https://qywork.io/cloud//admin", "javascript:alert(1)", "file:///private/test",
                    "data:text/html,hello", "qywork://cloud", "blob:https://qywork.io/test"] {
            XCTAssertFalse(WorkspaceOrigin.isPage(URL(string: raw)), raw)
        }
        XCTAssertTrue(WorkspaceOrigin.isFrame(URL(string: "https://\(device)/")!))
        XCTAssertFalse(WorkspaceOrigin.isFrame(URL(string: "https://other.qywork.io/")!))
        XCTAssertFalse(WorkspaceOrigin.isFrame(URL(string: "https://abcdefghijklmn01.qywork.io/")!))
    }

    func testFilePrivilegesAreBoundToFrameAndActivePage() throws {
        let site = try XCTUnwrap(WorkspaceOrigin.fileSource(page: page, mainFrame: true, scheme: "https",
                                                           host: "qywork.io", port: 0))
        let remote = try XCTUnwrap(WorkspaceOrigin.fileSource(page: page, mainFrame: false, scheme: "https",
                                                             host: device, port: 443))
        for (top, main, scheme, host, port) in [
            (page, false, "https", "qywork.io", 0), (page, true, "https", device, 443),
            (page, true, "http", "qywork.io", 80), (page, true, "https", "qywork.io", 444),
            (page, false, "https", "other.example", 443), (page, false, "file", "", 0),
            (URL(string: "https://qywork.io/login")!, false, "https", device, 0)
        ] {
            XCTAssertNil(WorkspaceOrigin.fileSource(page: top, mainFrame: main, scheme: scheme, host: host, port: port))
        }
        let blob = URL(string: "blob:https://qywork.io/" + UUID().uuidString)!
        XCTAssertTrue(WorkspaceOrigin.permitsDownload(from: site, to: blob))
        XCTAssertFalse(WorkspaceOrigin.permitsDownload(from: remote, to: blob))
        XCTAssertEqual(WorkspaceOrigin.downloadDecision(from: site, to: blob, userInitiated: true), .allow)
        XCTAssertEqual(WorkspaceOrigin.downloadDecision(from: site, to: blob, userInitiated: false), .confirm)
        let remoteBlob = URL(string: "blob:https://\(device)/" + UUID().uuidString)!
        XCTAssertEqual(WorkspaceOrigin.downloadDecision(from: remote, to: remoteBlob, userInitiated: false), .deny)
        let attachment = URL(string: "https://\(device)/api/attachments/raw?path=test&ws=here")!
        XCTAssertTrue(WorkspaceOrigin.permitsDownload(from: site, to: attachment))
        XCTAssertTrue(WorkspaceOrigin.permitsDownload(from: remote, to: attachment))
        XCTAssertEqual(WorkspaceOrigin.downloadDecision(from: site, to: attachment, userInitiated: false), .deny)
        for raw in ["https://qywork.io/api/files/raw", "https://abcdefghijklmno2.qywork.io/api/files/raw",
                    "blob:null/\(UUID().uuidString)", "file:///private/test", "https://\(device)/api/devices",
                    "https://\(device).example.com/api/files/raw", "https://\(device):444/api/files/raw"] {
            XCTAssertFalse(WorkspaceOrigin.permitsDownload(from: remote, to: URL(string: raw)!), raw)
        }
    }

    func testIsolatedDownloadNamesAndCleanup() throws {
        let url: URL
        do {
            let first = try DownloadFile(suggestedName: "报表.csv")
            let second = try DownloadFile(suggestedName: "报表.csv")
            XCTAssertNotEqual(first.url, second.url)
            XCTAssertEqual(first.url.lastPathComponent, "报表.csv")
            for name in ["", "..", "../file", "a/b", "a\\b", "a\n.txt", "a\u{202E}txt.exe", ".hidden"] {
                let file = try DownloadFile(suggestedName: name)
                XCTAssertEqual(file.url.lastPathComponent, "QyWork.bin")
            }
            url = first.url
            XCTAssertFalse(DownloadFile.regular(url))
            try Data([1, 2, 3]).write(to: url)
            XCTAssertTrue(DownloadFile.regular(url))
            try FileManager.default.createSymbolicLink(at: second.url, withDestinationURL: url)
            XCTAssertFalse(DownloadFile.regular(second.url))
            withExtendedLifetime((first, second)) {}
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.deletingLastPathComponent().path))
    }
}
