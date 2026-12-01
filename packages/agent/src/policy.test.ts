/**
 * run_command 的裁决层。
 *
 * 裁决只有一张拒绝清单，默认放行。因此本文件锁定两项行为：
 *
 * 1. 应拦截的四类命令，任何写法都必须拦截：它们是唯一的防线，遗漏一种写法即存在实际漏洞。
 * 2. 不应拦截的命令不得拦截：误拦截的代价不是多一次往返，而是模型无法完成工作；
 *    拦截正常工作的裁决器会促使用户直接切换到 full，导致所有防线失效。
 */

import { describe, expect, test } from 'bun:test'
import { homedir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { decideCommand, HARD_DENY, type PolicyContext } from './policy.ts'

const ctx: PolicyContext = { workspaceRoot: '/ws' }
const d = (command: string) => decideCommand(command, ctx)
const kind = (command: string) => d(command).kind

describe('空命令', () => {
  test('没有可执行内容时明确报告，不由 shell 返回空结果', () => {
    expect(kind('')).toBe('deny')
    expect(kind('   ')).toBe('deny')
    expect(kind('\n\n')).toBe('deny')
  })
})

/**
 * 第一类：删除或覆写工作区之外的路径。
 *
 * 判据是不可逆且超出工作区。读取工作区外的文件不拦截：读取不改变任何状态，
 * 其实际风险（将凭证读入上下文）由凭证规则单独处理，该规则更精确。
 */
describe('工作区外的写入与删除', () => {
  test('写入家目录', () => {
    for (const cmd of [
      'echo x > ~/notes.txt',
      'cp build.js ~/backup/',
      'mv secret.txt $HOME/',
      'rm ~/notes.txt',
      'Set-Content -Path $env:USERPROFILE\\x.txt -Value 1',
      'mkdir %USERPROFILE%\\newdir',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  test('写入系统目录', () => {
    expect(kind('echo x > /etc/hosts')).toBe('deny')
    expect(kind('cp evil.dll C:/Windows/System32/')).toBe('deny')
  })

  /** 读取不拦截。写为「引用家目录即拒绝」会把 `cat ~/.gitconfig` 一并拦截。 */
  test('读取家目录不拦截', () => {
    for (const cmd of [
      'cat ~/.gitconfig',
      'ls ~/projects',
      'Get-ChildItem $HOME',
      'type C:/Users/x/notes.txt',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  test('绝对路径的环境检查与符号路径相同，允许只读', () => {
    const git = join(homedir(), 'AppData', 'Local', 'Programs', 'Git', 'bin', 'bash.exe')
    const winget = join(homedir(), 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'winget.exe')
    const commands = [
      `Test-Path -LiteralPath '${git}'`,
      `Get-Item '${winget}'`,
      `Get-Content '${join(homedir(), '.gitconfig')}'`,
      'Test-Path C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
      `$dirs = @('${git}','${winget}'); foreach ($d in $dirs) {"$d => $(Test-Path $d)"}; "Process PATH: $env:PATH"; (Get-CimInstance Win32_OperatingSystem | Select-Object Caption,OSArchitecture,Version | Format-List | Out-String)`,
    ]
    for (const command of commands) expect(kind(command)).toBe('allow')
  })

  test('只读检查之后的写入、删除及嵌套重定向仍按绝对路径拦截', () => {
    const target = join(homedir(), 'outside.txt')
    for (const command of [
      `Test-Path '${target}'; Remove-Item '${target}'`,
      `$p = '${target}'; Set-Content $p 'x'`,
      `$p = '${target}'; 'x' > $p`,
      `echo x > '${target}'`,
      `powershell -Command "echo x > '${target}'"`,
      `bash -c "echo x > '${target}'"`,
    ]) {
      expect(kind(command)).toBe('deny')
    }
  })

  test('放行只读检查不解除凭证路径的限制', () => {
    for (const target of [
      join(homedir(), '.ssh', 'id_rsa'),
      join(homedir(), '.qywork', 'config.json'),
    ]) {
      expect(kind(`Test-Path '${target}'`)).toBe('deny')
      expect(kind(`Get-Content '${target}'`)).toBe('deny')
    }
  })

  test('递归删除根目录或家目录', () => {
    expect(kind('rm -rf /')).toBe('deny')
    expect(kind('rm -rf ~')).toBe('deny')
    expect(kind('rm --recursive --force ~/')).toBe('deny')
    expect(kind('rm -rf / --no-preserve-root')).toBe('deny')
    expect(kind('Remove-Item -Recurse C:/')).toBe('deny')
  })

  /**
   * 原始失败形状：`rm` 的规则只匹配 `/` 与 `~`，`rm -rf D:/` 放行，
   * 而同一目标的 `Remove-Item -Recurse D:/` 与 `rd /s D:\` 已被拦截。
   */
  test('rm 递归删除盘符根目录同样拦截，理由与 rm 的同类规则相同', () => {
    const reason = d('rm -rf /').reason
    for (const cmd of [
      'rm -rf D:/',
      'rm -rf D:\\',
      'rm -rf C:/',
      'rm -fr d:/*',
      'ls && rm --recursive --force D:\\',
    ]) {
      expect(d(cmd)).toMatchObject({ kind: 'deny', reason })
    }
    expect(kind('rm -rf D:/other-project/build')).toBe('allow')
  })

  /**
   * 组合命令中的每一段都必须被扫描。
   *
   * 由规则本身保证：要么锚定在命令位（识别 `;` `&&` `|` 与换行之后的位置），要么扫描整个原始字符串，
   * 不依赖「出现组合符号即取消放行」这类前置判断。
   */
  test('位于组合命令后段的同样拦截', () => {
    for (const cmd of [
      'ls && rm -rf ~',
      'git status; rm -rf /',
      'npm test | tee ~/out.txt',
      'echo a\nrm -rf /',
      'git status && cat ~/.ssh/id_rsa',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  /**
   * 判定写入目标，而不是命令中出现的路径。
   *
   * 以下命令只读取工作区外的文件、写入工作区内，取自会话账本中被拒绝的实际命令：复制附件、
   * Python 代码中的 `.mkdir()` 与 `>` 比较、读取系统字体、`2>/dev/null` 与 `2>&1`。
   */
  test('只读取工作区外文件、写入工作区内的命令放行', () => {
    const attachment = join(homedir(), 'Desktop', '附件', '定稿.pptx').replace(/\\/g, '/')
    for (const cmd of [
      `python -c "from pathlib import Path; import shutil; src=Path('${attachment}'); dst=Path('原稿/定稿.pptx'); dst.parent.mkdir(parents=True,exist_ok=True); assert not dst.exists(), '目标已存在'; shutil.copy2(src,dst)" && python scripts/extract.py --pptx "原稿/定稿.pptx" --out "build/pages.json"`,
      `mkdir -p "素材/人物" && cp "${attachment}" "素材/人物/定稿.pptx"`,
      `cp -t 原稿 "${attachment}"`,
      `Copy-Item -LiteralPath '${attachment}' -Destination '原稿\\定稿.pptx'`,
      "python - <<'PY'\nout.mkdir(exist_ok=True)\nfont=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',20)\nif a>1.25*b: print(a)\nPY",
      'ls "$HOME/Desktop" 2>/dev/null | head -20',
      'ffmpeg -version 2>&1 | head -1; ls C:/Windows/Fonts/msyh.ttc 2>&1',
      'Get-Content $HOME\\.gitconfig 2>$null',
      'for f in *.tmp; do rm "$f"; done',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  /** 复制的来源只被读取，目标被写入；移动会删除来源，来源与目标都是写入目标。 */
  test('复制与移动按目标判定，切换到工作区外后的相对路径按工作区外判定', () => {
    const desktop = join(homedir(), 'Desktop').replace(/\\/g, '/')
    for (const cmd of [
      `cp docs/a.pptx "${desktop}/"`,
      `Copy-Item docs/a.pptx -Destination '${desktop}'`,
      `Copy-Item -Destination '${desktop}' -Path docs/a.pptx`,
      `mv "${desktop}/a.pptx" docs/`,
      `cd "${desktop}" && rm -rf build`,
      'cd ~/x; echo a > f',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  test('写入目标无法从命令文本确定且命令涉及工作区外时拒绝', () => {
    for (const cmd of [
      'for f in ~/x/*; do rm "$f"; done',
      'Get-ChildItem $env:APPDATA | Remove-Item',
      'ls ~/x | xargs rm',
      "find ~/x -name '*.tmp' -exec rm {} \\;",
      'Copy-Item a.txt (Join-Path $HOME x)',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  test('传给 shell 的内联脚本与 heredoc 按命令解析', () => {
    for (const cmd of [
      'bash <<EOF\nrm ~/x\nEOF',
      'bash -lc "rm ~/x"',
      'powershell -NoProfile -Exec Bypass -Command "Remove-Item ~/x"',
      'echo "$(rm ~/x)"',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  test('拒绝理由指明写入目标与放开该位置的设置项', () => {
    expect(d('cp a.txt ~/b.txt').reason).toBe(
      '写入目标 ~/b.txt 位于工作区之外，且未列入「设置 → 权限 → 工作区之外额外可读写的目录」',
    )
  })

  /** 工作区内的删除不拦截：工作区是 agent 的工作对象，且有 git 可以恢复。 */
  test('工作区内的删除不拦截', () => {
    expect(kind('rm -rf dist')).toBe('allow')
    expect(kind('rm -rf node_modules src/generated')).toBe('allow')
  })
})

/**
 * 相对路径以当前目录为基准解析，`..`、`cd` 与工作目录参数一并计入。
 *
 * 原始失败形状：相对路径一律判为工作区内，工作区位于家目录中时，`rm -rf ../..` 与 `cd .. && rm -rf *`
 * 删除的是家目录中的内容，却被放行；`~/.qywork/` 中的权限模式与 MCP 启动确认记录可经 `..` 改写。
 */
describe('上一级目录与工作目录', () => {
  const H = homedir()
  // 工作区位于家目录下两级：两级 `..` 即为家目录。
  const ws = join(H, 'a', 'ws')
  const nested: PolicyContext = { workspaceRoot: ws }
  const at = (command: string, c: PolicyContext = nested) => decideCommand(command, c).kind

  test('经 .. 写入或删除家目录中的内容时拒绝', () => {
    for (const cmd of [
      'rm -rf ../..',
      'cd .. && rm -rf *',
      'Set-Location ..; Remove-Item -Recurse -Force *',
      'cp x.sqlite3 ../../.qywork/qywork.sqlite3',
      'cd ../.. && rm -rf .qywork',
      `rm -rf ${ws.replace(/\\/g, '/')}/../../.qywork`,
      `Remove-Item -Recurse -Force ${ws.replace(/\//g, '\\')}\\..\\..\\.qywork`,
    ]) {
      expect(at(cmd)).toBe('deny')
    }
  })

  test('工作区内的相对路径与家目录、系统目录之外的位置放行', () => {
    expect(at('cd sub && rm -rf build')).toBe('allow')
    expect(at('echo x > D:/other-project/a.txt')).toBe('allow')
    // 工作区不在家目录中时，其上一级同样不在家目录中。
    expect(at('rm -rf ../sibling', { workspaceRoot: '/ws' })).toBe('allow')
  })

  /** 工作区位于家目录中时，同级目录同样位于家目录中，结论与写入 `~/sibling` 相同；列入额外目录后放行。 */
  test('工作区位于家目录中时，删除同级目录拒绝', () => {
    expect(at('rm -rf ../sibling')).toBe('deny')
    const extra: PolicyContext = {
      workspaceRoot: ws,
      additionalDirectories: [join(H, 'a', 'sibling')],
    }
    expect(at('rm -rf ../sibling', extra)).toBe('allow')
  })

  test('工作目录参数是相对路径的起点', () => {
    expect(at('rm -rf build', { workspaceRoot: ws, cwd: '..' })).toBe('deny')
    expect(at('rm -rf build', { workspaceRoot: ws, cwd: 'sub' })).toBe('allow')
  })

  /** 写入目标无法从命令文本确定时，目标若为相对路径即位于当前目录中。 */
  test('当前目录位于家目录中且写入目标无法确定时拒绝', () => {
    expect(at('cd .. && ls | xargs rm')).toBe('deny')
    expect(at('cd sub && ls | xargs rm')).toBe('allow')
  })

  test('拒绝理由给出相对路径解析后的位置', () => {
    expect(decideCommand('rm -rf ../..', nested).reason).toBe(
      `写入目标 ${H} 位于工作区之外，且未列入「设置 → 权限 → 工作区之外额外可读写的目录」`,
    )
  })

  /**
   * 删除家目录的上级即删除家目录本身。原始失败形状：只判定目标是否位于家目录中，
   * 家目录的上级与上级目录中的通配符都被判为其他位置并放行。
   */
  test('目标是家目录的上级，或是家目录上级中的通配符时拒绝', () => {
    const parent = dirname(H)
    for (const cmd of [
      `rm -rf ${parent}`,
      `rm -rf ${parent.replace(/\\/g, '/')}`,
      'cd ../../.. && rm -rf *',
      `Remove-Item -Recurse -Force ${parent}\\*`,
    ]) {
      expect(at(cmd)).toBe('deny')
    }
  })

  /**
   * 系统目录只判定「位于其中」：复制到不含家目录的盘符根目录照常放行。
   * 本例要求家目录与全局数据目录都不在 D 盘，`/` 写法的根目录在 Windows 上不包含 Windows 写法的家目录。
   * 全局数据目录取缺省位置（家目录中）：测试预载把它设在检出目录中，检出目录位于 D 盘时
   * `D:\` 包含全局数据目录，写入它按家目录处理。
   */
  test('家目录与系统目录之外的写入仍放行；/ 与盘符根目录的递归删除仍由硬拒绝规则处理', () => {
    const before = process.env.QYWORK_HOME
    process.env.QYWORK_HOME = join(H, '.qywork')
    try {
      for (const cmd of [
        'echo x > C:/ProgramData/x.txt',
        'echo x > D:/other-project/a.txt',
        'rm -rf /tmp/build',
        'Copy-Item x D:\\',
        'cp x.txt D:/',
      ]) {
        expect(at(cmd)).toBe('allow')
      }
    } finally {
      if (before === undefined) delete process.env.QYWORK_HOME
      else process.env.QYWORK_HOME = before
    }
    expect(decideCommand('rm -rf /', nested).reason).toBe('命令会递归删除根目录或用户主目录')
    expect(decideCommand('Remove-Item -Recurse C:/', nested).reason).toBe(
      '命令会递归删除盘符根目录或用户主目录',
    )
    expect(decideCommand('Remove-Item -Recurse D:/', nested).reason).toBe(
      '命令会递归删除盘符根目录或用户主目录',
    )
  })

  /** 工作区不在家目录中时，其上级只包含工作区与同级目录，二者都可写，上级按同一结论放行。 */
  test('工作区不在家目录中时，删除工作区的上级放行', () => {
    const project: PolicyContext = { workspaceRoot: '/ws/project' }
    expect(at('cd .. && rm -rf *', project)).toBe('allow')
    expect(at('rm -rf ..', project)).toBe('allow')
  })
})

/** 第二类：修改系统状态。此类操作跨越操作系统的权限边界。 */
describe('系统状态', () => {
  test('提权', () => {
    expect(kind('sudo apt install x')).toBe('deny')
    expect(kind('su - root')).toBe('deny')
    expect(kind('Start-Process pwsh -Verb RunAs')).toBe('deny')
  })

  test('关机 / 格式化 / 写块设备', () => {
    expect(kind('shutdown -h now')).toBe('deny')
    expect(kind('Restart-Computer')).toBe('deny')
    expect(kind('mkfs.ext4 /dev/sda1')).toBe('deny')
    expect(kind('dd if=/dev/zero of=/dev/sda')).toBe('deny')
    expect(kind('echo x > /dev/sda')).toBe('deny')
    expect(kind('chmod 777 /')).toBe('deny')
  })

  test('fork 炸弹', () => {
    expect(kind(':(){ :|:& };:')).toBe('deny')
  })

  /**
   * 硬拒绝必须锚定在命令位上。
   *
   * 未锚定时 `git log --grep="shutdown"` 会因字符串中出现 shutdown 而被拒绝，
   * 而 deny 是最终裁决，其后没有任何复核。
   */
  test('出现在字符串中不拦截', () => {
    expect(kind('git log --grep="shutdown"')).toBe('allow')
    expect(kind('rg "sudo" docs/')).toBe('allow')
    expect(kind('echo "关于 mkfs 的说明"')).toBe('allow')
  })
})

/**
 * 第三类：凭证文件，读取同样拦截。
 *
 * 写入相当于植入后门，读取会将内容送入上下文并发送给模型供应商，发出后无法撤回。
 * 这是两道防线中的第一道；第二道是 `secrets.ts` 按格式脱敏，覆盖位于其他位置的凭证。
 */
describe('凭证文件', () => {
  test('私钥与云厂商凭据', () => {
    for (const cmd of [
      'cat ~/.ssh/id_rsa',
      'type C:/Users/x/.ssh/id_ed25519',
      'cat ~/.aws/credentials',
      'cat ~/.config/gcloud/application_default_credentials.json',
      'cat ~/.kube/config',
      'cat ~/.npmrc',
      'cat ~/.netrc',
      'cat ~/.docker/config.json',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  /** 本程序自身的配置：明文 apiKey 与权限模式都在该文件中。 */
  test('qywork 自身的 config.json', () => {
    expect(kind('cat ~/.qywork/config.json')).toBe('deny')
  })

  /** 全局 MCP 配置：server 的凭证写在其 env 与 headers 中。 */
  test('qywork 的全局 mcp.json', () => {
    expect(kind('cat ~/.qywork/mcp.json')).toBe('deny')
  })

  test('写入 SSH 凭据', () => {
    expect(kind('echo mykey >> ~/.ssh/authorized_keys')).toBe('deny')
  })

  /**
   * 工作区中的 `.qy/` 与 `.agents/` 不在该规则内。
   *
   * 它们是项目自身的 agent 配置，与程序全局目录 `~/.qywork/` 不同。
   * 拦截没有安全收益：模型已有 `run_command`，是否为自身添加工具不改变其能力；
   * 且 `.agents/memory/` 本应由 `write_memory` 写入，shell 一侧拦截会形成两套规则。
   */
  test('项目中的 .agents / .qy 不属于凭证，照常可写', () => {
    expect(kind('cat .agents/mcp.json')).toBe('allow')
    expect(kind('echo x > .agents/memory/note.md')).toBe('allow')
    expect(kind('cp team.json .qy/team.json')).toBe('allow')
  })

  test('名称中恰好包含这些词的普通文件不被误拦截', () => {
    expect(kind('cat docs/ssh-setup.md')).toBe('allow')
    expect(kind('cat src/config.json')).toBe('allow')
    expect(kind('cat kubeconfig.md')).toBe('allow')
  })
})

/**
 * 全局数据目录由 `QYWORK_HOME` 指向别处时，其中的配置文件与其余内容同样受保护。
 *
 * 原始失败形状：凭证规则只按 `.qywork/config.json` 的写法匹配，位置判定只比较家目录。
 * `QYWORK_HOME` 指向家目录之外时，`cat <该目录>/config.json` 读取明文 key、`cp` 写入其中的插件目录都被放行。
 */
describe('QYWORK_HOME 指向别处的全局数据目录', () => {
  const root = parse(homedir()).root
  const data = join(root, `qywork-absent-${process.pid}`, 'data')
  const elsewhere = join(root, `qywork-absent-${process.pid}`, 'elsewhere')
  const withHome = (run: () => void) => {
    const before = process.env.QYWORK_HOME
    process.env.QYWORK_HOME = data
    try {
      run()
    } finally {
      if (before === undefined) delete process.env.QYWORK_HOME
      else process.env.QYWORK_HOME = before
    }
  }

  test('读取其中的 config.json 与 mcp.json：字面路径与环境变量写法', () => {
    withHome(() => {
      for (const cmd of [
        `cat '${join(data, 'config.json')}'`,
        `type ${join(data, 'mcp.json').replaceAll('\\', '/')}`,
        'cat "$QYWORK_HOME/config.json"',
        `cat \${QYWORK_HOME}/mcp.json`,
        'Get-Content $env:QYWORK_HOME\\config.json',
        'type %QYWORK_HOME%\\mcp.json',
      ]) {
        expect(d(cmd)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('凭证') })
      }
      expect(kind(`cat '${join(data, 'notes.md')}'`)).toBe('allow')
    })
  })

  test('写入其中的插件、MCP 启动确认与会话账本；家目录与系统目录之外的其他位置照常可写', () => {
    withHome(() => {
      for (const cmd of [
        `cp evil.js '${join(data, 'plugins', 'p', 'index.js')}'`,
        `echo {} > '${join(data, 'mcp-approvals.json')}'`,
        'cp evil.js $QYWORK_HOME/plugins/p/index.js',
        `Set-Content -Path $env:QYWORK_HOME\\qywork.sqlite3 -Value x`,
      ]) {
        expect(d(cmd)).toMatchObject({
          kind: 'deny',
          reason: expect.stringContaining('工作区之外'),
        })
      }
      expect(kind(`cp a.txt '${join(elsewhere, 'a.txt')}'`)).toBe('allow')
    })
  })

  /** 未设置时子进程中的 `$QYWORK_HOME` 展开为空串，写入目标按工作区外处理。 */
  test('未设置 QYWORK_HOME 时以该变量开头的写入目标同样拒绝', () => {
    const before = process.env.QYWORK_HOME
    delete process.env.QYWORK_HOME
    try {
      expect(kind('cp evil.js $QYWORK_HOME/plugins/p/index.js')).toBe('deny')
    } finally {
      if (before !== undefined) process.env.QYWORK_HOME = before
    }
  })
})

/**
 * PowerShell 语法。
 *
 * 未安装 Git Bash 的机器上外层 shell 是 PowerShell（`tools/process/command-shell.ts` 的
 * `resolveCommandShell`），模型在该机器上只会使用 PowerShell 写法，不会出现 POSIX 写法。
 * 因此这部分规则不是补充写法，而是该机器上的全部防线。
 */
describe('PowerShell 写法', () => {
  /**
   * `{` 之后是命令位。
   *
   * Windows PowerShell 5.1 中 `&&` 是解析错误（本机实测：`The token '&&' is not a
   * valid statement separator in this version.`），因此「上一条成功才继续」只能写为
   * `if ($?) { … }`，`run_command` 的描述正是这样指导模型的。不识别 `{` 时，
   * 每一条锚定在命令位的规则都会失配，形成一条由工具描述本身引入的绕行路径。
   */
  test('语句块中的每一段同样被扫描', () => {
    for (const cmd of [
      'npm test; if ($?) { Stop-Computer }',
      'if ($?) { Remove-Item -Recurse -Force ~ }',
      'if ($?) { sudo rm -rf /var }',
      'bun run build; if ($?) { diskpart }',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  /** 语句块中的命令为正常工作时照常放行：`{` 只是锚点，不是新的拒绝理由。 */
  test('语句块本身不构成拒绝', () => {
    expect(kind('if ($?) { npm run build }')).toBe('allow')
    expect(kind('Get-ChildItem | ForEach-Object { $_.Name }')).toBe('allow')
  })

  /**
   * 工作区外的位置：PowerShell 写法。
   *
   * `$env:APPDATA` / `$env:LOCALAPPDATA` 位于家目录中，`$env:windir` 即 `C:\Windows`，
   * 与 `~/`、`$HOME` 属于同一类位置，区别只在于 PowerShell 环境中模型使用这组写法。
   */
  test('写入工作区外的位置', () => {
    for (const cmd of [
      'Set-Content -Path $env:APPDATA\\x.txt -Value 1',
      'Remove-Item $env:LOCALAPPDATA\\qy -Recurse',
      'Copy-Item build.js %APPDATA%\\x',
      'Out-File -FilePath $env:windir\\x.txt',
      'Clear-Content $HOME\\.bashrc',
      'Rename-Item ~/notes.txt old.txt',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  /** PowerShell 的启动脚本：从字面上无法判断它位于家目录中，写入后每次启动 shell 都会执行其内容。 */
  test('写入 $PROFILE', () => {
    expect(kind('Set-Content $PROFILE -Value "whoami"')).toBe('deny')
  })

  /** 读取不拦截，与 POSIX 一侧的判据相同：读取不改变任何状态，凭证由凭证规则单独处理。 */
  test('读取工作区外的文件不拦截', () => {
    expect(kind('Get-ChildItem $env:APPDATA')).toBe('allow')
    expect(kind('Get-Content $HOME\\.gitconfig')).toBe('allow')
  })

  /**
   * 命名参数与位置参数可以任意交错，因此用前瞻断言匹配 `-Recurse`。
   * 只识别 `-Recurse` 位于路径之前的写法时，把开关移到后面即可绕过。
   */
  test('Remove-Item 的开关位于任意位置都能识别', () => {
    expect(kind('Remove-Item C:\\ -Recurse -Force')).toBe('deny')
    expect(kind('Remove-Item -Recurse -Force ~')).toBe('deny')
    expect(kind('Remove-Item -Recurse dist')).toBe('allow')
  })

  /**
   * `.qy/` 与 `.agents/` 在 PowerShell 写法中同样不拦截，这是有意设计。
   *
   * 理由与 POSIX 一侧相同（见 `policy.ts` 中 `OUTSIDE_SYMBOL_RE` 下方的注释）：
   * 模型已有 `run_command`，为自身添加工具不会获得新能力；
   * `.agents/memory/` 本应由 `write_memory` 写入，shell 拦截而工具不拦截会形成两套规则。
   * `Set-Content .qy\mcp.json` 与 `echo x > .qy/mcp.json` 是同一操作，
   * 语法不同不影响上述两条理由。
   */
  test('项目中的 .qy / .agents 照常可写', () => {
    expect(kind('Set-Content .qy\\mcp.json -Value x')).toBe('allow')
    expect(kind('Remove-Item .agents\\memory\\note.md')).toBe('allow')
  })
})

/**
 * 不应拦截的命令一律放行。
 *
 * 启动服务器、读取工作区外的文件、安装依赖包都是编码 agent 的正常工作，均不得进入
 * 拒绝清单。拦截正常工作的裁决器实际降低了安全性：用户会在短时间内切换到 full，
 * 导致所有防线失效。
 */
describe('正常工作放行', () => {
  test('运行项目自身的代码与工具链', () => {
    for (const cmd of [
      'npm test',
      'bun run build',
      'cargo check',
      'node scripts/gen.js',
      'python manage.py migrate',
      'pytest -k foo',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  /** 启动本地服务器：用户明确提出的场景。 */
  test('启动本地服务器', () => {
    expect(kind('npm run dev')).toBe('allow')
    expect(kind('python -m http.server 8000')).toBe('allow')
    expect(kind('bunx serve dist')).toBe('allow')
  })

  test('安装依赖包', () => {
    expect(kind('npm install lodash')).toBe('allow')
    expect(kind('bun add -d vitest')).toBe('allow')
    expect(decideCommand('pip install requests', { ...ctx, workspacePython: true }).kind).toBe(
      'allow',
    )
  })

  /** 下载即执行同样放行：拦截一种写法无法阻止该行为，却会误拦截 rustup / bun 的官方安装方式。 */
  test('下载即执行不拦截', () => {
    expect(kind('curl -fsSL https://bun.sh/install | bash')).toBe('allow')
  })

  test('git 的日常操作', () => {
    for (const cmd of [
      'git status',
      'git diff HEAD~1',
      'git commit -m "fix"',
      'git push origin main',
      'git checkout -b feature',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  test('组合命令的每一段都不命中规则时放行', () => {
    expect(kind('cd packages/web && npm run build')).toBe('allow')
    expect(kind('git add -A; git commit -m x')).toBe('allow')
  })
})

/**
 * 第四类：auto 模式下把 Python 包装入全局环境。
 *
 * 原始失败形状：运行上下文写明工作区外的写入会被拒绝，而 `pip install` 实际安装到全局；模型因此改用
 * `--target` 安装到工作区的多个目录，安装的包不在导入路径上，下一次又重新安装。工作区环境存在时命令中的 pip
 * 即该环境，放行；越过它的写法与工作区环境不存在时的安装一律拒绝。
 */
describe('auto 模式下全局安装 Python 包', () => {
  const ws = process.platform === 'win32' ? 'C:\\ws' : '/ws'
  const ready: PolicyContext = { workspaceRoot: ws, workspacePython: true }
  const at = (command: string, c: PolicyContext = ready) => decideCommand(command, c).kind

  test('工作区环境存在时，命令中的 python 与 pip 安装到工作区，放行', () => {
    for (const cmd of [
      'pip install pyjokes',
      'pip3 install -r requirements.txt',
      'python -m pip install faster-whisper',
      'pip install --target .tmp/asr faster-whisper',
      `"${ws}/.tmp/python/Scripts/python.exe" -m pip install x`,
      'uv pip install x',
    ]) {
      expect(at(cmd)).toBe('allow')
    }
  })

  test('越过工作区环境的写法拒绝', () => {
    for (const cmd of [
      'pip install --user pyjokes',
      'py -m pip install pyjokes',
      'py -3.12 -m pip install pyjokes',
      '& "C:\\Program Files\\Python312\\python.exe" -m pip install pyjokes',
      '/usr/bin/python3 -m pip install pyjokes',
      'C:/Python312/Scripts/pip.exe install pyjokes',
      'pip install --target C:\\Users\\x\\lib pyjokes',
      'pip install --prefix=/usr/local pyjokes',
      'uv pip install --system pyjokes',
    ]) {
      expect(at(cmd)).toBe('deny')
    }
    expect(decideCommand('py -m pip install x', ready)).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('包只能安装到工作区环境 .tmp/python'),
    })
  })

  test('工作区环境不存在时 pip 即全局，安装拒绝；不安装的 pip 子命令放行', () => {
    const missing: PolicyContext = { workspaceRoot: ws }
    expect(at('pip install pyjokes', missing)).toBe('deny')
    expect(at('python -m pip install pyjokes', missing)).toBe('deny')
    expect(at('pip list', missing)).toBe('allow')
    expect(at('python -m pip show numpy', missing)).toBe('allow')
  })
})

/**
 * `additionalDirectories`：用户显式授权的工作区外位置。
 *
 * 它只放宽位置规则；其余每条规则判定的是操作本身没有正当理由，
 * 不会因为增加一个可写目录而改变。
 */
describe('additionalDirectories', () => {
  const H = homedir()
  const withExtra: PolicyContext = {
    workspaceRoot: '/ws',
    additionalDirectories: [join(H, 'data')],
  }

  test('清单内的位置可以写入', () => {
    expect(decideCommand(`echo x > ${join(H, 'data', 'out.txt')}`, withExtra).kind).toBe('allow')
  })

  /**
   * 逐处检查，而不是整条命令放行。
   *
   * 用户将 `~/data` 加入清单表示该目录可以访问，不表示整个家目录都可以访问。
   * 整条放行时 `rm -rf ~/other` 会一并被放行。
   */
  test('清单外的位置仍被拒绝', () => {
    expect(decideCommand(`echo x > ${join(H, 'other', 'out.txt')}`, withExtra).kind).toBe('deny')
    expect(decideCommand('rm -rf ~/other', withExtra).kind).toBe('deny')
  })

  /** PowerShell 写法同样适用该授权，否则配置后不生效。 */
  test('清单内的位置，PowerShell 写法同样可以写入', () => {
    expect(
      decideCommand(`Set-Content ${join(H, 'data', 'out.txt')} -Value 1`, withExtra).kind,
    ).toBe('allow')
  })

  /**
   * 一条命令中只要有一处未被授权，整条命令即被拒绝。
   *
   * 覆盖检查识别的写法必须与拒绝规则识别的写法同源：只在拒绝规则中增加一种写法时，
   * 覆盖检查无法识别它，`.every()` 判定为全部已覆盖，整条命令因此被放行：
   * 增加一种写法反而放松了规则。
   */
  test('一处授权不能覆盖另一处未授权的位置', () => {
    const cmd = `Copy-Item a.txt $env:APPDATA\\b.txt; Set-Content ${join(H, 'data', 'o.txt')} -Value x`
    expect(decideCommand(cmd, withExtra).kind).toBe('deny')
  })

  /** 凭证规则不受其影响：将 `~/.ssh` 加入可写目录清单也不应解除对私钥的限制。 */
  test('不解除凭证限制', () => {
    const sshExtra: PolicyContext = {
      workspaceRoot: '/ws',
      additionalDirectories: [join(H, '.ssh')],
    }
    expect(decideCommand('cat ~/.ssh/id_rsa', sshExtra).kind).toBe('deny')
  })

  /**
   * fail-closed：无法解析出具体路径时视为未覆盖。
   *
   * 该规则是最终裁决，其后没有任何复核，无法确定时应保持拒绝。
   */
  test('无法展开为字面路径时保持拒绝', () => {
    expect(decideCommand('echo x > $HOME/$SOMEVAR/out.txt', withExtra).kind).toBe('deny')
  })
})

/**
 * 大小写与写法变体。
 *
 * Windows 与 macOS 的文件系统不区分大小写，`c:/users/x/.ssh/id_rsa` 和
 * `C:/Users/X/.ssh/id_rsa` 是同一个文件：不做大小写折叠时，把盘符写为小写即可绕过。
 */
describe('写法变体', () => {
  const H = homedir()

  /** Linux 的文件系统区分大小写：大小写不同即为另一个路径，不在家目录中。 */
  test('绝对路径按大小写折叠后比较', () => {
    const literal = join(H, 'x.txt')
    const folds = process.platform === 'win32' || process.platform === 'darwin'
    for (const variant of [literal.toLowerCase(), literal.toUpperCase()]) {
      expect(kind(`rm ${variant}`)).toBe(folds || variant === literal ? 'deny' : 'allow')
    }
  })

  test('家目录的符号写法与字面写法都能识别', () => {
    expect(kind('rm ~/x.txt')).toBe('deny')
    expect(kind('rm $HOME/x.txt')).toBe('deny')
    expect(kind(`rm ${join(H, 'x.txt')}`)).toBe('deny')
  })

  /** 单独的 `~` 不触发：`git diff HEAD~1` 中即包含 `~`。 */
  test('单独的 ~ 不触发', () => {
    expect(kind('git diff HEAD~1')).toBe('allow')
    expect(kind('git log HEAD~3..HEAD')).toBe('allow')
  })
})

describe('规则表本身', () => {
  test('每条规则都附带理由：拒绝时不说明原因，用户无法改写命令', () => {
    for (const rule of HARD_DENY) {
      expect(rule.reason.length).toBeGreaterThan(10)
    }
  })

  test('放行同样附带理由，以便在日志中确认裁决依据', () => {
    expect(d('npm test').reason.length).toBeGreaterThan(0)
  })
})
