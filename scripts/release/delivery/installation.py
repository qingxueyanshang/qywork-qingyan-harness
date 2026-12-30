"""原生安装序号按产品版本分段，末两位仅用于安装批次。"""

import re

LIMIT = 2_100_000_000


def version_tuple(version: str):
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError("产品版本必须是三段数字")
    return tuple(map(int, version.split(".")))


def build_base(version: str) -> int:
    major, minor, patch = version_tuple(version)
    if minor >= 1000 or patch >= 1000:
        raise ValueError("次版本和末位版本必须小于 1000")
    return (major * 1_000_000 + minor * 1000 + patch) * 100


def next_build(version: str, previous: int, batch: int = 0) -> int:
    base = build_base(version)
    number = max(base + batch, previous + 1)
    if number > LIMIT:
        raise ValueError("安装序号超出平台上限")
    if number >= base + 100:
        raise ValueError("本版本的两位安装批次已用尽或历史序号更高，请提升产品版本")
    return number


def check_build(version: str, raw: str) -> None:
    if not re.fullmatch(r"[1-9][0-9]{0,9}", raw) or int(raw) > LIMIT:
        raise ValueError("须提供已登记的有效构建号")
    if int(raw) // 100 != build_base(version) // 100:
        raise ValueError("登记的构建号不属于当前产品版本")


if __name__ == "__main__":
    import os
    from pathlib import Path

    root = Path(__file__).resolve().parents[3]
    check_build((root / "VERSION").read_text("ascii").strip(), os.environ["BUILD"])
