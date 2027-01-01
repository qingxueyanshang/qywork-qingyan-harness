"""视频抽帧：在指定区间内按画面变化选出数量有上限的一组帧，保存为 JPEG，带真实时间戳；
或按时间点截取一帧，按原尺寸保存为 PNG（画布取帧）。

解码使用 PyAV（自带 LGPL 的 FFmpeg）。它是可选依赖：缺少时只有抽帧不可用，Office 其余动作不受影响。
不处理声音，并在回执中写明：模型不能依据画面回答与声音相关的问题。
"""

from contextlib import contextmanager
from pathlib import Path

# 候选时间点个数：帧上限的 4 倍，至少 8 个，至多 48 个。每个候选都需从前一个关键帧开始解码，数量更多时耗时过长。
CANDIDATES_PER_FRAME = 4
MIN_CANDIDATES = 8
MAX_CANDIDATES = 48
MAX_FRAMES = 24
THUMB = 16
# 16×16 灰度缩略图的平均逐像素差超过该值即视为画面变化；同一画面内编码噪声造成的差在 3 以下。
CHANGE = 6
JPEG_QUALITY = 80
# 末尾保留的余量（秒）：恰好位于时长终点的时间点通常已没有帧。
END_MARGIN = 0.05


class Unreadable(Exception):
    """无法打开或没有视频轨的文件。消息面向用户，包含文件名。"""


def clock(seconds):
    """秒数格式化为 mm:ss.s；超过一小时时为 h:mm:ss.s。"""
    whole = int(seconds)
    tenth = int(round((seconds - whole) * 10))
    if tenth == 10:
        whole, tenth = whole + 1, 0
    h, rest = divmod(whole, 3600)
    m, s = divmod(rest, 60)
    return f"{h}:{m:02d}:{s:02d}.{tenth}" if h else f"{m:02d}:{s:02d}.{tenth}"


def duration_seconds(container, stream):
    if container.duration:
        return container.duration / 1_000_000
    if stream.duration and stream.time_base:
        return float(stream.duration * stream.time_base)
    return _scanned_duration(container, stream)


def _scanned_duration(container, stream):
    """容器不写时长时（浏览器录制的 WebM）逐个读取数据包，取最后的结束时间戳；只读包头，不解码画面。

    读取完毕后回到开头。读取过程中解封装器记录了关键帧位置，之后按时间定位才可用：这类文件没有索引（Cues）。
    """
    end = None
    for packet in container.demux(stream):
        if packet.pts is None:
            continue
        last = packet.pts + (packet.duration or 0)
        end = last if end is None else max(end, last)
    container.seek(0)
    if end is None or not stream.time_base:
        return None
    return float(end * stream.time_base)


def _frame_at(container, stream, t):
    """时间点 t（秒）处或其后的第一帧，返回 (实际时间, 帧)。无法读取时返回 None。"""
    container.seek(int(t / stream.time_base), stream=stream, backward=True, any_frame=False)
    last = None
    for frame in container.decode(stream):
        if frame.time is None:
            continue
        last = frame
        if frame.time >= t - 1e-3:
            return frame.time, frame
    return (last.time, last) if last is not None else None


def _fit(img, max_edge):
    """按长边缩小到 max_edge 以内。候选帧解码后立即缩小：保留 48 张 4K 原图需要数百 MB 内存。"""
    scale = max_edge / max(img.size)
    if scale >= 1:
        return img
    return img.resize((max(1, int(img.width * scale)), max(1, int(img.height * scale))))


def _display_image(frame, max_edge):
    """先按长边缩小，再应用一次视频显示矩阵；静态图片不保留视频轨的旋转信息。"""
    img = frame.to_image().convert("RGB")
    if max_edge:
        img = _fit(img, max_edge)
    return img.rotate(frame.rotation, expand=True) if frame.rotation else img


def _difference(a, b):
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


def pick(times, thumbs, limit):
    """从候选中选出至多 limit 个下标，按时间排序。

    只取一帧时选择首帧，否则首尾必选；其次选择画面明显变化的候选（与前一个候选的差超过 `CHANGE`），差值大的优先；剩余名额按时间
    均匀补足：每次选择距已选时间点最远的候选，距离相同时取靠前者。不要改为全部按画面差排序：静止画面中
    候选之间的差都接近 0，排序退化为按下标排列，帧全部集中在区间开头。
    """
    n = len(times)
    if n <= limit or limit == 1:
        return list(range(min(n, limit)))
    chosen = {0, n - 1}
    diffs = {i: _difference(thumbs[i], thumbs[i - 1]) for i in range(1, n - 1)}
    for i in sorted((i for i in diffs if diffs[i] > CHANGE), key=lambda i: diffs[i], reverse=True):
        if len(chosen) >= limit:
            break
        chosen.add(i)
    while len(chosen) < limit:
        rest = [i for i in range(n) if i not in chosen]
        far = max(rest, key=lambda i: (min(abs(times[i] - times[c]) for c in chosen), -i))
        chosen.add(far)
    return sorted(chosen)


def _deny_external(url, flags, options):
    raise PermissionError("不允许打开外部媒体资源")


@contextmanager
def open_local(path):
    """只向解码器提供已打开的文件。探测时排除播放列表、脚本和设备，禁用协议及容器内的外部引用。"""
    import av

    options = {
        "format_whitelist": "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,wav,mp3,aac,flac,ogg",
        "protocol_whitelist": "none",
        "enable_drefs": "0",
        "use_absolute_path": "0",
        "max_streams": "64",
    }
    try:
        with path.open("rb") as source, av.open(source, "r", container_options=options,
                                                io_open=_deny_external) as container:
            yield container
    except (av.FFmpegError, OSError) as e:
        raise Unreadable(f"{path.name} 无法打开") from e


@contextmanager
def _open(path):
    """打开视频及其第一条视频轨。"""
    with open_local(path) as container:
        stream = next(iter(container.streams.video), None)
        if stream is None:
            raise Unreadable(f"{path.name} 中没有视频轨")
        stream.thread_type = "AUTO"
        yield container, stream


def sample(path, out_dir, start=None, end=None, max_frames=12, max_edge=1024):
    """在 [start, end) 内抽帧并写出 JPEG。返回时长、画面尺寸、音轨、本次区间与每一帧的 (时间, 路径, 宽, 高)。"""
    path = Path(path)
    max_frames = max(1, min(int(max_frames), MAX_FRAMES))
    with _open(path) as (container, stream):
        duration = duration_seconds(container, stream)
        has_audio = bool(container.streams.audio)
        lo = max(0.0, float(start or 0.0))
        hi = float(end) if end is not None else duration
        if duration is not None:
            hi = min(hi, duration) if hi is not None else duration
        if hi is None or hi <= lo:
            raise Unreadable(f"{path.name} 的区间 {lo}–{hi} 不成立（时长 {duration}）")
        count = max(MIN_CANDIDATES, min(MAX_CANDIDATES, max_frames * CANDIDATES_PER_FRAME))
        span = max(hi - lo - END_MARGIN, 0.0)
        wanted = [lo + span * i / (count - 1) for i in range(count)]
        seen, times, frames = set(), [], []
        for t in wanted:
            got = _frame_at(container, stream, t)
            if got is None:
                continue
            actual, frame = got
            # 定位可能返回下一段的首帧，也可能在流结束时返回起点之前的末帧。
            if not lo <= actual < hi:
                continue
            key = round(actual, 3)
            if key in seen:
                continue
            seen.add(key)
            times.append(actual)
            if not frames:
                width, height = frame.width, frame.height
                if frame.rotation % 180:
                    width, height = height, width
            frames.append(_display_image(frame, max_edge))
        if not frames:
            raise Unreadable(f"{path.name} 在区间 [{lo}, {hi}) 秒内没有可读取的画面")
        thumbs = [img.convert("L").resize((THUMB, THUMB)).tobytes() for img in frames]
        keep = pick(times, thumbs, max_frames)
        out_dir = Path(out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        out = []
        for order, i in enumerate(keep):
            img = frames[i]
            target = out_dir / f"frame-{order:02d}.jpg"
            img.save(target, "JPEG", quality=JPEG_QUALITY)
            out.append({"time": times[i], "path": str(target), "width": img.width, "height": img.height})
        return {
            "duration": duration,
            "width": width,
            "height": height,
            "fps": float(stream.average_rate) if stream.average_rate else None,
            "has_audio": has_audio,
            "start": lo,
            "end": hi,
            "candidates": len(times),
            "frames": out,
        }


def grab(path, target, t, max_edge=None):
    """时间点 t（秒）处的一帧。t 限定在 [0, 时长 - END_MARGIN]，越界时取首帧或尾帧。

    生成素材和远程预览均按显示方向输出。素材为原尺寸 PNG，预览为指定长边上限的 JPEG。
    """
    path = Path(path)
    with _open(path) as (container, stream):
        if max_edge:
            # 预览只解码到目标帧，不提前并行解码后续画面。
            stream.thread_count = 1
        duration = duration_seconds(container, stream)
        at = max(0.0, float(t))
        if duration is not None:
            at = min(at, max(duration - END_MARGIN, 0.0))
        got = _frame_at(container, stream, at)
        if got is None:
            raise Unreadable(f"{path.name} 在 {clock(at)} 无法解码出画面")
        actual, frame = got
        img = _display_image(frame, max_edge)
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    if max_edge:
        img.save(target, "JPEG", quality=JPEG_QUALITY)
    else:
        img.save(target, "PNG")
    return {"time": actual, "duration": duration, "width": img.width, "height": img.height}


def describe(name, result):
    """提供给模型的说明：概况、实际查看的时间点、最大的未查看区间、继续读取的方式、声音未处理。"""
    frames = result["frames"]
    times = [f["time"] for f in frames]
    size = f"{result['width']}×{result['height']}" if result["width"] else "尺寸未知"
    fps = f"，{result['fps']:.0f} fps" if result["fps"] else ""
    total = f"时长 {result['duration']:.1f} 秒" if result["duration"] else "时长未知"
    lines = [f"视频 {name}：{total}，{size}{fps}，{'有音轨' if result['has_audio'] else '没有音轨'}。"]
    lines.append(
        f"本次区间 {clock(result['start'])}–{clock(result['end'])}，从 {result['candidates']} 个候选时间点中"
        f"按画面变化选取 {len(frames)} 帧："+ "、".join(clock(t) for t in times) + "。"
    )
    edges = [result["start"], *times, result["end"]]
    gap, at = 0.0, (result["start"], result["end"])
    for a, b in zip(edges, edges[1:]):
        if b - a > gap:
            gap, at = b - a, (a, b)
    lines.append(
        f"仅查看了这些时间点的画面；最长的未查看区间为 {gap:.1f} 秒（{clock(at[0])}–{clock(at[1])}），"
        "其间的画面未查看。需要某一段的细节时，用 read_file 的 range.start 与 range.end（秒）指定该区间后重新读取。"
    )
    if result["has_audio"]:
        lines.append("声音未处理：不能依据这些画面回答与声音或对白相关的问题。")
    return "\n".join(lines)
