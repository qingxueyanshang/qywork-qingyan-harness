"""在独立虚拟环境准备语音合成依赖，仅下载清单中指定的模型数据。"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path


def digest(path):
    hasher = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(2**20), b''):
            hasher.update(block)
    return hasher.hexdigest()


def fetch(url, path, size, sha, report):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file() and path.stat().st_size == size and digest(path) == sha:
        return
    pending = path.with_suffix(path.suffix + '.part')
    offset = pending.stat().st_size if pending.is_file() else 0
    if offset >= size:
        offset = 0
    headers = {'Range': f'bytes={offset}-'} if offset else {}
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as res:
        if res.status == 200:
            offset = 0
        elif res.status != 206 or not res.headers.get('Content-Range', '').startswith(f'bytes {offset}-'):
            raise ValueError(f'{path.name} 下载范围不匹配')
        with pending.open('ab' if offset else 'wb') as out:
            for block in iter(lambda: res.read(2**20), b''):
                offset += len(block)
                if offset > size:
                    raise ValueError(f'{path.name} 文件过大')
                out.write(block)
                report(offset)
    if offset != size:
        raise ValueError(f'{path.name} 下载中断，重试以继续')
    if digest(pending) != sha:
        pending.unlink()
        raise ValueError(f'{path.name} 校验失败')
    pending.replace(path)


def install_packages(python, gpu):
    import venv
    if not python.exists():
        venv.create('python', with_pip=True)
    pip = [str(python), '-I', '-m', 'pip', '--isolated', '--disable-pip-version-check',
           'install', '--no-input', '--progress-bar', 'off']
    index = [] if sys.platform == 'darwin' else ['--index-url', 'https://download.pytorch.org/whl/' + ('cu128' if gpu else 'cpu')]
    subprocess.run(pip + index + ['torch==2.8.0', 'torchaudio==2.8.0'], stdout=sys.stderr, check=True)
    subprocess.run(pip + ['qwen-tts==0.1.1', 'imageio-ffmpeg'], stdout=sys.stderr, check=True)


def install(settings):
    files = settings['assets']
    total = sum(size for items in files.values() for size, _ in items.values())
    install_packages(Path(settings['python']), settings['gpu'])
    done = 0
    for variant in ('VoiceDesign', 'Base'):
        base = f'https://modelscope.cn/models/Qwen/Qwen3-TTS-12Hz-1.7B-{variant}/resolve/master/'
        for name, (size, sha) in {**files[variant], **files['shared']}.items():
            dest = Path('models') / variant / name
            if variant == 'Base' and name in files['shared']:
                # 两个型号使用同一套音频编码器与词表，文件系统支持时不重复占用空间。
                source = Path('models/VoiceDesign') / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                if dest.exists() and os.path.samefile(dest, source):
                    continue
                dest.unlink(missing_ok=True)
                try:
                    os.link(source, dest)
                except OSError:
                    shutil.copyfile(source, dest)
                continue
            fetch(base + name, dest, size, sha, lambda n: print((done + n) / total, flush=True))
            done += size
            print(done / total, flush=True)


try:
    install(json.load(sys.stdin))
except subprocess.CalledProcessError as exc:
    sys.exit(exc.returncode)
except Exception as exc:
    sys.exit(str(exc))
