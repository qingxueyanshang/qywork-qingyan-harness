"""仅通过本机回环端口连接已核实主机密钥的来宾。只传输选定提交及编译参数。"""

import hashlib
import json
import os
import re
import shlex
import subprocess
import uuid
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

CHECKSUM = "SHA256SUMS-macos-universal.txt"


def options():
    file = Path(__file__).with_name("guest.local.json")
    settings = json.loads(file.read_text("utf8")) if file.exists() else {}
    for name in ("user", "port", "fingerprint", "root", "office_python", "jobs", "signing_identity", "notary_profile"):
        value = os.getenv("QYWORK_MACOS_" + name.upper())
        if value:
            settings[name] = value
    if not settings.get("user") or not settings.get("fingerprint"):
        raise ValueError("须配置本机来宾用户名与预先核实的 SSH 主机指纹")
    return settings


def pack(root, commit, path):
    def git(*args):
        return subprocess.check_output(["git", "--no-lazy-fetch", *args], cwd=root)

    objects = {commit.encode(), git("rev-parse", commit + "^{tree}").strip()}
    for line in git("ls-tree", "-rz", "-t", commit).split(b"\0")[:-1]:
        metadata, name = line.split(b"\t", 1)
        mode, _, oid = metadata.split()
        if mode not in (b"040000", b"100644", b"100755") or re.search(
            rb"(?:^|/)(?:\.tmp|\.env(?:\..*)?|id_rsa|id_ed25519)$|\.(?:local\.json|key|pem|pfx|p12|p8|jks|keystore)$",
            name,
            re.I,
        ):
            raise ValueError(f"提交中存在不允许传输的路径：{name.decode()}")
        objects.add(oid)
    with path.open("xb") as out:
        subprocess.run(
            ["git", "--no-lazy-fetch", "pack-objects", "--stdout"],
            cwd=root,
            input=b"\n".join(sorted(objects)) + b"\n",
            stdout=out,
            check=True,
        )


@contextmanager
def connection(config, password):
    import paramiko

    class PinnedHost(paramiko.MissingHostKeyPolicy):
        def missing_host_key(self, client, hostname, key):
            if key.fingerprint != config["fingerprint"]:
                raise paramiko.SSHException("来宾 SSH 主机指纹不一致")

    key = os.getenv("QYWORK_MACOS_SSH_KEY")
    if key and Path(key).resolve().is_relative_to(Path(__file__).resolve().parents[3]):
        raise ValueError("SSH 密钥须位于源码目录外")
    with paramiko.SSHClient() as ssh:
        ssh.set_missing_host_key_policy(PinnedHost())
        ssh.connect(
            "127.0.0.1",
            port=int(config.get("port", 2222)),
            username=config["user"],
            key_filename=key,
            password=password,
            allow_agent=not (key or password),
            look_for_keys=False,
            timeout=30,
        )
        ssh.get_transport().set_keepalive(20)
        yield ssh


def execute(ssh, command, data=None):
    with ssh.get_transport().open_session() as channel:
        channel.set_combine_stderr(True)
        channel.exec_command("/bin/bash -eo pipefail -c " + shlex.quote(command))
        if data:
            channel.sendall(json.dumps(data).encode())
        channel.shutdown_write()
        for line in channel.makefile("rb"):
            print(line.decode("utf8", "replace").rstrip(), flush=True)
        if channel.recv_exit_status():
            raise RuntimeError("macOS 来宾命令失败")


@contextmanager
def workspace(ssh, sftp, config):
    home = PurePosixPath(sftp.normalize("."))
    base = PurePosixPath(sftp.normalize(str(home / config.get("root", "qywork-build"))))
    if base.parent != home or not re.fullmatch(r"[A-Za-z0-9_-]+", base.name):
        raise ValueError("构建根必须是来宾用户主目录下的独立工具目录")
    job = str(base / ("job-" + uuid.uuid4().hex))
    sftp.mkdir(job, mode=0o700)
    try:
        yield job
    finally:
        execute(ssh, "rm -rf -- " + shlex.quote(job))


def checkout(ssh, sftp, job, archive, commit):
    sftp.put(str(archive), job + "/source.pack")
    execute(
        ssh,
        f"""cd {shlex.quote(job)}
export HOME="$PWD" TMPDIR="$PWD/" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
umask 022
git init -q src
cd src
git index-pack --stdin < ../source.pack
echo {commit} > .git/shallow
git checkout -q --detach {commit}
test "$(git rev-parse HEAD)" = {commit}
test -z "$(git status --porcelain)"
""",
    )


def retrieve(sftp, job, work, version):
    files = [
        CHECKSUM,
        "bundle/macos/QyWork.app.tar.gz",
        "bundle/macos/QyWork.app/Contents/Info.plist",
        f"bundle/dmg/QyWork_{version}_universal.dmg",
    ]
    with sftp.open(job + "/verified.json", "rb") as f:
        hashes = json.load(f)
    for name in files:
        path = work / name
        path.parent.mkdir(parents=True, exist_ok=True)
        sftp.get(job + "/" + name, str(path), max_concurrent_prefetch_requests=48)
        if hashlib.sha256(path.read_bytes()).hexdigest() != hashes[name]:
            raise ValueError(f"传输摘要不一致：{name}")


def build(root, work, env, password, keychain_password=None):
    commit = env["QYWORK_UPDATE_COMMIT"]
    archive = work / "source.pack"
    pack(root, commit, archive)
    config = options()
    identity = config.get("signing_identity")
    profile = config.get("notary_profile")
    if not identity or not str(identity).startswith("Developer ID Application: ") or not profile:
        raise ValueError("须配置 macOS Developer ID 签名身份和公证钥匙串配置")
    with (
        connection(config, password) as ssh,
        ssh.open_sftp() as sftp,
        workspace(ssh, sftp, config) as job,
    ):
        checkout(ssh, sftp, job, archive, commit)
        execute(
            ssh,
            f'cd {shlex.quote(job)} && exec env -i HOME="$PWD" TMPDIR="$PWD/" '
            "PATH=/usr/bin:/bin:/usr/sbin:/sbin /usr/bin/python3 -Bu src/scripts/release/macos/guest.py",
            dict(
                compile=env,
                jobs=int(config.get("jobs", 4)),
                office=config.get("office_python", "office-venv/bin/python"),
                signing=dict(identity=identity, notary_profile=profile),
                keychain_password=keychain_password or password,
            ),
        )
        retrieve(sftp, job, work, (root / "VERSION").read_text("ascii").strip())
