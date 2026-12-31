"""直接在受控本地 Mac 执行，不依赖远程工作流。默认仅验证；签名、上传和分发分别授权。"""

import argparse
import os
import plistlib
import re
import subprocess
import sys
from uuid import UUID

import signing
from signing import BUNDLE, require
from version import ROOT, build_number, product_version


MANUAL = {
    'external': ('仅检查 TestFlight 外测条件，不邀请测试者', ('Ready to Submit', 'Ready to Test', 'Testing')),
    'review': ('仅检查 App Store 提审条件，不提交审核', ('Ready for Review',)),
    'release': ('仅检查手动上线条件，不发布', ('Pending Developer Release',)),
}


def arguments(argv):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    actions = parser.add_subparsers(dest='stage')
    actions.add_parser('unsigned', help='默认：本机模拟器测试和未签名设备构建，不登记正式构建号')
    descriptions = {
        'archive': '登记构建号并签名归档，不上传',
        'inspect': '核对本地归档，不发号、不上传',
        'testflight': '实际上传既有归档至 App Store Connect，不分发给测试者',
        **{name: description for name, (description, _) in MANUAL.items()},
    }
    for name, description in descriptions.items():
        stage = actions.add_parser(name, allow_abbrev=False, help=description, description=description)
        stage.add_argument('--team', required=True)
        stage.add_argument('--build', type=build_number, required=True)
        if name != 'inspect':
            stage.add_argument('--authorize', required=True, metavar=f'{name}:构建号')
        if name == 'archive':
            stage.add_argument('--profile', required=True, help='本机已安装的 App Store 描述文件 UUID')
            stage.add_argument('--last-used', help='仅首次启用时指定已核实的历史最高构建号，无历史时为 0')
        if name == 'testflight':
            stage.add_argument('--manual-distribution', action='store_true', required=True,
                               help='确认已在 App Store Connect 关闭测试组自动分发')
        if name in MANUAL:
            _, statuses = MANUAL[name]
            stage.add_argument('--status', choices=statuses, required=True)
            if name == 'external':
                stage.add_argument('--group', required=True)
            else:
                stage.add_argument('--release-mode', choices=['manual'], required=True)
    flags = [item.partition('=')[0] for item in argv if item.startswith('--')]
    if len(flags) != len(set(flags)):
        parser.error('同一参数不得重复指定')
    opts = parser.parse_args(argv or ['unsigned'])
    if opts.stage == 'unsigned':
        return opts
    require(re.fullmatch('[A-Z0-9]{10}', opts.team), '团队标识必须为 10 位大写字母或数字')
    if opts.stage != 'inspect':
        require(opts.authorize == f'{opts.stage}:{opts.build}', '授权必须与当前阶段和构建号一致')
    if opts.stage == 'archive':
        require(str(UUID(opts.profile)) == opts.profile.lower(), '描述文件 UUID 格式不正确')
        opts.profile = opts.profile.upper()
        if opts.last_used is not None:
            opts.last_used = 0 if opts.last_used == '0' else build_number(opts.last_used)
    if opts.stage == 'external':
        require(opts.group.isprintable() and opts.group.strip(), '须指定有效的外部测试组')
    return opts


def upload(data, entry, number):
    require(entry['state'] == 'archived', '本构建已尝试上传，须先在 App Store Connect 核对结果')
    signing.check_toolchain()
    archive = signing.archive_path(number)
    options = archive.parent / 'ExportOptions.plist'
    options.write_bytes(plistlib.dumps({
        'method': 'app-store-connect', 'destination': 'upload', 'teamID': data['team'],
        'signingStyle': 'manual', 'signingCertificate': 'Apple Distribution',
        'provisioningProfiles': {BUNDLE: entry['profile']},
        'manageAppVersionAndBuildNumber': False, 'uploadSymbols': False,
    }))
    # 中断时服务端可能已接收。同一构建不自动重试，也不从源码再次归档。
    entry['state'] = 'uploading'
    signing.save(data)
    try:
        signing.run('/usr/bin/xcodebuild', '-exportArchive', '-archivePath', archive,
                    '-exportOptionsPlist', options, '-exportPath', archive.parent / 'Upload')
    except (ValueError, OSError) as error:
        raise ValueError('上传未确认，请先在 App Store Connect 核对该构建，禁止重复提交') from error
    entry['state'] = 'uploaded'
    signing.save(data)
    print('上传命令成功。仍须核对 Apple 处理结果；未启动外测、提审或上线。')


def execute(opts):
    version = product_version()
    if opts.stage == 'unsigned':
        subprocess.run(['bash', 'apps/ios/check.sh'], cwd=ROOT, check=True)
        return
    require(sys.platform == 'darwin' and not os.environ.get('GITHUB_ACTIONS'),
            '分发命令仅限受控 Mac，不在 GitHub Actions 上执行')
    os.umask(0o077)
    with signing.ledger(opts.team, getattr(opts, 'last_used', None)) as data:
        if opts.stage == 'archive':
            signing.archive(data, opts.build, opts.profile)
            return
        entry = data['builds'].get(str(opts.build))
        require(entry and entry['state'] != 'reserved' and entry['version'] == version,
                '缺少该版本和构建号的有效归档')
        identity = f'{BUNDLE} {signing.display_version(entry)}（构建 {opts.build}）'
        if opts.stage in MANUAL:
            require(entry['state'] == 'uploaded', '没有成功的上传记录')
            target = f'，测试组：{opts.group}' if opts.stage == 'external' else '，手动发布'
            print(f'{identity}：{opts.stage} 参数符合要求（声明状态：{opts.status}{target}）。'
                  '未查询或更改 Apple 状态；须在 App Store Connect 人工核实并操作。')
            return
        digest = signing.check_archive(opts.build, opts.team, entry['profile'], version)
        require(digest == entry['cdhash'], '签名摘要与归档记录不一致')
        if opts.stage == 'inspect':
            print(f'{identity} 归档检查通过。记录状态：{entry["state"]}。未上传。')
        elif opts.stage == 'testflight':
            upload(data, entry, opts.build)


def main(argv):
    try:
        execute(arguments(argv))
    except BlockingIOError:
        sys.exit('已有分发操作正在执行')
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
    except ValueError as error:
        sys.exit(str(error))
    except (KeyError, TypeError, OSError, plistlib.InvalidFileException):
        sys.exit('构建记录、归档或本机工具不可用，请核对后再执行')


if __name__ == '__main__':
    main(sys.argv[1:])
