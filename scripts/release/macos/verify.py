"""验证实际归档、安装镜像、两种芯片的签名及 Intel 原生启动。"""

import hashlib
import http.client
import json
import os
import plistlib
import re
import subprocess
import sys
import time
from pathlib import Path

from local_vm import CHECKSUM


def run(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def inspect(app, env, version, identity):
    team = re.search(r"\(([A-Z0-9]{10})\)$", identity)
    if not team:
        raise ValueError("Developer ID 签名身份缺少团队标识")
    plist = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    if (
        plist["CFBundleShortVersionString"] != version
        or plist["CFBundleVersion"] != env["QYWORK_BUILD_NUMBER"]
        or plist["CFBundleIdentifier"] != "dev.qywork.desktop"
        or plist["CFBundleExecutable"] != "qywork"
    ):
        raise ValueError("应用标识、版本或构建号与登记不符")
    run("codesign", "--verify", "--deep", "--strict", "--all-architectures", app)
    binaries = set()
    for path in app.rglob("*"):
        if not path.is_file() or "Mach-O" not in run("file", "-b", path):
            continue
        binaries.add(path.name)
        run("lipo", path, "-verify_arch", "arm64", "x86_64")
        run("codesign", "--verify", "--strict", "--all-architectures", path)
        for arch in ("x86_64", "arm64"):
            report = run("codesign", "-dv", "--arch", arch, path, stderr=subprocess.STDOUT)
            info = report.splitlines()
            if (
                f"Authority={identity}" not in info
                or f"TeamIdentifier={team[1]}" not in info
                or "Timestamp=" not in report
                or "(runtime)" not in report
            ):
                raise ValueError(f"{path.name} {arch} 的 Developer ID 签名或强化运行时不符")
            if path.name == "qywork":
                if "Identifier=dev.qywork.desktop" not in info:
                    raise ValueError(f"{arch} 签名标识不符")
                thin = Path(".tmp") / f"shell-{arch}"
                run("lipo", path, "-thin", arch, "-output", thin)
                data = thin.read_bytes()
                for key in (
                    "QYWORK_WEB_PUBLIC_KEY",
                    "QYWORK_UPDATER_PUBLIC_KEY",
                    "QYWORK_BUILD_NUMBER",
                ):
                    if env[key].encode() not in data:
                        raise ValueError(f"{arch} 缺少登记值：{key}")
            print(f"{path.name} {arch} Developer ID 签名已验证")
    if not {"qywork", "qy", "qy-computer-host"} <= binaries:
        raise ValueError("应用包缺少原生程序")


def launch(app, version):
    home = Path.cwd().parent / "smoke"
    home.mkdir()
    user = home.parents[2]
    profile = f'''(version 1)(allow default)(deny network-outbound (remote ip "*:*"))
                 (allow network-outbound (remote ip "localhost:*"))
                 (deny file-read* file-write* (subpath "{user}/.qywork")
                   (subpath "{user}/Library/Application Support/dev.qywork.desktop")
                   (subpath "{user}/Library/WebKit/dev.qywork.desktop"))'''
    env = dict(
        os.environ, HOME=str(home), CFFIXED_USER_HOME=str(home), QYWORK_HOME=str(home / ".qywork")
    )
    binary = app / "Contents/MacOS"
    entry = app / "Contents/Resources/sidecar/index.js"
    prefix = ["sandbox-exec", "-p", profile]
    if (
        run(*prefix, binary / "qy", "-e", "console.log(process.arch)", env=env) != "x64"
        or run(*prefix, binary / "qy", entry, "--version", env=env) != version
    ):
        raise ValueError("Intel sidecar 架构或版本不符")
    reply = run(*prefix, binary / "qy-computer-host", env=env, input='{"id":"check"}\n', timeout=15)
    if "bad_request" not in reply or "check" not in reply:
        raise ValueError("桌面控制程序未按协议响应")
    log = home / "shell.log"
    with log.open("wb") as stream:
        process = subprocess.Popen(
            [*prefix, binary / "qywork"],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=stream,
            stderr=stream,
        )
    try:
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline and process.poll() is None:
            ready = re.search(
                r"qy serve 已就绪 pid=(\d+) port=(\d+)", log.read_text(errors="replace")
            )
            if ready:
                child = run("pgrep", "-P", str(process.pid), "-f", re.escape(str(entry)))
                if ready[1] not in child.split():
                    raise ValueError("sidecar 不属于本次启动的外壳")
                conn = http.client.HTTPConnection("127.0.0.1", int(ready[2]), timeout=5)
                try:
                    conn.request("GET", "/api/health")
                    res = conn.getresponse()
                    if res.status != 200 or json.loads(res.read()).get("ok") is not True:
                        raise RuntimeError("sidecar 健康检查失败")
                finally:
                    conn.close()
                for _ in range(16):
                    if process.poll() is not None:
                        raise RuntimeError("应用启动后提前退出")
                    os.kill(int(ready[1]), 0)
                    time.sleep(0.5)
                print(f"Intel 原生启动和健康检查通过：{version}；ARM 未原生运行")
                return
            time.sleep(0.5)
        raise RuntimeError("外壳未能在 60 秒内启动 sidecar")
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(6)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        for _ in range(25):
            if (
                subprocess.run(
                    ["pgrep", "-f", re.escape(str(entry))], stdout=subprocess.DEVNULL
                ).returncode
                == 1
            ):
                break
            time.sleep(0.4)
        else:
            raise RuntimeError("测试 sidecar 未随外壳退出")


def check(job, env, signing):
    version = Path("VERSION").read_text().strip()
    original = job / "bundle/macos/QyWork.app"
    archive = original.with_name("QyWork.app.tar.gz")
    dmg = job / "bundle/dmg" / f"QyWork_{version}_universal.dmg"
    directory = job / "unpacked"
    directory.mkdir()
    run("tar", "-xzf", archive, "-C", directory)
    app = directory / "QyWork.app"
    run("diff", "-qr", original, app)
    inspect(app, env, version, signing["identity"])
    run("xcrun", "stapler", "validate", app)
    assessed = run(
        "spctl", "--assess", "--type", "execute", "--verbose=2", app, stderr=subprocess.STDOUT
    )
    if "accepted" not in assessed or "Notarized Developer ID" not in assessed:
        raise ValueError("Gatekeeper 未认可 Apple 公证")
    run("codesign", "--verify", "--strict", dmg)
    run("xcrun", "stapler", "validate", dmg)
    mount = job / "mount"
    run("hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg, input="Y\n")
    try:
        image = mount / "QyWork.app"
        run("diff", "-qr", image, app)
        run("codesign", "--verify", "--deep", "--strict", "--all-architectures", image)
        print(
            run(
                sys.executable,
                "scripts/check-bundle-licenses.py",
                app / "Contents/Resources",
                image / "Contents/Resources",
            )
        )
    finally:
        run("hdiutil", "detach", mount)
    launch(app, version)
    checksum = job / CHECKSUM
    checksum.write_text(f"{digest(dmg)}  {dmg.name}\n", "ascii")
    files = [archive, original / "Contents/Info.plist", dmg, checksum]
    hashes = {str(path.relative_to(job)): digest(path) for path in files}
    (job / "verified.json").write_text(json.dumps(hashes))
    print(f"通用更新包 SHA-256：{hashes[str(archive.relative_to(job))]}")
