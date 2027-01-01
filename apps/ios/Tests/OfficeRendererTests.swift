import Foundation
import ImageIO
import PDFKit
import XCTest
@testable import QyWork

/// 仅代替模型传输。由应用随包的工具写出原件并通过 LocalEngine 的异步操作导出 PDF。
private actor OfficeFixture: ModelTransport {
    typealias Object = [String: Any]
    private var index = 0

    func send(body: Data, headers: [String: String], receive: @escaping @Sendable (ModelFrame) -> Void) async throws {
        let request = try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? Object)
        let rows: [[Any]] = [["单价", "数量", "合计"], [2, 3, ["formula": "A2*B2"]]]
        let sheet: Object = ["name": "统计", "rows": rows]
        let operations: [(String, Object)] = [
            ("write_office", ["path": "报告.docx", "paragraphs": ["在库数量", "本机离线文档"]]),
            ("write_office", ["path": "说明.pptx", "slides": [["title": "第一页"], ["title": "第二页", "body": "选页顺序"]]]),
            ("write_office", ["path": "单价.xlsx", "sheets": [sheet]]),
            ("export_office_pdf", ["path": "报告.docx"]),
            ("export_office_pdf", ["path": "说明.pptx"]),
            ("export_office_pdf", ["path": "单价.xlsx"]),
        ]
        let n = index
        index += 1
        guard n <= operations.count else { throw LocalFailure("duplicate", "重复请求") }
        if n == 0 {
            let tools = try XCTUnwrap(request["tools"] as? [Object])
            let names = Set(tools.compactMap { ($0["function"] as? Object)?["name"] as? String })
            XCTAssertTrue(names.isSuperset(of: ["write_office", "view_office", "export_office_pdf"]))
        } else {
            let messages = try XCTUnwrap(request["messages"] as? [Object])
            let last = try XCTUnwrap(messages.last)
            XCTAssertEqual(last["tool_call_id"] as? String, "office_\(n - 1)")
            let content = try XCTUnwrap(last["content"] as? String)
            if operations[n - 1].0 == "export_office_pdf" {
                XCTAssertTrue(content.contains("不含可检索文字"), String(content.prefix(500)))
            }
        }
        let delta: Object
        if n == operations.count {
            delta = ["content": "完成"]
        } else {
            let (name, input) = operations[n]
            let arguments = String(decoding: try JSONSerialization.data(withJSONObject: input), as: UTF8.self)
            let tool: Object = ["index": 0, "id": "office_\(n)", "type": "function",
                                "function": ["name": name, "arguments": arguments]]
            delta = ["tool_calls": [tool]]
        }
        let choice: Object = ["index": 0, "delta": delta, "finish_reason": n == operations.count ? "stop" : "tool_calls"]
        let frame: Object = ["choices": [choice], "usage": ["prompt_tokens": 900, "completion_tokens": 20, "total_tokens": 920]]
        let json = try JSONSerialization.data(withJSONObject: frame)
        receive(.response(200, ["x-qywork-request-id": "rq_office\(n)"]))
        receive(.bytes(Data("data: ".utf8) + json + Data("\n\ndata: [DONE]\n\n".utf8)))
    }
}

final class OfficeRendererTests: XCTestCase {
    typealias Object = [String: Any]

    private func createOriginals(_ files: ProjectFiles) async throws -> String {
        let model: Object = ["id": "example-vision", "protocol": "openai_chat_completions", "spec": ["vision": true]]
        let engine = try await LocalEngine.open(files: files, selection: model, transport: OfficeFixture()) { _ in }
        do {
            let workspace = try await engine.dispatch(["type": "workspace.create", "name": "离线排版", "model": "example-vision"])
            let project = try XCTUnwrap(workspace as? Object)
            let conversation = try XCTUnwrap(project["conversationId"] as? String)
            let reply = try await engine.dispatch(["type": "message.send", "conversationId": conversation,
                                                   "clientRequestId": UUID().uuidString, "content": "制作三份报告并导出 PDF。"])
            XCTAssertEqual((reply as? Object)?["status"] as? String, "done")
            try await engine.close()
            return try XCTUnwrap(project["rootPath"] as? String)
        } catch {
            try? await engine.close()
            throw error
        }
    }

    func testOfflineOriginalsSelectionAndImagePDF() async throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: base) }
        let files = try ProjectFiles(base: base, verifiedScope: UUID().uuidString)
        let root = try await createOriginals(files)
        let cases = [("报告.docx", ["1"]), ("说明.pptx", ["2", "1"]), ("单价.xlsx", ["统计:1"])]
        for (path, pages) in cases {
            let data = try files.read(root, path)
            let version = localDigest(data)
            XCTAssertTrue(data.starts(with: [80, 75, 3, 4]))
            let input: Object = ["root": root, "path": path, "expected": version, "action": "view",
                                 "pages": pages, "save_to": "原图"]
            let result = try await OfficeRenderer.run(files: files, input: input)
            XCTAssertEqual(result["version"] as? String, version)
            XCTAssertEqual(result["totalPages"] as? Int, pages.count)
            let images = try XCTUnwrap(result["images"] as? [Object])
            XCTAssertEqual(images.compactMap { $0["key"] as? String }, pages)
            let saved = try XCTUnwrap(result["saved"] as? [String])
            XCTAssertEqual(saved.count, pages.count)
            var hashes = Set<String>()
            for (image, name) in zip(images, saved) {
                XCTAssertNil(image["original"])
                let encoded = try XCTUnwrap(image["data"] as? String)
                let png = try XCTUnwrap(Data(base64Encoded: encoded))
                let preview = try XCTUnwrap(CGImageSourceCreateWithData(png as CFData, nil))
                let bitmap = try XCTUnwrap(CGImageSourceCreateImageAtIndex(preview, 0, nil))
                XCTAssertLessThanOrEqual(max(bitmap.width, bitmap.height), 1568)
                let full = try files.read(root, name)
                let source = try XCTUnwrap(CGImageSourceCreateWithData(full as CFData, nil))
                let original = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
                XCTAssertGreaterThanOrEqual(original.width, bitmap.width)
                hashes.insert(localDigest(full))
            }
            XCTAssertEqual(hashes.count, pages.count)
            let output = (path as NSString).deletingPathExtension + ".pdf"
            let pdf = try files.read(root, output)
            let document = try XCTUnwrap(PDFDocument(data: pdf))
            XCTAssertEqual(document.pageCount, pages.count)
            for i in pages.indices {
                let page = try XCTUnwrap(document.page(at: i))
                XCTAssertEqual(page.numberOfCharacters, 0)
                XCTAssertGreaterThan(page.bounds(for: .mediaBox).width, 0)
                if path.hasSuffix(".pptx") {
                    XCTAssertEqual(page.bounds(for: .mediaBox).size, CGSize(width: 960, height: 540))
                }
            }
            XCTAssertNotNil(pdf.range(of: Data("/Subtype /Image".utf8)))
            XCTAssertNil(pdf.range(of: Data("/Font <<".utf8)))
            XCTAssertEqual(try files.read(root, path), data)
        }

        let path = "报告.docx"
        let output = "报告.pdf"
        let untouched = try files.read(root, output)
        var request: Object = ["root": root, "path": path, "action": "pdf", "output": output]
        do {
            _ = try await OfficeRenderer.run(files: files, input: request)
            XCTFail("同名 PDF 不应覆盖")
        } catch let failure as LocalFailure { XCTAssertEqual(failure.code, "EEXIST") }
        XCTAssertEqual(try files.read(root, output), untouched)
        request["output"] = "过期.pdf"
        request["expected"] = String(repeating: "0", count: 64)
        do {
            _ = try await OfficeRenderer.run(files: files, input: request)
            XCTFail("不应导出已改变的原件")
        } catch let failure as LocalFailure { XCTAssertEqual(failure.code, "ESTALE") }
        XCTAssertThrowsError(try files.read(root, "过期.pdf"))
        let task = Task {
            _ = try await OfficeRenderer.run(files: files, input: ["root": root, "path": path,
                                                                    "action": "pdf", "output": "取消.pdf"])
        }
        task.cancel()
        do {
            try await task.value
            XCTFail("取消后不应交付渲染结果")
        } catch is CancellationError {} catch let error as LocalFailure { XCTAssertEqual(error.code, "ECANCELED") }
        XCTAssertThrowsError(try files.read(root, "取消.pdf"))
    }
}
