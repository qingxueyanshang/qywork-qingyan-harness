/// 仅恢复无法显示的网页。存活页面的会话、草稿与断线重连均由网页管理。
struct PageRecovery {
    enum State: Equatable { case waiting, loading, visible, failed }

    private(set) var state = State.waiting
    private(set) var offline = false
    private(set) var active = false

    mutating func setActive(_ value: Bool) {
        active = value
    }

    mutating func setOffline(_ value: Bool) {
        if offline && !value && state == .failed { state = .waiting }
        offline = value
    }

    mutating func beginIfNeeded() -> Bool {
        guard active, !offline, state == .waiting else { return false }
        state = .loading
        return true
    }

    mutating func loaded() { state = .visible }
    mutating func failed() { state = .failed }
    mutating func requestEntry() { state = .waiting }
}
