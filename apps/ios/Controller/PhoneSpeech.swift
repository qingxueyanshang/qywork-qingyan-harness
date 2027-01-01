import AVFoundation
import Speech
import UIKit

/// 采集、识别和播报均属于本机前台交互。未安装识别资源时不切换到网络识别。
@MainActor
final class PhoneSpeech {
    private let audio = AVAudioSession.sharedInstance()
    private let engine = AVAudioEngine()
    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    private let synthesis = AVSpeechSynthesizer()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var installed = false
    private var activated = false
    private var generation = 0
    private var silence: Timer?
    private var observers: [NSObjectProtocol] = []

    var available: Bool {
        recognizer?.supportsOnDeviceRecognition == true && recognizer?.isAvailable == true &&
            Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") != nil &&
            Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil
    }
    var canSpeak: Bool { AVSpeechSynthesisVoice(language: "zh-CN") != nil }
    var permitted: Bool {
        AVAudioApplication.shared.recordPermission == .granted && SFSpeechRecognizer.authorizationStatus() == .authorized
    }

    /// 系统询问可能使场景失活。权限答复只更新提示，不在回调中启动录音。
    func requestPermission(_ done: @escaping @MainActor (String) -> Void) {
        if AVAudioApplication.shared.recordPermission != .granted {
            AVAudioApplication.requestRecordPermission { accepted in
                Task { @MainActor in done(accepted ? "已允许录音，请再次点击" : "麦克风不可用") }
            }
        } else {
            SFSpeechRecognizer.requestAuthorization { result in
                Task { @MainActor in done(result == .authorized ? "已允许识别，请再次点击" : "语音识别不可用") }
            }
        }
    }

    enum Failure: Error { case unavailable }

    func start(call: Bool, text: @escaping (String, Bool) -> Void, interrupted: @escaping () -> Void) throws {
        guard let recognizer, available, permitted, UIApplication.shared.applicationState == .active,
              UIApplication.shared.isProtectedDataAvailable else {
            throw Failure.unavailable
        }
        cancelInput()
        let ticket = generation
        if !activated {
            try audio.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
            try audio.setActive(true)
            activated = true
        }
        let input = engine.inputNode
        if !input.isVoiceProcessingEnabled { try input.setVoiceProcessingEnabled(true) }
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { throw Failure.unavailable }
        let buffer = SFSpeechAudioBufferRecognitionRequest()
        buffer.requiresOnDeviceRecognition = true
        buffer.shouldReportPartialResults = true
        buffer.taskHint = .dictation
        request = buffer
        let center = NotificationCenter.default
        for name in [AVAudioSession.interruptionNotification, AVAudioSession.routeChangeNotification,
                     AVAudioSession.mediaServicesWereResetNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                if name == AVAudioSession.routeChangeNotification {
                    let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
                    if reason == AVAudioSession.RouteChangeReason.categoryChange.rawValue { return }
                }
                Task { @MainActor in
                    guard self?.generation == ticket else { return }
                    interrupted()
                }
            })
        }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { samples, _ in buffer.append(samples) }
        installed = true
        engine.prepare()
        try engine.start()
        task = recognizer.recognitionTask(with: buffer) { [weak self] result, error in
            let value = result?.bestTranscription.formattedString
            let final = result?.isFinal == true
            let failed = error != nil
            Task { @MainActor in
                guard let self, self.generation == ticket else { return }
                guard self.permitted, UIApplication.shared.applicationState == .active,
                      UIApplication.shared.isProtectedDataAvailable, !failed || final else { return interrupted() }
                guard let value else { return }
                self.silence?.invalidate()
                if call && !final && !value.isEmpty && self.installed {
                    // 断句只要求识别器给出最终结果，临时文字本身永不投递。
                    self.silence = Timer.scheduledTimer(withTimeInterval: 1, repeats: false) { [weak self] _ in
                        Task { @MainActor in
                            if self?.generation == ticket { self?.finishInput() }
                        }
                    }
                }
                if final { self.cancelInput() }
                text(value, final)
            }
        }
    }

    func finishInput() {
        silence?.invalidate()
        silence = nil
        guard installed else { return }
        installed = false
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        request?.endAudio()
    }

    private func cancelInput() {
        generation += 1
        finishInput()
        task?.cancel()
        task = nil
        request = nil
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers.removeAll()
    }

    func speak(_ text: String) {
        guard let voice = AVSpeechSynthesisVoice(language: "zh-CN"), activated, permitted,
              UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable else { return }
        stopSpeaking()
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        synthesis.speak(utterance)
    }

    func stopSpeaking() { synthesis.stopSpeaking(at: .immediate) }

    func release() {
        stopSpeaking()
        cancelInput()
        if activated {
            try? audio.setActive(false, options: .notifyOthersOnDeactivation)
            activated = false
        }
    }
}
