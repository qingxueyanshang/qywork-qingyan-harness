"""覆盖 render.py：view 在渲染缓存命中时的整页、局部与缺页处理，docx、xlsx、pptx 缓存不存在时报告不可用，
以及 PDF 原件按页栅格化与无法打开的 PDF（均不启动办公软件）。"""

import unittest

from helpers import TempDir

import com
import render
import util


def pdf_with_pages(path, n):
    import pypdfium2 as pdfium

    pdf = pdfium.PdfDocument.new()
    for _ in range(n):
        pdf.new_page(595, 842)
    pdf.save(str(path))
    pdf.close()
    return path


def cache_pages(doc, cache, n, size):
    """按渲染窗口写入的格式建立缓存（tools 的 render-cache.ts）：每页一张 PNG，清单最后写入。"""
    from PIL import Image

    d = cache / util.sha256(doc)
    d.mkdir(parents=True)
    pages = []
    for i in range(1, n + 1):
        png = d / f"page-{i}.png"
        Image.new("RGB", size, "white").save(png)
        pages.append({"key": str(i), "label": f"第 {i} 页", "png": str(png), "width": size[0],
                      "height": size[1]})
    util.write_json(d / "manifest.json", {"sha256": util.sha256(doc), "format": "docx", "dpi": 200,
                                          "pages": pages, "sheets": None, "pdf": None,
                                          "renderer": {"progid": "qywork-ooxml"}})


class CachedViewTest(unittest.TestCase):
    def test_view_reads_pages_and_crops_from_cache(self):
        from PIL import Image

        with TempDir() as d:
            doc = d / "a.docx"
            doc.write_bytes(b"not really a docx")
            cache = d / "cache"
            cache_pages(doc, cache, 2, (1654, 2339))
            _, images, missing = render.view(doc, "docx", ["1", "3"], None, cache, d)
            self.assertEqual(missing, ["3"])
            self.assertEqual(images[0]["label"], "第 1 页")
            _, images, _ = render.view(doc, "docx", ["2"], {"left": 0, "top": 0.5, "width": 0.5,
                                                            "height": 0.5}, cache, d)
            crop = images[0]
            self.assertIn("局部", crop["label"])
            with Image.open(crop["path"]) as im:
                self.assertEqual(im.size, (827, 2339 - round(2339 / 2)))

    def test_missing_cache_is_unavailable_without_office(self):
        with TempDir() as d:
            doc = d / "a.pptx"
            doc.write_bytes(b"x")
            with self.assertRaises(com.Unavailable) as cm:
                render.view(doc, "pptx", ["1"], None, d / "cache", d)
            self.assertIn("未找到页面渲染结果", str(cm.exception))


class PdfViewTest(unittest.TestCase):
    def test_only_viewed_pages_are_rasterized(self):
        import os

        with TempDir() as d:
            pdf = pdf_with_pages(d / "a.pdf", 3)
            cache = d / "cache"
            _, images, missing = render.view(pdf, "pdf", ["2", "9"], None, cache, d)
            self.assertEqual(missing, ["9"])
            self.assertEqual([i["label"] for i in images], ["第 2 页"])
            self.assertAlmostEqual(images[0]["width"] / 595, render.DPI / 72, delta=0.02)
            pages = util.read_json(cache / util.sha256(pdf) / "manifest.json")["pages"]
            self.assertEqual(len(pages), 3)
            self.assertFalse(os.path.exists(pages[0]["png"]))
            first = os.path.getmtime(images[0]["path"])

            _, again, _ = render.view(pdf, "pdf", ["2"], None, cache, d)
            self.assertEqual(os.path.getmtime(again[0]["path"]), first)
            _, crop, _ = render.view(pdf, "pdf", ["3"], {"left": 0.5, "top": 0, "width": 0.5, "height": 0.5},
                                     cache, d)
            self.assertIn("局部", crop[0]["label"])
            self.assertLess(crop[0]["width"], images[0]["width"])

    def test_unreadable_pdf_raises_with_name(self):
        with TempDir() as d:
            bad = d / "bad.pdf"
            bad.write_bytes(b"not a pdf at all")
            with self.assertRaises(render.Unreadable) as cm:
                render.view(bad, "pdf", ["1"], None, d / "cache", d)
            self.assertIn("bad.pdf", str(cm.exception))


if __name__ == "__main__":
    unittest.main()
