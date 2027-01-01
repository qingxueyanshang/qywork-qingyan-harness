"""产品版本只取自仓库根目录。Xcode 归档必须使用分发命令已分配的构建号。"""

import hashlib
import os
import plistlib
import re
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]


def product_version():
    text = (ROOT / 'VERSION').read_text(encoding='ascii')
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+\n?', text):
        raise ValueError('根 VERSION 必须是三段数字版本号')
    return text.rstrip('\n')


def verify_runtime(app):
    data = (app / 'Local.js').read_bytes()
    expected = (app / 'Local.js.sha256').read_text(encoding='ascii').strip()
    if (not data.startswith(f'// QyWork {product_version()}\n'.encode('ascii')) or
            hashlib.sha256(data).hexdigest() != expected):
        raise ValueError('本机执行资源或版本校验失败')
    # 归档检查不得执行包内脚本。接口可调用性由构建阶段和宿主测试分别验证。
    if 'qyLocal' not in data.decode('utf-8'):
        raise ValueError('本机执行资源缺少宿主入口')


def build_number(value):
    if not re.fullmatch(r'[1-9][0-9]*', value) or int(value) > 2**63 - 1:
        raise ValueError('构建号必须为无前导零的正整数，且能写入构建记录')
    return int(value)


if __name__ == '__main__':
    version = product_version()
    number = os.environ.get('CURRENT_PROJECT_VERSION', '')
    build_number(number)
    if os.environ['ACTION'] == 'install' and os.environ.get('QYWORK_ARCHIVE_BUILD') != number:
        raise SystemExit('签名归档必须经 apps/ios/distribute.py 分配构建号')
    template = plistlib.loads(Path(os.environ['SCRIPT_INPUT_FILE_1']).read_bytes())
    template['CFBundleShortVersionString'] = version
    Path(os.environ['SCRIPT_OUTPUT_FILE_0']).write_bytes(plistlib.dumps(template))
