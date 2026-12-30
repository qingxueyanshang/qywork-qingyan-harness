// 覆盖冷启动断网、加载失败、前后台切换和网页进程退出。网络变化不重放业务请求。
import XCTest
@testable import QyWork

final class RecoveryTests: XCTestCase {
    func testOfflineLaunchWaitsForForegroundAndConnectivity() {
        var state = PageRecovery()
        state.setOffline(true)
        state.setActive(true)
        XCTAssertFalse(state.beginIfNeeded())
        state.setActive(false)
        state.setOffline(false)
        XCTAssertFalse(state.beginIfNeeded())
        state.setActive(true)
        XCTAssertTrue(state.beginIfNeeded())
        XCTAssertFalse(state.beginIfNeeded())
    }

    func testSwitchingNetworksDoesNotReloadLivePage() {
        var state = PageRecovery()
        state.setActive(true)
        XCTAssertTrue(state.beginIfNeeded())
        state.loaded()
        state.setActive(false)
        state.setOffline(true)
        state.setActive(true)
        state.setOffline(false)
        XCTAssertFalse(state.beginIfNeeded())
        XCTAssertEqual(state.state, .visible)
        state.setActive(false)
        state.requestEntry()
        XCTAssertFalse(state.beginIfNeeded())
        state.setActive(true)
        XCTAssertTrue(state.beginIfNeeded())
    }

    func testFailureWaitsForRetryOrNetworkRecovery() {
        var state = PageRecovery()
        state.setActive(true)
        XCTAssertTrue(state.beginIfNeeded())
        state.failed()
        state.setOffline(false)
        XCTAssertFalse(state.beginIfNeeded())
        state.setOffline(true)
        state.setOffline(false)
        XCTAssertTrue(state.beginIfNeeded())
        state.failed()
        XCTAssertFalse(state.beginIfNeeded())
        state.requestEntry()
        XCTAssertTrue(state.beginIfNeeded())
    }
}
