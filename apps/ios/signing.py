"""在同一个受控 macOS 用户下串行登记正式构建号，核对归档中的实际签名。"""

import datetime
import fcntl
import json
import os
import plistlib
import re
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from version import ROOT, product_version, verify_runtime

sys.path.insert(0, str(ROOT / 'scripts/release/delivery'))
from installation import next_build


BUNDLE = 'dev.qywork.ios'
STORE = Path.home() / 'Library' / 'Application Support' / 'QyWork-iOS' / BUNDLE


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*args):
    # 签名工具的诊断可能包含证书身份、账号及本机路径，不转发到终端或工作流。
    result = subprocess.run(args, cwd=ROOT, capture_output=True)
    require(result.returncode == 0, f'{Path(args[0]).name} 执行失败，退出码 {result.returncode}')
    return result.stdout, result.stderr


def check_toolchain():
    xcode, _ = run('/usr/bin/xcodebuild', '-version')
    sdk, _ = run('/usr/bin/xcrun', '--sdk', 'iphoneos', '--show-sdk-version')
    major = re.match(rb'Xcode (\d+)\b', xcode)
    require(major and int(major[1]) >= 26 and int(sdk.split(b'.')[0]) >= 26,
            '分发需要 Xcode 26 和 iOS 26 SDK 或更高版本')


@contextmanager
def ledger(team, last_used):
    if not STORE.exists():
        require(last_used is not None, '没有构建记录。首次启用须核实历史最高构建号并指定 --last-used')
        STORE.mkdir(mode=0o700, parents=True)
    require(STORE.is_dir() and not STORE.is_symlink(), '构建记录目录无效')
    with (STORE / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path = STORE / 'history.json'
        if last_used is not None:
            require(not path.exists() and not any(p.name != 'lock' for p in STORE.iterdir()),
                    '不能重新初始化已有构建记录')
            data = {'team': team, 'floor': last_used, 'builds': {}}
        else:
            require(path.is_file(), '缺失构建记录，请从备份恢复')
            data = json.loads(path.read_text(encoding='utf-8'))
        require(data['team'] == team, '签名团队与构建记录不一致')
        yield data


def save(data):
    pending = STORE / 'history.tmp'
    with pending.open('w', encoding='utf-8') as file:
        json.dump(data, file, sort_keys=True)
        file.flush()
        os.fsync(file.fileno())
    os.replace(pending, STORE / 'history.json')


def archive_path(number):
    return STORE / str(number) / 'QyWork.xcarchive'


def check_archive(number, team, profile, version):
    archive = archive_path(number)
    app = archive / 'Products/Applications/QyWork.app'
    require(app.is_dir() and app.resolve() == app, '归档路径无效')
    metadata = plistlib.loads((archive / 'Info.plist').read_bytes())['ApplicationProperties']
    require(metadata['ApplicationPath'] == 'Applications/QyWork.app' and
            metadata['CFBundleIdentifier'] == BUNDLE and metadata['Team'] == team and
            metadata['CFBundleShortVersionString'] == version and metadata['CFBundleVersion'] == str(number),
            '归档元数据不符')
    info = plistlib.loads((app / 'Info.plist').read_bytes())
    require(info['CFBundleIdentifier'] == BUNDLE and info['CFBundleExecutable'] == 'QyWork', '应用标识不符')
    require(info['CFBundleShortVersionString'] == version == product_version() and
            info['CFBundleVersion'] == str(number), '产品版本或构建号不符')
    require(info['DTPlatformName'] == 'iphoneos' and int(info['DTXcode']) >= 2600 and
            re.fullmatch(r'iphoneos\d+(?:\.\d+)*', info['DTSDKName']) and
            int(info['DTSDKName'].removeprefix('iphoneos').split('.')[0]) >= 26, '归档不是符合要求的 iOS 设备构建')
    require(not any(app.rglob('*.xctest')), '归档包含测试包')
    verify_runtime(app)
    run('/usr/bin/xcrun', 'lipo', app / 'QyWork', '-verify_arch', 'arm64')
    run('/usr/bin/codesign', '--verify', '--deep', '--strict', app)
    _, signature = run('/usr/bin/codesign', '-d', '--verbose=4', app)
    fields = signature.decode().splitlines()
    require(f'TeamIdentifier={team}' in fields and f'Identifier={BUNDLE}' in fields and
            any(line.startswith('Authority=Apple Distribution:') for line in fields), '分发签名身份不符')
    digest = re.search(r'^CDHash=([a-fA-F0-9]+)$', signature.decode(), re.MULTILINE)
    require(digest, '无法取得归档签名摘要')
    raw, _ = run('/usr/bin/security', 'cms', '-D', '-i', app / 'embedded.mobileprovision')
    provision = plistlib.loads(raw)
    rights = provision['Entitlements']
    require(provision['UUID'].upper() == profile and team in provision['TeamIdentifier'] and
            rights['com.apple.developer.team-identifier'] == team and
            rights['application-identifier'] == f'{team}.{BUNDLE}' and not rights.get('get-task-allow') and
            not provision.get('ProvisionedDevices') and not provision.get('ProvisionsAllDevices') and
            provision['ExpirationDate'] > datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None),
            'App Store 描述文件不匹配、已过期或允许调试')
    return digest[1]


def display_version(entry):
    version = entry['version']
    return f"{version} · 补丁 {entry['patch']:02d}" if entry.get('patch') else version


def archive(data, number, profile):
    builds = data['builds']
    version = product_version()
    patch = sum(item['version'] == version and item['state'] != 'reserved' for item in builds.values())
    expected = next_build(version, max([data['floor'], *(int(n) for n in builds)]), patch)
    require(number == expected, f'本次归档的构建号应为 {expected}')
    destination = archive_path(number)
    require(not destination.parent.exists(), '目标归档目录已存在')
    check_toolchain()
    entry = {'version': version, 'patch': patch, 'profile': profile, 'state': 'reserved'}
    builds[str(number)] = entry
    # 先持久登记再启动签名；失败或中断的号码不再使用。
    save(data)
    destination.parent.mkdir(mode=0o700)
    team = data['team']
    run('/usr/bin/xcodebuild', '-project', 'apps/ios/QyWork.xcodeproj', '-scheme', 'QyWork',
        '-configuration', 'Release', '-destination', 'generic/platform=iOS',
        '-derivedDataPath', ROOT / '.tmp/ios/Distribution', '-archivePath', destination,
        f'CURRENT_PROJECT_VERSION={number}', f'QYWORK_ARCHIVE_BUILD={number}',
        'CODE_SIGN_STYLE=Manual', 'CODE_SIGN_IDENTITY=Apple Distribution',
        f'DEVELOPMENT_TEAM={team}', f'PROVISIONING_PROFILE_SPECIFIER={profile}', 'archive')
    entry['cdhash'] = check_archive(number, team, profile, version)
    entry['state'] = 'archived'
    save(data)
    print(f'已签名并核对 {BUNDLE} {display_version(entry)}（构建 {number}）：{destination}。未上传。')
