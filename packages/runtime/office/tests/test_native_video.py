"""覆盖 native_video.py、video.open_local 与 worker 的 video_read：协议、媒体内容、边界与隔离。"""

import base64
import io
import json
import struct
import unittest
import wave
from fractions import Fraction
from unittest.mock import patch

import av
from PIL import Image

from helpers import TempDir
from test_video import make_clip
import native_video
import video
import worker


META = {"type": "video_metadata_call", "execution": "client"}
READ = {"type": "video_read_call", "execution": "client", "status": "completed",
        "start_seconds": 1, "end_seconds": 3, "modalities": ["frames"], "frames": {"fps": 2}}


def make_av(path):
    """视频左红右蓝，音轨为每秒变号的方波，起点包含 AAC 预卷包。"""
    with av.open(str(path), "w") as mux:
        frames = mux.add_stream("mpeg4", rate=8)
        frames.width, frames.height = 128, 64
        frames.pix_fmt = "yuv420p"
        sound = mux.add_stream("aac", rate=48000)
        sound.layout = "mono"
        img = Image.new("RGB", (128, 64), "red")
        img.paste("blue", (64, 0, 128, 64))
        for i in range(32):
            frame = av.VideoFrame.from_image(img)
            for packet in frames.encode(frame):
                mux.mux(packet)
            audio = av.AudioFrame(format="s16", layout="mono", samples=6000)
            audio.sample_rate = 48000
            audio.pts = 6000 * i
            audio.time_base = Fraction(1, 48000)
            audio.planes[0].update(struct.pack("<h", 8000 if (i // 8) % 2 == 0 else -8000) * 6000)
            for packet in sound.encode(audio):
                mux.mux(packet)
        for stream in [frames, sound]:
            for packet in stream.encode():
                mux.mux(packet)


def invoke(path, call, budget=64 * 1024 * 1024):
    request = {"action": "video_read", "call_dir": str(path.parent), "path": str(path), "call": call,
               "max_inline_bytes": budget}
    source = path.parent / "request.json"
    source.write_text(json.dumps(request), "utf-8")
    worker.main(["worker.py", str(source)])
    result = json.loads((path.parent / "response.json").read_text("utf-8"))
    assert not result["errors"], result["errors"]
    assert result["ok"] == isinstance(result["output"], dict)
    return result["output"]


def data(url, mime):
    prefix, payload = url.split(",")
    assert prefix == f"data:{mime};base64"
    return io.BytesIO(base64.b64decode(payload, validate=True))


class NativeVideoTest(unittest.TestCase):
    def test_metadata_and_both_modalities(self):
        with TempDir() as d:
            path = d / "素材.mp4"
            make_av(path)
            self.assertEqual(invoke(path, META), {"duration_seconds": 4, "width": 128, "height": 64,
                                                  "has_audio": True, "source_fps": 8})
            options = {"fps": 2, "crop": {"x": 64, "y": 0, "width": 64, "height": 64},
                       "size": {"width": 32, "height": 18}}
            output = invoke(path, dict(READ, modalities=["frames", "audio"], frames=options, compression=0.05))
            self.assertEqual(set(output), {"frames", "audio"})
            self.assertEqual([f["timestamp_seconds"] for f in output["frames"]], [1, 1.5, 2, 2.5])
            for frame in output["frames"]:
                with Image.open(data(frame["image_url"], "image/jpeg")) as img:
                    self.assertEqual((img.format, img.size), ("JPEG", (32, 18)))
                    self.assertGreater(img.getpixel((1, 1))[2], 230)
            self.assertEqual(output["audio"]["start_seconds"], 1)
            with wave.open(data(output["audio"]["audio_url"], "audio/wav")) as wav:
                self.assertEqual(wav.getparams()[:4], (1, 2, 24000, 48000))
                pcm = wav.readframes(48000)
                self.assertLess(struct.unpack_from("<h", pcm, 24000)[0], 0)
                self.assertGreater(struct.unpack_from("<h", pcm, 72000)[0], 0)

    def test_audio_only_request_at_aac_origin(self):
        with TempDir() as d:
            path = d / "sound.mp4"
            make_av(path)
            call = dict(READ, modalities=["audio"], start_seconds=0, end_seconds=0.0125, frames=None)
            output = invoke(path, call)
            self.assertEqual(set(output), {"audio"})
            with wave.open(data(output["audio"]["audio_url"], "audio/wav")) as wav:
                self.assertEqual(wav.getnframes(), 300)
                self.assertNotEqual(wav.readframes(300), bytes(600))
            self.assertIsInstance(invoke(path, dict(call, end_seconds=0.01249)), str)

    def test_wav_without_video_preserves_exact_sample_range(self):
        with TempDir() as d:
            path = d / "audio.wav"
            with wave.open(str(path), "wb") as wav:
                wav.setparams((1, 2, 24000, 0, "NONE", ""))
                pcm = struct.pack("<24000h", *range(24000))
                wav.writeframes(pcm)
            call = dict(READ, start_seconds=0.501, end_seconds=9, modalities=["audio"], frames=None)
            audio = invoke(path, call)["audio"]
            self.assertEqual(audio["start_seconds"], 0.501)
            with wave.open(data(audio["audio_url"], "audio/wav")) as wav:
                self.assertEqual(wav.readframes(24000), pcm[12024 * 2:])
            self.assertIsInstance(invoke(path, META), str)
            self.assertIsInstance(invoke(path, dict(READ, start_seconds=0)), str)

    def test_silent_clip_and_real_timestamps(self):
        with TempDir() as d:
            path = d / "silent.mp4"
            make_clip(path, fps=8)
            self.assertFalse(invoke(path, META)["has_audio"])
            self.assertIsInstance(invoke(path, dict(READ, modalities=["audio"])), str)
            call = dict(READ, start_seconds=1.01, end_seconds=2, modalities=["frames", "audio"],
                        frames={"fps": 3, "size": None, "crop": None})
            output = invoke(path, call)
            self.assertEqual(set(output), {"frames"})
            self.assertEqual([f["timestamp_seconds"] for f in output["frames"]], [1.125, 1.375, 1.75])
            fast = invoke(path, dict(call, frames={"fps": 24}))
            self.assertEqual([f["timestamp_seconds"] for f in fast["frames"]], [i / 8 for i in range(9, 16)])
            self.assertIsInstance(invoke(path, dict(call, start_seconds=1.94)), str)
            self.assertIsInstance(invoke(path, dict(call, start_seconds=5.94, end_seconds=6)), str)
            tail = invoke(path, dict(call, start_seconds=5.5, end_seconds=80))
            self.assertEqual([f["timestamp_seconds"] for f in tail["frames"]], [5.5, 5.875])

    def test_unindexed_clip(self):
        with TempDir() as d:
            path = d / "live.mkv"
            make_clip(path, options={"live": "1"})
            self.assertAlmostEqual(invoke(path, META)["duration_seconds"], 6, delta=0.1)
            self.assertEqual([f["timestamp_seconds"] for f in invoke(path, READ)["frames"]], [1, 1.5, 2, 2.5])

    def test_sparse_sampling_past_five_minutes(self):
        with TempDir() as d:
            path = d / "long.mp4"
            make_clip(path, fps=1, seconds_each=120, size=(32, 24))
            call = dict(READ, start_seconds=0, end_seconds=360, frames={"fps": 1 / 60})
            frames = invoke(path, call)["frames"]
            self.assertEqual([f["timestamp_seconds"] for f in frames], list(range(0, 360, 60)))
            call["frames"] = {"fps": 1}
            self.assertEqual(len(invoke(path, call)["frames"]), 360)

    def test_inline_limit_counts_encoded_bytes_and_both_prefixes(self):
        with TempDir() as d:
            path = d / "both.mp4"
            make_av(path)
            call = dict(READ, modalities=["frames", "audio"])
            full = invoke(path, call)
            wav_length = len(full["audio"]["audio_url"])
            budget = wav_length + sum(len(f["image_url"]) for f in full["frames"])
            self.assertEqual(invoke(path, call, budget), full)
            self.assertEqual(invoke(path, call, budget - 1), native_video.NO_SPACE)
            with patch.object(native_video, "bytearray", side_effect=AssertionError, create=True):
                self.assertEqual(invoke(path, call, wav_length - 1), native_video.NO_SPACE)
                with patch.object(native_video, "MAX_ITEM_BYTES", wav_length - 1):
                    self.assertIn("50 MiB", invoke(path, call))

    def test_invalid_or_excessive_reads(self):
        with TempDir() as d:
            path = d / "private.mp4"
            make_clip(path)
            for bad in [{"start_seconds": -1}, {"start_seconds": 3}, {"start_seconds": 6},
                        {"start_seconds": False}, {"start_seconds": 1e200}, {"end_seconds": float("inf")},
                        {"modalities": []}, {"modalities": ["audio", "audio"]}, {"modalities": ["text"]},
                        {"frames": None}, {"frames": {"fps": 0}}, {"frames": {"fps": 1e200}},
                        {"frames": {"fps": 241}}, {"compression": -1}, {"compression": 2},
                        {"frames": {"fps": 1, "size": {"width": 2**32 - 1, "height": 2**32 - 1}}},
                        {"frames": {"fps": 1, "crop": {"width": 170, "height": 40, "x": 1, "y": 1}}},
                        {"frames": {"fps": 1, "size": {"width": 3.5, "height": 1}}}]:
                with self.subTest(bad=bad):
                    diagnostic = invoke(path, {**READ, **bad})
                    self.assertIsInstance(diagnostic, str)
                    self.assertNotIn(path.name, diagnostic)
            self.assertEqual(invoke(path, READ, 1), native_video.NO_SPACE)
            with patch.object(native_video, "MAX_OUTPUT_PIXELS", 160 * 120 * 4 - 1):
                self.assertIn("总像素", invoke(path, READ))
            with patch.object(native_video, "MAX_ITEM_BYTES", 1):
                self.assertIn("单张画面", invoke(path, READ))
            fast = invoke(path, dict(READ, frames={"fps": 200}))
            self.assertEqual(len(fast["frames"]), 20)

    def test_reject_external_references_and_do_not_expose_paths(self):
        with TempDir() as d:
            path = d / "secret.mp4"
            make_clip(d / "other.mp4")
            for content in [None, "bad media", "ffconcat version 1.0\nfile other.mp4\n",
                            "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nhttp://127.0.0.1:1/other.mp4\n#EXT-X-ENDLIST\n"]:
                with self.subTest(content=content):
                    if content is not None:
                        path.write_text(content, "utf-8")
                    result = invoke(path, dict(META, path=str(d / "other.mp4")))
                    self.assertIsInstance(result, str)
                    for private in [str(d), path.name, "other.mp4", "127.0.0.1"]:
                        self.assertNotIn(private, result)
            with self.assertRaises(PermissionError):
                video._deny_external(str(d / "other.mp4"), 0, {})
            with patch.dict("sys.modules", av=None):
                self.assertIn("不可用", invoke(path, META))
