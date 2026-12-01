"""页面图：view 从渲染缓存中取页并裁出局部；PDF 原件按页栅格化；PDF 附带输出经办公软件导出。

docx、xlsx、pptx 的页面由桌面端的后台渲染窗口以自研引擎绘制，结果由调用方（tools 的 `render-cache.ts`）在调用 view 之前
写入缓存；本模块不渲染这三种格式，缓存不存在时报告不可用。PDF 原件不经过渲染窗口，直接按页栅格化，且只转换被查看的页。

缓存目录 <cache_dir>/<sha256>/，manifest.json 最后写入：该文件存在即表示本份渲染完整。
整页按 200 dpi 渲染；局部图从原始渲染图裁出，不先缩小再放大。
"""

import re
import shutil
from pathlib import Path

import com
import util

DPI = 200
# 幻灯片导出宽度的上限（像素）；16:9 按 200 dpi 约为 2667，限制在该上限以内。
SLIDE_MAX_WIDTH = 2400


class Unreadable(Exception):
    """无法打开的 PDF：已加密、已损坏或不是 PDF。"""


def _open_pdf(pdf_path):
    import pypdfium2 as pdfium

    try:
        return pdfium.PdfDocument(str(pdf_path))
    except pdfium.PdfiumError as e:
        raise Unreadable(f"{Path(pdf_path).name} 已加密、已损坏或不是 PDF（{e}）") from e


def _render_page(pdf, index, png):
    page = pdf[index]
    try:
        img = page.render(scale=DPI / 72).to_pil()
        img.save(png)
        return str(png), img.width, img.height
    finally:
        page.close()


def page_texts(pdf_path):
    """PDF 每页的文字，用于按标题查页码。"""
    texts = []
    pdf = _open_pdf(pdf_path)
    try:
        for i in range(len(pdf)):
            page = pdf[i]
            tp = page.get_textpage()
            try:
                texts.append(tp.get_text_range())
            finally:
                tp.close()
                page.close()
    finally:
        pdf.close()
    return texts


def _cache_dir(path, cache_dir):
    sha = util.sha256(path)
    return sha, Path(cache_dir) / sha


def _fresh(d):
    if d.exists():
        shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True, exist_ok=True)


def render(path, fmt, cache_dir):
    """一份文件的页面清单。PDF 原件在缓存不存在时建立清单；其余格式只读取渲染窗口写入的缓存。"""
    sha, d = _cache_dir(path, cache_dir)
    manifest_path = d / "manifest.json"
    if manifest_path.exists():
        return util.read_json(manifest_path)
    if fmt != "pdf":
        raise com.Unavailable("未找到页面渲染结果")
    _fresh(d)
    # 清单只列出页，图片在 view 时按页转换：大文件不为未查看的页耗费栅格化时间与磁盘空间。
    doc = _open_pdf(path)
    try:
        count = len(doc)
    finally:
        doc.close()
    pages = [{"key": str(i), "label": f"第 {i} 页", "png": str(d / f"page{i}.png"),
              "width": None, "height": None} for i in range(1, count + 1)]
    manifest = {"sha256": sha, "format": "pdf", "dpi": DPI, "pages": pages, "sheets": None,
                "pdf": None, "renderer": {"progid": "pypdfium2"}}
    util.write_json(manifest_path, manifest)
    return manifest


def export_pdf(path, fmt, dst, apps):
    """PDF 附带输出，经办公软件导出：docx 与 xlsx 导出整份文件，pptx 另存为 PDF。"""
    inst = apps.get(fmt)
    Path(dst).parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(dst).with_name(f".{Path(dst).name}.qy.pdf")
    doc = inst.open(path)
    try:
        if fmt == "docx":
            doc.ExportAsFixedFormat(str(tmp), 17)
        elif fmt == "xlsx":
            doc.ExportAsFixedFormat(0, str(tmp))
        else:
            doc.SaveAs(str(tmp), 32)
    finally:
        inst.close_doc(doc)
        del doc
    util.atomic_copy(tmp, dst)
    tmp.unlink(missing_ok=True)


def _safe(key):
    return re.sub(r"[^0-9A-Za-z_-]+", "_", key)


def _ensure_pdf_page(path, page):
    """PDF 原件的页在首次被查看时转换为图片。来源使用本次调用的 path：缓存按字节哈希共享，清单中不记录来源路径。"""
    png = Path(page["png"])
    if not png.exists():
        doc = _open_pdf(path)
        try:
            _render_page(doc, int(page["key"]) - 1, png)
        finally:
            doc.close()
    from PIL import Image

    with Image.open(png) as im:
        return {**page, "width": im.width, "height": im.height}


def view(path, fmt, pages, region, cache_dir, call_dir):
    """返回所选页的整页图或局部图，以及未找到的页。"""
    from PIL import Image

    manifest = render(path, fmt, cache_dir)
    by_key = {p["key"]: p for p in manifest["pages"]}
    images, missing = [], []
    for key in pages:
        key = str(key).strip()
        page = by_key.get(key)
        if page is None:
            missing.append(key)
            continue
        if fmt == "pdf":
            page = _ensure_pdf_page(path, page)
        if not region:
            images.append({"path": page["png"], "key": key, "label": page["label"],
                           "width": page["width"], "height": page["height"]})
            continue
        with Image.open(page["png"]) as im:
            W, H = im.size
            left = max(0.0, min(1.0, float(region.get("left", 0))))
            top = max(0.0, min(1.0, float(region.get("top", 0))))
            right = max(left, min(1.0, left + float(region.get("width", 1))))
            bottom = max(top, min(1.0, top + float(region.get("height", 1))))
            box = (round(left * W), round(top * H), round(right * W), round(bottom * H))
            crop = im.crop(box)
            out = Path(call_dir) / f"view-{_safe(key)}-crop.png"
            crop.save(out)
            images.append({"path": str(out), "key": key, "label": f"{page['label']} · 局部",
                           "width": crop.width, "height": crop.height})
    return manifest, images, missing
