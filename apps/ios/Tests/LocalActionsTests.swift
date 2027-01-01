// 覆盖项目副本的字节和路径、系统操作回执及屏幕指引在停止、旋转、失焦和内容保护后的失效。
import UIKit
import XCTest
@testable import QyWork

final class LocalActionsTests: XCTestCase {
    @MainActor
    func testRemoteWorkspaceCannotHostLocalActions() async throws {
        let bar = UIStackView()
        let account = LocalAccount(keychain: DeviceKeychain(service: UUID().uuidString)) { _ in
            throw LocalFailure("unexpected", "不应请求账号服务")
        }
        do {
            let local = try await LocalConversation.open(account: account, project: .create(name: ""), model: nil, effort: nil,
                                                           presenter: WorkspaceController(), input: UITextView(), bar: bar,
                                                           report: { _ in XCTFail() }, display: { _ in XCTFail() })
            try await local.close()
            XCTFail("控制页不应承载本机会话")
        } catch let failure as LocalFailure {
            XCTAssertEqual(failure.code, "EACCES")
            XCTAssertEqual(failure.message, "远程控制页不能承载本机会话")
        }
        XCTAssertTrue(bar.arrangedSubviews.isEmpty)
    }

    func testImportDoesNotReportAnUnconfirmedCommitAsFailed() {
        XCTAssertEqual(LocalActionResult.importError(LocalFailure("EINPROGRESS", "未确认")), .unknown)
        XCTAssertEqual(LocalActionResult.importError(CancellationError()), .cancelled)
        XCTAssertEqual(LocalActionResult.importError(LocalFailure("ECANCELED", "已取消")), .cancelled)
        XCTAssertEqual(LocalActionResult.importError(LocalFailure("EEXIST", "文件已存在")), .failed("文件已存在"))
    }

    private func temporaryFolder() throws -> URL {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        addTeardownBlock { try FileManager.default.removeItem(at: base) }
        return base
    }

    func testImportKeepsOriginalBytesAndNames() throws {
        let base = try temporaryFolder()
        let files = try ProjectFiles(base: base, verifiedScope: "local")
        let root = try files.createRoot()
        let binary = Data([0, 255, 128, 13, 10]) + Data(repeating: 0xfa, count: 256 * 1024)
        let names = ["清单.txt", "说明.md", "原文.DOCX", "数据.xlsx", "讲义.pptx", "批注.pdf", "图片.png", "照片.jpg",
                     "相片.heic", "录音.m4a", "声音.wav", "音乐.mp3", "配音.ogg", "视频.mp4", "影片.mov", "剪辑.webm", "场景.canvas.json"]
        for name in names {
            let source = base.appendingPathComponent(name)
            let bytes = name.hasSuffix(".json") ? Data("{\"nodes\":[]}\r\n".utf8) :
                name.hasSuffix(".txt") || name.hasSuffix(".md") ? Data("第一行\r\n第二行\n".utf8) : binary
            try bytes.write(to: source)
            let copy = try LocalImport(source)
            XCTAssertEqual(copy.name, name)
            try files.write(root, copy.name, data: copy.read())
            XCTAssertEqual(try files.read(root, name), bytes)
            XCTAssertThrowsError(try files.write(root, copy.name, data: Data()))
            XCTAssertEqual(try Data(contentsOf: source), bytes)
        }
    }

    func testImportRejectsLinksUnsafeNamesAndOversize() throws {
        let base = try temporaryFolder()
        let source = base.appendingPathComponent("数据.xlsx")
        let bytes = Data([0x80, 0xff])
        try bytes.write(to: source)
        let manager = FileManager.default
        let link = base.appendingPathComponent("替换.xlsx")
        let directory = base.appendingPathComponent("目录.jpg")
        let alias = base.appendingPathComponent("指向目录")
        try manager.createDirectory(at: directory, withIntermediateDirectories: false)
        try manager.createSymbolicLink(at: link, withDestinationURL: source)
        try manager.createSymbolicLink(at: alias, withDestinationURL: base)
        for file in [link, directory, alias.appendingPathComponent("数据.xlsx")] {
            XCTAssertThrowsError(try LocalImport(file).read())
        }
        let copy = try LocalImport(source)
        try manager.linkItem(at: source, to: base.appendingPathComponent("硬链接.xlsx"))
        XCTAssertThrowsError(try copy.read())
        for name in [".qy-stage-x.png", "a\\b.pdf", "bad:name.png", "未声明.exe", String(repeating: "字", count: 90) + ".jpg"] {
            XCTAssertThrowsError(try LocalImport(base.appendingPathComponent(name)))
        }
        XCTAssertThrowsError(try LocalImport(URL(fileURLWithPath: "/outside/image.jpg")))
        XCTAssertThrowsError(try LocalImport(try XCTUnwrap(URL(string: "https://example.org/尚未选择.png"))))
        XCTAssertNoThrow(try LocalImport.checkSize(LocalImport.maximumBytes))
        XCTAssertThrowsError(try LocalImport.checkSize(LocalImport.maximumBytes + 1))
        XCTAssertThrowsError(try LocalImport.checkSize(-1))
    }

    func testCancelledPreparationCannotFinishAnotherShare() throws {
        var ticket = LocalActionTicket()
        let first = try XCTUnwrap(ticket.begin())
        XCTAssertNil(ticket.begin())
        XCTAssertEqual(ticket.revoke(), .cancelled)
        let second = try XCTUnwrap(ticket.begin())
        XCTAssertNotEqual(first, second)
        XCTAssertFalse(ticket.dispatch(first))
        XCTAssertFalse(ticket.finish(first))
        XCTAssertTrue(ticket.dispatch(second))
        XCTAssertFalse(ticket.dispatch(second))
        XCTAssertEqual(ticket.revoke(), .unknown)
        XCTAssertFalse(ticket.finish(second))
        XCTAssertNil(ticket.revoke())
        let third = try XCTUnwrap(ticket.begin())
        XCTAssertTrue(ticket.finish(third))
        XCTAssertFalse(ticket.finish(third))
    }

    @MainActor
    func testUnattachedPresenterCannotOpenSheetOrWriteImage() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: base) }
        let files = try ProjectFiles(base: base, verifiedScope: "a")
        let root = try files.createRoot()
        let presenter = UIViewController()
        var results: [LocalActionResult] = []
        let actions = LocalActions(presenter: presenter, files: files, root: root) { results.append($0) }
        actions.shareText(" \n", source: presenter.view)
        actions.shareText("一行\n另一行", source: presenter.view)
        actions.shareCopy(path: "文件.txt", source: presenter.view)
        actions.chooseCopy()
        actions.saveImage(Data([1, 2, 3]))
        XCTAssertNil(presenter.presentedViewController)
        XCTAssertEqual(results, [.failed("没有可分享的文字"), .failed("当前无法分享文字"), .failed("当前无法分享文件"),
                                 .failed("当前无法选择文件"), .failed("当前无法保存画面")])
        XCTAssertTrue(try files.list(root, ".").isEmpty)
    }

    @MainActor
    func testReviewedFrameGoesOnlyToTheBoundProjectAfterConfirmation() async throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: base) }
        let files = try ProjectFiles(base: base, verifiedScope: "a")
        let root = try files.createRoot(), other = try files.createRoot()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive })
        let window = UIWindow(windowScene: scene)
        let presenter = UIViewController()
        window.rootViewController = presenter
        window.isHidden = false
        defer { window.isHidden = true }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let source = UIGraphicsImageRenderer(size: CGSize(width: 12, height: 9), format: format).image { renderer in
            UIColor.red.setFill()
            renderer.fill(CGRect(x: 0, y: 0, width: 12, height: 9))
        }
        let data = try XCTUnwrap(PhoneImageReview.render(source, visible: CGRect(x: 2, y: 1, width: 6, height: 5), masks: []))
        let saved = expectation(description: "已确认画面写入原项目")
        var results: [LocalActionResult] = []
        let actions = LocalActions(presenter: presenter, files: files, root: root) { result in
            results.append(result)
            if results.count == 2 { saved.fulfill() }
        }
        actions.saveImage(data)
        actions.revoke()
        XCTAssertEqual(results, [.cancelled])
        actions.saveImage(data)
        await fulfillment(of: [saved], timeout: 5)
        guard case let .delivered(name) = results.last else { return XCTFail("没有保存回执") }
        XCTAssertTrue(name.hasSuffix(".png"))
        XCTAssertEqual(try files.list(root, "").count, 1)
        XCTAssertEqual(try files.read(root, name), data)
        XCTAssertTrue(try files.list(other, "").isEmpty)
        XCTAssertNil(presenter.presentedViewController)
    }

    func testShareNeedsSystemCompletion() {
        XCTAssertNotEqual(LocalActionResult.presented, .delivered("save"))
        XCTAssertEqual(LocalActionResult.share(completed: false, activity: "save", error: nil), .cancelled)
        XCTAssertEqual(LocalActionResult.share(completed: true, activity: nil, error: nil), .unknown)
        XCTAssertEqual(LocalActionResult.share(completed: true, activity: "", error: nil), .unknown)
        XCTAssertEqual(LocalActionResult.share(completed: true, activity: "save", error: nil), .delivered("save"))
        XCTAssertEqual(LocalActionResult.share(completed: true, activity: "save", error: CocoaError(.fileWriteNoPermission)),
                       .failed("分享失败"))
    }

    func testGuideNeverReusesProtectedStoppedOrRotatedFrames() throws {
        var guide = ScreenGuide()
        let size = CGSize(width: 320, height: 600)
        let point = CGPoint(x: 0.25, y: 0.5)
        let first = try XCTUnwrap(guide.accept(size: size, active: true, protected: false))
        XCTAssertEqual(guide.point(point, on: first, in: size), CGPoint(x: 80, y: 300))
        XCTAssertNil(guide.point(point, on: first, in: CGSize(width: 600, height: 320)))
        XCTAssertNil(guide.point(CGPoint(x: -1, y: 0), on: first, in: size))
        XCTAssertNil(guide.accept(size: size, active: true, protected: true))
        XCTAssertNil(guide.point(point, on: first, in: size))
        XCTAssertNil(guide.accept(size: size, active: false, protected: false))
        let second = try XCTUnwrap(guide.accept(size: size, active: true, protected: false))
        XCTAssertNil(guide.point(point, on: first, in: size))
        guide.stop()
        XCTAssertNil(guide.point(point, on: second, in: size))
    }
}
