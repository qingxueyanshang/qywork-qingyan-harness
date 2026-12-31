"""按已有登记构建 macOS 通用包。签名密钥仅供本机校验和签名进程使用。"""

import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

import local_vm

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "delivery"))
import ledger
import macos
import main
from main import ROOT

DELIVERY = Path(main.__file__).parent


def check_source(db, row):
    head = main.source()
    version = (ROOT / "VERSION").read_text("ascii").strip()
    if head != row["source"] or version != row["version"] or main.git("status", "--porcelain"):
        raise ValueError("须使用与登记一致的干净提交和产品版本")
    args = SimpleNamespace(os="macos", kind=row["kind"], channel=row["channel"])
    main.check_source(db, args, version, head)
    notes = (ROOT / f".github/release-notes/v{version}.md").read_text("utf8").strip()
    if not notes or (args.kind == "release" and args.channel == "stable" and notes != row["notes"]):
        raise ValueError("版本说明为空或与正式发行登记不符")


def parameters(row, secrets):
    env = dict(
        QYWORK_UPDATE_COMMIT=row["source"],
        QYWORK_UPDATE_NOTES=row["notes"],
        QYWORK_UPDATE_KIND=row["kind"],
        QYWORK_UPDATE_CHANNEL=row["channel"],
        QYWORK_BUILD_NUMBER=str(row["build"]),
        QYWORK_WEB_PUBLIC_KEY=os.environ["QYWORK_WEB_PUBLIC_KEY"],
        QYWORK_UPDATER_PUBLIC_KEY=os.environ["QYWORK_UPDATER_PUBLIC_KEY"].strip(),
    )
    if row["channel"] == "preview":
        env["QYWORK_PREVIEW_TOKEN"] = secrets["QYWORK_PREVIEW_TOKEN"]
    request = macos.request(env, row["version"], row["source"])
    if request["module_key"] != row["module_key"] or request["notes"] != row["notes"]:
        raise ValueError("验签公钥或更新说明与登记不符")
    return env


def sign(path, signing):
    subprocess.run(
        [
            "node",
            ROOT / "apps/desktop/node_modules/@tauri-apps/cli/tauri.js",
            "signer",
            "sign",
            path,
        ],
        cwd=ROOT,
        env={**os.environ, **signing},
        check=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def prepare(db, row, work, secrets):
    check_source(db, row)
    env = parameters(row, secrets)
    signing = {
        name: secrets[name]
        for name in ("TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD")
    }
    subprocess.run(
        [
            "bun",
            "--no-env-file",
            "-e",
            'import { configuration } from "./scripts/release/local/contract.ts"; '
            "configuration(process.env, process.env.QYWORK_UPDATE_COMMIT)",
        ],
        cwd=ROOT,
        env={**os.environ, **env, **signing},
        check=True,
    )
    probe = work / "VERSION"
    probe.write_bytes((ROOT / "VERSION").read_bytes())
    sign(probe, signing)
    subprocess.run(["node", ROOT / "scripts/release/local/verify.mjs", probe], check=True)
    local_vm.build(
        ROOT,
        work,
        env,
        secrets.get("QYWORK_MACOS_PASSWORD"),
        secrets.get("QYWORK_MACOS_KEYCHAIN_PASSWORD") or secrets.get("QYWORK_MACOS_PASSWORD"),
    )
    check_source(db, row)
    bundle = work / "bundle"
    sign(bundle / "macos/QyWork.app.tar.gz", signing)
    macos.collect(row, bundle, work / local_vm.CHECKSUM, work / "result")


def build(home, key, secrets):
    if home.is_relative_to(ROOT) or not (home / "delivery.sqlite3").is_file():
        raise ValueError("须指定源码目录之外的现有登记账")
    db = ledger.open_ledger(home)
    try:
        row = ledger.get(db, key)
        if (
            row["os"] != "macos"
            or row["kind"] not in ("patch", "release")
            or row["revision"]
            or row["state"] != "building"
        ):
            raise ValueError("仅接受待构建的 macOS 原生登记")
        output = home / "review/macos" / str(row["build"])
        output.parent.mkdir(parents=True, exist_ok=True)
        # 同一登记只允许一个进程进入失败处理，避免并发调用释放在建记录。
        lock = output.with_suffix(".lock")
        lock.mkdir()
        try:
            if ledger.get(db, key)["state"] != "building" or output.exists():
                raise ValueError("登记已结束或审核目录已存在")
            with tempfile.TemporaryDirectory(dir=output.parent, prefix="work-") as tmp:
                print(f"macOS {row['version']} · 构建 {row['build']} · {row['source']}", flush=True)
                work = Path(tmp)
                prepare(db, row, work, secrets)
                (work / "result").rename(output)
            cli = [sys.executable, "-B", DELIVERY / "main.py"]
            env = dict(os.environ, QYWORK_DELIVERY_DIR=str(home))
            subprocess.run([*cli, "receive", str(key), output / "update"], env=env, check=True)
            subprocess.run([*cli, "verify", str(key)], env=env, check=True)
            print(f"已导入，未分发。审核目录：{output}")
        except BaseException:
            if ledger.get(db, key)["state"] == "building":
                ledger.finish(db, key, None)
            raise
        finally:
            lock.rmdir()
    finally:
        db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("id", type=int, help="本机登记编号，不是构建号")
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf8")
    os.environ.update(GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="file")
    names = (
        "TAURI_SIGNING_PRIVATE_KEY",
        "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
        "QYWORK_PREVIEW_TOKEN",
        "QYWORK_MACOS_PASSWORD",
        "QYWORK_MACOS_KEYCHAIN_PASSWORD",
        "QYWORK_WEB_SIGNING_KEY",
        "TAURI_SIGNING_PRIVATE_KEY_PATH",
    )
    values = {k: os.environ.pop(k) for k in names if k in os.environ}
    if "QYWORK_UPDATER_PUBLIC_KEY" in os.environ:
        os.environ["QYWORK_UPDATER_PUBLIC_KEY"] = os.environ["QYWORK_UPDATER_PUBLIC_KEY"].strip()
    directory = Path(os.getenv("QYWORK_DELIVERY_DIR") or Path.home() / ".qywork-delivery").resolve()
    build(directory, args.id, values)
