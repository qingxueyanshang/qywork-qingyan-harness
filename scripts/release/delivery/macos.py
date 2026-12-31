"""按本机已登记的构建参数收集通用安装包，不分配构建号或执行发布。"""

import base64
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

import ledger
from installation import check_build
from main import ROOT, endpoint, git, verify
from web_patch import digest


ARCHIVE = "QyWork_universal.app.tar.gz"


def request(env, version, commit):
    number = env["QYWORK_BUILD_NUMBER"]
    channel = env["QYWORK_UPDATE_CHANNEL"]
    notes = env["QYWORK_UPDATE_NOTES"].strip()
    public = env["QYWORK_WEB_PUBLIC_KEY"]
    kind = env["QYWORK_UPDATE_KIND"]
    if kind not in ("patch", "release") or channel not in ledger.CHANNELS:
        raise ValueError("请明确选择已登记的构建类型和更新渠道")
    check_build(version, number)
    if not re.fullmatch("[a-f0-9]{40}", commit) or env["QYWORK_UPDATE_COMMIT"] != commit:
        raise ValueError("构建提交与检出提交不一致")
    if not notes or len(env["QYWORK_UPDATE_NOTES"].encode()) > 16000:
        raise ValueError("更新说明为空或超出长度限制")
    if len(base64.b64decode(public, validate=True)) != 91:
        raise ValueError("界面验签公钥格式无效")
    return dict(
        os="macos",
        kind=kind,
        version=version,
        channel=channel,
        build=int(number),
        notes=notes,
        source=commit,
        module_key=public,
        revision=0,
        hashes=None,
    )


def collect(row, bundle, checksum, output):
    info = plistlib.loads((bundle / "macos/QyWork.app/Contents/Info.plist").read_bytes())
    if info["CFBundleShortVersionString"] != row["version"] or info["CFBundleVersion"] != str(
        row["build"]
    ):
        raise ValueError("应用内版本或构建号与登记参数不符")
    app = bundle / "macos/QyWork.app.tar.gz"
    dmg = bundle / "dmg" / f"QyWork_{row['version']}_universal.dmg"
    if (
        not dmg.stat().st_size
        or checksum.read_text("ascii").strip() != f"{digest(dmg)}  {dmg.name}"
    ):
        raise ValueError("通用安装镜像与校验和不一致")
    output.mkdir()
    update = output / "update"
    review = output / "review"
    update.mkdir()
    review.mkdir()
    package = update / ARCHIVE
    signature = update / (ARCHIVE + ".sig")
    shutil.copyfile(app, package)
    shutil.copyfile(app.with_name(app.name + ".sig"), signature)
    subprocess.run(["node", ROOT / "scripts/release/local/verify.mjs", package], check=True)
    item = dict(
        url=f"{endpoint(row)}/{row['build']}/{ARCHIVE}",
        signature=signature.read_text("ascii").strip(),
    )
    # 清单只列平台引用的更新包；独立签名、安装镜像和校验和供人工审核。
    signature.rename(review / signature.name)
    shutil.copyfile(dmg, review / dmg.name)
    shutil.copyfile(checksum, review / checksum.name)
    manifest = {k: row[k] for k in ("os", "kind", "version", "build", "channel", "notes")}
    manifest.update(
        commit=row["source"],
        files={ARCHIVE: dict(bytes=package.stat().st_size, sha256=digest(package))},
        platforms={"darwin-x86_64": item, "darwin-aarch64": item},
    )
    (update / "latest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", "utf8"
    )
    verify(update, row)


if __name__ == "__main__":
    action, value = sys.argv[1:]
    row = request(
        os.environ, (ROOT / "VERSION").read_text("ascii").strip(), git("rev-parse", "HEAD")
    )
    if action == "check":
        ledger.check_version(row["kind"], row["version"], value)
    elif action == "collect" and value in ("", "-unsigned"):
        collect(
            row,
            Path(".tmp/cargo-target/universal-apple-darwin/release/bundle"),
            Path(f"SHA256SUMS-macos-universal{value}.txt"),
            Path(".tmp/macos-delivery"),
        )
    else:
        raise SystemExit("无效的 macOS 构建操作")
