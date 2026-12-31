"""本机构建与复核。此入口不推送 Git、不上传安装包、不改变任何更新清单。"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import urllib.request
from pathlib import Path

import ledger
from web_patch import bundle, digest, verify_web

ROOT = Path(__file__).resolve().parents[3]
ORIGIN = "https://qywork.io/download/updates"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, encoding="utf8").strip()


def source():
    if git("status", "--porcelain", "--", ".", ":(exclude)generated"):
        raise ValueError("请先核对并提交待构建的源码")
    return git("rev-parse", "HEAD")


def directory(home, row):
    return home / row["channel"] / row["os"] / str(row["build"]) / str(row["revision"])


def endpoint(row):
    base = f"{ORIGIN}/{row['channel']}/{row['os']}"
    if row["revision"]:
        base += f"/web/{row['version']}/{row['build']}"
    return base


def verify(folder, row):
    feed = folder / "latest.json"
    data = json.loads(feed.read_text("utf8"))
    if (
        any(data.get(k) != row[k] for k in ("channel", "version", "build", "notes"))
        or data.get("commit") != row["source"]
    ):
        raise ValueError("清单与本次构建不匹配")
    files = {"latest.json": digest(feed)}
    prefix = f"{endpoint(row)}/{row['build']}/"

    def artifact(name, meta):
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.+-]*", name):
            raise ValueError("附件名不合法")
        path = folder / name
        if (
            path.is_symlink()
            or not path.is_file()
            or not path.stat().st_size
            or path.stat().st_size != meta.get("bytes")
        ):
            raise ValueError("附件缺失或长度不符")
        files[name] = digest(path)
        if files[name] != meta.get("sha256"):
            raise ValueError("附件校验失败")

    if row["kind"] == "web":
        if data.get("revision") != row["revision"] or data.get("os") != row["os"]:
            raise ValueError("界面补丁的适用范围不符")
        artifact("web.zip", data)
        verify_web(folder / "web.zip", data, row["module_key"])
    elif data.get("kind") != row["kind"] or "revision" in data:
        raise ValueError("更新类型不符")
    elif row["os"] == "android":
        if data.get("versionCode") != row["build"] or set(data["packages"]) != {"arm64-v8a", "x86_64"}:
            raise ValueError("安卓构建号或架构不符")
        for abi, item in data["packages"].items():
            name = f"qywork-{row['version']}-android-{abi}.apk"
            if item["url"] != prefix + name:
                raise ValueError("安装包地址与渠道不符")
            artifact(name, item)
    else:
        for name, meta in data["files"].items():
            artifact(name, meta)
        allowed = {prefix + name for name in data["files"]}
        platform = "darwin" if row["os"] == "macos" else row["os"]
        if (
            not allowed
            or not data["platforms"]
            or any(
                not target.startswith(platform + "-")
                or item.get("url") not in allowed
                or not item.get("signature")
                for target, item in data["platforms"].items()
            )
        ):
            raise ValueError("桌面更新目标、下载地址或签名不符")
    if feed.is_symlink() or set(files) != {p.name for p in folder.iterdir()}:
        raise ValueError("分发目录中存在非预期文件")
    if row["hashes"] and json.loads(row["hashes"]) != files:
        raise ValueError("构建后内容发生变化")
    return files


def native(env, target, tmp, row):
    def execute(*cmd):
        subprocess.run(cmd, cwd=ROOT, env=env, check=True)

    if row["os"] == "android":
        script = env.get("QYWORK_ANDROID_SIGN_SCRIPT")
        if script:
            execute(
                "powershell.exe",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(Path(script).resolve(strict=True)),
            )
        else:
            execute("bun", "run", "apps/android/scripts/build.ts", "--distribution")
        staged = tmp / "apk"
        execute("bun", "run", "apps/android/scripts/release.ts", "create", "generated/android", staged)
        execute("bun", "run", "apps/android/scripts/release.ts", "verify", staged)
        manifest = staged / "android-latest.json"
        target.mkdir()
        shutil.copyfile(manifest, target / "latest.json")
        for apk in staged.glob("*.apk"):
            shutil.copyfile(apk, target / apk.name)
    else:
        staged = tmp / "desktop"
        execute("bun", "scripts/release/local.ts", row["os"], staged)
        import_desktop(staged, target)


def import_desktop(staged, target):
    manifest = staged / "latest.json"
    target.mkdir()
    shutil.copyfile(manifest, target / "latest.json")
    for name in json.loads(manifest.read_text("utf8"))["files"]:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.+-]*", name) or (staged / name).is_symlink():
            raise ValueError("安装包文件名无效")
        shutil.copyfile(staged / name, target / name)


def check_source(db, args, version, commit):
    tags = git("tag", "--merged", "HEAD", "--list", "v*").splitlines()
    baseline = max(
        (t[1:] for t in tags if re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", t)), key=ledger.version_tuple
    )
    if args.channel == "stable" and git("branch", "--show-current") != "master":
        raise ValueError("正式渠道只能使用已核验的主分支提交")
    if args.kind == "release" and args.channel == "stable":
        tag = f"v{version}"
        if git("tag", "--list", tag):
            # 分批发行时，只允许同一提交补齐尚未交付的平台。
            if baseline != version or git("rev-parse", f"refs/tags/{tag}^{{commit}}") != commit:
                raise ValueError("发行标签与待构建提交不一致")
            published = db.execute(
                "select os from delivery where channel='stable' and kind='release' "
                "and version=? and source=? and state='published'", (version, commit)
            ).fetchall()
            if not published or any(entry["os"] == args.os for entry in published):
                raise ValueError("不能复用已发行的平台或历史标签")
            return
    ledger.check_version(args.kind, version, baseline)


def prepare(home, db, args):
    version = (ROOT / "VERSION").read_text("utf8").strip()
    commit = source()
    if os.environ.get("QYWORK_UPDATE_COMMIT", commit) != commit:
        raise ValueError("门禁通过后源码提交发生变化")
    check_source(db, args, version, commit)
    if args.kind == "release" and args.channel == "stable":
        notes = (ROOT / ".github/release-notes" / f"v{version}.md").read_text("utf8").strip()
        if args.notes is not None and args.notes.strip() != notes:
            raise ValueError("正式发行须使用当前提交的版本说明")
        args.notes = notes
    reissue = getattr(args, "reissue", None)
    if reissue is None and not args.notes:
        raise ValueError("请指定 --notes 更新说明")
    public = os.environ["QYWORK_WEB_PUBLIC_KEY"]
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    key = serialization.load_der_public_key(base64.b64decode(public, validate=True))
    if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ValueError("界面验签公钥格式无效")
    env = os.environ.copy()
    private = env.pop("QYWORK_WEB_SIGNING_KEY", None)
    if args.kind == "web" or args.os not in ("windows", "linux"):
        for name in ("TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"):
            env.pop(name, None)
    if args.kind == "web" or args.os != "android":
        env.pop("QYWORK_ANDROID_SIGNING", None)
    if args.kind == "web" and not private:
        raise ValueError("未配置界面签名密钥")
    if args.channel == "stable" or args.kind == "web":
        env.pop("QYWORK_PREVIEW_TOKEN", None)
    elif not re.fullmatch("[a-f0-9]{64}", env.get("QYWORK_PREVIEW_TOKEN", "")):
        raise ValueError("内测读取凭据未配置")
    row = ledger.reserve(
        db,
        system=args.os,
        channel=args.channel,
        version=version,
        source=commit,
        notes=args.notes.strip() if args.notes is not None else None,
        reissue=reissue,
        kind=args.kind,
        module_key=public,
        base=args.base,
        floor=args.floor,
    )
    title = version if args.kind == "release" else row["notes"].splitlines()[0]
    print(
        f"记录 {row['id']} · {row['os']} {row['channel']} {title} · 构建 {row['build']} · 界面 {row['revision']} · {commit}",
        flush=True,
    )
    if args.os == "macos" and args.kind != "web":
        print("已登记，请在本机执行 macOS 通用构建。")
        return row["id"]
    env.update(
        QYWORK_UPDATE_CHANNEL=args.channel,
        QYWORK_UPDATE_KIND=args.kind,
        QYWORK_UPDATE_NOTES=row["notes"],
        QYWORK_UPDATE_COMMIT=commit,
        QYWORK_BUILD_NUMBER=str(row["build"]),
    )
    target = directory(home, row)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=ROOT / ".tmp", prefix="delivery-") as temp:
            tmp = Path(temp)
            if args.kind == "web":
                output = tmp / "dist"
                subprocess.run(
                    ["bun", "run", "--cwd", "apps/web", "build", "--outDir", output],
                    env=env,
                    cwd=ROOT,
                    check=True,
                )
                target.mkdir()
                bundle(output, target, row, private)
            else:
                native(env, target, tmp, row)
            if source() != commit:
                raise ValueError("构建期间源码已变更")
            files = verify(target, row)
    except BaseException:
        ledger.finish(db, row["id"], None)
        raise
    ledger.finish(db, row["id"], files)
    print(f"已核验，尚未分发：{target}")
    return row["id"]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def confirm(db, row, folder):
    files = verify(folder, row)
    headers = {"Cache-Control": "no-cache"}
    if row["channel"] == "preview":
        headers["Authorization"] = "Bearer " + os.environ["QYWORK_PREVIEW_TOKEN"]
    client = urllib.request.build_opener(NoRedirect)
    for name, sha in files.items():
        suffix = name if name == "latest.json" else f"{row['revision'] or row['build']}/{name}"
        req = urllib.request.Request(f"{endpoint(row)}/{suffix}", headers=headers)
        with client.open(req, timeout=60) as src:
            if name == "latest.json":
                # 投放端规范化 JSON 排版；全字段复核，归档文件仍按原始字节验证。
                if src.status != 200 or json.loads(src.read(262145)) != json.loads(
                    (folder / name).read_bytes()
                ):
                    raise ValueError("线上清单与本机构建不一致")
                continue
            h = hashlib.sha256()
            for chunk in iter(lambda: src.read(1024 * 1024), b""):
                h.update(chunk)
            if src.status != 200 or h.hexdigest() != sha:
                raise ValueError(f"线上文件不匹配：{name}")
    if row["channel"] == "stable" and row["kind"] == "release":
        ensure_tag(row)
    if row["state"] == "verified":
        ledger.published(db, row["id"])
    print("分发清单及全部文件核对通过")


def ensure_tag(row):
    tag = f"v{row['version']}"
    if not git("tag", "--list", tag):
        try:
            git("tag", tag, row["source"])
        except subprocess.CalledProcessError:
            # 其他平台可能刚完成同一版本的线上复核。
            if not git("tag", "--list", tag):
                raise
    if git("rev-parse", f"refs/tags/{tag}^{{commit}}") != row["source"]:
        raise ValueError("本地发行标签与线上提交不一致")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    tasks = parser.add_subparsers(dest="kind", required=True)
    for kind in ("patch", "release", "web"):
        cmd = tasks.add_parser(kind)
        cmd.add_argument("channel", choices=ledger.CHANNELS)
        cmd.add_argument("os", choices=ledger.SYSTEMS)
        if kind == "patch":
            description = cmd.add_mutually_exclusive_group(required=True)
            description.add_argument("--notes")
            description.add_argument("--reissue", type=int, help="重签当前已分发的原生补丁，指定原记录号")
        else:
            cmd.add_argument("--notes", required=kind == "web")
        cmd.add_argument("--floor", type=int, default=0, help="首次接管时指定历史最高原生构建号")
        cmd.add_argument("--base", type=int, required=kind == "web", help="界面补丁对应的原生构建号")
    tasks.add_parser("history")
    for kind in ("verify", "confirm", "receive"):
        cmd = tasks.add_parser(kind)
        cmd.add_argument("id", type=int)
        if kind == "receive":
            cmd.add_argument("folder", type=Path)
    args = parser.parse_args()
    home = Path(os.getenv("QYWORK_DELIVERY_DIR") or Path.home() / ".qywork-delivery").resolve()
    if home.is_relative_to(ROOT):
        raise ValueError("构建记录及内测包必须位于源码目录之外")
    db = ledger.open_ledger(home)
    try:
        if args.kind == "history":
            for row in db.execute(
                "select id,os,channel,kind,version,patch,build,revision,source,notes,state,created,finished,published from delivery order by id desc"
            ):
                print(json.dumps(dict(row), ensure_ascii=False))
        elif args.kind in ("patch", "release", "web"):
            (ROOT / ".tmp").mkdir(exist_ok=True)
            print(json.dumps({"id": prepare(home, db, args)}))
        else:
            row = ledger.get(db, args.id)
            folder = directory(home, row)
            if args.kind == "receive":
                if row["state"] != "building" or row["os"] != "macos" or row["revision"]:
                    raise ValueError("不是待接收的 macOS 构建")
                folder.parent.mkdir(parents=True, exist_ok=True)
                with tempfile.TemporaryDirectory(dir=folder.parent) as temp:
                    staging = Path(temp) / "macos"
                    import_desktop(args.folder, staging)
                    hashes = verify(staging, row)
                    staging.rename(folder)
                ledger.finish(db, args.id, hashes)
            elif row["state"] not in ("verified", "published"):
                raise ValueError("构建未完成")
            elif args.kind == "confirm":
                confirm(db, row, folder)
            else:
                print(
                    json.dumps({"directory": str(folder), "hashes": verify(folder, row)}, ensure_ascii=False)
                )
    finally:
        db.close()


if __name__ == "__main__":
    main()
