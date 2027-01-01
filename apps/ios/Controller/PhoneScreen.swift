import AVFoundation
import CoreImage
import ReplayKit
import UIKit

/// 每次授权只有一张可用画面，旧回调不能将内容交给新观察者。
struct PhoneScreenFrames {
    private(set) var grant: UUID?
    private(set) var latest: Data?

    mutating func start() -> UUID {
        let token = UUID()
        grant = token
        latest = nil
        return token
    }

    mutating func accept(_ bytes: Data, token: UUID) -> Bool {
        guard grant == token else { return false }
        latest = bytes
        return true
    }

    mutating func stop() {
        grant = nil
        latest = nil
    }
}

/// 只处理当前应用的系统视频样本。没有广播扩展时不声明可共享其他应用。
@MainActor
final class PhoneScreen: NSObject, RPScreenRecorderDelegate {
    private let recorder = RPScreenRecorder.shared()
    private var frames = PhoneScreenFrames()
    private var starting = false
    private var stopping = false
    private var finished: ((String?) -> Void)?
    var latest: Data? { frames.latest }
    var onAvailability: (() -> Void)?
    var mayCapture: (() -> Bool)?
    private(set) var observer = UUID()
    var onFrame: ((Data) -> Void)? {
        willSet { stop() }
        didSet {
            observer = UUID()
            onAvailability?()
        }
    }
    var available: Bool { recorder.isAvailable && !recorder.isRecording && !starting && !stopping }
    var active: Bool { frames.grant != nil }

    func start(ended: @escaping (String?) -> Void) {
        guard !active, available, UIApplication.shared.applicationState == .active,
              UIApplication.shared.isProtectedDataAvailable else {
            return ended("当前应用无法共享画面")
        }
        let token = frames.start()
        finished = ended
        starting = true
        recorder.delegate = self
        recorder.isMicrophoneEnabled = false
        recorder.isCameraEnabled = false
        let context = CIContext()
        let busy = DispatchSemaphore(value: 1)
        recorder.startCapture(handler: { [weak self] sample, kind, error in
            if error != nil {
                Task { @MainActor in
                    if self?.frames.grant == token { self?.stop("画面采集已中断") }
                }
                return
            }
            guard kind == .video, CMSampleBufferDataIsReady(sample),
                  let buffer = CMSampleBufferGetImageBuffer(sample), busy.wait(timeout: .now()) == .success else { return }
            let orientation = CMGetAttachment(sample, key: RPVideoSampleOrientationKey as CFString,
                                              attachmentModeOut: nil) as? NSNumber
            let image = CIImage(cvPixelBuffer: buffer).oriented(forExifOrientation: orientation?.int32Value ?? 1)
            let jpeg = context.jpegRepresentation(of: image, colorSpace: CGColorSpaceCreateDeviceRGB())
            Task { @MainActor in
                defer { busy.signal() }
                guard let self, self.frames.grant == token, !self.starting else { return }
                guard UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable,
                      self.mayCapture?() == true else { return self.stop() }
                guard let jpeg else { return self.stop("共享画面读取失败") }
                if self.frames.accept(jpeg, token: token) { self.onFrame?(jpeg) }
            }
        }, completionHandler: { [self] error in
            let failed = error != nil
            Task { @MainActor in
                self.starting = false
                guard self.frames.grant == token else {
                    if !failed { self.releaseRecorder() } else { self.onAvailability?() }
                    return
                }
                if failed { self.stop("未获准共享画面") }
            }
        })
    }

    func stop(_ reason: String? = nil) {
        guard active else { return }
        frames.stop()
        let notify = finished
        finished = nil
        if !starting && recorder.isRecording { releaseRecorder() }
        notify?(reason)
    }

    private func releaseRecorder() {
        stopping = true
        recorder.stopCapture { [weak self] _ in
            Task { @MainActor in
                self?.stopping = false
                self?.onAvailability?()
            }
        }
    }

    nonisolated func screenRecorder(_ screenRecorder: RPScreenRecorder,
                                    didStopRecordingWith previewViewController: RPPreviewViewController?, error: Error?) {
        Task { @MainActor [weak self] in
            guard let self, !self.recorder.isRecording else { return }
            self.stop()
        }
    }
}

/// 预览只持有本次系统样本。使用缩放和拖动裁剪，再由用户确认交付当前可见区域。
@MainActor
final class PhoneImageReview: UIViewController, UIScrollViewDelegate {
    private let viewport = UIScrollView()
    private let image: UIImageView
    private let target: String
    private var confirm: ((Data) -> Void)?
    private var fitted = CGSize.zero
    private var maskStart = CGPoint.zero
    private let mask = UIView()
    private var masks: [UIView] = []
    private var maskGesture: UIPanGestureRecognizer?

    init(image: UIImage, target: String, confirm: @escaping (Data) -> Void) {
        self.image = UIImageView(image: image)
        self.target = target
        self.confirm = confirm
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { return nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        viewport.delegate = self
        viewport.addSubview(image)
        image.isUserInteractionEnabled = true
        mask.backgroundColor = .black
        image.addSubview(mask)
        let pan = UIPanGestureRecognizer(target: self, action: #selector(drawMask(_:)))
        pan.isEnabled = false
        image.addGestureRecognizer(pan)
        maskGesture = pan
        let redact = UIButton(type: .system)
        redact.setTitle("遮蔽区域", for: .normal)
        redact.addTarget(self, action: #selector(toggleMask(_:)), for: .touchUpInside)
        let label = UILabel()
        label.numberOfLines = 2
        label.text = target
        let crop = UIButton(type: .system)
        crop.setTitle("保存可见区域", for: .normal)
        crop.addTarget(self, action: #selector(commit), for: .touchUpInside)
        let cancel = UIButton(type: .system)
        cancel.setTitle("取消", for: .normal)
        cancel.addTarget(self, action: #selector(discard), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [label, viewport, redact, crop, cancel])
        stack.axis = .vertical
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -12),
            stack.topAnchor.constraint(equalTo: safe.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -12)
        ])
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let size = viewport.bounds.size
        guard size.width > 0, size.height > 0, let source = image.image, fitted != size else { return }
        fitted = size
        let factor = min(size.width / source.size.width, size.height / source.size.height)
        viewport.minimumZoomScale = factor
        viewport.maximumZoomScale = max(1, factor * 8)
        viewport.zoomScale = factor
        viewport.contentSize = image.frame.size
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { image }

    @objc private func toggleMask(_ sender: UIButton) {
        guard let maskGesture else { return }
        maskGesture.isEnabled.toggle()
        viewport.panGestureRecognizer.isEnabled = !maskGesture.isEnabled
        sender.setTitle(maskGesture.isEnabled ? "完成遮蔽" : "遮蔽区域", for: .normal)
    }

    @objc private func drawMask(_ gesture: UIPanGestureRecognizer) {
        let end = gesture.location(in: image)
        if gesture.state == .cancelled || gesture.state == .failed {
            mask.frame = .zero
            return
        }
        if gesture.state == .began { maskStart = end }
        let rect = CGRect(x: min(maskStart.x, end.x), y: min(maskStart.y, end.y),
                          width: abs(end.x - maskStart.x), height: abs(end.y - maskStart.y)).integral.intersection(image.bounds)
        mask.frame = rect.isNull ? .zero : rect
        if gesture.state == .ended && !mask.frame.isEmpty {
            let area = UIView(frame: mask.frame)
            area.backgroundColor = .black
            image.addSubview(area)
            masks.append(area)
            mask.frame = .zero
        }
    }

    /// 可见区域向内取整，遮蔽向外取整，不携带原图元数据。
    static func render(_ source: UIImage, visible: CGRect, masks: [CGRect]) -> Data? {
        let bounds = CGRect(origin: .zero, size: source.size)
        let clip = visible.intersection(bounds)
        guard !clip.isEmpty else { return nil }
        let scale = source.scale
        let x = ceil(clip.minX * scale), y = ceil(clip.minY * scale)
        let width = floor(clip.maxX * scale) - x, height = floor(clip.maxY * scale) - y
        guard width > 0, height > 0 else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: width / scale, height: height / scale), format: format)
        return renderer.pngData { context in
            context.cgContext.translateBy(x: -x / scale, y: -y / scale)
            source.draw(in: bounds)
            context.cgContext.setFillColor(UIColor.black.cgColor)
            for rect in masks where !rect.isEmpty { context.cgContext.fill(rect.integral) }
        }
    }

    @objc private func commit() {
        let visible = image.convert(viewport.bounds, from: viewport)
        guard confirm != nil, mask.frame.isEmpty, !viewport.isZooming, !viewport.isDragging, !viewport.isDecelerating,
              let source = image.image, let data = Self.render(source, visible: visible, masks: masks.map(\.frame)) else { return }
        let action = confirm
        discard()
        action?(data)
    }

    @objc func discard() {
        confirm = nil
        image.image = nil
        dismiss(animated: false)
    }
}
