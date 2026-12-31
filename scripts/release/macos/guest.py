"""在独立检出目录中构建。门禁和编译缓存按渠道隔离，通用应用和镜像不入缓存。"""

import fcntl
import json
import os
import platform
import plistlib
import pwd
import resource
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

import verify

INTEL = "x86_64-apple-darwin"
ARM = "aarch64-apple-darwin"
SHELL = "apps/desktop/src-tauri/Cargo.toml"
WORKER = "apps/desktop/native/computer-host/Cargo.toml"
BIN = Path("apps/desktop/src-tauri/bin")
OFFLINE = [
    "sandbox-exec",
    "-p",
    '(version 1)(allow default)(deny network-outbound (remote ip "*:*"))',
]


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def environment(job, options):
    base = job.parent
    if platform.system() != "Darwin" or platform.machine() != "x86_64" or options["jobs"] < 1:
        raise ValueError("需要 Intel macOS 来宾和正整数编译并发数")
    office = base / options["office"]
    if not office.parent.resolve().is_relative_to(base) or not office.is_file():
        raise ValueError("请在来宾独立工具目录下配置 Office 虚拟环境")
    os.umask(0o022)
    _, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    resource.setrlimit(resource.RLIMIT_NOFILE, (min(8192, hard) if hard > 0 else 8192, hard))
    (job / "tmp").mkdir()
    (job / "home").mkdir()
    (job / "home/Library").mkdir()
    (job / "home/Library/Keychains").symlink_to(
        Path(pwd.getpwuid(os.getuid()).pw_dir) / "Library/Keychains", target_is_directory=True
    )
    os.environ.update(
        PATH=f"{base}/tools/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        HOME=str(job / "home"),
        TMPDIR=f"{job}/tmp/",
        TMP=str(job / "tmp"),
        TEMP=str(job / "tmp"),
        LANG="en_US.UTF-8",
        LC_ALL="en_US.UTF-8",
        CI="true",
        PYTHONDONTWRITEBYTECODE="1",
        QYWORK_HOME=str(job / "home/.qywork"),
        QYWORK_TEST_PYTHON=str(office),
        GIT_CONFIG_NOSYSTEM="1",
        GIT_ALLOW_PROTOCOL="file",
        GIT_NO_LAZY_FETCH="1",
        CARGO_HOME=str(base / "cargo"),
        CARGO_NET_OFFLINE="true",
        CARGO_BUILD_JOBS=str(options["jobs"]),
        BUN_INSTALL_CACHE_DIR=str(base / "home/.bun/install/cache"),
        BUN_DISABLE_TELEMETRY="1",
        BUN_DISABLE_UPGRADE_CHECK="1",
        PIP_NO_INDEX="1",
        PIP_DISABLE_PIP_VERSION_CHECK="1",
    )
    os.chdir(job / "src")
    env = options["compile"]
    if output("git", "rev-parse", "HEAD") != env["QYWORK_UPDATE_COMMIT"]:
        raise ValueError("检出提交与登记不符")
    os.environ["QYWORK_UPDATER_PUBLIC_KEY"] = env["QYWORK_UPDATER_PUBLIC_KEY"]
    cache = base / "cache" / env["QYWORK_UPDATE_CHANNEL"]
    cache.mkdir(parents=True, exist_ok=True, mode=0o700)
    return cache


def dependencies(base, cache):
    version = output("bun", "--version")
    if json.loads(Path("package.json").read_text())["packageManager"] != f"bun@{version}":
        raise ValueError("来宾 Bun 与项目版本不符")
    if f"host: {INTEL}" not in output("rustc", "-vV").splitlines():
        raise ValueError("Rust 宿主与来宾架构不符")
    for target in (INTEL, ARM):
        if not Path(output("rustc", "--print", "target-libdir", "--target", target)).is_dir():
            raise ValueError(f"缺少 Rust 标准库：{target}")
    print(
        f"macOS {platform.mac_ver()[0]} · Bun {version} · {output('rustc', '-V')} · Node {output('node', '-v')}"
    )
    run("python", "--version")
    run("node", "-e", "if (+process.versions.node.split('.')[0] < 22) process.exit(1)")
    for folder in (
        "cargo-gate",
        "cargo-target/debug",
        "cargo-target/release",
        "cargo-target/computer-host",
        f"cargo-target/{INTEL}",
        f"cargo-target/{ARM}",
    ):
        dest = cache / folder
        dest.mkdir(parents=True, exist_ok=True)
        link = Path(".tmp") / folder
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(dest, target_is_directory=True)
    run(*OFFLINE, "bun", "install", "--frozen-lockfile", "--offline", "--backend=copyfile")
    python = os.environ["QYWORK_TEST_PYTHON"]
    run(python, "packages/runtime/office/install.py", "--no-index", "--quiet")
    run(python, "-m", "pip", "check")
    BIN.mkdir(exist_ok=True)
    arm = BIN / f"qy-{ARM}"
    with tarfile.open(base / "bun-darwin-aarch64.tgz", "r:gz") as package:
        meta = json.load(package.extractfile("package/package.json"))
        if meta["name"] != "@oven/bun-darwin-aarch64" or meta["version"] != version:
            raise ValueError("ARM 运行时与构建版本不一致")
        with arm.open("xb") as f:
            shutil.copyfileobj(package.extractfile("package/bin/bun"), f)
    arm.chmod(0o755)
    for path, arch in ((base / "tools/bin/bun", "x86_64"), (arm, "arm64")):
        run("lipo", path, "-verify_arch", arch)
        run("codesign", "--verify", "--strict", path)


def gate():
    print("Intel：构建 sidecar 并执行完整门禁")
    run("bun", "run", "build:agent")
    with Path(".tmp/gate.log").open("w") as log:
        result = subprocess.run(["bun", "run", "gate"], stdout=log, stderr=subprocess.STDOUT)
    lines = Path(".tmp/gate.log").read_text(errors="replace").splitlines()
    if result.returncode:
        print("\n".join(lines[-80:]))
        result.check_returncode()
    for line in lines:
        if line.startswith(("Ran ", "OK", "test result:", "自检通过")) or line.endswith(
            (" pass", " fail", " skip")
        ):
            print(line)
    print("ARM：交叉检查并链接测试程序，不执行原生测试")
    for manifest in (SHELL, WORKER):
        args = ["--locked", "--manifest-path", manifest, "--target", ARM]
        if manifest == SHELL:
            args += ["--target-dir", ".tmp/cargo-gate"]
        run("cargo", "check", "--all-targets", *args)
        run("cargo", "test", "--no-run", *args)


def merge():
    for target in (INTEL, ARM):
        directory = Path(".tmp/cargo-target/computer-host")
        run(
            "cargo",
            "build",
            "--release",
            "--locked",
            "--manifest-path",
            WORKER,
            "--target",
            target,
            "--target-dir",
            directory,
        )
        shutil.copy(
            directory / target / "release/qy-computer-host", BIN / f"qy-computer-host-{target}"
        )
    for name in ("qy", "qy-computer-host"):
        path = BIN / f"{name}-universal-apple-darwin"
        run("lipo", "-create", "-output", path, BIN / f"{name}-{INTEL}", BIN / f"{name}-{ARM}")
        run("lipo", path, "-verify_arch", "arm64", "x86_64")


def settings(env, signing):
    run(
        "textutil",
        "-convert",
        "rtf",
        "-format",
        "txt",
        "-inputencoding",
        "UTF-8",
        "-output",
        ".tmp/LICENSE.rtf",
        "LICENSE",
    )
    run(
        "textutil",
        "-convert",
        "txt",
        "-encoding",
        "UTF-8",
        "-output",
        ".tmp/LICENSE.txt",
        ".tmp/LICENSE.rtf",
    )
    if Path(".tmp/LICENSE.txt").read_text("utf-8-sig").rstrip("\n") != Path(
        "LICENSE"
    ).read_text().rstrip("\n"):
        raise ValueError("DMG 许可文本不一致")
    entitlements = Path(".tmp/entitlements.plist").resolve()
    entitlements.write_bytes(
        plistlib.dumps(
            {
                "com.apple.security.cs.allow-jit": True,
                "com.apple.security.cs.allow-unsigned-executable-memory": True,
                "com.apple.security.cs.disable-library-validation": True,
            }
        )
    )
    config = {
        "bundle": {
            "createUpdaterArtifacts": True,
            "macOS": {
                "bundleVersion": env["QYWORK_BUILD_NUMBER"],
                "signingIdentity": signing["identity"],
                "hardenedRuntime": True,
                "entitlements": str(entitlements),
            },
            "licenseFile": "../../../.tmp/LICENSE.rtf",
        },
        "plugins": {"updater": {"pubkey": env["QYWORK_UPDATER_PUBLIC_KEY"]}},
    }
    Path(".tmp/updater-config.json").write_text(json.dumps(config))


def package(env):
    print("编译 universal-apple-darwin，Developer ID 签署应用并生成 DMG 和更新归档")
    # Tauri 先生成归档，再请求更新私钥。只接受归档完成后的指定错误，更新包签名在 Windows 执行。
    cmd = [
        *OFFLINE,
        "bun",
        "run",
        "--cwd",
        "apps/desktop",
        "tauri",
        "build",
        "--ci",
        "--target",
        "universal-apple-darwin",
        "--bundles",
        "app,dmg",
        "--config",
        "../../.tmp/updater-config.json",
        "--",
        "--locked",
    ]
    with subprocess.Popen(
        cmd, env={**os.environ, **env}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
    ) as process:
        bundled = missing = False
        for line in process.stdout:
            if "QyWork.app.tar.gz (updater)" in line:
                bundled = True
            if bundled and "A public key has been found, but no private key." in line:
                missing = True
            if not missing:
                print(line.rstrip().replace(env.get("QYWORK_PREVIEW_TOKEN", "\0"), "[已隐藏]"))
        if process.wait() != 1 or not missing:
            raise RuntimeError("打包未到达独立更新签名步骤")
    print("应用签名与归档完成，待 Apple 公证，更新签名待本机执行")


def notarize(path, profile):
    result = subprocess.run(
        [
            "xcrun",
            "notarytool",
            "submit",
            str(path),
            "--keychain-profile",
            profile,
            "--wait",
            "--output-format",
            "json",
        ],
        capture_output=True,
        text=True,
    )
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError:
        payload = {}
    if result.returncode or payload.get("status") != "Accepted":
        detail = payload.get("status") or result.stderr.strip() or f"退出码 {result.returncode}"
        raise RuntimeError(f"Apple 公证未通过：{path.name} · {detail}")
    print(f"Apple 公证通过：{path.name} · {payload.get('id')}")


def staple(path):
    run("xcrun", "stapler", "staple", str(path))
    run("xcrun", "stapler", "validate", str(path))


def seal(options):
    identity = options["signing"]["identity"]
    profile = options["signing"]["notary_profile"]
    version = Path("VERSION").read_text().strip()
    bundle = Path(".tmp/cargo-target/universal-apple-darwin/release/bundle")
    app = bundle / "macos/QyWork.app"
    archive = app.with_name("QyWork.app.tar.gz")
    dmg = bundle / "dmg" / f"QyWork_{version}_universal.dmg"
    zip = Path(".tmp/QyWork-app.zip")
    run("ditto", "-c", "-k", "--keepParent", str(app), str(zip))
    notarize(zip, profile)
    staple(app)
    subprocess.run(
        ["tar", "-czf", str(archive), "-C", str(app.parent), app.name],
        check=True,
        env={**os.environ, "COPYFILE_DISABLE": "1"},
    )
    rw = Path(".tmp/QyWork-rw.dmg")
    mount = Path(".tmp/QyWork-mount")
    run("hdiutil", "convert", str(dmg), "-format", "UDRW", "-o", str(rw))
    mount.mkdir()
    run(
        "hdiutil",
        "attach",
        str(rw),
        "-nobrowse",
        "-readwrite",
        "-mountpoint",
        str(mount),
        input=b"Y\n",
    )
    try:
        target = mount / "QyWork.app"
        if target.exists():
            shutil.rmtree(target)
        run("ditto", str(app), str(target))
    finally:
        run("hdiutil", "detach", str(mount))
    run("hdiutil", "convert", str(rw), "-format", "UDZO", "-o", str(dmg), "-ov")
    run("codesign", "--force", "--timestamp", "--sign", identity, str(dmg))
    notarize(dmg, profile)
    staple(dmg)


def main():
    job = Path.cwd()
    options = json.load(sys.stdin)
    env = options["compile"]
    if options.get("keychain_password"):
        keychain = Path(pwd.getpwuid(os.getuid()).pw_dir) / "Library/Keychains/login.keychain-db"
        run("security", "unlock-keychain", "-p", options["keychain_password"], str(keychain))
    cache = environment(job, options)
    with (cache / "build.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        dependencies(job.parent, cache)
        gate()
        merge()
        settings(env, options["signing"])
        package(env)
        seal(options)
        run("git", "diff", "--exit-code", "--quiet", "HEAD")
        Path(".tmp/cargo-target/universal-apple-darwin/release/bundle").rename(job / "bundle")
        verify.check(job, env, options["signing"])


if __name__ == "__main__":
    main()
