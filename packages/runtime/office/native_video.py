"""客户端视频读取：按源时间戳返回元数据、JPEG 帧与单声道 WAV，不接收调用中的路径。"""

import base64
import io
import math
import wave
from fractions import Fraction

import video

# 约束单次读取的解码工作量和内联数据大小，超限时不截断结果或改写请求尺寸。
MAX_SECONDS = 300
MAX_FRAMES = 256
MAX_EDGE = 8192
MAX_PIXELS = 8192 * 4320
MAX_BYTES = 16 * 1024 * 1024
AUDIO_RATE = 24000
MIN_SAMPLES = AUDIO_RATE // 80  # 协议要求至少 12.5 毫秒。


class InvalidRead(Exception):
    """仅允许固定诊断，不包含来源路径或解码器的错误信息。"""


def _number(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise InvalidRead("读取参数必须为有限数值。")
    return value


def _rectangle(value, keys):
    if not isinstance(value, dict) or any(type(value.get(k)) is not int for k in keys):
        raise InvalidRead("画面尺寸和裁剪坐标必须为整数。")
    return tuple(value[k] for k in keys)


def _geometry(frame, options):
    width, height = frame.width, frame.height
    if frame.rotation % 180:
        width, height = height, width
    box = None
    if options.get("crop") is not None:
        x, y, w, h = _rectangle(options["crop"], ("x", "y", "width", "height"))
        if min(x, y) < 0 or min(w, h) <= 0 or x + w > width or y + h > height:
            raise InvalidRead("裁剪区域超出画面或为空。")
        box = (x, y, x + w, y + h)
        width, height = w, h
    if options.get("size") is not None:
        width, height = _rectangle(options["size"], ("width", "height"))
    if not (0 < width <= MAX_EDGE and 0 < height <= MAX_EDGE and width * height <= MAX_PIXELS):
        raise InvalidRead("输出画面尺寸无效或过大。")
    return box, (width, height)


def _inline(mime, buffer):
    data = base64.b64encode(buffer.getbuffer()).decode("ascii")
    return f"data:{mime};base64,{data}"


def _frames(container, stream, origin, start, end, options, compression, budget):
    if not isinstance(options, dict):
        raise InvalidRead("读取画面需要指定帧率。")
    fps = _number(options.get("fps"))
    if not 0 < fps <= 240 or (end - start) * fps > MAX_FRAMES:
        raise InvalidRead("帧率无效或单次请求的帧数过多，请降低帧率或缩短区间。")
    quality = video.JPEG_QUALITY if compression is None else max(1, round(100 * (1 - compression)))
    container.seek(int((origin + start) / stream.time_base), stream=stream, backward=True)
    frames = []
    pixels = 0
    # 采样点相对请求起点固定，不将解码时间误差累积至下一帧。
    rate = Fraction(str(fps))
    first = Fraction(str(start))
    target = first
    for frame in container.decode(stream):
        if frame.pts is None:
            continue
        timestamp = frame.pts * frame.time_base - origin
        actual = float(timestamp)
        if actual >= end:
            break
        if actual < start or actual < float(target):
            continue
        if frames and actual <= frames[-1]["timestamp_seconds"]:
            continue
        if len(frames) >= MAX_FRAMES:
            raise InvalidRead("单次请求的帧数过多。")
        box, size = _geometry(frame, options)
        pixels += size[0] * size[1]
        if pixels > 256 * 1024 * 1024:
            raise InvalidRead("画面总像素过多，请缩小尺寸或缩短区间。")
        image = frame.to_image()
        if frame.rotation:
            image = image.rotate(frame.rotation, expand=True)
        if box:
            image = image.crop(box)
        if image.size != size:
            image = image.resize(size)
        jpeg = io.BytesIO()
        image.save(jpeg, "JPEG", quality=quality)
        budget -= jpeg.tell()
        if budget < 0:
            raise InvalidRead("返回的媒体过大，请缩短区间、降低帧率或缩小画面。")
        frames.append({"timestamp_seconds": actual, "image_url": _inline("image/jpeg", jpeg)})
        target = first + (math.floor((timestamp - first) * rate) + 1) / rate
        if target >= end:
            break
    if not frames:
        raise InvalidRead("指定区间内没有可读取的画面。")
    return frames


def _audio(container, stream, origin, start, end):
    import av

    # 从请求前开始重采样，按输出采样点截取。保留音轨相对源时间线的延迟与空隙。
    # 起点附近从首包解码。定位到 0 会跳过 AAC 的预卷包，丢失开头的音频。
    if start > 0.25:
        container.seek(int((origin + start - 0.25) / stream.time_base), stream=stream, backward=True)
    resampler = av.AudioResampler(format="s16", layout="mono", rate=AUDIO_RATE)
    first = round((origin + start) * AUDIO_RATE)
    count = round((end - start) * AUDIO_RATE)
    if Fraction(str(end)) - Fraction(str(start)) < Fraction(1, 80):
        raise InvalidRead("音频区间不得短于 12.5 毫秒。")
    pcm = bytearray(count * 2)
    written = 0

    def copy(samples):
        nonlocal written
        for sample in samples:
            if sample.pts is None:
                continue
            offset = round(sample.pts * sample.time_base * AUDIO_RATE) - first
            lo, hi = max(offset, 0), min(offset + sample.samples, count)
            if hi > lo:
                pcm[lo * 2:hi * 2] = memoryview(sample.planes[0])[(lo - offset) * 2:(hi - offset) * 2]
                written = max(written, hi)

    for frame in container.decode(stream):
        copy(resampler.resample(frame))
        if written == count or (frame.time is not None and frame.time >= origin + end):
            break
    copy(resampler.resample(None))
    if written < MIN_SAMPLES:
        raise InvalidRead("指定区间内没有足够的音频样本。")
    wav = io.BytesIO()
    with wave.open(wav, "wb") as output:
        output.setparams((1, 2, AUDIO_RATE, 0, "NONE", ""))
        output.writeframes(memoryview(pcm)[:written * 2])
    return wav


def read(path, call):
    import av

    if not path.is_file():
        raise InvalidRead("本地媒体文件不可用。")
    with video.open_local(path) as container:
        visual = next((s for s in container.streams.video
                       if not s.disposition & av.stream.Disposition.attached_pic), None)
        audio = next(iter(container.streams.audio), None)
        if visual is None and audio is None:
            raise InvalidRead("没有可读取的媒体轨道。")
        if visual is not None:
            visual.codec_context.options = {"max_pixels": str(MAX_PIXELS), "threads": "2"}
        duration = video.duration_seconds(container, visual or audio)
        if not duration or duration <= 0:
            raise InvalidRead("无法确定媒体时长。")
        if call.get("type") == "video_metadata_call":
            if visual is None:
                raise InvalidRead("源文件没有视频轨，无法提供视频元数据。")
            rate = visual.average_rate or visual.guessed_rate
            frame = next(container.decode(visual), None)
            if frame is None or not rate or rate <= 0:
                raise InvalidRead("无法确定视频尺寸或源帧率。")
            _, (width, height) = _geometry(frame, {})
            return {"width": width, "height": height, "duration_seconds": duration,
                    "source_fps": float(rate), "has_audio": audio is not None}
        if call.get("type") != "video_read_call":
            raise InvalidRead("视频调用类型无效。")
        start = _number(call.get("start_seconds"))
        end = min(duration, _number(call.get("end_seconds")))
        if start < 0 or end <= start:
            raise InvalidRead("读取区间为空或超出媒体时长。")
        if end - start > MAX_SECONDS:
            raise InvalidRead(f"单次读取区间不得超过 {MAX_SECONDS} 秒。")
        modes = call.get("modalities")
        if not isinstance(modes, list) or not 1 <= len(modes) <= 2 or any(
            mode not in ("frames", "audio") for mode in modes
        ) or len(set(modes)) != len(modes):
            raise InvalidRead("读取内容必须是画面、音频或两者。")
        compression = call.get("compression")
        if compression is not None and not 0 <= _number(compression) <= 1:
            raise InvalidRead("压缩参数不在有效范围内。")
        origin = Fraction(container.start_time or 0, av.time_base)
        result = {}
        budget = MAX_BYTES
        if "audio" in modes and audio is not None:
            wav = _audio(container, audio, origin, start, end)
            budget -= wav.getbuffer().nbytes
            result["audio"] = {"start_seconds": start, "audio_url": _inline("audio/wav", wav)}
        if "frames" in modes:
            if visual is None:
                raise InvalidRead("源文件没有视频轨。")
            result["frames"] = _frames(container, visual, origin, start, end, call.get("frames"), compression, budget)
        if not result:
            raise InvalidRead("源文件没有音轨。")
        return result
