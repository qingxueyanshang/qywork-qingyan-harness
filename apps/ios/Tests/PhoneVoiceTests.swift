// 覆盖本机听写、独立语句编号、重复回调、静音、接管和错误归属。
import UIKit
import XCTest
@testable import QyWork

final class PhoneVoiceTests: XCTestCase {
    func testLateScreenFrameCannotReachAnotherGrant() {
        var frames = PhoneScreenFrames()
        let first = frames.start()
        XCTAssertTrue(frames.accept(Data([1]), token: first))
        XCTAssertTrue(frames.accept(Data([2]), token: first))
        XCTAssertEqual(frames.latest, Data([2]))
        frames.stop()
        XCTAssertNil(frames.latest)
        XCTAssertFalse(frames.accept(Data([3]), token: first))
        let second = frames.start()
        XCTAssertFalse(frames.accept(Data([4]), token: first))
        XCTAssertNil(frames.latest)
        XCTAssertTrue(frames.accept(Data([5]), token: second))
    }

    func testDictationDoesNotSubmitStopWords() {
        let turn = PhoneVoiceTurn(call: false)
        let ticket = turn.listen()
        XCTAssertEqual(turn.recognize(ticket, text: "临时", final: false), .subtitle("临时"))
        XCTAssertEqual(turn.recognize(ticket, text: "停", final: true), .draft("停"))
        XCTAssertEqual(turn.recognize(ticket, text: "新的文字", final: true), .none)
    }

    func testTakeOverInvalidatesBothInputAndPendingPlayback() {
        for text in ["停！", "我 来。", "接管", "结束通话"] {
            let turn = PhoneVoiceTurn(call: true)
            guard case .send(_, let id) = turn.recognize(turn.listen(), text: "检查项目", final: true) else { return XCTFail() }
            let next = turn.listen()
            XCTAssertEqual(turn.recognize(next, text: text, final: true), .takeOver)
            XCTAssertFalse(turn.consume(id, text: "旧回复"))
            XCTAssertEqual(turn.recognize(next, text: "迟到", final: true), .none)
        }
    }

    func testMuteAndInterruptPreventLateSpeech() {
        let turn = PhoneVoiceTurn(call: true)
        let ticket = turn.listen()
        turn.mute(true)
        turn.mute(false)
        XCTAssertFalse(turn.accepts(ticket))
        guard case .send(_, let id) = turn.recognize(turn.listen(), text: "停止测试这项任务", final: true) else { return XCTFail() }
        let pending = turn.listen()
        XCTAssertEqual(turn.recognize(ticket, text: "旧回调", final: false), .none)
        XCTAssertEqual(turn.recognize(pending, text: "停", final: false), .subtitle("停"))
        XCTAssertTrue(turn.live)
        XCTAssertFalse(turn.consume(id, text: "迟到回复"))
        XCTAssertEqual(turn.recognize(pending, text: "停", final: true), .takeOver)
    }

    func testReplyBelongsToOneRequestAndIsNotAnInstruction() {
        let turn = PhoneVoiceTurn(call: true)
        guard case .send(_, let first) = turn.recognize(turn.listen(), text: "打开文件", final: true) else { return XCTFail() }
        XCTAssertFalse(turn.consume("其他请求", text: "回复"))
        XCTAssertTrue(turn.consume(first, text: "文件已打开。"))
        XCTAssertFalse(turn.consume(first, text: "重复回复"))
        XCTAssertEqual(turn.recognize(turn.listen(), text: "文件已打开", final: true), .none)
        guard case .send(_, let second) = turn.recognize(turn.listen(), text: "打开文件", final: true) else { return XCTFail() }
        XCTAssertNotEqual(first, second)
    }

    @MainActor
    func testManualTakeOverWithdrawsPendingActionsWithoutSubmitting() {
        let voice = PhoneVoice()
        var withdrawn = 0
        voice.onTakeOver = { withdrawn += 1 }
        voice.bind(target: .init(account: "a", workspace: "w", conversation: "c", label: "同名"),
                   draft: { "原文" }, setDraft: { _ in XCTFail() }, send: { _, _ in XCTFail(); return false })
        voice.takeOver()
        XCTAssertEqual(withdrawn, 1)
        voice.unbind()
        XCTAssertTrue(voice.controls.isHidden)
    }

    @MainActor
    func testReviewLimitsPixelsAndRetainsEveryMask() throws {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let source = UIGraphicsImageRenderer(size: CGSize(width: 10, height: 6), format: format).image { context in
            UIColor.white.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 10, height: 6))
        }
        XCTAssertNil(PhoneImageReview.render(source, visible: CGRect(x: -8, y: -8, width: 6, height: 6), masks: []))
        let bytes = try XCTUnwrap(PhoneImageReview.render(source, visible: CGRect(x: 0.2, y: 1, width: 9.6, height: 4),
            masks: [CGRect(x: 1.5, y: 1, width: 0.2, height: 4), CGRect(x: 8.2, y: 1, width: 2, height: 4)]))
        let image = try XCTUnwrap(UIImage(data: bytes)?.cgImage)
        XCTAssertEqual(image.width, 8)
        XCTAssertEqual(image.height, 4)
        let context = try XCTUnwrap(CGContext(data: nil, width: 8, height: 4, bitsPerComponent: 8, bytesPerRow: 8,
                                              space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue))
        context.draw(image, in: CGRect(x: 0, y: 0, width: 8, height: 4))
        let row = try XCTUnwrap(context.data).assumingMemoryBound(to: UInt8.self)
        XCTAssertEqual(Array(UnsafeBufferPointer(start: row, count: 8)), [0, 255, 255, 255, 255, 255, 255, 0])
    }
}
