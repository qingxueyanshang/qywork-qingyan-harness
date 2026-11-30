"""安装文档库的依赖：先安装必需的包（requirements.txt），再逐个安装可选的包（requirements-optional.txt）。

用法：python install.py [传给 pip 的附加参数，如 --user]
设置页的「安装」、CI 与运行环境中提供给模型的安装命令都执行本脚本，安装规则只在此处定义。

- 只接受现成的安装包（--only-binary=:all:）：没有安装包时 pip 改为从源码编译，多数电脑上没有编译器，
  编译耗时数分钟后仍然失败。
- 可选的包逐个安装：pip 一次安装多个包时，其中一个没有安装包会使全部不安装。
- 本文件只用早期 Python 3 也能解析的写法（不用 f-string），版本过低的解释器须能执行到版本检查并给出提示。
  worker 的环境探测读取 `MIN_PYTHON`，设置页与本脚本按同一个下限判定。
"""

import re
import subprocess
import sys
from pathlib import Path

MIN_PYTHON = (3, 9)
HERE = Path(__file__).resolve().parent


def specs(name):
    """清单中的包，跳过空行与注释。"""
    lines = (HERE / name).read_text(encoding="utf-8").splitlines()
    return [s for s in (line.strip() for line in lines) if s and not s.startswith("#")]


def pip(extra, args):
    cmd = [sys.executable, "-m", "pip", "install", "--only-binary=:all:",
           "--disable-pip-version-check"] + extra + args
    return subprocess.call(cmd)


def main(argv):
    # 输出被管道接收时按系统区域编码写出，英文 Windows 的 cp1252 无法编码中文；不可编码的字符替换，
    # 不让已完成的安装因打印结果而以失败退出。
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    extra = argv[1:]
    current = "%d.%d" % sys.version_info[:2]
    if sys.version_info < MIN_PYTHON:
        print("当前 Python %s 版本过低，文档库需要 Python %d.%d 及以上。" % ((current,) + MIN_PYTHON))
        return 1
    if pip(extra, ["-r", str(HERE / "requirements.txt")]) != 0:
        print("文档库安装失败，原因见上方 pip 的输出。")
        return 1
    skipped = [re.split(r"[<>=!~;\s]", s)[0] for s in specs("requirements-optional.txt")
               if pip(extra, [s]) != 0]
    if skipped:
        print("文档库已安装。以下可选的包安装失败，对应功能不可用：%s" % "、".join(skipped))
    else:
        print("文档库已安装。")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
