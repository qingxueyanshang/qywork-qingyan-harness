"""覆盖 video.py 与 worker 的 frames、frame 动作：按画面变化选帧、首尾必选、真实时间戳、区间读取、不写时长的容器、
无法打开的文件报告文件名、说明中的未查看区间与声音未处理；按时间点截取原尺寸 PNG，越界的时间点取首帧或尾帧。
测试视频由 PyAV 在测试中生成：红、绿、蓝各 2 秒。
"""

import json
import struct
import unittest

from PIL import Image

from helpers import TempDir

import video
import worker

COLORS = ((255, 0, 0), (0, 255, 0), (0, 0, 255))


def make_clip(path, seconds_each=2, fps=10, size=(160, 120), options=None):
    import av

    with av.open(str(path), "w", options=options or {}) as c:
        stream = c.add_stream("mpeg4", rate=fps)
        stream.width, stream.height = size
        stream.pix_fmt = "yuv420p"
        for color in COLORS:
            for _ in range(seconds_each * fps):
                frame = av.VideoFrame.from_image(Image.new("RGB", size, color))
                for packet in stream.encode(frame):
                    c.mux(packet)
        for packet in stream.encode():
            c.mux(packet)


def dominant(path):
    """图片的主色是红、绿、蓝中的哪一种。"""
    r, g, b = Image.open(path).convert("RGB").resize((1, 1)).getpixel((0, 0))
    return ("r", "g", "b")[max(range(3), key=lambda i: (r, g, b)[i])]


class PickTest(unittest.TestCase):
    def test_keeps_ends_and_largest_changes(self):
        same, other = bytes(4), bytes([200] * 4)
        thumbs = [same, same, other, other, same, same]
        times = [0, 1, 2, 3, 4, 5]
        # 画面在 2 与 4 处变化：首尾之外优先选择这两处。
        self.assertEqual(video.pick(times, thumbs, 4), [0, 2, 4, 5])
        self.assertEqual(video.pick(times, thumbs, 10), [0, 1, 2, 3, 4, 5])

    def test_static_scene_spreads_frames_evenly(self):
        # 画面不变时帧不能按下标集中在开头：首尾之后先补正中，再补剩余最大的间隔。
        times = list(range(11))
        thumbs = [bytes(4)] * 11
        self.assertEqual(video.pick(times, thumbs, 4), [0, 2, 5, 10])
        self.assertEqual(video.pick(times, thumbs, 3), [0, 5, 10])

    def test_clock(self):
        self.assertEqual(video.clock(0), "00:00.0")
        self.assertEqual(video.clock(83.44), "01:23.4")
        self.assertEqual(video.clock(59.96), "01:00.0")
        self.assertEqual(video.clock(3725.0), "1:02:05.0")


class SampleTest(unittest.TestCase):
    def test_whole_clip_covers_every_color_in_time_order(self):
        with TempDir() as d:
            make_clip(d / "c.mp4")
            res = video.sample(d / "c.mp4", d / "out", max_frames=6)
            times = [f["time"] for f in res["frames"]]
            self.assertEqual(times, sorted(times))
            self.assertLessEqual(len(times), 6)
            self.assertAlmostEqual(times[0], 0.0, delta=0.11)
            self.assertGreater(times[-1], 5.5)
            colors = {dominant(f["path"]) for f in res["frames"]}
            self.assertEqual(colors, {"r", "g", "b"})
            self.assertAlmostEqual(res["duration"], 6.0, delta=0.2)
            self.assertFalse(res["has_audio"])
            self.assertEqual((res["width"], res["height"]), (160, 120))

    def test_container_without_duration_is_scanned(self):
        # 浏览器录制的 WebM 不写时长（Matroska 的 live 写法）：逐个读取数据包求出时长后照常抽帧。
        import av

        with TempDir() as d:
            make_clip(d / "live.mkv", options={"live": "1"})
            with av.open(str(d / "live.mkv")) as c:
                self.assertIsNone(c.duration)
            res = video.sample(d / "live.mkv", d / "out", max_frames=6)
            self.assertAlmostEqual(res["duration"], 6.0, delta=0.2)
            self.assertEqual({dominant(f["path"]) for f in res["frames"]}, {"r", "g", "b"})

    def test_range_only_returns_frames_inside(self):
        with TempDir() as d:
            make_clip(d / "c.mp4")
            res = video.sample(d / "c.mp4", d / "out", start=2.5, end=3.5, max_frames=4)
            for f in res["frames"]:
                self.assertGreaterEqual(f["time"], 2.5)
                self.assertLess(f["time"], 3.5)
                self.assertEqual(dominant(f["path"]), "g")

    def test_adjacent_ranges_do_not_share_the_cut(self):
        with TempDir() as d:
            make_clip(d / "c.mp4", fps=8)
            for start, end, color in [(0, 2, "r"), (2, 4, "g"), (4, 6, "b")]:
                with self.subTest(start=start):
                    res = video.sample(d / "c.mp4", d / "out", start=start, end=end)
                    self.assertEqual(res["frames"][0]["time"], start)
                    for frame in res["frames"]:
                        self.assertTrue(start <= frame["time"] < end)
                        self.assertEqual(dominant(frame["path"]), color)

    def test_no_frame_in_range_does_not_return_an_adjacent_frame(self):
        with TempDir() as d:
            make_clip(d / "c.mp4", fps=8)
            for start, end in [(1.94, 2), (5.94, 6)]:
                with self.subTest(start=start), self.assertRaises(video.Unreadable):
                    video.sample(d / "c.mp4", d / "out", start=start, end=end)

    def test_one_frame_limit_selects_only_the_first_frame(self):
        with TempDir() as d:
            make_clip(d / "c.mp4")
            res = video.sample(d / "c.mp4", d / "out", start=2, max_frames=1)
            self.assertEqual([f["time"] for f in res["frames"]], [2])
            self.assertEqual(dominant(res["frames"][0]["path"]), "g")

    def test_frames_are_scaled_to_max_edge(self):
        with TempDir() as d:
            make_clip(d / "c.mp4", size=(320, 240))
            res = video.sample(d / "c.mp4", d / "out", max_frames=2, max_edge=100)
            for f in res["frames"]:
                self.assertEqual(max(f["width"], f["height"]), 100)

    def test_unreadable_file_names_itself(self):
        with TempDir() as d:
            (d / "bad.mp4").write_bytes(b"not a video")
            with self.assertRaises(video.Unreadable) as e:
                video.sample(d / "bad.mp4", d / "out")
            self.assertIn("bad.mp4", str(e.exception))

    def test_empty_range_is_refused(self):
        with TempDir() as d:
            make_clip(d / "c.mp4")
            with self.assertRaises(video.Unreadable):
                video.sample(d / "c.mp4", d / "out", start=10)

    def test_describe_states_gaps_and_how_to_continue(self):
        with TempDir() as d:
            make_clip(d / "c.mp4")
            res = video.sample(d / "c.mp4", d / "out", max_frames=3)
            text = video.describe("c.mp4", res)
            self.assertIn("时长 6.0 秒", text)
            self.assertIn("没有音轨", text)
            self.assertIn("其间的画面未查看", text)
            self.assertIn("read_file 的 range.start 与 range.end", text)
            res["has_audio"] = True
            self.assertIn("声音未处理", video.describe("c.mp4", res))


class FramesActionTest(unittest.TestCase):
    def run_frames(self, d, **body):
        req = {"action": "frames", "call_dir": str(d), **body}
        (d / "request.json").write_text(json.dumps(req), "utf-8")
        worker.main(["worker.py", str(d / "request.json")])
        return json.loads((d / "response.json").read_text("utf-8"))

    def test_returns_labelled_images_and_text(self):
        with TempDir() as d:
            make_clip(d / "c.mp4")
            resp = self.run_frames(d, path=str(d / "c.mp4"), max_frames=4)
            self.assertTrue(resp["ok"])
            self.assertTrue(resp["images"])
            self.assertEqual(resp["images"][0]["label"], "00:00.0")
            self.assertIn("视频 c.mp4", resp["text"])

    def test_missing_file(self):
        with TempDir() as d:
            resp = self.run_frames(d, path=str(d / "none.mp4"))
            self.assertFalse(resp["ok"])
            self.assertIn("不存在", resp["message"])

    def test_av_is_optional_in_probe(self):
        self.assertIn("av", worker.OPTIONAL)
        self.assertIn(("av", "av"), worker.PACKAGES)


class GrabTest(unittest.TestCase):
    def test_display_rotation_applied_once_to_png_preview_and_samples(self):
        import av

        with TempDir() as d:
            path = d / "marked.mp4"
            image = Image.new("RGB", (160, 96), "black")
            image.paste("white", (0, 0, 40, 24))
            with av.open(str(path), "w") as container:
                stream = container.add_stream("mpeg4", rate=10)
                stream.width, stream.height = image.size
                stream.pix_fmt = "yuv420p"
                for packet in stream.encode(av.VideoFrame.from_image(image)) + stream.encode():
                    container.mux(packet)

            # 同一编码帧只改变 MP4 轨道的显示矩阵。左上角白块区分正反方向及重复旋转。
            data = bytearray(path.read_bytes())
            header = data.index(b"tkhd") + 4
            matrix = header + (52 if data[header] == 1 else 40)
            for angle, cosine, sine, corner in [(0, 1, 0, 0), (90, 0, 1, 3),
                                                (-90, 0, -1, 1), (180, -1, 0, 2)]:
                a, b = cosine << 16, sine << 16
                struct.pack_into(">9i", data, matrix, a, -b, 0, b, a, 0, 0, 0, 1 << 30)
                path.write_bytes(data)
                full = (96, 160) if sine else (160, 96)
                small = tuple(side // 2 for side in full)
                png = video.grab(path, d / "frame.png", 0)
                jpeg = video.grab(path, d / "preview.jpg", 0, max_edge=80)
                sample = video.sample(path, d / "frames", max_frames=1, max_edge=80)
                frame = sample["frames"][0]
                for file, info, size in [(d / "frame.png", png, full), (d / "preview.jpg", jpeg, small),
                                         (frame["path"], frame, small)]:
                    with self.subTest(angle=angle, file=str(file)), Image.open(file) as img:
                        self.assertEqual(img.size, size)
                        self.assertEqual((info["width"], info["height"]), size)
                        x, y = img.width - 6, img.height - 6
                        corners = [(5, 5), (x, 5), (x, y), (5, y)]
                        self.assertEqual([i for i, p in enumerate(corners) if img.getpixel(p)[0] > 128], [corner])
                with self.subTest(angle=angle, source=True):
                    self.assertEqual((sample["width"], sample["height"]), full)

    def test_frame_at_time_is_full_size_png(self):
        with TempDir() as d:
            make_clip(d / "c.mp4", size=(320, 240))
            res = video.grab(d / "c.mp4", d / "f.png", 3.0)
            self.assertAlmostEqual(res["time"], 3.0, delta=0.11)
            self.assertAlmostEqual(res["duration"], 6.0, delta=0.2)
            self.assertEqual((res["width"], res["height"]), (320, 240))
            with Image.open(d / "f.png") as img:
                self.assertEqual((img.format, img.size), ("PNG", (320, 240)))
            self.assertEqual(dominant(d / "f.png"), "g")

    def test_preview_is_scaled_jpeg_with_source_duration(self):
        with TempDir() as d:
            make_clip(d / "c.mp4", size=(320, 240))
            res = video.grab(d / "c.mp4", d / "thumb.jpg", 3.0, max_edge=160)
            self.assertAlmostEqual(res["duration"], 6.0, delta=0.2)
            with Image.open(d / "thumb.jpg") as img:
                self.assertEqual((img.format, img.size), ("JPEG", (160, 120)))
            self.assertEqual(dominant(d / "thumb.jpg"), "g")

    def test_out_of_range_time_takes_first_or_last_frame(self):
        with TempDir() as d:
            make_clip(d / "c.mp4")
            last = video.grab(d / "c.mp4", d / "last.png", 99)
            self.assertGreater(last["time"], 5.8)
            self.assertEqual(dominant(d / "last.png"), "b")
            first = video.grab(d / "c.mp4", d / "first.png", -1)
            self.assertAlmostEqual(first["time"], 0.0, delta=0.11)
            self.assertEqual(dominant(d / "first.png"), "r")

    def test_unreadable_file_names_itself(self):
        with TempDir() as d:
            (d / "bad.mp4").write_bytes(b"not a video")
            with self.assertRaises(video.Unreadable) as e:
                video.grab(d / "bad.mp4", d / "f.png", 1)
            self.assertIn("bad.mp4", str(e.exception))
            self.assertFalse((d / "f.png").exists())


class FrameActionTest(unittest.TestCase):
    def run_frame(self, d, **body):
        req = {"action": "frame", "call_dir": str(d), **body}
        (d / "request.json").write_text(json.dumps(req), "utf-8")
        worker.main(["worker.py", str(d / "request.json")])
        return json.loads((d / "response.json").read_text("utf-8"))

    def test_returns_png_in_call_dir_with_time_and_duration(self):
        with TempDir() as d:
            make_clip(d / "c.mp4")
            resp = self.run_frame(d, path=str(d / "c.mp4"), at=2.5)
            self.assertTrue(resp["ok"], resp["message"])
            self.assertEqual(resp["images"][0]["path"], str(d / "frame.png"))
            self.assertEqual(dominant(d / "frame.png"), "g")
            self.assertAlmostEqual(resp["frame"]["time"], 2.5, delta=0.11)
            self.assertAlmostEqual(resp["frame"]["duration"], 6.0, delta=0.2)

    def test_missing_file(self):
        with TempDir() as d:
            resp = self.run_frame(d, path=str(d / "none.mp4"), at=1)
            self.assertFalse(resp["ok"])
            self.assertIn("不存在", resp["message"])


if __name__ == "__main__":
    unittest.main()
