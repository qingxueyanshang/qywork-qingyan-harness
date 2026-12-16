"""按帧号生成 H.264 视频。需要 psutil 和 FFmpeg；帧函数必须可在独立进程中按任意顺序调用。"""

import hashlib
import inspect
import json
import multiprocessing
import os
import shutil
import subprocess
import sys
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from functools import partial
from pathlib import Path
from time import perf_counter
from uuid import uuid4

import psutil


def _available():
    # Windows 的提交额度和物理内存可能分别耗尽。
    available = psutil.virtual_memory().available
    if sys.platform == 'win32':
        import ctypes
        from ctypes import wintypes

        class Status(ctypes.Structure):
            _fields_ = [('length', wintypes.DWORD), ('load', wintypes.DWORD),
                        ('physical', ctypes.c_ulonglong), ('available', ctypes.c_ulonglong),
                        ('limit', ctypes.c_ulonglong), ('remaining', ctypes.c_ulonglong),
                        ('virtual', ctypes.c_ulonglong), ('free_virtual', ctypes.c_ulonglong),
                        ('extended', ctypes.c_ulonglong)]

        status = Status()
        status.length = ctypes.sizeof(status)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            available = min(available, status.remaining)
    return available


def _cpus():
    count = getattr(os, 'process_cpu_count', os.cpu_count)() or 1
    current = psutil.Process()
    if hasattr(current, 'cpu_affinity'):
        count = min(count, len(current.cpu_affinity()))
    return max(1, count)


def _parallelism(cpus, available, peak, jobs, draw_seconds=0, encode_seconds=0):
    # 编码密集时为绘制和编码各留一个逻辑处理器。绘制较慢时，按实际编码占比增加绘制进程。
    cpu_limit = cpus // 2
    if draw_seconds > encode_seconds > 0:
        physical = psutil.cpu_count(logical=False) or cpus
        cpu_limit = min(physical, int(cpus * draw_seconds / (draw_seconds + encode_seconds)))
    workers = max(1, min(jobs, cpu_limit, available * 3 // (4 * max(peak, 1))))
    # Windows 的 ProcessPoolExecutor 最多等待 61 个工作进程。
    return min(workers, 61) if sys.platform == 'win32' else workers


def _memory(process):
    info = process.memory_info()
    return max(info.rss, getattr(info, 'peak_pagefile', 0))


def _encoder(ffmpeg, size, fps, threads, pixel_format='rgba'):
    width, height = size
    return [ffmpeg, '-nostdin', '-v', 'error', '-xerror', '-y', '-filter_threads', '1',
            '-f', 'rawvideo', '-pix_fmt', pixel_format, '-s', f'{width}x{height}', '-r', str(fps),
            '-threads', '1', '-i', '-', '-c:v', 'libx264', '-threads', str(threads),
            '-preset', 'medium', '-crf', '17', '-pix_fmt', 'yuv420p']


def _pixels(frame, size):
    width, height = size
    data = memoryview(frame)
    if data.ndim != 1 and data.shape != (height, width, 4):
        raise ValueError(f'RGBA 帧尺寸不符：{data.shape}')
    if data.itemsize != 1 or data.nbytes != width * height * 4:
        raise ValueError('每个像素需要 4 个字节的 RGBA 数据')
    # 连续缓冲区直接交给写端，仅对有跨行间隔的切片进行复制。
    return data.cast('B') if data.c_contiguous else data.tobytes()


def _encode(frame, size, command, start, stop, path):
    current = psutil.Process()
    peak = 0
    with subprocess.Popen([*command, str(path)], stdin=subprocess.PIPE) as pipe:
        try:
            encoder = psutil.Process(pipe.pid)
            for index in range(start, stop):
                pipe.stdin.write(_pixels(frame(index), size))
                if index == stop - 1 or (index - start) % 15 == 0:
                    peak = max(peak, _memory(current) + _memory(encoder))
            pipe.stdin.close()
            code = pipe.wait()
            if code:
                raise subprocess.CalledProcessError(code, command)
        except BaseException:
            pipe.kill()
            raise
    return peak


def _schedule(jobs, frame, size, command, cpus, limit):
    encode = partial(_part, frame, size, command)
    capacity = min(limit, len(jobs), max(1, cpus - 1))
    if capacity > 1:
        # 仅绘制一帧，重复送入空输出以填满 x264 的预读队列，不让整段绘制串行阻塞其他进程。
        started = perf_counter()
        first = frame(jobs[0][0])
        drawn = perf_counter()
        samples = min(60, max(stop - start for start, stop, _ in jobs))
        peak = _encode(lambda _: first, size, [*command, '-f', 'null'], 0, samples, '-')
        encode_seconds = (perf_counter() - drawn) / samples
        del first
        capacity = _parallelism(cpus, _available(), peak, capacity, drawn - started, encode_seconds)
        print(f'试算峰值 {peak / 2**20:.0f} MiB，并发上限 {capacity}', flush=True)
    if capacity == 1:
        for job in jobs:
            encode(*job)
        return
    # 长段优先，短段填补后续空闲；合并始终按原始帧序进行。
    remaining = iter(sorted(jobs, key=lambda job: job[1] - job[0], reverse=True))
    with ProcessPoolExecutor(capacity, mp_context=multiprocessing.get_context('spawn')) as pool:
        active = set()
        slots = capacity
        while True:
            while len(active) < slots:
                job = next(remaining, None)
                if job is None:
                    break
                active.add(pool.submit(encode, *job))
            if not active:
                break
            done, active = wait(active, return_when=FIRST_COMPLETED)
            for future in done:
                peak = max(peak, future.result())
            # 可用内存已扣除在途工作的占用；只为新增工作分配余量。
            slots = min(capacity, max(1, len(active) + _available() * 3 // (4 * peak)))


def _ffmpeg(path):
    if path:
        return shutil.which(str(path)) or str(path)
    found = shutil.which('ffmpeg')
    if found:
        return found
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def _digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as stream:
        for data in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(data)
    return h.hexdigest()


def _signature(frame, inputs, command, key):
    # 以内容而非修改时间判定，导入的绘制模块、字体等由调用者列入 inputs。
    files = {Path(p).resolve() for p in (*inputs, __file__, inspect.getfile(frame), command[0])}
    hashes = [(str(p), _digest(p)) for p in sorted(files)]
    params = [frame.__qualname__, command, key, hashes]
    return hashlib.sha256(json.dumps(params, sort_keys=True).encode()).hexdigest()


def _valid(path):
    try:
        return path.stat().st_size > 0 and path.with_suffix('.sha256').read_text('ascii') == _digest(path)
    except (FileNotFoundError, UnicodeError):
        return False


def _part(frame, size, command, start, stop, path):
    tmp = path.with_suffix(f'.{uuid4().hex}.tmp.mp4')
    receipt = tmp.with_suffix('.sha256')
    try:
        peak = _encode(frame, size, command, start, stop, tmp)
        if not tmp.stat().st_size:
            raise ValueError('编码器输出为空')
        receipt.write_text(_digest(tmp), encoding='ascii')
        tmp.replace(path)
        receipt.replace(path.with_suffix('.sha256'))
        print(f'分段完成：帧 {start}–{stop - 1}', flush=True)
        return peak
    finally:
        tmp.unlink(missing_ok=True)
        receipt.unlink(missing_ok=True)


def render(frame, output, *, size, fps, frames, inputs, first=0, cache='.tmp/qy-render',
           workers=None, ffmpeg=None, key=None, pixel_format='rgba'):
    """在脚本的 __main__ 中调用。模块顶层的 frame(i) 返回第 i 帧的 RGBA 字节或 uint8 数组。

    size 为 (宽, 高)，frames 为帧数，first 为首帧编号。inputs 列出所有绘制源码及素材文件；
    动态参数和随机种子写入 key。输出为无声 MP4，配音独立于画面缓存。workers 仅为并发上限。
    """
    if frames <= 0 or fps <= 0 or first < 0 or any(d <= 0 or d % 2 for d in size):
        raise ValueError('帧数与帧率必须为正，首帧编号不能为负，宽高必须是正偶数')
    if workers is not None and workers < 1:
        raise ValueError('并发上限须为正整数')
    if pixel_format not in ('rgba', 'bgra'):
        raise ValueError('仅支持 rgba、bgra 像素格式')
    output = Path(output).resolve()
    cpus = _cpus()
    # 与段数解耦，同一台机器在内存变化后续渲时保持编码参数不变。
    threads = min(2, cpus)
    command = _encoder(_ffmpeg(ffmpeg), size, fps, threads, pixel_format)
    inputs = tuple(inputs)
    identity = _signature(frame, inputs, command, key)
    folder = Path(cache).resolve() / identity
    folder.mkdir(parents=True, exist_ok=True)
    # 固定分段边界，并发变化或尾部延长时仍可复用已完成的整段。
    jobs = []
    start = first
    while start < first + frames:
        length = max(1, round(fps * (2 if not jobs else 4)))
        stop = min(first + frames, start + length)
        jobs.append((start, stop, folder / f'{start}-{stop}.mp4'))
        start = stop
    missing = [job for job in jobs if not _valid(job[2])]
    print(f'复用 {len(jobs) - len(missing)}/{len(jobs)} 段，编码线程 {threads}', flush=True)
    if missing:
        _schedule(missing, frame, size, command, cpus, workers or cpus)
        if identity != _signature(frame, inputs, command, key):
            raise RuntimeError('渲染期间输入文件已改变，请用最新输入重新执行')
    output.parent.mkdir(parents=True, exist_ok=True)
    tmp = output.with_name(f'.{output.stem}.{uuid4().hex}.tmp.mp4')
    listing = folder / f'{uuid4().hex}.txt'
    try:
        # 使用帧边界换算时长，避免 MP4 容器按毫秒取整后逐段累积误差。
        listing.write_text(''.join(f'file {p.name}\nduration {(b-a)/fps:.9f}\n' for a, b, p in jobs), encoding='ascii')
        subprocess.run([command[0], '-v', 'error', '-xerror', '-nostdin', '-y', '-f', 'concat',
                        '-i', str(listing), '-c:v', 'copy', str(tmp)], check=True)
        tmp.replace(output)
    finally:
        listing.unlink(missing_ok=True)
        tmp.unlink(missing_ok=True)
    return output
