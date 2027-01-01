"""在安卓构建目录准备随包解释器；只提取指定文件，不执行依赖包脚本。"""
import base64
import hashlib
import io
from pathlib import Path
import sys
import tarfile
import urllib.request


def fetch(url, expected):
    with urllib.request.urlopen(url, timeout=60) as response:
        data = response.read()
    actual = base64.b64encode(hashlib.sha512(data).digest()).decode('ascii')
    if actual != expected:
        raise ValueError(f'资源摘要不符：{url}')
    return data


def collect(name, version, integrity, paths):
    archive = fetch(f'https://registry.npmjs.org/{name}/-/{name.split("/")[-1]}-{version}.tgz', integrity)
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        return {dest: tar.extractfile('package/' + src).read() for src, dest in paths.items()}


def verify(files):
    manifest = ''.join(name + ':' + hashlib.sha256(files[name]).hexdigest() + '\n' for name in sorted(files))
    if hashlib.sha256(manifest.encode()).hexdigest() != 'da9cd5eb707fe3eef35d94d2e1205e7ba12ab6267d2b10f9635173ae8edc3a60':
        raise ValueError('Python runtime manifest mismatch')


def main(root):
    directory = root / 'python-wasi'
    if directory.exists():
        if directory.is_symlink() or any(p.is_symlink() or not p.is_file() for p in directory.iterdir()):
            raise ValueError('Python runtime directory mismatch')
        verify({p.name: p.read_bytes() for p in directory.iterdir()})
        return
    files = collect('@antonz/python-wasi', '3.12.0',
                    'HPAJPGMGRU2eBcXbOfyCnqiTUBrXNGJv0hkXaFXk6TQSRYEP2OVrdHE/JKbR2aTXe+A7uI1n42gVFOVHLGJolw==',
                    {'dist/python.wasm': 'python.wasm', 'LICENSE': 'LICENSE-wasi'})
    files.update(collect('@bjorn3/browser_wasi_shim', '0.4.2',
                         '/iHkCVUG3VbcbmEHn5iIUpIrh7a7WPiwZ3sHy4HZKZzBdSadwdddYDZAII2zBvQYV0Lfi8naZngPCN7WPHI/hA==',
                         {'LICENSE-MIT': 'LICENSE-shim', **{'dist/' + name: name for name in
                           ['wasi.js', 'wasi_defs.js', 'fd.js', 'fs_mem.js', 'debug.js']}}))
    files['LICENSE-python'] = Path(__file__).with_name('LICENSE-python.txt').read_text(encoding='utf-8').encode()
    files['NOTICE'] = b'CPython 3.12.0, Python Software Foundation, PSF License.\nPython WASI build, Copyright 2023 VMware Labs, Apache-2.0.\n@bjorn3/browser_wasi_shim 0.4.2, MIT.\n'
    verify(files)
    directory.mkdir(parents=True, exist_ok=False)
    for name, data in files.items():
        (directory / name).write_bytes(data)
    for name in sorted(files):
        print(name, len(files[name]), hashlib.sha256(files[name]).hexdigest())


if __name__ == '__main__':
    main(Path(sys.argv[1]))
