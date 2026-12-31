"""验证分渠道构建记录、版本边界、模块绑定和离线复核。"""

import base64
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock
from types import SimpleNamespace
import zipfile

import ledger
import main
import web_patch


class Delivery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.db = ledger.open_ledger(self.home)
        self.addCleanup(self.db.close)
        self.config = dict(
            system="android",
            channel="preview",
            kind="patch",
            version="1.1.0",
            source="a" * 40,
            notes="补丁",
            module_key="pub",
        )

    def reserve(self, **options):
        return ledger.reserve(self.db, **{**self.config, **options})

    def test_version(self):
        ledger.check_version("patch", "1.1.0", "v1.1.0")
        ledger.check_version("release", "1.2.0", "v1.1.0")
        for args in [("release", "1.1.0"), ("web", "1.2.0"), ("patch", "1.0.0"), ("patch", "1.1.00")]:
            with self.assertRaises(ValueError):
                ledger.check_version(*args, "v1.1.0")

    def test_sequence(self):
        a = self.reserve()
        ledger.finish(self.db, a["id"], None)
        with self.assertRaises(ValueError):
            ledger.published(self.db, a["id"])
        b = self.reserve(channel="stable")
        self.assertEqual(b["build"], a["build"] + 1)
        self.assertEqual(self.reserve(system="linux")["build"], a["build"])
        with self.assertRaises(ValueError):
            self.reserve(floor=ledger.LIMIT)
        self.assertEqual(self.reserve()["build"], b["build"] + 1)

    def test_independent_install_numbers(self):
        for system in ledger.SYSTEMS:
            with self.subTest(system=system):
                first = self.reserve(system=system, version="0.4.35", floor=4038)
                self.assertEqual(first["build"], 403501)
                ledger.finish(self.db, first["id"], None)
                retry = self.reserve(system=system, version="0.4.35")
                self.assertEqual((retry["build"], retry["patch"]), (403502, 1))
                original = self.reserve(
                    system=system, version="0.4.36", kind="release", channel="stable"
                )
                self.assertEqual((original["build"], original["state"], original["patch"]), (403600, "building", None))
                patch = self.reserve(system=system, version="0.4.36")
                self.assertEqual((patch["build"], patch["patch"]), (403601, 1))
                stable = self.reserve(system=system, version="0.4.36", channel="stable")
                self.assertEqual((stable["build"], stable["patch"]), (403602, 1))
                major = self.reserve(system=system, version="1.0.0", kind="release", channel="stable")
                self.assertEqual(major["build"], 100000000)
                self.assertEqual(self.reserve(system=system, floor=100100056)["build"], 100100057)
                self.assertEqual(self.reserve(system=system)["build"], 100100058)
        for override in (dict(floor=-1), dict(floor=1.5)):
            with self.assertRaises(ValueError):
                self.reserve(**override)

    def test_local_tag_is_idempotent_and_never_moved(self):
        with mock.patch.object(main, "ROOT", self.home):
            main.git("init", "-q")
            commit = ["-c", "user.name=Local", "-c", "user.email=local@example.com", "commit", "--allow-empty", "--no-gpg-sign", "-qm"]
            main.git(*commit, "a")
            first = main.git("rev-parse", "HEAD")
            row = dict(source=first, version="1.1.0")
            main.ensure_tag(row)
            main.ensure_tag(row)
            main.git(*commit, "b")
            with self.assertRaises(ValueError):
                main.ensure_tag(dict(row, source=main.git("rev-parse", "HEAD")))
            self.assertEqual(main.git("rev-parse", "v1.1.0"), first)

    def test_local_release_adds_only_missing_platforms_from_same_commit(self):
        first = self.reserve(system="windows", kind="release", channel="stable")
        with self.assertRaises(ValueError):
            self.reserve(system="windows", kind="release", channel="stable")
        with self.assertRaises(ValueError):
            self.reserve(system="macos", kind="release", channel="stable", source="b" * 40)
        args = SimpleNamespace(kind="release", channel="stable", os="macos")
        with mock.patch.object(main, "git", side_effect=lambda op, *rest: {
            "tag": "v1.1.0", "branch": "master", "rev-parse": first["source"]
        }[op]):
            with self.assertRaises(ValueError):
                main.check_source(self.db, args, first["version"], first["source"])
            ledger.finish(self.db, first["id"], {"latest.json": "hash"})
            ledger.published(self.db, first["id"])
            main.check_source(self.db, args, first["version"], first["source"])
            with self.assertRaises(ValueError):
                main.check_source(self.db, args, first["version"], "b" * 40)
            args.os = "windows"
            with self.assertRaises(ValueError):
                main.check_source(self.db, args, first["version"], first["source"])
        late = self.reserve(system="macos", kind="release", channel="stable")
        self.assertEqual(late["build"], first["build"])

    def test_reissue_keeps_published_history_and_patch(self):
        self.config["version"] = "0.4.35"
        for build in (4036, 4037, 4038, 100001):
            row = self.reserve()
            self.db.execute("update delivery set build=? where id=?", (build, row["id"]))
            if build == 4037:
                ledger.finish(self.db, row["id"], None)
                continue
            ledger.finish(self.db, row["id"], {"latest.json": "hash"})
            ledger.published(self.db, row["id"])
        original = dict(ledger.get(self.db, row["id"]))
        self.assertEqual((original["build"], original["patch"]), (100001, 3))
        reissue = dict(reissue=row["id"], notes=None)
        for change in (
            dict(reissue=1),
            dict(notes="说明"),
            dict(channel="stable"),
            dict(system="linux"),
            dict(version="0.4.36"),
            dict(module_key="other"),
            dict(kind="release"),
        ):
            with self.assertRaises(ValueError):
                self.reserve(**{**reissue, **change})
        signed = self.reserve(**reissue)
        self.assertEqual((signed["build"], signed["patch"], signed["notes"]), (403503, 3, original["notes"]))
        for state in ("building", "verified", "published"):
            with self.assertRaises(ValueError):
                self.reserve(**reissue)
            if state == "building":
                ledger.finish(self.db, signed["id"], {"latest.json": "another hash"})
            elif state == "verified":
                ledger.published(self.db, signed["id"])
        self.assertEqual(dict(ledger.get(self.db, row["id"])), original)
        following = self.reserve()
        self.assertEqual((following["build"], following["patch"]), (403504, 4))

    def test_install_range_enforced_before_reserving(self):
        self.assertEqual(self.reserve(version="0.4.35", floor=403598)["build"], 403599)
        for version in ("0.4.35", "0.4.34", "0.4.1000", "0.1000.0", "21.0.0", "21.0.1"):
            with self.subTest(version=version), self.assertRaises(ValueError):
                self.reserve(version=version)
        self.assertEqual(self.reserve(kind="release", version="0.4.36")["build"], 403600)
        self.assertEqual(self.reserve(kind="release", version="21.0.0")["build"], ledger.LIMIT)

    def test_public_patch_sequence(self):
        for system in ledger.SYSTEMS:
            with self.subTest(system=system):
                first = self.reserve(system=system, floor=50000)
                self.assertEqual(first["notes"], "1.1.0 · 补丁 01\n\n补丁")
                ledger.finish(self.db, first["id"], {"latest.json": "hash"})
                ledger.published(self.db, first["id"])
                web = self.reserve(system=system, kind="web", base=first["build"])
                self.assertEqual(web["notes"].splitlines()[0], "1.1.0 · 补丁 02")
                self.assertEqual(web["revision"], 1)
                stable = self.reserve(system=system, channel="stable")
                self.assertEqual(stable["notes"], first["notes"])
                third = self.reserve(system=system)
                self.assertEqual(third["notes"].splitlines()[0], "1.1.0 · 补丁 03")
                self.assertGreater(third["build"], stable["build"])
                self.assertEqual(ledger.get(self.db, first["id"])["patch"], 1)
                self.assertEqual(
                    self.reserve(system=system, kind="release", version="1.1.1")["notes"], "补丁"
                )
                self.assertEqual(
                    self.reserve(system=system, version="1.1.1")["notes"].splitlines()[0], "1.1.1 · 补丁 01"
                )

    def test_failed_build_does_not_consume_public_number(self):
        first = self.reserve()
        ledger.finish(self.db, first["id"], {"latest.json": "hash"})
        ledger.published(self.db, first["id"])
        failed = self.reserve()
        ledger.finish(self.db, failed["id"], None)
        self.db.execute("alter table delivery drop column patch")
        self.db.close()
        self.db = ledger.open_ledger(self.home)
        self.addCleanup(self.db.close)
        self.assertEqual(ledger.get(self.db, first["id"])["patch"], 1)
        self.assertIsNone(ledger.get(self.db, failed["id"])["patch"])
        retry = self.reserve()
        self.assertEqual((retry["build"], retry["patch"]), (failed["build"] + 1, 2))
        other = self.reserve()
        ledger.finish(self.db, retry["id"], None)
        self.assertEqual(ledger.get(self.db, other["id"])["patch"], 3)
        self.assertEqual(self.reserve()["patch"], 4)

    def test_bind(self):
        a = self.reserve()
        module = dict(kind="web", base=a["build"])
        ledger.finish(self.db, a["id"], {"latest.json": "hash"})
        with self.assertRaises(ValueError):
            self.reserve(**module)
        ledger.published(self.db, a["id"])
        for override in [
            dict(channel="stable"),
            dict(module_key="other"),
            dict(system="linux"),
            dict(version="1.1.1"),
        ]:
            with self.assertRaises(ValueError):
                self.reserve(**module, **override)
        self.assertEqual(self.reserve(**module)["revision"], 1)
        self.assertEqual(self.reserve(**module)["revision"], 2)
        b = self.reserve()
        ledger.finish(self.db, b["id"], {"latest.json": "another hash"})
        ledger.published(self.db, b["id"])
        with self.assertRaises(ValueError):
            self.reserve(**module)

    def test_verify_apk(self):
        a = self.reserve()
        folder = main.directory(self.home, a)
        folder.mkdir(parents=True)
        info = dict(
            channel=a["channel"],
            version=a["version"],
            kind="patch",
            notes=a["notes"],
            build=a["build"],
            versionCode=a["build"],
            commit=a["source"],
            packages={},
        )
        for abi in ("arm64-v8a", "x86_64"):
            file = folder / f"qywork-{a['version']}-android-{abi}.apk"
            file.write_bytes(b"content")
            info["packages"][abi] = dict(
                bytes=file.stat().st_size,
                sha256=web_patch.digest(file),
                url=f"{main.endpoint(a)}/{a['build']}/{file.name}",
            )
        feed = folder / "latest.json"
        feed.write_text(json.dumps(info), "utf8")
        ledger.finish(self.db, a["id"], main.verify(folder, a))
        saved = ledger.get(self.db, a["id"])
        self.assertEqual(len(main.verify(folder, saved)), 3)
        for patch in (
            dict(channel="stable"),
            dict(versionCode=1),
            dict(commit="b" * 40),
            dict(kind="release"),
        ):
            feed.write_text(json.dumps({**info, **patch}), "utf8")
            with self.assertRaises(ValueError):
                main.verify(folder, saved)
        feed.write_text(json.dumps(info), "utf8")
        file.write_bytes(b"changed")
        with self.assertRaises(ValueError):
            main.verify(folder, saved)

    def test_web(self):
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.hazmat.primitives import serialization as ser

        key = ec.generate_private_key(ec.SECP256R1())
        pub = base64.b64encode(
            key.public_key().public_bytes(ser.Encoding.DER, ser.PublicFormat.SubjectPublicKeyInfo)
        ).decode()
        private = base64.b64encode(
            key.private_bytes(ser.Encoding.DER, ser.PrivateFormat.PKCS8, ser.NoEncryption())
        ).decode()
        parent = self.reserve(module_key=pub)
        ledger.finish(self.db, parent["id"], {"latest.json": "hash"})
        ledger.published(self.db, parent["id"])
        row = self.reserve(kind="web", base=parent["build"], module_key=pub)
        folder = main.directory(self.home, row)
        folder.mkdir(parents=True)
        assets = self.home / "dist"
        (assets / "assets").mkdir(parents=True)
        (assets / "index.html").write_text("hello", "utf8")
        (assets / "assets" / "ui.css").write_text("body{}", "utf8")
        web_patch.bundle(assets, folder, row, private)
        archive = folder / "web.zip"
        with zipfile.ZipFile(archive) as z:
            self.assertEqual(z.read("index.html"), b"hello")
        self.assertEqual(len(main.verify(folder, row)), 2)
        data = json.loads((folder / "latest.json").read_text("utf8"))
        for k, value in dict(channel="stable", revision=2, build=1, os="windows", version="1.1.1").items():
            with self.assertRaises(InvalidSignature):
                web_patch.verify_web(archive, {**data, k: value}, pub)
        archive.write_bytes(b"bad")
        with self.assertRaises(ValueError):
            main.verify(folder, row)
