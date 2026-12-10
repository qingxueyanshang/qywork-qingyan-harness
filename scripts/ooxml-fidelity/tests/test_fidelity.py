"""覆盖 score.py（SSIM、报告的页数对齐规则与按格式筛选）、fidelity.py 的 score 子命令（--format 参数）、
emf.py（按图片框回放、超出部分裁去、字体质量与 WPS 自带字体名的改写、GDI 拒绝创建的对象与其余回放失败）
与 capture.py 的 xlsx 取图（工作表与图表工作表的页；COM 与剪贴板以替身代替）。

运行：python -m unittest discover -s scripts/ooxml-fidelity/tests
临时文件位于 .tmp/ooxml-fidelity/tests。emf 的用例调用 GDI，只在 Windows 上运行。
"""

import ctypes
import json
import shutil
import subprocess
import sys
import types
import unittest
from ctypes import wintypes
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
ROOT = HERE.parents[2]
TMP = ROOT / ".tmp" / "ooxml-fidelity" / "tests"

import numpy as np  # noqa: E402
import score  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402


def _page(seed: int, size=(200, 280)) -> Image.Image:
    img = Image.new("RGB", size, "white")
    d = ImageDraw.Draw(img)
    rng = np.random.default_rng(seed)
    for _ in range(40):
        x, y = int(rng.integers(0, size[0] - 30)), int(rng.integers(0, size[1] - 10))
        d.rectangle((x, y, x + 25, y + 6), fill="black")
    return img


def _write_truth(base: Path, doc: str, pages: list, fmt: str = "docx"):
    d = base / doc
    d.mkdir(parents=True)
    entries = []
    for n, img in enumerate(pages, 1):
        img.save(d / f"page-{n:04d}.png")
        entries.append({"n": n, "file": f"page-{n:04d}.png"})
    (d / "manifest.json").write_text(json.dumps({"path": f"{doc}.{fmt}", "format": fmt, "pages": entries}), "utf-8")
    return {"id": doc, "path": f"{doc}.{fmt}", "format": fmt, "status": "ok"}


def _mixed_truth(truth: Path, cand: Path):
    """docx 一份两页（候选缺失，记 0 分）、pptx 一份两页（候选与真值相同）、xlsx 一份无真值。"""
    docs = [_write_truth(truth, "docx-a", [_page(1), _page(2)]),
            _write_truth(truth, "pptx-b", [_page(3), _page(4)], "pptx"),
            {"id": "xlsx-c", "path": "c.xlsx", "format": "xlsx", "status": "skipped", "reason": "无真值"}]
    (truth / "manifest.json").write_text(json.dumps({"documents": docs}), "utf-8")
    (cand / "pptx-b").mkdir(parents=True)
    _page(3).save(cand / "pptx-b" / "page-0001.png")
    _page(4).save(cand / "pptx-b" / "page-0002.png")


class ScoreTest(unittest.TestCase):
    def setUp(self):
        shutil.rmtree(TMP, ignore_errors=True)
        TMP.mkdir(parents=True)

    def test_identical_is_one_and_noise_is_lower(self):
        a = _page(1)
        self.assertAlmostEqual(score.ssim_images(a, a), 1.0, places=6)
        self.assertLess(score.ssim_images(a, _page(2)), 0.9)

    def test_missing_and_extra_pages_score_zero(self):
        truth, cand = TMP / "truth", TMP / "cand"
        docs = [_write_truth(truth, "docx-a", [_page(1), _page(2), _page(3)])]
        (truth / "manifest.json").write_text(json.dumps({"documents": docs}), "utf-8")
        (cand / "docx-a").mkdir(parents=True)
        _page(1).save(cand / "docx-a" / "page-0001.png")
        _page(2).resize((400, 560)).save(cand / "docx-a" / "page-0002.png")
        _page(9).save(cand / "docx-a" / "page-0004.png")
        r = score.run(truth, cand, TMP / "r.json", TMP / "r.md")
        pages = {p["label"]: p for p in r["documents"][0]["pages"]}
        self.assertEqual(pages["第 1 页"]["ssim"], 1.0)
        self.assertTrue(pages["第 2 页"]["resized"])
        self.assertGreater(pages["第 2 页"]["ssim"], 0.9)
        self.assertEqual(pages["第 3 页"]["ssim"], 0.0)
        self.assertEqual(pages["page-0004.png"]["ssim"], 0.0)
        self.assertEqual(r["lowest_pages"][0]["ssim"], 0.0)

    def test_document_without_candidate_dir_scores_zero(self):
        truth = TMP / "truth"
        docs = [_write_truth(truth, "docx-b", [_page(4)]),
                {"id": "pptx-c", "path": "c.pptx", "format": "pptx", "status": "skipped", "reason": "无真值"}]
        (truth / "manifest.json").write_text(json.dumps({"documents": docs}), "utf-8")
        r = score.run(truth, TMP / "none", TMP / "r.json", TMP / "r.md")
        self.assertEqual(r["documents"][0]["mean"], 0.0)
        self.assertEqual([d["id"] for d in r["no_truth"]], ["pptx-c"])


    def test_format_filter_scores_only_given_formats(self):
        truth, cand = TMP / "truth", TMP / "cand"
        _mixed_truth(truth, cand)
        everything = score.run(truth, cand, TMP / "all.json", TMP / "all.md")
        self.assertEqual(everything["pages"], 4)
        self.assertEqual(everything["mean"], 0.5)
        self.assertIsNone(everything["formats"])

        r = score.run(truth, cand, TMP / "r.json", TMP / "r.md", {"pptx"})
        self.assertEqual([d["id"] for d in r["documents"]], ["pptx-b"])
        self.assertEqual(r["pages"], 2)
        self.assertEqual(r["mean"], 1.0)
        self.assertEqual(r["no_truth"], [])
        self.assertEqual(r["formats"], ["pptx"])
        self.assertIn("格式：pptx", (TMP / "r.md").read_text("utf-8"))

        r = score.run(truth, cand, TMP / "r.json", TMP / "r.md", {"docx", "xlsx"})
        self.assertEqual([d["id"] for d in r["documents"]], ["docx-a"])
        self.assertEqual(r["mean"], 0.0)
        self.assertEqual([d["id"] for d in r["no_truth"]], ["xlsx-c"])


class ScoreCommandTest(unittest.TestCase):
    """fidelity.py score 的 --format 参数传到打分；不在格式表中的取值由参数解析拒绝。"""

    def setUp(self):
        shutil.rmtree(TMP, ignore_errors=True)
        TMP.mkdir(parents=True)

    def _score(self, *extra):
        script = HERE.parent / "fidelity.py"
        return subprocess.run([sys.executable, str(script), "score", "--truth", str(TMP / "truth"),
                               "--candidates", str(TMP / "cand"), "--name", "tests/cli", *extra],
                              capture_output=True, text=True, encoding="utf-8")

    def test_format_argument(self):
        _mixed_truth(TMP / "truth", TMP / "cand")
        done = self._score("--format", "pptx")
        self.assertEqual(done.returncode, 0, done.stderr)
        report = json.loads((TMP / "cli.json").read_text("utf-8"))
        self.assertEqual((report["pages"], report["mean"], report["formats"]), (2, 1.0, ["pptx"]))

        done = self._score()
        self.assertEqual(done.returncode, 0, done.stderr)
        report = json.loads((TMP / "cli.json").read_text("utf-8"))
        self.assertEqual((report["pages"], report["formats"]), (4, None))

        self.assertNotEqual(self._score("--format", "pdf").returncode, 0)


@unittest.skipUnless(sys.platform == "win32", "GDI 只在 Windows 上可用")
class EmfTest(unittest.TestCase):
    def _emf(self) -> bytes:
        """100×50 mm 的图片框；整框填黑，另在框外右下方再画 20 mm 的黑色方块。"""
        gdi32 = ctypes.windll.gdi32
        vp = ctypes.c_void_p
        gdi32.CreateEnhMetaFileW.restype = vp
        gdi32.CreateEnhMetaFileW.argtypes = [vp, wintypes.LPCWSTR, ctypes.POINTER(wintypes.RECT), wintypes.LPCWSTR]
        gdi32.CloseEnhMetaFile.restype = vp
        gdi32.CloseEnhMetaFile.argtypes = [vp]
        gdi32.GetEnhMetaFileBits.argtypes = [vp, wintypes.UINT, vp]
        gdi32.GetDeviceCaps.argtypes = [vp, ctypes.c_int]
        gdi32.GetStockObject.restype = vp
        gdi32.SelectObject.argtypes = [vp, vp]
        gdi32.Rectangle.argtypes = [vp, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int]
        gdi32.DeleteEnhMetaFile.argtypes = [vp]
        frame = wintypes.RECT(0, 0, 10000, 5000)
        dc = gdi32.CreateEnhMetaFileW(None, None, ctypes.byref(frame), None)
        # 文件头的 szlDevice 记录物理像素，取 DESKTOPHORZRES（118）。不要改为 HORZRES（8）：未声明 DPI 感知的进程在显示缩放不为 100% 时
        # 取得缩放后的像素数，按文件头换算的边界按缩放比例变小。
        px_per_mm = gdi32.GetDeviceCaps(dc, 118) / gdi32.GetDeviceCaps(dc, 4)
        gdi32.SelectObject(dc, gdi32.GetStockObject(4))
        w, h = round(100 * px_per_mm), round(50 * px_per_mm)
        gdi32.Rectangle(dc, 0, 0, w, h)
        gdi32.Rectangle(dc, w, h, w + round(20 * px_per_mm), h + round(20 * px_per_mm))
        hemf = gdi32.CloseEnhMetaFile(dc)
        n = gdi32.GetEnhMetaFileBits(hemf, 0, None)
        buf = ctypes.create_string_buffer(n)
        gdi32.GetEnhMetaFileBits(hemf, n, buf)
        gdi32.DeleteEnhMetaFile(hemf)
        return buf.raw

    def test_output_size_follows_frame_and_overflow_is_clipped(self):
        import emf

        data = self._emf()
        info = emf.header(data)
        self.assertGreater(info["bounds_mm"][2], info["frame_box_mm"][2] + 10)
        img = emf.render(data, 96)
        self.assertEqual(img.size, (round(100.01 / 25.4 * 96), round(50.01 / 25.4 * 96)))
        gray = np.asarray(img.convert("L"))
        self.assertLess(gray[5:-5, 5:-5].mean(), 10)

    def _text_emf(self, quality: int) -> bytes:
        """60×20 mm 的图片框，以 lfQuality 为 quality 的 Times New Roman（16 像素）写一行文字。"""
        gdi32 = ctypes.windll.gdi32
        vp = ctypes.c_void_p
        gdi32.CreateEnhMetaFileW.restype = vp
        gdi32.CreateEnhMetaFileW.argtypes = [vp, wintypes.LPCWSTR, ctypes.POINTER(wintypes.RECT), wintypes.LPCWSTR]
        gdi32.CloseEnhMetaFile.restype = vp
        gdi32.CloseEnhMetaFile.argtypes = [vp]
        gdi32.GetEnhMetaFileBits.argtypes = [vp, wintypes.UINT, vp]
        gdi32.DeleteEnhMetaFile.argtypes = [vp]
        gdi32.CreateFontW.restype = vp
        gdi32.CreateFontW.argtypes = [ctypes.c_int] * 5 + [wintypes.DWORD] * 8 + [wintypes.LPCWSTR]
        gdi32.SelectObject.restype = vp
        gdi32.SelectObject.argtypes = [vp, vp]
        gdi32.DeleteObject.argtypes = [vp]
        gdi32.TextOutW.argtypes = [vp, ctypes.c_int, ctypes.c_int, wintypes.LPCWSTR, ctypes.c_int]
        frame = wintypes.RECT(0, 0, 6000, 2000)
        dc = gdi32.CreateEnhMetaFileW(None, None, ctypes.byref(frame), None)
        font = gdi32.CreateFontW(-16, 0, 0, 0, 400, 0, 0, 0, 0, 0, 0, quality, 0, "Times New Roman")
        old = gdi32.SelectObject(dc, font)
        text = "Hamburgefonts 0123"
        gdi32.TextOutW(dc, 10, 10, text, len(text))
        gdi32.SelectObject(dc, old)
        gdi32.DeleteObject(font)
        hemf = gdi32.CloseEnhMetaFile(dc)
        n = gdi32.GetEnhMetaFileBits(hemf, 0, None)
        buf = ctypes.create_string_buffer(n)
        gdi32.GetEnhMetaFileBits(hemf, n, buf)
        gdi32.DeleteEnhMetaFile(hemf)
        return buf.raw

    @staticmethod
    def _records_emf(records: list) -> bytes:
        """100×50 像素（96 dpi）的图片框，依次写入 records（[(类型, 参数字节)]）与 EMR_EOF。"""
        import struct

        body = b"".join(struct.pack("<II", t, 8 + len(p)) + p for t, p in records)
        eof = struct.pack("<IIIII", 14, 20, 0, 16, 20)
        size = 88 + len(body) + len(eof)
        head = (struct.pack("<II4i4i", 1, 88, 0, 0, 99, 49, 0, 0, 2645, 1322)
                + struct.pack("<IIIIHHIII", 0x464D4520, 0x10000, size, len(records) + 2, 2, 0, 0, 0, 0)
                + struct.pack("<4i", 960, 540, 254, 143))
        return head + body + eof

    def _line(self, pen: list) -> bytes:
        import struct

        line = [(27, struct.pack("<ii", 10, 25)), (54, struct.pack("<ii", 90, 25))]
        return self._records_emf(pen[:-1] + line + pen[-1:] if pen else line)

    def test_rejected_object_replays_like_gdi(self):
        """WPS 页面 EMF 中宽度为 2 的修饰画笔：GDI 拒绝创建，选入与删除随之失败，直线以原先选入的画笔绘制。"""
        import struct

        import emf

        pen = [(95, struct.pack("<11I", 1, 0, 0, 0, 0, 0x1200, 2, 0, 0, 0, 0)), (37, struct.pack("<I", 1)),
               (40, struct.pack("<I", 1))]
        img = emf.render(self._line(pen), 96)
        self.assertEqual(np.asarray(img).tobytes(), np.asarray(emf.render(self._line([]), 96)).tobytes())
        self.assertLess(np.asarray(img.convert("L"))[20:30, 20:80].min(), 128)

    def test_other_failed_records_are_reported(self):
        """选入从未创建的句柄不是 GDI 拒绝创建的对象，回放报错。"""
        import struct

        import emf

        with self.assertRaises(RuntimeError):
            emf.render(self._line([(37, struct.pack("<I", 1)), (40, struct.pack("<I", 1))]), 96)

    def test_font_quality_rewrite_replays_as_natural_cleartype(self):
        """WPS 页面 EMF 的字体 lfQuality 为 0；改写为 CLEARTYPE_NATURAL_QUALITY 后与以该质量创建字体的 EMF 回放逐像素相同。"""
        import emf

        default = self._text_emf(0)
        natural = self._text_emf(6)
        rewritten = emf.with_font_quality(default, 6)
        self.assertEqual(len(rewritten), len(default))
        self.assertEqual(np.asarray(emf.render(rewritten, 96)).tobytes(), np.asarray(emf.render(natural, 96)).tobytes())
        with self.assertRaises(ValueError):
            emf.with_font_quality(default[:-4], 6)

    def test_face_name_ignores_bytes_after_nul(self):
        """lfFaceName 在第一个 NUL 处结束；其后的字节未定义，含不成对的代理项时同样只取 NUL 之前的名称。"""
        import emf
        name = "KSOF0000TEST".encode("utf-16-le") + b"\0\0" + b"\x00\xd8\x41\x00"
        record = bytes(emf.LF_FACE_OFFSET) + name + bytes(2 * emf.LF_FACE_CHARS - len(name))
        self.assertEqual(emf._face_name(record, 0), "KSOF0000TEST")

    def test_wps_faces_are_rewritten_and_unknown_ones_are_reported(self):
        """页面 EMF 中 WPS 自带的字体（KSOF 开头）按对应改写字体名后与原字体的 EMF 回放逐像素相同，长度不变；GDI 回放时
        无法识别该字体名，另取的字体与原字体不同。不在对应中的 KSOF 字体由 unmapped_faces 列出，其余字体名不变。"""
        import emf

        times = self._text_emf(6)
        ksof = emf.with_faces(times, {"Times New Roman": "KSOF0000TEST"})
        back = emf.with_faces(ksof, {"KSOF0000TEST": "Times New Roman"})
        self.assertEqual(len(back), len(times))
        pixels = np.asarray(emf.render(times, 96)).tobytes()
        self.assertEqual(np.asarray(emf.render(back, 96)).tobytes(), pixels)
        self.assertNotEqual(np.asarray(emf.render(ksof, 96)).tobytes(), pixels)
        self.assertEqual(emf.unmapped_faces(ksof, {}), {"KSOF0000TEST"})
        self.assertEqual(emf.unmapped_faces(ksof, {"KSOF0000TEST": "Times New Roman"}), set())
        self.assertEqual(emf.unmapped_faces(times, {}), set())
        self.assertEqual(emf.with_faces(times, {"KSOF0000TEST": "Arial"}), times)


class _Sheet:
    """工作表或图表工作表的替身：CopyPicture 记录调用的对象与参数。"""

    def __init__(self, log, name, visible=-1, size=(40, 30)):
        self.log, self.Name, self.Visible, self.size = log, name, visible, size
        self.Shapes = types.SimpleNamespace(Count=0)
        self.ChartArea = types.SimpleNamespace(Width=size[0] * 0.75, Height=size[1] * 0.75)
        self.UsedRange = types.SimpleNamespace(Row=1, Column=1, Rows=types.SimpleNamespace(Count=2),
                                               Columns=types.SimpleNamespace(Count=2))
        self.Width, self.Height = size[0] * 0.75, size[1] * 0.75

    def Cells(self, row, col):
        return (row, col)

    def Range(self, first, last):
        rng = types.SimpleNamespace(Width=self.Width, Height=self.Height, Address="$A$1:$B$2")
        rng.CopyPicture = lambda *a: self.CopyPicture(*a)
        return rng

    def CopyPicture(self, *args):
        self.log.append((self.Name, args))
        _Clipboard.size = self.size


class _Collection:
    def __init__(self, items):
        self.items = items
        self.Count = len(items)

    def __call__(self, i):
        return self.items[i - 1]


class _Clipboard:
    """替换 capture.clipboard：不访问系统剪贴板，位图尺寸取最近一次 CopyPicture 的对象。"""

    CF_DIB = 8
    size = (0, 0)

    class Borrowed:
        outcome = "restored"

        def __init__(self, backup):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def copy_seen(self):
            pass

    @staticmethod
    def read_formats(wanted):
        return {8: b""}

    @staticmethod
    def dib_image(data):
        return Image.new("RGB", _Clipboard.size, "white")


@unittest.skipUnless(sys.platform == "win32", "capture.py 依赖 Windows 的剪贴板与 COM")
class CaptureXlsxTest(unittest.TestCase):
    """capture._xlsx：可见工作表的页在前、取法不变；可见图表工作表排在其后，以同一取法取图表区，页的 range 为 None；
    隐藏的工作表与图表工作表跳过。"""

    def setUp(self):
        shutil.rmtree(TMP, ignore_errors=True)
        TMP.mkdir(parents=True)

    def test_chartsheets_follow_worksheets(self):
        sys.path.insert(0, str(ROOT / "packages" / "runtime" / "office"))
        import capture

        log = []
        wb = types.SimpleNamespace(
            Worksheets=_Collection([_Sheet(log, "甲"), _Sheet(log, "隐", visible=0)]),
            Charts=_Collection([_Sheet(log, "图", size=(64, 48)), _Sheet(log, "藏", visible=0)]))
        inst = types.SimpleNamespace(open=lambda src: wb, close_doc=lambda doc: None)
        with mock.patch.object(capture, "clipboard", _Clipboard):
            data = capture._xlsx(inst, "a.xlsx", TMP, TMP / "backup")
        pages = [(p["n"], p["file"], p["sheet"], p["range"], p["width"], p["height"], tuple(p["expected_100pct"]))
                 for p in data["pages"]]
        self.assertEqual(pages, [(1, "page-0001.png", "甲", "A1:B2", 40, 30, (40, 30)),
                                 (2, "page-0002.png", "图", None, 64, 48, (64, 48))])
        self.assertEqual(log, [("甲", (1, 2)), ("图", (1, 2))])
        self.assertEqual(data["checks"]["skipped_sheets"], [{"sheet": "隐", "reason": "隐藏"},
                                                            {"sheet": "藏", "reason": "隐藏"}])
        self.assertEqual(data["checks"]["clipboard"], ["restored", "restored"])
        self.assertTrue((TMP / "page-0002.png").exists())


if __name__ == "__main__":
    unittest.main()
