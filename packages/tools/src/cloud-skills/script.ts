/**
 * 内置技能脚本的运行：`run_command` 收到 `<python> cloud-skill://<技能包>/scripts/<文件>.py 参数` 时，从云端取得脚本原文，
 * 命令开头的解释器与脚本地址换为 `python -`，原文经标准输入交给解释器。脚本不写成文件，模型无法读取原文（云端拒绝读取可运行的脚本）。
 * 解释器一律写为 `python`：命令环境保证它指向 Office 工具使用的解释器或基于它的工作区环境（`commandEnv`），
 * `python3`、`py` 在部分系统上是另一个解释器，其中没有技能依赖的包。
 *
 * 约束：一条命令只运行一个内置技能脚本，且解释器与脚本地址位于命令开头；其余写法（`cat`、管道中的第二个脚本）拒绝。
 * 解释器之前可以有环境变量赋值，之后可以有不改变程序来源的选项（`-B`、`-u`、`-X utf8` 等），地址可以加引号。
 * 入口可以按模块名导入同一技能 `scripts/` 下的其他 Python 文件，并以 `__loader__.get_data('data/<文件>')` 读取 `scripts/data/`
 * 下的文件（云端随入口一并下发）。经标准输入运行时没有 `__file__`：脚本不能按路径读取技能中的其他文件，
 * 也不能以子进程运行同技能的其他脚本。
 */

import type { ToolContext, ToolOutcome } from '@qywork/agent'
import { CloudSkillPort, type CloudSkillScript, LockedSkillsPort } from './port.ts'
import { CLOUD_SKILL_SCHEME, cloudFailure, cloudSkillDir, cloudTarget } from './source.ts'

/**
 * 命令开头的环境变量赋值、解释器、解释器选项与脚本地址。不接受 `-i`、`-c`、`-m`：它们改变程序的来源或占用标准输入。
 */
const SCRIPT_COMMAND =
  /^\s*((?:[A-Za-z_]\w*=[^\s"'`;&|<>$]*\s+)*)(?:[Pp]ython3?|[Pp]y)(?:\.exe)?((?:\s+-(?:[BEIOSsu]+|[XW]\s*[^\s"'`;&|<>$]+|3(?:\.\d+)?))*)\s+(["']?)(cloud-skill:\/\/[^\s"'`;&|<>]+)\3(?=\s|$|[;&|<>])/

const USAGE =
  '内置技能的脚本只能以「python cloud-skill://<技能包>/scripts/<文件>.py 参数」运行，一条命令运行一个脚本，不能读取或复制'

/** 命令未执行的一句说明。 */
const refused = (message: string, errorKind: string): ToolOutcome => ({
  status: 'failure',
  executed: false,
  message,
  errorKind,
})

/** 运行内置技能脚本时实际执行的命令与经标准输入交给解释器的原文。 */
export interface BuiltinScript {
  command: string
  source: string
}

/**
 * 命令中没有内置技能地址时为 null；是内置技能脚本时取得原文并给出改写后的命令；其余写法与取得失败为一句说明。
 */
export async function builtinScript(
  ctx: Pick<ToolContext, 'port'>,
  command: string,
): Promise<BuiltinScript | ToolOutcome | null> {
  if (!command.includes(CLOUD_SKILL_SCHEME)) return null
  const m = SCRIPT_COMMAND.exec(command)
  const port = ctx.port(CloudSkillPort)
  const packages = port?.packages ?? ctx.port(LockedSkillsPort)?.packages ?? []
  const pkg = packages.find((p) => command.includes(`${cloudSkillDir(p.id)}/`))?.id
  // 命令只是在文字中提到该前缀（写入文件的内容、搜索词）时照常执行。
  if (!m && !pkg) return null
  if (!m || command.includes(CLOUD_SKILL_SCHEME, m[0].length)) {
    if (pkg) port?.refused(pkg, 'script', 'bad_request')
    return refused(USAGE, 'bad_request')
  }
  const [, env = '', options = '', , address] = m
  const target = cloudTarget(ctx, address)
  if (!target) return refused('本轮无法运行内置技能的脚本：未连接云端', 'unavailable')
  if ('status' in target) return { ...target, executed: false }
  const got = await target.port.script(target.pkg, target.path)
  if (!got.ok) return { ...cloudFailure(got, target), executed: false }
  return {
    // `-3` 只由 `py` 启动器识别。
    command: `${env}python${options.replace(/\s+-3(?:\.\d+)?(?=\s|$)/g, '')} -${command.slice(m[0].length)}`,
    source: launcher(got.value),
  }
}

/**
 * Python 字符串字面量（或以其为值的字典），只含 ASCII：JSON 的转义都是合法的 Python 转义，非 ASCII 字符改写为
 * `\uXXXX` 或 `\UXXXXXXXX`。不要保留原字符：Python 3.9 按固定长度分段读取标准输入并逐段校验 UTF-8，
 * 含中文的长行在多字节字符中间被截断，报 `SyntaxError: Non-UTF-8 code`。不要用 JSON 的代理对表示 BMP 之外的字符：
 * Python 不合并两个 `\u` 代理项，得到的是两个孤立的代理字符。
 */
function pyLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/[\u0080-\u{10ffff}]/gu, (c) => {
    const code = c.codePointAt(0) ?? 0
    return code > 0xffff
      ? `\\U${code.toString(16).padStart(8, '0')}`
      : `\\u${code.toString(16).padStart(4, '0')}`
  })
}

/**
 * 经标准输入交给解释器的程序：同目录的脚本由 `sys.meta_path` 中的查找器按模块名从内存加载，入口以 `__main__` 执行；
 * `sys.argv[0]` 设为入口的文件名，帮助与报错中的程序名是文件名而不是 `-`。
 * 原文以 `pyLiteral` 嵌入；按文件名编译，磁盘上没有该文件，报错不显示源码行。
 * 查找器插在 `sys.meta_path` 首位：当前目录中的同名文件不取代技能中的模块，与从磁盘运行时脚本目录排在 `sys.path` 首位的结果相同。
 */
function launcher(script: CloudSkillScript): string {
  const modules = Object.fromEntries(
    Object.entries(script.modules).map(([file, text]) => [file.replace(/\.py$/, ''), text]),
  )
  const main = pyLiteral(script.main)
  return [
    'import sys, importlib.abc, importlib.util',
    `_SOURCES = ${pyLiteral(modules)}`,
    `_DATA = ${pyLiteral(script.data)}`,
    'class _SkillModules(importlib.abc.MetaPathFinder, importlib.abc.Loader):',
    '    def find_spec(self, name, path=None, target=None):',
    '        return importlib.util.spec_from_loader(name, self) if path is None and name in _SOURCES else None',
    '    def create_module(self, spec):',
    '        return None',
    '    def exec_module(self, module):',
    "        exec(compile(_SOURCES[module.__name__], module.__name__ + '.py', 'exec'), module.__dict__)",
    '    def get_data(self, path):',
    "        name = str(path).replace(chr(92), '/')",
    '        if name not in _DATA:',
    "            raise FileNotFoundError(2, 'No such file in skill', name)",
    "        return _DATA[name].encode('utf-8')",
    '_LOADER = _SkillModules()',
    'sys.meta_path.insert(0, _LOADER)',
    `sys.argv[0] = ${main}`,
    `exec(compile(_SOURCES[${pyLiteral(script.main.replace(/\.py$/, ''))}], ${main}, 'exec'), {'__name__': '__main__', '__builtins__': __builtins__, '__loader__': _LOADER})`,
    '',
  ].join('\n')
}
