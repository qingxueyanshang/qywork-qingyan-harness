# 覆盖构建号保留、签名检查、分阶段授权和 Xcode 命令参数。测试不使用钥匙串或网络。
from contextlib import redirect_stderr, redirect_stdout
import datetime
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import distribute
import signing
import version

IOS = Path(__file__).resolve().parents[1]
TEAM = 'ABCDE12345'
PROFILE = '00000000-1234-1234-1234-123456789ABC'


class DistributionTests(unittest.TestCase):
    def setUp(self):
        work = IOS.parents[1] / '.tmp' / 'ios'
        work.mkdir(parents=True, exist_ok=True)
        temp = tempfile.TemporaryDirectory(dir=work)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        (self.root / 'VERSION').write_text('2.3.4\n', encoding='ascii')
        output = redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)
        self.commands = []
        self.fail_upload = False
        self.profile = {
            'UUID': PROFILE, 'TeamIdentifier': [TEAM], 'ExpirationDate': datetime.datetime(2099, 1, 1),
            'Entitlements': {'com.apple.developer.team-identifier': TEAM,
                             'application-identifier': TEAM + '.' + signing.BUNDLE},
        }
        self.identity = 'Apple Distribution: Sample'
        self.digest = 'a' * 40
        for replacement in [patch.object(signing, 'STORE', self.root / 'store'),
                            patch.object(version, 'ROOT', self.root), patch.object(signing, 'run', self.command)]:
            replacement.start()
            self.addCleanup(replacement.stop)

    def command(self, *args):
        self.commands.append(args)
        if args[1] == '-version':
            return b'Xcode 26.1\n', b''
        if args[-1] == '--show-sdk-version':
            return b'26.1\n', b''
        if args[-1] == 'archive':
            self.assertIn('CODE_SIGN_STYLE=Manual', args)
            self.assertIn('CODE_SIGN_IDENTITY=Apple Distribution', args)
            self.assertIn('DEVELOPMENT_TEAM=' + TEAM, args)
            self.assertIn('PROVISIONING_PROFILE_SPECIFIER=' + PROFILE, args)
            self.assertNotIn('-allowProvisioningUpdates', args)
            self.assertNotIn('-exportArchive', args)
            path = args[args.index('-archivePath') + 1]
            number = path.parent.name
            self.assertIn('CURRENT_PROJECT_VERSION=' + number, args)
            self.assertIn('QYWORK_ARCHIVE_BUILD=' + number, args)
            self.assertEqual(self.history()[number]['state'], 'reserved')
            app = path / 'Products/Applications/QyWork.app'
            app.mkdir(parents=True)
            common = {'CFBundleIdentifier': signing.BUNDLE, 'CFBundleVersion': number,
                      'CFBundleShortVersionString': version.product_version()}
            meta = dict(common, ApplicationPath='Applications/QyWork.app', Team=TEAM)
            (path / 'Info.plist').write_bytes(plistlib.dumps({'ApplicationProperties': meta}))
            info = dict(common, CFBundleExecutable='QyWork', DTPlatformName='iphoneos',
                        DTXcode='2610', DTSDKName='iphoneos26.1')
            (app / 'Info.plist').write_bytes(plistlib.dumps(info))
            data = f'// QyWork {version.product_version()}\nglobalThis.qyLocal = {{}};'.encode('ascii')
            (app / 'Local.js').write_bytes(data)
            (app / 'Local.js.sha256').write_text(hashlib.sha256(data).hexdigest())
            return b'', b''
        if args[1] == '-exportArchive':
            path = args[args.index('-archivePath') + 1]
            number = path.parent.name
            self.assertEqual(path, signing.archive_path(int(number)))
            self.assertEqual(self.history()[number]['state'], 'uploading')
            self.assertNotIn('archive', args)
            options = plistlib.loads(args[args.index('-exportOptionsPlist') + 1].read_bytes())
            self.assertEqual(options, {
                'destination': 'upload', 'method': 'app-store-connect', 'signingStyle': 'manual',
                'signingCertificate': 'Apple Distribution', 'teamID': TEAM,
                'provisioningProfiles': {signing.BUNDLE: PROFILE},
                'manageAppVersionAndBuildNumber': False, 'uploadSymbols': False,
            })
            if self.fail_upload:
                raise ValueError('模拟传输中断')
            return b'', b''
        if args[1] == '-d':
            fields = [f'TeamIdentifier={TEAM}', f'Identifier={signing.BUNDLE}',
                      f'Authority={self.identity}', f'CDHash={self.digest}']
            return b'', '\n'.join(fields).encode()
        if args[1] == 'cms':
            return plistlib.dumps(self.profile), b''
        if args[1] in ('lipo', '--verify'):
            return b'', b''
        self.fail(f'意外的工具调用：{args[:2]}')

    def history(self):
        return json.loads((signing.STORE / 'history.json').read_text())['builds']

    def archive(self, number=200300400, floor=41):
        with signing.ledger(TEAM, floor) as state:
            signing.archive(state, number, PROFILE)

    def stage(self, name, *options, number=200300400):
        args = [name, '--team', TEAM, '--build', str(number), *options]
        if name != 'inspect':
            args.extend(['--authorize', f'{name}:{number}'])
        with patch.object(sys, 'platform', 'darwin'), patch.dict(os.environ, GITHUB_ACTIONS=''), \
                patch.object(os, 'umask'):
            distribute.execute(distribute.arguments(args))

    def test_parameter_boundaries(self):
        base = ['--team', TEAM, '--build', '200300400']
        approve = ['--authorize', 'archive:200300400']
        archive = ['archive', *base, '--profile', PROFILE, *approve]
        send = ['testflight', *base, '--authorize', 'testflight:200300400']
        denied = [
            ['unsigned', '--build', '10'], ['unsigned', '--authorize', 'archive:10'],
            ['archive', *base, '--profile', PROFILE], ['archive', *base, *approve],
            ['archive', *base, '--profile', 'invalid', *approve],
            [*archive, '--version', '9.9.9'], [*archive, '--build', '200300401'], [*archive, '--last-used', '-1'],
            [*archive, '--manual-distribution'], ['inspect', *base, *approve], send,
            [*send, '--manual-distribution', '--profile', PROFILE],
            ['testflight', *base, *approve, '--manual-distribution'],
            ['testflight', *base, '--authorize', 'testflight:200300401', '--manual-distribution'],
            ['external', *base, '--authorize', 'external:200300400', '--status', 'Expired', '--group', 'A'],
            ['external', *base, '--authorize', 'external:200300400', '--status', 'Testing', '--group', '  '],
            ['review', *base, '--authorize', 'review:200300400', '--status', 'Ready for Review', '--release-mode', 'auto'],
            ['review', *base, '--authorize', 'release:200300400', '--status', 'Ready for Review', '--release-mode', 'manual'],
            ['release', *base, '--authorize', 'release:200300400', '--status', 'In Review', '--release-mode', 'manual'],
            ['release', *base, '--authorize', 'release:200300400', '--status', 'Pending Developer Release'],
            ['inspect', '--team', 'invalid', '--build', '200300400'], ['publish'],
        ]
        for number in ('0', '001', '-5', '+1', '1.2', ' 1', '1\n', '1e3', '一', '9223372036854775808'):
            denied.append(['inspect', '--team', TEAM, '--build', number])
        for args in denied:
            with self.subTest(args=args), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
                distribute.main(args)
            self.assertNotEqual(error.exception.code, 0)
        self.assertEqual(self.commands, [])
        self.assertFalse(signing.STORE.exists())

    def test_unsigned_by_default_and_github_cannot_sign(self):
        with patch.object(subprocess, 'run') as run:
            distribute.main([])
            run.assert_called_once_with(['bash', 'apps/ios/check.sh'], cwd=distribute.ROOT, check=True)
        opts = distribute.arguments(['archive', '--team', TEAM, '--profile', PROFILE, '--build', '200300400',
                                     '--authorize', 'archive:200300400', '--last-used', '41'])
        with patch.object(sys, 'platform', 'darwin'), patch.dict(os.environ, GITHUB_ACTIONS='true'):
            with self.assertRaisesRegex(ValueError, 'GitHub Actions'):
                distribute.execute(opts)
        self.assertFalse(signing.STORE.exists())
        self.assertEqual(self.commands, [])

    def test_separate_upload_of_existing_archive_and_manual_checks(self):
        self.stage('archive', '--profile', PROFILE, '--last-used', '41')
        self.stage('inspect')
        self.assertEqual(self.history()['200300400']['state'], 'archived')
        self.assertFalse(any('-exportArchive' in args for args in self.commands))
        with self.assertRaisesRegex(ValueError, '上传记录'):
            self.stage('external', '--status', 'Testing', '--group', 'Sample')
        self.stage('testflight', '--manual-distribution')
        self.assertEqual(self.history()['200300400']['state'], 'uploaded')
        with self.assertRaisesRegex(ValueError, '已尝试上传'):
            self.stage('testflight', '--manual-distribution')
        self.assertEqual(sum(args[-1] == 'archive' for args in self.commands), 1)
        self.assertEqual(sum(args[1] == '-exportArchive' for args in self.commands), 1)
        self.commands.clear()
        self.stage('external', '--status', 'Ready to Submit', '--group', '外部测试')
        self.stage('review', '--status', 'Ready for Review', '--release-mode', 'manual')
        self.stage('release', '--status', 'Pending Developer Release', '--release-mode', 'manual')
        self.assertEqual(self.commands, [])
        self.assertEqual(self.history()['200300400']['state'], 'uploaded')

    def test_same_version_testflight_uses_distinct_registered_archives(self):
        self.stage('archive', '--profile', PROFILE, '--last-used', '41')
        self.stage('testflight', '--manual-distribution')
        self.digest = 'b' * 40
        self.stage('archive', '--profile', PROFILE, number=200300401)
        self.assertEqual(self.history()['200300400']['state'], 'uploaded')
        self.assertEqual(self.history()['200300401']['state'], 'archived')
        self.stage('inspect', number=200300401)
        self.stage('testflight', '--manual-distribution', number=200300401)
        self.assertEqual([(key, entry['version'], entry['state'], entry['cdhash'])
                          for key, entry in self.history().items()], [
            ('200300400', '2.3.4', 'uploaded', 'a' * 40), ('200300401', '2.3.4', 'uploaded', 'b' * 40),
        ])
        uploads = [args[args.index('-archivePath') + 1] for args in self.commands if '-exportArchive' in args]
        self.assertEqual(uploads, [signing.archive_path(200300400), signing.archive_path(200300401)])

    def test_upload_uncertainty_does_not_retry(self):
        self.archive()
        self.fail_upload = True
        with self.assertRaisesRegex(ValueError, '上传未确认'):
            self.stage('testflight', '--manual-distribution')
        self.assertEqual(self.history()['200300400']['state'], 'uploading')
        with self.assertRaisesRegex(ValueError, '已尝试上传'):
            self.stage('testflight', '--manual-distribution')
        self.assertEqual(sum(args[1] == '-exportArchive' for args in self.commands), 1)

    def test_upload_rechecks_current_version_profile_and_signature(self):
        self.archive()
        self.digest = 'b' * 40
        with self.assertRaisesRegex(ValueError, '签名摘要'):
            self.stage('testflight', '--manual-distribution')
        self.profile['ExpirationDate'] = datetime.datetime(2001, 1, 1)
        with self.assertRaisesRegex(ValueError, '描述文件'):
            self.stage('testflight', '--manual-distribution')
        (self.root / 'VERSION').write_text('2.3.5\n')
        with self.assertRaisesRegex(ValueError, '缺少'):
            self.stage('testflight', '--manual-distribution')
        self.assertFalse(any('-exportArchive' in args for args in self.commands))

    def test_existing_higher_install_number_is_not_reset(self):
        (self.root / 'VERSION').write_text('0.4.35\n')
        with self.assertRaisesRegex(ValueError, '403599'):
            self.archive(403500, 403598)
        self.archive(403599, 403598)
        with self.assertRaisesRegex(ValueError, '两位安装批次'):
            self.archive(403600, None)
        (self.root / 'VERSION').write_text('0.4.36\n')
        self.archive(403600, None)
        self.assertEqual(list(self.history()), ['403599', '403600'])

    def test_archive_migrates_legacy_number_without_changing_public_count(self):
        (self.root / 'VERSION').write_text('0.4.35\n')
        with signing.ledger(TEAM, 0) as data:
            data['builds']['100001'] = {'version': '0.4.35', 'state': 'uploaded', 'patch': 0}
            signing.save(data)
        self.archive(403501, None)
        self.assertEqual(self.history()['100001']['state'], 'uploaded')
        self.assertEqual(signing.display_version(self.history()['403501']), '0.4.35 · 补丁 01')

    def test_number_is_global_and_reserved_before_signing(self):
        with self.assertRaises(ValueError):
            self.archive(41)
        self.archive()
        for number in (200300400, 41):
            with self.assertRaises(ValueError):
                self.archive(number, None)
        with self.assertRaises(ValueError):
            self.archive(200300401, 0)
        self.archive(200300401, None)
        (self.root / 'VERSION').write_text('2.3.5\n')
        with self.assertRaises(ValueError):
            self.archive(200300401, None)
        self.archive(200300500, None)
        self.assertEqual([r['version'] for r in self.history().values()], ['2.3.4', '2.3.4', '2.3.5'])
        self.assertEqual([signing.display_version(r) for r in self.history().values()],
                         ['2.3.4', '2.3.4 · 补丁 01', '2.3.5'])
        self.assertFalse(any('-exportArchive' in args for args in self.commands))

    def test_concurrent_writer_and_reset_are_denied(self):
        with self.assertRaises(ValueError):
            self.archive(floor=None)
        with signing.ledger(TEAM, 41):
            with self.assertRaises(BlockingIOError):
                self.archive()
        self.archive()
        with self.assertRaises(ValueError):
            with signing.ledger('OTHER12345', None):
                self.fail('不应接受不同的团队')
        (signing.STORE / 'history.json').unlink()
        with self.assertRaises(ValueError):
            self.archive(200300400, 0)

    def test_invalid_archive_does_not_free_its_number(self):
        self.identity = 'Apple Development: Example'
        with self.assertRaisesRegex(ValueError, '签名身份'):
            self.archive()
        self.assertEqual(self.history()['200300400']['state'], 'reserved')
        with self.assertRaisesRegex(ValueError, '本次归档的构建号'):
            self.archive(200300400, None)
        self.identity = 'Apple Distribution: Sample'
        self.profile['ProvisionedDevices'] = ['example']
        with self.assertRaisesRegex(ValueError, '描述文件'):
            self.archive(200300401, None)

    def test_unsigned_shell_with_simulated_tools(self):
        ios = self.root / 'apps' / 'ios'
        ios.mkdir(parents=True)
        for name in ('check.sh', 'version.py', 'distribute.py', 'signing.py'):
            shutil.copyfile(IOS / name, ios / name)
        numbering = Path('scripts/release/delivery/installation.py')
        (self.root / numbering).parent.mkdir(parents=True)
        shutil.copyfile(IOS.parents[1] / numbering, self.root / numbering)
        tools = self.root / 'bin'
        tools.mkdir()
        for name in ('xcodebuild', 'xcrun', 'plutil', 'bun'):
            command = tools / name
            command.write_text('''#!/bin/bash
set -eu
printf '%s %s\\n' "${0##*/}" "$*" >> commands
case "${0##*/}:$1" in
  xcrun:simctl) echo '{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-18-4":[{"name":"iPhone","udid":"test-id","isAvailable":true}]}}' ;;
  bun:apps/ios/build-local.ts)
    printf '// QyWork %s\\nglobalThis.qyLocal = {};' "$(cat VERSION)" > "$2" ;;
  xcodebuild:-project)
    if [[ "$*" == *' build' ]]; then
      product=Release-iphoneos
    else
      product=Debug-iphonesimulator
    fi
    app=.tmp/ios/DerivedData/Build/Products/$product/QyWork.app
    mkdir -p "$app"
    cp .tmp/ios/Local.js "$app/Local.js"
    if [[ "${STALE_PRODUCT:-}" == "$product" ]]; then echo '// stale' >> "$app/Local.js"; fi
    python3 -c 'import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$app/Local.js" > "$app/Local.js.sha256"
    touch "$app/QyWork"
    chmod +x "$app/QyWork" ;;
  plutil:-extract)
    if [[ "$2" == CFBundleIdentifier ]]; then echo dev.qywork.ios; else cat VERSION; fi ;;
esac
''')
            command.chmod(0o700)
        env = dict(os.environ, PATH=f'{tools}:{os.environ["PATH"]}', HOME=str(self.root))
        result = subprocess.run(['bash', 'apps/ios/check.sh', 'archive'], cwd=self.root, env=env, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / 'commands').exists())
        subprocess.run([sys.executable, '-B', 'apps/ios/distribute.py', 'unsigned'],
                       cwd=self.root, env=env, check=True)
        self.assertFalse((self.root / 'Library/Application Support/QyWork-iOS').exists())
        calls = (self.root / 'commands').read_text()
        self.assertIn('platform=iOS Simulator,id=test-id -parallel-testing-enabled NO test', calls)
        self.assertIn('generic/platform=iOS CODE_SIGNING_ALLOWED=NO build', calls)
        self.assertIn('-verify_arch arm64', calls)
        self.assertNotRegex(calls, r'archive|exportArchive|upload|DEVELOPMENT_TEAM')
        for product in ('Debug-iphonesimulator', 'Release-iphoneos'):
            result = subprocess.run(['bash', 'apps/ios/check.sh'], cwd=self.root,
                                    env=dict(env, STALE_PRODUCT=product), capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(product.encode(), result.stdout + result.stderr)

    def test_runtime_rejects_missing_entry_even_with_matching_digest(self):
        for data in (b'// QyWork 2.3.4\n', b'// QyWork 2.3.4\nvoid 0;', b'// QyWork 2.3.4\nqyLocal\xff'):
            (self.root / 'Local.js').write_bytes(data)
            (self.root / 'Local.js.sha256').write_text(hashlib.sha256(data).hexdigest())
            with self.assertRaises(ValueError):
                version.verify_runtime(self.root)

    def test_runtime_rejects_modified_bytes_and_stale_version(self):
        data = b'// QyWork 2.3.4\nglobalThis.qyLocal = {};'
        source = self.root / 'Local.js'
        source.write_bytes(data)
        (self.root / 'Local.js.sha256').write_text(hashlib.sha256(data).hexdigest())
        version.verify_runtime(self.root)
        source.write_bytes(data + b'changed')
        with self.assertRaises(ValueError):
            version.verify_runtime(self.root)
        source.write_bytes(data)
        (self.root / 'VERSION').write_text('2.3.5')
        with self.assertRaises(ValueError):
            version.verify_runtime(self.root)

    def test_xcode_build_phase_reads_only_root_version(self):
        env = dict(os.environ, SCRIPT_INPUT_FILE_1=str(IOS / 'Controller/Info.plist'),
                   SCRIPT_OUTPUT_FILE_0=str(self.root / 'out.plist'), CURRENT_PROJECT_VERSION='42',
                   MARKETING_VERSION='99.99.99', ACTION='install', QYWORK_ARCHIVE_BUILD='')
        phase = [sys.executable, '-B', str(IOS / 'version.py')]
        result = subprocess.run(phase, env=env, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        for action, reserved in [('install', '42'), ('build', '')]:
            subprocess.run(phase, env=dict(env, ACTION=action, QYWORK_ARCHIVE_BUILD=reserved), check=True)
            actual = plistlib.loads((self.root / 'out.plist').read_bytes())
            self.assertEqual(actual['CFBundleShortVersionString'], (IOS.parents[1] / 'VERSION').read_text().strip())
            self.assertEqual(actual['CFBundleVersion'], '$(CURRENT_PROJECT_VERSION)')
        (self.root / 'VERSION').write_text('2.3.4\n2.3.5')
        with self.assertRaises(ValueError):
            version.product_version()


class WorkflowTests(unittest.TestCase):
    def test_workflow_has_no_distribution_path(self):
        text = (IOS.parents[1] / '.github/workflows/ios.yml').read_text(encoding='utf-8')
        self.assertIn('branches: [verify/ios-controller]', text)
        self.assertIn('workflow_dispatch:', text)
        self.assertRegex(text, r'(?m)^  workflow_call:\n(?=  \w|\n|\w)')
        self.assertNotRegex(text, r'(?m)^\s*secrets:')
        self.assertIn('contents: read', text)
        self.assertIn('default: unsigned', text)
        self.assertIn("github.event_name == 'push' || !inputs.action || inputs.action == 'unsigned'", text)
        self.assertIn('run: bash apps/ios/check.sh', text)
        self.assertNotRegex(text, r'secrets\.|distribute\.py|exportArchive|self-hosted|upload-artifact|contents: write')

    def test_reusable_workflow_runs_unsigned_without_inputs(self):
        text = (IOS.parents[1] / '.github/workflows/ios.yml').read_text(encoding='utf-8')
        # 调用方的事件名可以是 workflow_dispatch，复用时不依赖事件名判定空输入。
        before = text.split('run: bash apps/ios/check.sh')[0]
        condition = before.split('if: ')[-1].strip()
        self.assertIn('!inputs.action', condition.split(' || '))
        self.assertNotIn('github.event.inputs', text)
        self.assertNotIn('secrets: inherit', text)
