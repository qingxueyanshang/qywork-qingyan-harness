"""办公软件实例管理。

只使用本调用新启动的进程：创建后核对 COM 对象对应的进程，确认是新进程才使用，并先把登记写入
调用目录的 instances.json，再把对象返回给调用方。启动之前先写入一条 starting 记录（启动前已有的自动化进程），
进程启动到登记完成之间 worker 被结束时，cleanup 据此找出本调用启动而未登记的进程。

文件一律只读打开，从不另存：WPS 的可写打开与另存会写入最近文档（RecentFiles 的 files、
files_bak、Sequence）和账号的 openfilelist，且不识别 AddToRecentFiles / AddToMru 参数；
同一进程中再次打开同一路径也会写入。每个路径只打开一次（见 Instance.open）时，只读打开、导出 PDF、
逐页导出图片均不写入这些记录。

pywin32 与 psutil 只在函数内导入：非 Windows 上本模块仍可导入，能力探测如实报告不可用。
"""

import gc
import shutil
import sys
import time
import uuid
from pathlib import Path, PureWindowsPath

import util

# 默认关联 ProgId 的前缀 → 产品。关联为 `Applications\<程序文件名>` 时按 PRODUCTS_BY_EXE 判定。
ASSOC = {
    "docx": (("WPS.", "wps"), ("KWPS.", "wps"), ("Word.", "msoffice")),
    "xlsx": (("ET.", "wps"), ("KET.", "wps"), ("Excel.", "msoffice")),
    "pptx": (("WPP.", "wps"), ("KWPP.", "wps"), ("PowerPoint.", "msoffice")),
}
PROGIDS = {
    "wps": {"docx": "KWPS.Application", "xlsx": "KET.Application", "pptx": "KWPP.Application"},
    "msoffice": {"docx": "Word.Application", "xlsx": "Excel.Application", "pptx": "PowerPoint.Application"},
}
WPS_PROGIDS = set(PROGIDS["wps"].values())

# 自动化服务程序的文件名 → 产品。产品只按服务程序判定，不按 ProgID 判定：WPS 可以注册为 PowerPoint.Application
# 等接口的服务程序（部分定制版默认如此），此时按 ProgID 会把 WPS 当作 Microsoft Office，读取 WPS 演示不支持的
# Application.HWND（返回 DISP_E_MEMBERNOTFOUND）。
PRODUCTS_BY_EXE = {"wps.exe": "wps", "et.exe": "wps", "wpp.exe": "wps",
                   "winword.exe": "msoffice", "excel.exe": "msoffice", "powerpnt.exe": "msoffice"}

# 每个实例只打开一个文件、再次打开时改用新实例的组件：
# - KWPS：第二次及以后的打开会写入最近文档与账号打开记录（只读打开同样如此）。
# - KWPP：第二次打开返回的对象没有 SaveAs、Close 等成员（渲染后在同一实例导出 PDF，报 AttributeError: Open.SaveAs）。
ONE_OPEN_PER_INSTANCE = {"KWPS.Application", "KWPP.Application"}

# 组件规则表：异常结束（worker 已被结束、无法再调用 COM）时能否按 PID 结束。
# end：实测用户经资源管理器打开的文件不会并入产品新启动的实例，按 PID 结束不影响用户文档。
# report：未验证的组件（含 Microsoft Office），只报告残留，不结束。
RULES = {("wps", "12"): {"KWPS.Application": "end", "KET.Application": "end",
                         "KWPP.Application": "end"}}

AUTOMATION_NAMES = set(PRODUCTS_BY_EXE)

# Value2 中的错误值是 0x800A0000 加 Excel 错误号（CVErr）。表中列出全部错误号，不要只列常见几种：
# 缺少任一项，含该错误的工作簿整份写回失败，交付件没有任何计算结果。
XL_ERROR_NAMES = {2000: "#NULL!", 2007: "#DIV/0!", 2015: "#VALUE!", 2023: "#REF!", 2029: "#NAME?",
                  2036: "#NUM!", 2042: "#N/A", 2043: "#GETTING_DATA", 2045: "#SPILL!", 2046: "#CONNECT!",
                  2047: "#BLOCKED!", 2048: "#UNKNOWN!", 2049: "#FIELD!", 2050: "#CALC!"}
XL_ERRORS = {-2146828288 + n: name for n, name in XL_ERROR_NAMES.items()}


class Busy(Exception):
    """实例或锁被占用，或取得的不是新进程。"""


class Unavailable(Exception):
    """本机没有可用的办公软件。"""


def product_of(progid: str) -> str:
    return "wps" if progid in WPS_PROGIDS else "msoffice"


def rule_for(progid: str, version) -> str:
    product = product_of(progid)
    major = (version or "").split(".")[0]
    return RULES.get((product, major), {}).get(progid, "report")


def host_of(cmdline: str):
    """WPS 组件进程的命令行带宿主进程号：kprometheus.<宿主 PID>.…"""
    marker = "kprometheus."
    if marker not in cmdline:
        return None
    try:
        return int(cmdline.split(marker, 1)[1].split(".", 1)[0])
    except ValueError:
        return None


def _reg_value(root, path, name="", flags=0):
    import winreg

    try:
        with winreg.OpenKey(root, path, 0, winreg.KEY_READ | flags) as k:
            return winreg.QueryValueEx(k, name)[0]
    except OSError:
        return None


def _clsid(progid: str):
    import winreg

    return _reg_value(winreg.HKEY_CLASSES_ROOT, rf"{progid}\CLSID")


def _server_exe(progid: str):
    """ProgID 对应的本地服务程序路径。32 位与 64 位两个视图均查询。"""
    import winreg

    clsid = _clsid(progid)
    if not clsid:
        return None
    for flags in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
        cmd = _reg_value(winreg.HKEY_CLASSES_ROOT, rf"CLSID\{clsid}\LocalServer32", "", flags)
        if cmd:
            cmd = cmd.strip()
            return cmd[1:].split('"', 1)[0] if cmd.startswith('"') else cmd.split(" ", 1)[0]
    return None


def _file_version(path):
    try:
        import win32api

        info = win32api.GetFileVersionInfo(path, "\\")
        ms, ls = info["FileVersionMS"], info["FileVersionLS"]
        return f"{ms >> 16}.{ms & 0xFFFF}.{ls >> 16}.{ls & 0xFFFF}"
    except Exception:
        return None


def _served_by(progid: str):
    """(服务程序路径, 所属产品)。未登记服务程序，或该程序不属于 WPS 与 Microsoft Office 时，产品为 None。"""
    exe = _server_exe(progid)
    return exe, (PRODUCTS_BY_EXE.get(PureWindowsPath(exe).name.lower()) if exe else None)


_NO_APP = {"progid": None, "product": None, "version": None, "rule": "report", "available": False, "reason": ""}


def default_app(fmt: str) -> dict:
    """按扩展名的默认关联选择组件，见 app_for_choice。"""
    if sys.platform != "win32":
        return {**_NO_APP, "reason": "重算、目录页码回填与导出 PDF 只支持 Windows 上的 WPS / Microsoft Office"}
    import winreg

    ext = "." + fmt
    choice = _reg_value(
        winreg.HKEY_CURRENT_USER,
        rf"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{ext}\UserChoice",
        "ProgId",
    ) or _reg_value(winreg.HKEY_CLASSES_ROOT, ext)
    return app_for_choice(fmt, choice)


def app_for_choice(fmt: str, choice) -> dict:
    """按默认关联 choice 选择产品，并核验其自动化接口的服务程序属于该产品。

    关联的产品与其 ProgID 的服务程序所属产品不一致时（关联为 PowerPoint，PowerPoint.Application 由 WPS 提供），
    改用服务程序所属产品自己的 ProgID：经原 ProgID 启动的同样是该程序，进程识别与组件规则须按该产品执行。
    """
    ext = "." + fmt
    if not choice:
        return {**_NO_APP, "reason": f"{ext} 没有默认打开程序"}
    if choice.lower().startswith("applications\\"):
        product = PRODUCTS_BY_EXE.get(choice.split("\\", 1)[1].lower())
    else:
        product = next((p for prefix, p in ASSOC[fmt] if choice.startswith(prefix)), None)
    if not product:
        return {**_NO_APP, "reason": f"{ext} 的默认打开程序是 {choice}，不是 WPS 或 Microsoft Office"}
    progid = PROGIDS[product][fmt]
    exe, served = _served_by(progid)
    if served is not None and served != product:
        progid = PROGIDS[served][fmt]
        exe, served = _served_by(progid)
    if _clsid(progid) is None:
        return {**_NO_APP, "progid": progid, "reason": f"{progid} 的自动化接口未注册"}
    if PROGIDS.get(served, {}).get(fmt) != progid:
        return {**_NO_APP, "progid": progid,
                "reason": f"{progid} 的服务程序是 {exe or '（未登记）'}，不是 WPS 或 Microsoft Office 的程序"}
    version = _file_version(exe)
    return {**_NO_APP, "progid": progid, "product": served, "version": version,
            "rule": rule_for(progid, version), "available": True}


def automation_residue() -> list:
    """现存命令行带 /Automation 的办公软件进程。"""
    import psutil

    out = []
    for p in psutil.process_iter(["pid", "name", "cmdline"]):
        name = (p.info["name"] or "").lower()
        cmd = " ".join(p.info["cmdline"] or [])
        if name in AUTOMATION_NAMES and "/automation" in cmd.lower():
            out.append({"pid": p.info["pid"], "name": name, "cmdline": cmd[:240]})
    return out


def foreign_residue(call_dir) -> list:
    """取得锁时已存在、且不是本调用登记的自动化进程：其他调用都在等待锁，因此列出的只能是残留进程或其他程序。"""
    own = {e.get("pid") for e in _load_instances(call_dir)}
    return [r for r in automation_residue() if r["pid"] not in own]


def _procs() -> dict:
    import psutil

    out = {}
    for p in psutil.process_iter(["pid", "name", "create_time", "cmdline"]):
        name = (p.info["name"] or "").lower()
        if name in AUTOMATION_NAMES:
            out[p.info["pid"]] = {"name": name, "create_time": p.info["create_time"],
                                  "cmdline": " ".join(p.info["cmdline"] or [])}
    return out


def _pid_of_hwnd(h):
    """窗口所属进程号；h 不是有效窗口（0 或已销毁）时为 None。

    GetWindowThreadProcessId 对无效窗口不报错：线程号为 0，进程号是未初始化的值（实测为与任何进程无关的大数），
    必须按线程号判断，不能直接使用进程号。
    """
    import win32process

    tid, pid = win32process.GetWindowThreadProcessId(int(h))
    return pid if tid else None


class Lock:
    """所有组件共用一把系统具名锁，覆盖取得实例到清理结束；协调产品内多个调用与 server / CLI。

    不要改为按组件分锁：残留扫描（foreign_residue）检查的是全部组件的自动化进程，分锁后另一个组件
    正在使用的实例会被报告为残留。同一线程再次等待自身已持有的互斥体时立即返回，同一调用中同时持有
    多个实例不会自锁。锁对象在最后一个句柄关闭时由系统回收，下一个持有者取得的是新锁，
    不能依据锁的状态判断上一调用是否异常结束。
    """

    NAME = "Local\\qywork-office"

    def __init__(self, timeout_s: float = 60):
        self.name = self.NAME
        self.timeout_s = timeout_s
        self.handle = None

    def acquire(self):
        import win32event

        h = win32event.CreateMutex(None, False, self.name)
        r = win32event.WaitForSingleObject(h, int(self.timeout_s * 1000))
        if r not in (win32event.WAIT_OBJECT_0, win32event.WAIT_ABANDONED):
            h.Close()
            raise Busy(f"{self.name} 被占用超过 {self.timeout_s:.0f} 秒")
        self.handle = h

    def release(self):
        if self.handle is None:
            return
        import win32event

        try:
            win32event.ReleaseMutex(self.handle)
        except Exception:
            pass
        self.handle.Close()
        self.handle = None


class Instance:
    """本调用新启动的办公软件实例。"""

    def __init__(self, fmt: str, app_info: dict, call_dir, label: str):
        self.fmt = fmt
        self.info = app_info
        self.progid = app_info["progid"]
        self.call_dir = Path(call_dir)
        self.label = label
        self.app = None
        self.lock = Lock()
        self.opened = []
        self.opens = 0
        self.entries = []
        self.residue = []
        self.pids = []

    # ── 创建与核对 ──
    def start(self):
        import win32com.client

        self.lock.acquire()
        marker = None
        try:
            self.residue = foreign_residue(self.call_dir)
            started_at = time.time()
            before = _procs()
            # 先记录再启动：DispatchEx 启动进程到 _register 写入登记之间约需数秒，其间 worker 被结束时
            # 只有这条记录能说明本调用启动过进程。
            marker = self._mark_starting(started_at, before)
            app = win32com.client.DispatchEx(self.progid)
            after = _procs()
            new = [p for p in after if p not in before]
            pid, method, note = self._identify(app, new, after)
            if pid is None or pid not in new:
                # 不使用该对象：可能绑定到已有进程（单实例组件），不退出该进程，只释放引用。
                del app
                gc.collect()
                raise Busy(self._not_new(pid, new, after, note))
            self.app = app
            self._register(pid, after, method)
            _settle_marker(self.call_dir, marker, "registered")
            self._configure()
        except Exception:
            if marker is not None:
                _settle_marker(self.call_dir, marker, "start_failed")
            self.lock.release()
            raise
        return self

    def _mark_starting(self, started_at, before) -> str:
        marker = uuid.uuid4().hex[:8]
        _append_instances(self.call_dir, [{
            "label": self.label, "progid": self.progid, "product": self.info["product"],
            "version": self.info["version"], "rule": self.info["rule"], "role": "starting",
            "marker": marker, "status": "starting", "started_at": started_at, "before": sorted(before),
        }])
        return marker

    def _identify(self, app, new, after):
        """确定组件进程，返回 (pid, method, note)。先用窗口句柄；无法取得句柄时按启动前后新出现的进程确定：
        WPS 演示没有 HWND 成员，按宿主进程与组件进程配对；Microsoft Office 取唯一一个新出现的组件程序进程
        （PowerPoint 以自动化启动、尚未显示时 HWND 可能为 0）。note 是无法取得句柄的原因，写入失败说明。

        句柄指向的进程不在 new 中时原样返回，不改用新进程：这时对象确实绑定在已有进程上。
        """
        pid = method = note = None
        try:
            if self.fmt == "xlsx":
                pid, method = _pid_of_hwnd(app.Hwnd), "Application.Hwnd"
            elif self.fmt == "docx":
                d = app.Documents.Add()
                try:
                    pid, method = _pid_of_hwnd(d.ActiveWindow.Hwnd), "Document.ActiveWindow.Hwnd"
                finally:
                    d.Close(0)
            elif self.progid == "PowerPoint.Application":
                pid, method = _pid_of_hwnd(app.HWND), "Application.HWND"
            if pid is None and method:
                note = f"{method} 不是有效窗口"
        except Exception as e:
            pid, note = None, f"读取 {method or '窗口句柄'} 失败：{type(e).__name__}: {e}"
        if pid is None and product_of(self.progid) == "wps":
            pairs = [c for c in new if host_of(after[c]["cmdline"]) in new
                     and "/automation" in after[c]["cmdline"].lower()]
            if len(pairs) == 1:
                pid, method = pairs[0], "prometheus pair"
        elif pid is None:
            exe = _server_exe(self.progid)
            # 注册表中的是 Windows 路径，按 Windows 路径解析；用 Path 时在其他平台上运行的测试无法得到文件名。
            exe = PureWindowsPath(exe).name.lower() if exe else None
            same = [c for c in new if exe and after[c].get("name") == exe]
            if len(same) == 1:
                pid, method = same[0], "only new process"
        return pid, method, note

    def _not_new(self, pid, new, after, note) -> str:
        """没有取得本调用新启动的进程时的说明：区分绑定到已有进程与无法确定进程，并写明用户能做的处理。"""
        if pid is not None:
            proc = after.get(pid, {})
            name = (proc.get("name") or "进程").upper()
            if "/automation" in proc.get("cmdline", "").lower():
                return (f"{self.progid} 未启动新进程，而是绑定到已在运行的 {name}（PID {pid}）。该进程由自动化方式启动，"
                        f"不是本调用启动的，未使用也未结束它；在任务管理器中结束该进程后重试")
            return (f"{self.progid} 未启动新进程，而是绑定到已打开的 {name}（PID {pid}，不是自动化方式启动的）。"
                    f"未使用该进程，以免影响其中打开的文档；关闭该程序的全部窗口后重试")
        # 没有新进程而服务程序已在运行时，对象来自该进程：PowerPoint 只运行一个进程，正显示对话框时拒绝调用，
        # 读取句柄随之失败。只写「无法确定进程」时，模型与用户都无从判断该关闭哪个程序。
        exe = _server_exe(self.progid)
        server = PureWindowsPath(exe).name.lower() if exe else None
        running = [c for c in after if c not in new and after[c].get("name") == server]
        if not new and running:
            names = "、".join(f"{server.upper()}（PID {c}）" for c in running)
            reason = (note or "没有可用的识别方式").rstrip("。")
            return (f"{self.progid} 未启动新进程，而是连接到已在运行的 {names}，{reason}。"
                    f"该程序可能正显示对话框或处理其他操作，未使用也未结束它；关闭该程序的全部窗口，"
                    f"没有窗口时在任务管理器中结束该进程后重试")
        started = "、".join(f"{(after[c].get('name') or '进程').upper()}（PID {c}）" for c in new) or "无"
        return (f"{self.progid} 已创建，但无法确定它所在的进程（{note or '没有可用的识别方式'}；"
                f"服务程序：{exe or '未登记'}；启动后新出现的办公软件进程：{started}），未使用该实例")

    def _register(self, pid, procs, method):
        import psutil

        rule = self.info["rule"]
        common = {"label": self.label, "progid": self.progid, "product": self.info["product"],
                  "version": self.info["version"], "rule": rule, "method": method,
                  "registered_at": time.time(), "status": "running"}
        p = psutil.Process(pid)
        self.entries = [{**common, "role": "component", "pid": pid,
                         "create_time": p.create_time(), "cmdline": procs[pid]["cmdline"][:240]}]
        host = host_of(procs[pid]["cmdline"])
        if host is not None and host in procs:
            self.entries.append({**common, "role": "host", "pid": host,
                                 "create_time": psutil.Process(host).create_time(),
                                 "cmdline": procs[host]["cmdline"][:240]})
        self.pids = [e["pid"] for e in self.entries]
        _append_instances(self.call_dir, self.entries)

    def _configure(self):
        app = self.app
        settings = {
            "docx": [("DisplayAlerts", 0), ("Visible", False)],
            "xlsx": [("DisplayAlerts", False), ("Visible", False), ("AskToUpdateLinks", False),
                     ("ScreenUpdating", False)],
            "pptx": [("DisplayAlerts", 1)],
        }[self.fmt]
        # 3 为强制禁用宏；带宏文件在打开前已被拒绝，此项是第二重保护。
        settings.append(("AutomationSecurity", 3))
        for name, value in settings:
            try:
                setattr(app, name, value)
            except Exception:
                pass

    # ── 只读打开 ──
    def open(self, path):
        """只读打开 path 的一份文件名唯一的副本，副本在 close_doc 时删除。

        打开副本而不是 path 本身：正式文件与工作副本的路径因此不会出现在办公软件的任何记录中。
        ONE_OPEN_PER_INSTANCE 中的组件每个实例只允许打开一次，第二次打开会写入最近文档，此处直接拒绝。
        """
        if util.has_macros(path):
            raise ValueError(f"{Path(path).name} 含宏，拒绝打开")
        if self.progid in ONE_OPEN_PER_INSTANCE and self.opens > 0:
            raise RuntimeError(f"{self.progid} 的每个实例只能打开一个文件；再次打开需使用新实例")
        self.opens += 1
        stage = self.call_dir / "opened"
        stage.mkdir(parents=True, exist_ok=True)
        copy = stage / f"{uuid.uuid4().hex[:8]}-{Path(path).name}"
        shutil.copyfile(path, copy)
        app = self.app
        p = str(copy)
        if self.fmt == "docx":
            doc = app.Documents.Open(FileName=p, ConfirmConversions=False, ReadOnly=True,
                                     AddToRecentFiles=False, Visible=False)
        elif self.fmt == "xlsx":
            doc = app.Workbooks.Open(Filename=p, UpdateLinks=0, ReadOnly=True, AddToMru=False)
        else:
            doc = app.Presentations.Open(p, True, False, False)
        self.opened.append((doc, copy))
        return doc

    def close_doc(self, doc):
        entry = next((e for e in self.opened if e[0] is doc), None)
        try:
            if self.fmt == "docx":
                doc.Close(0)
            elif self.fmt == "xlsx":
                doc.Close(False)
            else:
                doc.Close()
        finally:
            if entry is not None:
                self.opened.remove(entry)
                try:
                    entry[1].unlink()
                except OSError:
                    pass

    def _doc_count(self):
        col = {"docx": "Documents", "xlsx": "Workbooks", "pptx": "Presentations"}[self.fmt]
        return getattr(self.app, col).Count

    # ── 正常结束 ──
    def close(self):
        """关闭本调用打开的文档；实例中没有其他文档时才退出，否则保留实例并报告。"""
        import psutil

        status = "closed"
        try:
            for doc, _ in list(self.opened):
                try:
                    self.close_doc(doc)
                except Exception:
                    pass
            remaining = self._doc_count()
            if remaining == 0:
                self.app.Quit()
            else:
                status = "left_running_other_documents"
        except Exception as e:
            status = f"close_error: {e}"
        finally:
            self.app = None
            self.opened = []
            gc.collect()
            deadline = time.time() + 10
            while status == "closed" and time.time() < deadline:
                if not any(psutil.pid_exists(p) for p in self.pids):
                    break
                time.sleep(0.2)
            if status == "closed" and any(psutil.pid_exists(p) for p in self.pids):
                status = "quit_but_process_alive"
            _update_instances(self.call_dir, self.pids, status)
            self.lock.release()
        return status


class Apps:
    """按格式取得实例：reuse 为真时在同一调用中复用，ONE_OPEN_PER_INSTANCE 的组件打开过一次后改用新实例；
    reuse 为假时每次都启动新实例。结束时统一关闭。"""

    def __init__(self, call_dir, label: str, reuse: bool = True):
        self.call_dir = call_dir
        self.label = label
        self.reuse = reuse
        self.instances = {}
        self.retired = []
        self.residues = {}
        self.statuses = []

    def get(self, fmt) -> Instance:
        cur = self.instances.get(fmt)
        if cur is not None and self.reuse and not (
                cur.progid in ONE_OPEN_PER_INSTANCE and cur.opens > 0):
            return cur
        if cur is not None and self.reuse:
            self.statuses.append(cur.close())
            del self.instances[fmt]
        info = default_app(fmt)
        if not info["available"]:
            raise Unavailable(info["reason"])
        inst = Instance(fmt, info, self.call_dir, f"{self.label}-{fmt}")
        try:
            inst.start()
        finally:
            # 启动失败时同样记录：开始前已存在的自动化进程正是判断失败原因的依据。
            for r in inst.residue:
                self.residues[r["pid"]] = r
        if self.reuse:
            self.instances[fmt] = inst
        else:
            self.retired.append(inst)
        return inst

    @property
    def residue(self):
        return list(self.residues.values())

    def close(self):
        for inst in list(self.instances.values()) + self.retired:
            self.statuses.append(inst.close())
        self.instances.clear()
        self.retired = []
        return self.statuses


def _instances_path(call_dir):
    return Path(call_dir) / "instances.json"


def _load_instances(call_dir):
    p = _instances_path(call_dir)
    return util.read_json(p) if p.exists() else []


def _append_instances(call_dir, entries):
    items = _load_instances(call_dir)
    items.extend(entries)
    util.write_json(_instances_path(call_dir), items)


def _settle_marker(call_dir, marker, status):
    items = _load_instances(call_dir)
    for e in items:
        if e.get("role") == "starting" and e.get("marker") == marker:
            e["status"] = status
    util.write_json(_instances_path(call_dir), items)


def _adopt_unregistered(items, starting, ended_at=None) -> list:
    """把 starting 记录之后、worker 结束（ended_at）之前启动且未登记的自动化进程补登记为本调用的进程，规则取自该记录；
    宿主进程号（host_of）指向已补登记进程的 WPS 组件进程一并补登记，不论启动时刻：宿主在 worker 结束之后仍会启动组件。

    调用方须持有 Lock：持锁期间不会有其他调用启动实例。worker 被结束后、清理取得锁之前，其他调用可能已持锁启动并
    退出（或留下仍有文档的实例），这些进程晚于 ended_at 启动且宿主不是本调用的进程，不补登记。
    """
    known = {e.get("pid") for e in items}
    procs = _procs()
    for m in starting:
        before = set(m.get("before") or [])
        fields = {k: m.get(k) for k in ("label", "progid", "product", "version", "rule")}

        def ours(pid, p, adopted):
            if pid in before or pid in known or p["create_time"] < m["started_at"] - 1:
                return False
            if "/automation" not in p["cmdline"].lower():
                return False
            in_window = ended_at is None or p["create_time"] <= ended_at
            return in_window or host_of(p["cmdline"]) in adopted

        adopted = set()
        # 两遍：第一遍按时间窗取得宿主，第二遍补上其后启动的组件。
        for _ in range(2):
            for pid, p in procs.items():
                if pid not in adopted and ours(pid, p, adopted):
                    adopted.add(pid)
        for pid in sorted(adopted):
            p = procs[pid]
            items.append({**fields, "role": "unregistered", "method": "starting record",
                          "status": "running", "pid": pid, "create_time": p["create_time"],
                          "cmdline": p["cmdline"][:240]})
            known.add(pid)
        m["status"] = "resolved"
    return items


def _update_instances(call_dir, pids, status):
    items = _load_instances(call_dir)
    for e in items:
        if e.get("pid") in pids and e.get("status") == "running":
            e["status"] = status
    util.write_json(_instances_path(call_dir), items)


def cleanup(call_dir, lock_timeout_s: float = 20, ended_at=None) -> list:
    """worker 被结束后按登记处理残留：规则为 end 且 PID 与创建时间均一致时才结束进程，其余只报告。

    有未完成的 starting 记录（进程启动后、登记前被结束）时先持锁补登记（只取 ended_at 之前启动的），再按同一规则处理；
    lock_timeout_s 内未取得锁时这些进程只报告。
    """
    import psutil

    items = _load_instances(call_dir)
    report = []
    starting = [e for e in items if e.get("role") == "starting" and e.get("status") == "starting"]
    lock = Lock(lock_timeout_s) if starting else None
    if lock is not None:
        try:
            lock.acquire()
        except Busy as err:
            lock = None
            for m in starting:
                m["status"] = f"unresolved: {err}"
                report.append({**m, "pid": None, "action": "reported"})
    try:
        if lock is not None:
            items = _adopt_unregistered(items, starting, ended_at)
        report += _end_registered(items, psutil)
    finally:
        if lock is not None:
            lock.release()
    util.write_json(_instances_path(call_dir), items)
    return report


def _end_registered(items, psutil) -> list:
    report = []
    for e in sorted(items, key=lambda x: 0 if x.get("role") == "component" else 1):
        if e.get("role") == "starting":
            continue
        if e.get("status") != "running":
            report.append({**e, "action": "already_closed"})
            continue
        pid, ct = e.get("pid"), e.get("create_time")
        try:
            p = psutil.Process(pid)
            same = abs(p.create_time() - ct) < 0.01
        except psutil.Error:
            same = False
        if not same:
            e["status"] = "exited"
            report.append({**e, "action": "already_exited"})
            continue
        if e.get("rule") != "end":
            e["status"] = "left_running_unverified_component"
            report.append({**e, "action": "reported"})
            continue
        try:
            p.kill()
            p.wait(10)
            e["status"] = "ended_by_pid"
            report.append({**e, "action": "ended"})
        except psutil.Error as err:
            e["status"] = f"end_failed: {err}"
            report.append({**e, "action": "end_failed"})
    return report
