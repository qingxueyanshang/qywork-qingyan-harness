"""覆盖 util.write_json 的替换重试。

原始失败形状：instances.json 刚写入后被其他进程（杀毒软件、索引服务）短暂打开，os.replace 报
PermissionError: [WinError 5] 拒绝访问，整次渲染随之失败。测试以替身的 os.replace 模拟前几次被拒绝。
"""

import unittest
from unittest import mock

from helpers import TempDir

import util


class WriteJsonTest(unittest.TestCase):
    def replace_refusing(self, times):
        real = util.os.replace
        calls = []

        def replace(src, dst):
            calls.append(dst)
            if len(calls) <= times:
                raise PermissionError(5, "拒绝访问。")
            real(src, dst)

        return replace, calls

    def test_retries_while_the_target_is_briefly_held(self):
        replace, calls = self.replace_refusing(2)
        with TempDir() as d, mock.patch.object(util.os, "replace", replace), \
                mock.patch.object(util.time, "sleep", lambda s: None):
            util.write_json(d / "instances.json", [{"pid": 1}])
            self.assertEqual(util.read_json(d / "instances.json"), [{"pid": 1}])
            self.assertEqual(len(calls), 3)
            self.assertEqual([p.name for p in d.iterdir()], ["instances.json"])

    def test_gives_up_and_leaves_no_temporary_file(self):
        replace, calls = self.replace_refusing(100)
        with TempDir() as d:
            util.write_json(d / "instances.json", [1])
            with mock.patch.object(util.os, "replace", replace), \
                    mock.patch.object(util.time, "sleep", lambda s: None), self.assertRaises(PermissionError):
                util.write_json(d / "instances.json", [2])
            self.assertEqual(util.read_json(d / "instances.json"), [1])
            self.assertEqual([p.name for p in d.iterdir()], ["instances.json"])


if __name__ == "__main__":
    unittest.main()
