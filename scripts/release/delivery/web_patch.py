"""只封装已经构建的网页资源，签名绑定目标平台、原生构建与界面修订号。"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import zipfile
from pathlib import Path


def digest(path: Path):
    h = hashlib.sha256()
    with path.open("rb") as src:
        for chunk in iter(lambda: src.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def payload(data):
    fields = ["channel", "os", "version", "build", "revision", "bytes", "sha256"]
    return ("QyWork-Web-1\n" + "".join(f"{data[name]}\n" for name in fields)).encode()


def bundle(assets: Path, output: Path, row, key_der: str):
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    key = serialization.load_der_private_key(base64.b64decode(key_der, validate=True), password=None)
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ValueError("界面签名需要 P-256 密钥")
    pub = key.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    if row["module_key"] != base64.b64encode(pub).decode():
        raise ValueError("签名密钥与目标应用不一致")
    if not (assets / "index.html").is_file():
        raise ValueError("网页主入口缺失")
    archive = output / "web.zip"
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED, allowZip64=False) as zip_out:
        for path in sorted(assets.rglob("*")):
            name = path.relative_to(assets).as_posix()
            if path.is_symlink() or not re.fullmatch(r"[A-Za-z0-9._/-]+", name):
                raise ValueError("网页资源路径无效")
            # 桌面启动窗口由原生安装包提供，不能随工作区模块替换。
            if path.is_dir() or name == "startup.html":
                continue
            if not path.is_file() or not (
                (name.startswith("assets/") and not name.lower().endswith(".html"))
                or name in ("index.html", "pet.html", "render.html")
            ):
                raise ValueError(f"非网页构建资源：{name}")
            entry = zipfile.ZipInfo(name)
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = 0o100644 << 16
            zip_out.writestr(entry, path.read_bytes())
    data = {k: row[k] for k in ("channel", "os", "version", "build", "revision", "notes")}
    data.update(commit=row["source"], sha256=digest(archive), bytes=archive.stat().st_size)
    data["signature"] = base64.b64encode(key.sign(payload(data), ec.ECDSA(hashes.SHA256()))).decode()
    (output / "latest.json").write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf8")
    verify_web(archive, data, row["module_key"])


def verify_web(archive, data, public):
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    key = serialization.load_der_public_key(base64.b64decode(public, validate=True))
    if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ValueError("界面验签公钥无效")
    if data["sha256"] != digest(archive) or data["bytes"] != archive.stat().st_size:
        raise ValueError("界面补丁内容已变化")
    key.verify(base64.b64decode(data["signature"], validate=True), payload(data), ec.ECDSA(hashes.SHA256()))
