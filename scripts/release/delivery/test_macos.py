"""覆盖 macOS 登记构建、通用更新包与审核附件隔离、登记账接收和验签失败。"""

import base64
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import ledger
import macos
import main

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "macos"))
import build


class MacPatch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.output = self.work / "delivery"
        self.update = self.output / "update"
        self.db = ledger.open_ledger(self.work)
        self.addCleanup(self.db.close)
        self.env = {
            "QYWORK_UPDATE_KIND": "patch",
            "QYWORK_UPDATE_CHANNEL": "preview",
            "QYWORK_UPDATE_COMMIT": "a" * 40,
            "QYWORK_BUILD_NUMBER": "100200301",
            "QYWORK_WEB_PUBLIC_KEY": base64.b64encode(b"a" * 91).decode(),
            "QYWORK_UPDATE_NOTES": "补丁\n第二行",
        }
        self.row = macos.request(self.env, "1.2.3", "a" * 40)
        self.bundle = self.work / "bundle"
        self.info = self.bundle / "macos/QyWork.app/Contents/Info.plist"
        self.info.parent.mkdir(parents=True)
        self.info.write_bytes(
            plistlib.dumps(dict(CFBundleShortVersionString="1.2.3", CFBundleVersion="100200301"))
        )
        (self.bundle / "macos/QyWork.app.tar.gz").write_bytes(b"universal")
        (self.bundle / "macos/QyWork.app.tar.gz.sig").write_bytes(b"signature\n")
        (self.bundle / "dmg").mkdir()
        (self.bundle / "dmg/QyWork_1.2.3_universal.dmg").write_bytes(b"disk image")
        self.checksum = self.work / "SHA256SUMS-macos-universal-unsigned.txt"
        dmg = self.bundle / "dmg/QyWork_1.2.3_universal.dmg"
        self.checksum.write_text(f"{macos.digest(dmg)}  {dmg.name}\n", "ascii")

    def test_rejects_incomplete_patch_and_wrong_commit(self):
        for name, value in (
            ("QYWORK_UPDATE_KIND", "github-release"),
            ("QYWORK_UPDATE_CHANNEL", "other"),
            ("QYWORK_UPDATE_COMMIT", "b" * 40),
            ("QYWORK_WEB_PUBLIC_KEY", ""),
            ("QYWORK_UPDATE_NOTES", "  "),
            ("QYWORK_UPDATE_NOTES", "说明" * 3000),
            *(
                ("QYWORK_BUILD_NUMBER", n)
                for n in ("0", "001", "-1", "1.0", "100001", "100200400", "2100000001")
            ),
        ):
            with self.subTest(name=name), self.assertRaises(ValueError):
                macos.request({**self.env, name: value}, "1.2.3", "a" * 40)
        for commit in ("A" * 40, "a" * 39, "g" * 40):
            with self.assertRaises(ValueError):
                macos.request(dict(self.env, QYWORK_UPDATE_COMMIT=commit), "1.2.3", commit)

    def test_same_number_patch_received_without_publication(self):
        row = ledger.reserve(
            self.db,
            system="macos",
            channel="preview",
            kind="patch",
            version="1.2.3",
            source="a" * 40,
            notes="补丁\n第二行",
            module_key=self.env["QYWORK_WEB_PUBLIC_KEY"],
            floor=int(self.env["QYWORK_BUILD_NUMBER"]) - 1,
        )
        self.env["QYWORK_UPDATE_NOTES"] = row["notes"]
        self.row = macos.request(self.env, row["version"], row["source"])
        self.assertEqual(self.row["notes"].splitlines()[0], "1.2.3 · 补丁 01")
        with patch.object(subprocess, "run") as check:
            macos.collect(self.row, self.bundle, self.checksum, self.output)
            self.assertEqual(check.call_args.args[0][-1], self.update / macos.ARCHIVE)
        data = json.loads((self.update / "latest.json").read_text("utf8"))
        self.assertEqual(
            data["platforms"],
            {
                f"darwin-{arch}": {
                    "url": "https://qywork.io/download/updates/preview/macos/100200301/QyWork_universal.app.tar.gz",
                    "signature": "signature",
                }
                for arch in ("x86_64", "aarch64")
            },
        )
        self.assertEqual(set(data["files"]), {macos.ARCHIVE})
        self.assertEqual({p.name for p in self.update.iterdir()}, {"latest.json", macos.ARCHIVE})
        self.assertEqual(
            {p.name for p in (self.output / "review").iterdir()},
            {macos.ARCHIVE + ".sig", self.checksum.name, "QyWork_1.2.3_universal.dmg"},
        )
        target = self.work / "received"
        main.import_desktop(self.update, target)
        ledger.finish(self.db, row["id"], main.verify(target, row))
        record = ledger.get(self.db, row["id"])
        self.assertEqual(record["state"], "verified")
        (target / macos.ARCHIVE).write_bytes(b"modified!")
        with self.assertRaises(ValueError):
            main.verify(target, record)

    def test_registered_release_uses_its_own_version_and_channel(self):
        env = dict(self.env, QYWORK_UPDATE_KIND="release", QYWORK_UPDATE_CHANNEL="stable")
        row = macos.request(env, "1.2.3", "a" * 40)
        ledger.check_version(row["kind"], row["version"], "v1.2.2")
        with self.assertRaises(ValueError):
            ledger.check_version(row["kind"], row["version"], "v1.2.3")
        with patch.object(subprocess, "run"):
            macos.collect(row, self.bundle, self.checksum, self.output)
        data = json.loads((self.update / "latest.json").read_text("utf8"))
        self.assertEqual(
            (data["kind"], data["version"], data["build"]), ("release", "1.2.3", 100200301)
        )
        self.assertEqual(set(data["files"]), {macos.ARCHIVE})
        for target in data["platforms"].values():
            self.assertIn("/stable/macos/100200301/", target["url"])

    def test_rejects_changed_dmg_before_collecting(self):
        (self.bundle / "dmg/QyWork_1.2.3_universal.dmg").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "校验和"):
            macos.collect(self.row, self.bundle, self.checksum, self.output)
        self.assertFalse(self.output.exists())

    def test_version_and_signature_are_required(self):
        for key, value in (("version", "1.2.4"), ("build", 100200302)):
            with self.assertRaises(ValueError):
                macos.collect({**self.row, key: value}, self.bundle, self.checksum, self.output)
        with patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(1, "node")):
            with self.assertRaises(subprocess.CalledProcessError):
                macos.collect(self.row, self.bundle, self.checksum, self.output)
        self.assertFalse((self.update / "latest.json").exists())

    def reserve(self, system="macos", kind="patch"):
        return ledger.reserve(
            self.db,
            system=system,
            channel="stable",
            kind=kind,
            version="1.2.3",
            source="a" * 40,
            notes="正式说明",
            module_key=self.env["QYWORK_WEB_PUBLIC_KEY"],
        )

    def test_compile_environment_has_no_signing_or_ssh_credentials(self):
        env = dict(self.env, QYWORK_UPDATER_PUBLIC_KEY="public")
        secrets = {
            "TAURI_SIGNING_PRIVATE_KEY": "secret",
            "QYWORK_PREVIEW_TOKEN": "b" * 64,
            "QYWORK_MACOS_PASSWORD": "password",
        }
        row = dict(self.reserve())
        with patch.dict(os.environ, {**env, **secrets}):
            stable = build.parameters(row, secrets)
            self.assertEqual(set(stable), set(env))
            self.assertEqual(stable["QYWORK_UPDATE_NOTES"], row["notes"])
            preview = build.parameters(dict(row, channel="preview"), secrets)
            self.assertEqual(set(preview) - set(stable), {"QYWORK_PREVIEW_TOKEN"})
            with self.assertRaisesRegex(ValueError, "公钥"):
                build.parameters(dict(row, module_key="different"), secrets)

    def test_release_rechecks_source_after_other_platform_creates_tag(self):
        first = self.reserve("windows", "release")
        row = self.reserve(kind="release")
        root = self.work / "repo"
        notes = root / ".github/release-notes/v1.2.3.md"
        notes.parent.mkdir(parents=True)
        notes.write_text(row["notes"], "utf8")
        (root / "VERSION").write_text(row["version"], "ascii")
        tagged = False
        head = row["source"]

        def git(op, *args):
            if op == "tag":
                if "--merged" in args:
                    return "v1.2.3" if tagged else "v1.2.2"
                return "v1.2.3" if tagged else ""
            return {"status": "", "branch": "master", "rev-parse": head}[op]

        def publish(*args):
            nonlocal tagged
            ledger.finish(self.db, first["id"], {"latest.json": "digest"})
            ledger.published(self.db, first["id"])
            tagged = True

        with (
            patch.object(build, "ROOT", root),
            patch.object(main, "git", side_effect=git),
            patch.object(main, "check_source", wraps=main.check_source) as guard,
            patch.object(build.local_vm, "build", side_effect=publish),
            patch.dict(os.environ, dict(self.env, QYWORK_UPDATER_PUBLIC_KEY="public")),
            patch.object(subprocess, "run"),
            patch.object(macos, "collect"),
        ):
            build.prepare(
                self.db,
                row,
                self.work,
                {"TAURI_SIGNING_PRIVATE_KEY": "key", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": ""},
            )
            self.assertEqual(guard.call_count, 2)
            self.assertTrue(tagged)
            build.check_source(self.db, row)
            head = "b" * 40
            with self.assertRaisesRegex(ValueError, "提交"):
                build.check_source(self.db, row)

    def test_failure_consumes_build_and_does_not_touch_other_platform(self):
        row = self.reserve()
        other = self.reserve("linux")
        with (
            patch.object(build, "ROOT", self.work / "repo"),
            patch.object(build, "prepare", side_effect=RuntimeError) as prepare,
        ):
            with self.assertRaises(ValueError):
                build.build(self.work, other["id"], {})
            with self.assertRaises(RuntimeError):
                build.build(self.work, row["id"], {})
            with self.assertRaises(ValueError):
                build.build(self.work, row["id"], {})
            self.assertEqual(prepare.call_count, 1)
        self.assertEqual(ledger.get(self.db, other["id"])["state"], "building")
        self.assertEqual(ledger.get(self.db, row["id"])["state"], "failed")
        self.assertGreater(self.reserve()["build"], row["build"])

    def test_local_entry_receives_and_verifies_only_update(self):
        row = self.reserve()
        root = self.work / "isolated"
        delivery = root / "scripts/release/delivery"
        delivery.mkdir(parents=True)
        for name in ("main.py", "ledger.py", "installation.py", "web_patch.py"):
            shutil.copyfile(build.DELIVERY / name, delivery / name)

        def stage(db, entry, work, secrets):
            with patch.object(subprocess, "run"):
                macos.collect(entry, self.bundle, self.checksum, work / "result")

        with (
            patch.object(build, "ROOT", root),
            patch.object(build, "DELIVERY", delivery),
            patch.object(build, "prepare", side_effect=stage),
        ):
            build.build(self.work, row["id"], {})
            with self.assertRaises(ValueError):
                build.build(self.work, row["id"], {})
        result = ledger.get(self.db, row["id"])
        self.assertEqual(result["state"], "verified")
        output = self.work / "review/macos" / str(row["build"])
        self.assertEqual(
            set(main.verify(output / "update", result)), {macos.ARCHIVE, "latest.json"}
        )
        self.assertTrue((output / "review" / self.checksum.name).is_file())
        self.assertTrue((output / "review/QyWork_1.2.3_universal.dmg").is_file())
