"""覆盖 macOS 登记构建、通用更新包与审核附件隔离、登记账接收和验签失败。"""

import base64
import json
import plistlib
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import ledger
import macos
import main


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
        self.checksum.write_bytes(b"checksum")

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

    def test_version_and_signature_are_required(self):
        for key, value in (("version", "1.2.4"), ("build", 100200302)):
            with self.assertRaises(ValueError):
                macos.collect({**self.row, key: value}, self.bundle, self.checksum, self.output)
        with patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(1, "node")):
            with self.assertRaises(subprocess.CalledProcessError):
                macos.collect(self.row, self.bundle, self.checksum, self.output)
        self.assertFalse((self.update / "latest.json").exists())
