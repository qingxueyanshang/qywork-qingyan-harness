import UIKit

/// 一次语音交互只持有当前收音和等待播报的请求，不保存跨页面状态。
final class PhoneVoiceTurn {
    enum Output: Equatable {
        case none, takeOver, subtitle(String), draft(String), send(String, String)
    }
    let call: Bool
    private var generation = 0
    private var pending: String?
    private var spoken = ""
    private(set) var muted = false
    private(set) var live = true
    private(set) var sentence = ""

    init(call: Bool) { self.call = call }

    func listen() -> Int {
        generation += 1
        return generation
    }

    func accepts(_ ticket: Int) -> Bool { live && !muted && ticket == generation }

    func mute(_ value: Bool) {
        generation += 1
        muted = value
        pending = nil
        spoken = ""
        sentence = ""
    }

    func revoke() {
        live = false
        mute(true)
    }

    func interrupt() { pending = nil }

    func recognize(_ ticket: Int, text: String, final: Bool) -> Output {
        guard accepts(ticket) else { return .none }
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !value.isEmpty { interrupt() }
        if !final { return .subtitle(value) }
        generation += 1
        let normalized = words(value)
        guard !normalized.isEmpty else { return .none }
        guard call else { return .draft(value) }
        if ["停", "我来", "接管", "结束通话"].contains(normalized) {
            revoke()
            return .takeOver
        }
        guard spoken.isEmpty || !spoken.contains(normalized) else { return .none }
        spoken = ""
        let id = UUID().uuidString
        sentence = value
        pending = id
        return .send(value, id)
    }

    func consume(_ requestID: String, text: String) -> Bool {
        guard live, !muted, pending == requestID else { return false }
        pending = nil
        spoken = words(text)
        return true
    }

    private func words(_ text: String) -> String { text.filter { $0.isLetter || $0.isNumber }.lowercased() }
}

/// 只绑定本机原生会话。输入区和发送回调由项目宿主提供，不读取远程页面。
@MainActor
final class PhoneVoice: NSObject {
    struct Target: Equatable {
        let account: String
        let workspace: String
        let conversation: String
        let label: String
    }

    private struct Binding {
        let target: Target
        let draft: () -> String
        let setDraft: (String) -> Void
        let send: (String, String) -> Bool
    }

    let controls = UIStackView()
    let screen = PhoneScreen()
    weak var presenter: UIViewController? {
        willSet { if presenter !== newValue { unbind() } }
    }
    var onTakeOver: (() -> Void)?
    var onImage: ((Data, Target) -> Void)? {
        willSet { discardReview() }
        didSet { update() }
    }
    private let speech = PhoneSpeech()
    private let status = UILabel()
    private let buttons = UIStackView()
    private var binding: Binding?
    private var turn: PhoneVoiceTurn?
    private var base = ""
    private var revision = 0
    private weak var confirmation: UIAlertController?
    private weak var review: PhoneImageReview?

    override init() {
        super.init()
        controls.axis = .vertical
        controls.spacing = 4
        status.numberOfLines = 2
        status.font = .preferredFont(forTextStyle: .footnote)
        status.isHidden = true
        buttons.distribution = .fillEqually
        controls.addArrangedSubview(status)
        controls.addArrangedSubview(buttons)
        controls.isHidden = true
        screen.onAvailability = { [weak self] in self?.update() }
        screen.mayCapture = { [weak self] in
            guard let self, self.foreground, self.binding != nil else { return false }
            return self.presenter?.presentedViewController == nil && (self.onImage != nil || self.screen.onFrame != nil)
        }
        let center = NotificationCenter.default
        for name in [UIApplication.willResignActiveNotification, UIApplication.protectedDataWillBecomeUnavailableNotification] {
            center.addObserver(self, selector: #selector(inactive), name: name, object: nil)
        }
        center.addObserver(self, selector: #selector(sceneInactive(_:)), name: UIScene.willDeactivateNotification, object: nil)
    }

    func bind(target: Target, draft: @escaping () -> String, setDraft: @escaping (String) -> Void,
              send: @escaping (String, String) -> Bool) {
        if let previous = binding?.target,
           previous.account != target.account || previous.workspace != target.workspace || previous.conversation != target.conversation {
            unbind()
        }
        guard !(presenter is WorkspaceController), !target.account.isEmpty,
              !target.workspace.isEmpty, !target.conversation.isEmpty else { return unbind() }
        binding = Binding(target: target, draft: draft, setDraft: setDraft, send: send)
        update()
    }

    func unbind() {
        binding = nil
        inactive()
    }

    @objc private func sceneInactive(_ notification: Notification) {
        if let scene = notification.object as? UIWindowScene, scene === controls.window?.windowScene { inactive() }
    }

    private func discardReview() {
        review?.discard()
        review = nil
        confirmation?.dismiss(animated: false)
        confirmation = nil
        screen.stop()
    }

    @objc private func inactive() {
        revision += 1
        discardReview()
        end()
    }

    private var foreground: Bool {
        guard let presenter, !(presenter is WorkspaceController), let window = controls.window else { return false }
        return presenter.viewIfLoaded?.window === window && window.windowScene?.activationState == .foregroundActive &&
            UIApplication.shared.isProtectedDataAvailable
    }

    private func show(_ text: String?) {
        status.text = text
        status.isHidden = text?.isEmpty != false
    }

    private func button(_ title: String, _ action: @escaping (PhoneVoice) -> Void) {
        let control = UIButton(type: .system)
        let expected = revision
        control.setTitle(title, for: .normal)
        control.addAction(UIAction { [weak self, weak control] _ in
            guard let self, self.foreground, self.binding != nil, self.revision == expected,
                  control?.superview === self.buttons else { return }
            action(self)
        }, for: .touchUpInside)
        buttons.addArrangedSubview(control)
    }

    private func update() {
        for view in buttons.arrangedSubviews { view.removeFromSuperview() }
        controls.isHidden = binding == nil
        guard binding != nil else { return }
        if let turn {
            if turn.call {
                button(turn.muted ? "开麦" : "静音") { $0.toggleMute() }
                button("接管") { $0.takeOver() }
                button("结束") { $0.end() }
            } else {
                button("停止语音输入") { $0.speech.finishInput() }
                button("取消") { $0.end() }
            }
        } else if screen.active {
            if onImage != nil { button("取一帧") { $0.snapshot() } }
            button("结束共享") { $0.screen.stop() }
        } else {
            if speech.available {
                button("语音输入") { $0.begin(call: false) }
                if speech.canSpeak { button("通话") { $0.confirmCall() } }
            }
            if screen.available && (onImage != nil || screen.onFrame != nil) {
                button("共享本应用") { $0.confirmShare() }
            }
        }
        controls.isHidden = buttons.arrangedSubviews.isEmpty && status.isHidden
    }

    private func confirmCall() {
        guard let target = binding?.target, let host = presenter,
              host.presentedViewController == nil else { return }
        let expected = revision
        let alert = UIAlertController(title: "开始通话并发送最终语句？", message: target.label, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        alert.addAction(UIAlertAction(title: "开始", style: .default) { [weak self] _ in
            guard let self, self.revision == expected, self.binding?.target == target else { return }
            self.begin(call: true)
        })
        confirmation = alert
        host.present(alert, animated: true)
    }

    private func begin(call: Bool) {
        guard let binding, turn == nil, !screen.active, foreground, speech.available else { return }
        if !speech.permitted {
            let expected = revision
            speech.requestPermission { [weak self] message in
                if self?.revision == expected { self?.show(message) }
            }
            return
        }
        let newTurn = PhoneVoiceTurn(call: call)
        turn = newTurn
        base = binding.draft()
        show(binding.target.label)
        update()
        listen(newTurn)
    }

    private func listen(_ current: PhoneVoiceTurn) {
        guard turn === current, current.live, !current.muted, foreground else { return }
        let ticket = current.listen()
        do {
            try speech.start(call: current.call, text: { [weak self] value, final in
                guard let self, self.turn === current, current.accepts(ticket), let owner = self.binding else { return }
                guard self.foreground else { return self.end() }
                if !current.call && owner.draft() != self.base { return self.end() }
                if !value.isEmpty { self.speech.stopSpeaking() }
                switch current.recognize(ticket, text: value, final: final) {
                case .subtitle(let text):
                    self.show(text.isEmpty ? owner.target.label : owner.target.label + " · " + text)
                    return
                case .takeOver: return self.takeOver()
                case .none:
                    if !current.call { return self.end("未检测到语音输入") }
                case .draft(let text):
                    owner.setDraft(self.base + text)
                    return self.end()
                case .send(let text, let id):
                    self.show(owner.target.label + " · " + text)
                    guard owner.send(text, id) else { return self.reject(requestID: id) }
                }
                self.listen(current)
            }, interrupted: { [weak self] in
                if self?.turn === current { self?.end("语音已中断") }
            })
        } catch {
            end("本机语音不可用")
        }
    }

    func stopForSubmit() {
        guard let turn else { return }
        if !turn.call { return end() }
        turn.interrupt()
        speech.stopSpeaking()
    }

    func takeOver() {
        let inCall = turn?.call == true
        inactive()
        if !inCall { onTakeOver?() }
    }

    private func toggleMute() {
        guard let turn, turn.call else { return }
        turn.mute(!turn.muted)
        speech.release()
        show(binding?.target.label)
        update()
        if !turn.muted { listen(turn) }
    }

    func reply(requestID: String, text: String) {
        guard let turn, turn.call, !text.isEmpty else { return }
        guard foreground, speech.permitted else { return end() }
        guard turn.consume(requestID, text: text) else { return }
        speech.speak(text)
    }

    func reject(requestID: String) {
        guard let turn, turn.consume(requestID, text: ""), let binding else { return }
        let previous = binding.draft()
        let message = turn.sentence
        end("语句未发送")
        binding.setDraft(previous.isEmpty ? message : previous + "\n\n" + message)
    }

    private func end(_ error: String? = nil) {
        let revoke = turn?.call == true
        turn?.revoke()
        turn = nil
        base = ""
        speech.release()
        if revoke { onTakeOver?() }
        show(error)
        update()
    }

    private func confirmShare() {
        guard let target = binding?.target, let host = presenter, host.presentedViewController == nil,
              onImage != nil || screen.onFrame != nil else { return }
        let expected = revision
        let observer = screen.observer
        let scope = screen.onFrame == nil ? "仅本机预览，确认选区后保存到项目" : "本应用画面将持续提供给本机观察者"
        let alert = UIAlertController(title: "仅共享本应用画面？", message: target.label + "\n" + scope, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        alert.addAction(UIAlertAction(title: "开始共享", style: .default) { [weak self, weak alert] _ in
            guard let self, let alert, self.confirmation === alert, self.revision == expected,
                  self.binding?.target == target, self.screen.observer == observer else { return }
            self.confirmation = nil
            self.share()
        })
        confirmation = alert
        host.present(alert, animated: true)
    }

    private func share() {
        guard turn == nil, !screen.active, foreground, onImage != nil || screen.onFrame != nil else { return }
        show("共享本应用 · 仅查看")
        screen.start { [weak self] message in
            self?.show(message)
            self?.update()
        }
        update()
    }

    private func snapshot() {
        guard let target = binding?.target, onImage != nil, let bytes = screen.latest, let image = UIImage(data: bytes),
              let host = presenter, host.presentedViewController == nil else {
            return show("尚未取得共享画面")
        }
        let expected = revision
        screen.stop()
        let preview = PhoneImageReview(image: image, target: target.label + " · 保存至本机项目") { [weak self] data in
            guard let self, self.revision == expected, self.binding?.target == target, self.foreground else { return }
            self.onImage?(data, target)
        }
        review = preview
        host.present(preview, animated: true)
    }
}
