"""覆盖 com.py 的组件规则表（rule_for）、宿主进程号解析（host_of）、按默认关联与服务程序选择组件（app_for_choice）、
残留扫描排除本调用实例（foreign_residue）与异常结束后的清理（cleanup），包括启动后、登记前被结束的进程（starting 记录）；
以及启动实例时的进程识别（Instance.start / _identify）与未找到新进程时的说明。

cleanup 用本测试自行启动的子进程代替办公软件进程，不启动 WPS / Office。进程识别用替身的
 win32com.client.DispatchEx 与 win32process（按实测行为模拟无效窗口），不启动 PowerPoint。
"""

import subprocess
import sys
import time
import types
import unittest
from unittest import mock

import psutil
from helpers import TempDir

import com
import util


class RuleTest(unittest.TestCase):
    def test_rules(self):
        self.assertEqual(com.rule_for("KWPS.Application", "12.1.0.28505"), "end")
        self.assertEqual(com.rule_for("KWPP.Application", "12.2.0.1"), "end")
        self.assertEqual(com.rule_for("KWPS.Application", "11.1.0.1"), "report")
        self.assertEqual(com.rule_for("Word.Application", "16.0.1"), "report")
        self.assertEqual(com.rule_for("KET.Application", None), "report")

    def test_host_of(self):
        cmd = r"et.exe /et /from_prome /prome-pipe-token=kprometheus.8088.11904.8152 /Automation"
        self.assertEqual(com.host_of(cmd), 8088)
        self.assertIsNone(com.host_of("wps.exe /prometheus /wps /Automation"))


WPS_EXE = r"D:\WPS Office\12.1.0.29690\office6\wps.exe"
PPT_EXE = r"C:\Program Files\Microsoft Office\root\Office16\POWERPNT.EXE"


class AppForChoiceTest(unittest.TestCase):
    """按默认关联与 ProgID 的服务程序选择组件。servers 为 ProgID → 服务程序路径，未列出的 ProgID 视为未注册。"""

    def choose(self, choice, servers):
        with mock.patch.object(com, "_clsid", lambda p: "{clsid}" if p in servers else None), \
                mock.patch.object(com, "_server_exe", lambda p: servers.get(p)), \
                mock.patch.object(com, "_file_version", lambda exe: "12.1.0.29690" if exe == WPS_EXE else "16.0.1"):
            return com.app_for_choice("pptx", choice)

    def test_powerpoint(self):
        info = self.choose("PowerPoint.Show.12", {"PowerPoint.Application": PPT_EXE, "KWPP.Application": WPS_EXE})
        self.assertEqual((info["progid"], info["product"], info["available"]),
                         ("PowerPoint.Application", "msoffice", True))

    def test_powerpoint_interface_served_by_wps_uses_wps_interface(self):
        """原始失败形状：关联为 PowerPoint，PowerPoint.Application 的服务程序是 WPS（定制版 WPS 的注册）。
        按 ProgID 当作 PowerPoint 时读取 Application.HWND，WPS 演示对该成员返回 DISP_E_MEMBERNOTFOUND，实例无法启动。"""
        info = self.choose("PowerPoint.Show.12", {"PowerPoint.Application": WPS_EXE, "KWPP.Application": WPS_EXE})
        self.assertEqual((info["progid"], info["product"], info["rule"], info["available"]),
                         ("KWPP.Application", "wps", "end", True))

    def test_wps_without_its_own_interface_is_unavailable(self):
        info = self.choose("PowerPoint.Show.12", {"PowerPoint.Application": WPS_EXE})
        self.assertFalse(info["available"])
        self.assertEqual(info["reason"], "KWPP.Application 的自动化接口未注册")

    def test_program_chosen_by_file_name(self):
        """在「打开方式」中浏览选择程序时，关联记为 Applications\\<程序文件名>。"""
        info = self.choose(r"Applications\wpp.exe", {"KWPP.Application": WPS_EXE})
        self.assertEqual((info["progid"], info["available"]), ("KWPP.Application", True))
        self.assertIn("不是 WPS 或 Microsoft Office", self.choose(r"Applications\notepad.exe", {})["reason"])

    def test_server_of_another_program_is_unavailable(self):
        info = self.choose("PowerPoint.Show.12", {"PowerPoint.Application": r"C:\Tools\launcher.exe"})
        self.assertFalse(info["available"])
        self.assertIn(r"C:\Tools\launcher.exe", info["reason"])


class ResidueTest(unittest.TestCase):
    def test_own_instances_are_not_residue(self):
        rows = [{"pid": 11, "name": "wps.exe", "cmdline": "/Automation"},
                {"pid": 22, "name": "et.exe", "cmdline": "/Automation"}]
        original = com.automation_residue
        com.automation_residue = lambda: rows
        try:
            with TempDir() as d:
                util.write_json(d / "instances.json", [{"pid": 11, "status": "closed"}])
                self.assertEqual([r["pid"] for r in com.foreign_residue(d)], [22])
        finally:
            com.automation_residue = original


class CleanupTest(unittest.TestCase):
    def spawn(self):
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        time.sleep(0.3)
        return p

    def entry(self, p, rule, create_time=None):
        return {"pid": p.pid, "create_time": create_time or psutil.Process(p.pid).create_time(),
                "rule": rule, "role": "component", "status": "running", "progid": "KWPS.Application"}

    def test_ends_only_matching_end_rule(self):
        a, b, c = self.spawn(), self.spawn(), self.spawn()
        try:
            with TempDir() as d:
                util.write_json(d / "instances.json", [
                    self.entry(a, "end"),
                    self.entry(b, "report"),
                    self.entry(c, "end", create_time=1.0),
                ])
                report = {r["pid"]: r["action"] for r in com.cleanup(d)}
                self.assertEqual(report[a.pid], "ended")
                self.assertEqual(report[b.pid], "reported")
                self.assertEqual(report[c.pid], "already_exited")
                self.assertIsNotNone(a.wait(10))
                self.assertIsNone(b.poll())
                self.assertIsNone(c.poll())
                statuses = {e["pid"]: e["status"] for e in util.read_json(d / "instances.json")}
                self.assertEqual(statuses[a.pid], "ended_by_pid")
        finally:
            for p in (a, b, c):
                if p.poll() is None:
                    p.kill()
                    p.wait(10)

    def test_closed_entries_are_left_alone(self):
        p = self.spawn()
        try:
            with TempDir() as d:
                e = self.entry(p, "end")
                e["status"] = "closed"
                util.write_json(d / "instances.json", [e])
                self.assertEqual(com.cleanup(d)[0]["action"], "already_closed")
                self.assertIsNone(p.poll())
        finally:
            p.kill()
            p.wait(10)



class UnregisteredCleanupTest(unittest.TestCase):
    """原始失败形状：办公软件进程已启动、登记尚未写入时 worker 被结束，cleanup 读取到的登记为空，
    报告「已结束 0 个」，两个 WPS 自动化进程一直留在后台。"""

    def setUp(self):
        self.procs = {}
        self.original = (com._procs, com.Lock)
        com._procs = lambda: dict(self.procs)

        class FreeLock:
            def __init__(self, timeout_s=60):
                pass

            def acquire(self):
                pass

            def release(self):
                pass

        com.Lock = FreeLock

    def tearDown(self):
        com._procs, com.Lock = self.original

    def spawn(self, cmdline):
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        time.sleep(0.3)
        self.procs[p.pid] = {"create_time": psutil.Process(p.pid).create_time(), "cmdline": cmdline}
        return p

    def marker(self, rule, started_at, before):
        return {"role": "starting", "marker": "m1", "status": "starting", "rule": rule,
                "progid": "KWPS.Application", "started_at": started_at, "before": before}

    def test_ends_processes_started_after_the_record(self):
        old = self.spawn("wps.exe /prometheus /wps /Automation -Embedding")
        started_at = time.time()
        host = self.spawn("wps.exe /prometheus /wps /Automation -Embedding")
        component = self.spawn("wps.exe /wps /from_prome /Automation -Embedding")
        interactive = self.spawn("wps.exe report.docx")
        try:
            with TempDir() as d:
                util.write_json(d / "instances.json", [self.marker("end", started_at, [old.pid])])
                report = {r["pid"]: r["action"] for r in com.cleanup(d)}
                self.assertEqual(report, {host.pid: "ended", component.pid: "ended"})
                self.assertIsNotNone(host.wait(10))
                self.assertIsNotNone(component.wait(10))
                self.assertIsNone(old.poll())
                self.assertIsNone(interactive.poll())
                saved = util.read_json(d / "instances.json")
                self.assertEqual([e["status"] for e in saved if e["role"] == "starting"], ["resolved"])
        finally:
            for p in (old, host, component, interactive):
                if p.poll() is None:
                    p.kill()
                    p.wait(10)

    def test_processes_started_after_the_worker_ended_are_left_alone(self):
        """worker 被结束后、清理取得锁之前，其他调用持锁启动的进程晚于 worker 结束的时刻，不补登记、不结束。"""
        started_at = time.time()
        own = self.spawn("wps.exe /prometheus /wps /Automation -Embedding")
        other = self.spawn("wps.exe /prometheus /wps /Automation -Embedding")
        # ended_at 取两个进程启动时刻的中点，与被比较的 create_time 使用同一时钟：Linux 上 psutil 的 create_time
        # 由取整到秒的开机时刻推算，可比 time.time() 早至多 1 秒，按 time.time() 取 ended_at 时 other 被判为更早启动。
        ended_at = (self.procs[own.pid]["create_time"] + self.procs[other.pid]["create_time"]) / 2
        try:
            with TempDir() as d:
                util.write_json(d / "instances.json", [self.marker("end", started_at, [])])
                report = {r["pid"]: r["action"] for r in com.cleanup(d, ended_at=ended_at)}
                self.assertEqual(report, {own.pid: "ended"})
                self.assertIsNotNone(own.wait(10))
                self.assertIsNone(other.poll())
        finally:
            for p in (own, other):
                if p.poll() is None:
                    p.kill()
                    p.wait(10)

    def test_component_of_own_host_is_ended_even_if_started_later(self):
        """宿主在 worker 结束之后才启动组件：组件命令行中的宿主进程号指向本调用的宿主时一并结束。"""
        started_at = time.time()
        host = self.spawn("wps.exe /prometheus /wps /Automation -Embedding")
        ended_at = time.time()
        time.sleep(0.05)
        component = self.spawn(
            f"wps.exe /wps /from_prome /prome-pipe-token=kprometheus.{host.pid}.1.2 /Automation -Embedding")
        try:
            with TempDir() as d:
                util.write_json(d / "instances.json", [self.marker("end", started_at, [])])
                report = {r["pid"]: r["action"] for r in com.cleanup(d, ended_at=ended_at)}
                self.assertEqual(report, {host.pid: "ended", component.pid: "ended"})
        finally:
            for p in (host, component):
                if p.poll() is None:
                    p.kill()
                    p.wait(10)

    def test_unverified_component_is_only_reported(self):
        started_at = time.time()
        p = self.spawn("WINWORD.EXE /Automation -Embedding")
        try:
            with TempDir() as d:
                util.write_json(d / "instances.json", [self.marker("report", started_at, [])])
                self.assertEqual([r["action"] for r in com.cleanup(d)], ["reported"])
                self.assertIsNone(p.poll())
        finally:
            p.kill()
            p.wait(10)

    def test_settled_records_are_ignored(self):
        started_at = time.time()
        p = self.spawn("wps.exe /prometheus /wps /Automation -Embedding")
        try:
            with TempDir() as d:
                m = self.marker("end", started_at, [])
                m["status"] = "registered"
                util.write_json(d / "instances.json", [m])
                self.assertEqual(com.cleanup(d), [])
                self.assertIsNone(p.poll())
        finally:
            p.kill()
            p.wait(10)


PPT = {"progid": "PowerPoint.Application", "product": "msoffice", "version": "16.0.1", "rule": "report",
       "available": True, "reason": ""}
BOGUS_PID = 1569414720   # 实测 GetWindowThreadProcessId(0) 返回的进程号：未初始化的值，与任何进程无关


class StartTest(unittest.TestCase):
    """原始失败形状：PowerPoint 以自动化启动后 Application.HWND 为 0，GetWindowThreadProcessId(0) 不报错而返回
    一个无关的进程号，该进程号不在新进程中，报「未启动新进程，现有自动化实例正被占用」；释放引用后新进程
    自行退出，本机查不到任何 PowerPoint 进程。"""

    def setUp(self):
        self.children = []
        self.windows = {}          # 窗口句柄 → 进程号
        self.snapshots = []        # 依次作为 _procs() 的返回值：启动前、启动后
        self.hwnd = 0
        self.residue_rows = []

        class FreeLock:
            def __init__(self, timeout_s=60):
                pass

            def acquire(self):
                pass

            def release(self):
                pass

        def thread_process(h):
            return [7, self.windows[h]] if h in self.windows else [0, BOGUS_PID]

        test = self

        class App:
            @property
            def HWND(self):
                if isinstance(test.hwnd, Exception):
                    raise test.hwnd
                return test.hwnd

        win32com = types.ModuleType("win32com")
        win32com.client = types.SimpleNamespace(DispatchEx=lambda progid: App())
        win32process = types.ModuleType("win32process")
        win32process.GetWindowThreadProcessId = thread_process
        self.patches = [
            mock.patch.dict(sys.modules, {"win32com": win32com, "win32com.client": win32com.client,
                                          "win32process": win32process}),
            mock.patch.object(com, "Lock", FreeLock),
            mock.patch.object(com, "_procs", lambda: self.snapshots.pop(0)),
            mock.patch.object(com, "_server_exe",
                              lambda progid: r"C:\Program Files\Microsoft Office\root\Office16\POWERPNT.EXE"),
            mock.patch.object(com, "automation_residue", lambda: list(self.residue_rows)),
            mock.patch.object(com, "default_app", lambda fmt: dict(PPT)),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        for c in self.children:
            c.kill()
            c.wait(10)

    def spawn(self):
        c = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        self.children.append(c)
        return c.pid

    @staticmethod
    def proc(cmdline, name="powerpnt.exe"):
        return {"name": name, "create_time": 1.0, "cmdline": cmdline}

    def start(self, d):
        return com.Instance("pptx", dict(PPT), d, "view-pptx").start()

    def test_invalid_window_uses_the_only_new_process(self):
        new = self.spawn()
        self.snapshots = [{}, {new: self.proc("POWERPNT.EXE /automation -Embedding")}]
        with TempDir() as d:
            inst = self.start(d)
            self.assertEqual(inst.pids, [new])
            saved = util.read_json(d / "instances.json")
            component = next(e for e in saved if e["role"] == "component")
            self.assertEqual((component["pid"], component["method"]), (new, "only new process"))
            self.assertEqual([e["status"] for e in saved if e["role"] == "starting"], ["registered"])

    def test_valid_window_is_used_first(self):
        new, other = self.spawn(), self.spawn()
        self.hwnd = 42
        self.windows[42] = new
        self.snapshots = [{}, {new: self.proc("POWERPNT.EXE /automation"), other: self.proc("POWERPNT.EXE /automation")}]
        with TempDir() as d:
            self.assertEqual(self.start(d).pids, [new])

    def test_invalid_window_without_a_new_process_says_so(self):
        self.snapshots = [{}, {}]
        with TempDir() as d:
            with self.assertRaises(com.Busy) as cm:
                self.start(d)
            msg = str(cm.exception)
            self.assertIn("无法确定它所在的进程", msg)
            self.assertIn("Application.HWND 不是有效窗口", msg)
            self.assertIn("启动后新出现的办公软件进程：无", msg)
            self.assertIn(r"服务程序：C:\Program Files\Microsoft Office\root\Office16\POWERPNT.EXE", msg)
            self.assertNotIn("占用", msg)
            self.assertNotIn(str(BOGUS_PID), msg)
            saved = util.read_json(d / "instances.json")
            self.assertEqual([e["status"] for e in saved], ["start_failed"])

    def test_unreadable_window_of_a_running_process_names_that_process(self):
        """PowerPoint 已在运行且拒绝调用（正显示对话框）时，新的请求连接到该进程，读取句柄失败。说明只写
        「无法确定它所在的进程；新出现的进程：无」时，无法看出应关闭已在运行的 PowerPoint。"""
        self.hwnd = Exception("被呼叫方拒绝接收呼叫。")
        opened = {5152: self.proc(r"C:\Office16\POWERPNT.EXE C:\Users\a\report.pptx")}
        self.snapshots = [dict(opened), dict(opened)]
        with TempDir() as d:
            with self.assertRaises(com.Busy) as cm:
                self.start(d)
            msg = str(cm.exception)
            self.assertIn("未启动新进程，而是连接到已在运行的 POWERPNT.EXE（PID 5152），"
                          "读取 窗口句柄 失败：Exception: 被呼叫方拒绝接收呼叫。该程序可能正显示对话框", msg)
            self.assertIn("没有窗口时在任务管理器中结束该进程后重试", msg)
            self.assertNotIn("无法确定", msg)

    def test_two_new_processes_are_not_guessed(self):
        a, b = self.spawn(), self.spawn()
        self.snapshots = [{}, {a: self.proc("POWERPNT.EXE /automation"), b: self.proc("POWERPNT.EXE /automation")}]
        with TempDir() as d:
            with self.assertRaises(com.Busy) as cm:
                self.start(d)
            self.assertIn(f"POWERPNT.EXE（PID {a}）、POWERPNT.EXE（PID {b}）", str(cm.exception))

    def test_bound_to_a_window_the_user_opened(self):
        self.hwnd = 42
        self.windows[42] = 5150
        opened = {5150: self.proc(r"C:\Office16\POWERPNT.EXE C:\Users\a\report.pptx")}
        self.snapshots = [dict(opened), dict(opened)]
        with TempDir() as d:
            with self.assertRaises(com.Busy) as cm:
                self.start(d)
            msg = str(cm.exception)
            self.assertIn("绑定到已打开的 POWERPNT.EXE（PID 5150，不是自动化方式启动的）", msg)
            self.assertIn("关闭该程序的全部窗口后重试", msg)

    def test_bound_to_a_leftover_automation_process(self):
        self.hwnd = 42
        self.windows[42] = 5151
        left = {5151: self.proc("POWERPNT.EXE /automation -Embedding")}
        self.snapshots = [dict(left), dict(left)]
        with TempDir() as d:
            with self.assertRaises(com.Busy) as cm:
                self.start(d)
            msg = str(cm.exception)
            self.assertIn("已在运行的 POWERPNT.EXE（PID 5151）。该进程由自动化方式启动", msg)
            self.assertIn("在任务管理器中结束该进程后重试", msg)

    def test_residue_is_reported_when_start_fails(self):
        """启动失败时回执仍列出开始前已存在的自动化进程（原先只在启动成功后记录，失败时丢失）。"""
        self.hwnd = 42
        self.windows[42] = 5151
        left = {5151: self.proc("POWERPNT.EXE /automation -Embedding")}
        self.snapshots = [dict(left), dict(left)]
        self.residue_rows = [{"pid": 5151, "name": "powerpnt.exe", "cmdline": "POWERPNT.EXE /automation"}]
        with TempDir() as d:
            apps = com.Apps(d, "view")
            with self.assertRaises(com.Busy):
                apps.get("pptx")
            self.assertEqual([r["pid"] for r in apps.residue], [5151])


@unittest.skipUnless(sys.platform == "win32", "只在 Windows 上有窗口句柄")
class PidOfHwndTest(unittest.TestCase):
    def test_invalid_window_is_none(self):
        import win32gui

        self.assertIsNone(com._pid_of_hwnd(0))
        self.assertIsInstance(com._pid_of_hwnd(win32gui.GetDesktopWindow()), int)


if __name__ == "__main__":
    unittest.main()
