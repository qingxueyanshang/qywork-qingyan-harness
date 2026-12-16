/** 覆盖命令卡片的诊断摘要、退出码及悬停详情。 */
import { expect, test } from 'bun:test'
import type { TranscriptItem } from '../store/state.ts'
import { commandError } from './diagnostic.ts'

function failed(stderr: string, stdout = '', exitCode = 1, note = ''): TranscriptItem {
  return {
    id: 'failed',
    kind: 'tool',
    text: '',
    toolName: 'run_command',
    status: 'failure',
    outcome: {
      status: 'failure',
      executed: true,
      message: `命令退出码 ${exitCode}${note}`,
      data: { exitCode, stderr, stdout },
    },
  }
}

test('两个缺失文件只显示首条和其余数量，悬停保留两条路径及退出码', () => {
  const stderr =
    'rg: lib/a.ts: 系统找不到指定的文件。 (os error 2)\nrg: lib/b.ts: 系统找不到指定的文件。 (os error 2)\n'
  const item = failed(stderr, '正常输出', 2)
  const before = JSON.stringify(item)
  expect(commandError(item)).toEqual({
    text: '未找到指定的文件：lib/a.ts',
    suffix: '（另有 1 条错误，退出码 2）',
    detail: `${stderr}命令退出码 2`,
  })
  expect(JSON.stringify(item)).toBe(before)
})

test.each([
  ['bash: line 1: ffmpeg: command not found', '未找到命令：ffmpeg'],
  ['cat: /work/config.json: Permission denied', '无权访问：/work/config.json'],
  [
    "ModuleNotFoundError: No module named 'pandas'",
    "ModuleNotFoundError: No module named 'pandas'",
  ],
  [
    '  File "main.py", line 32\n    if a\n        ^\nSyntaxError: invalid syntax',
    'SyntaxError: invalid syntax，main.py 第 32 行',
  ],
  ['curl: (7) Failed to connect to localhost', 'curl: (7) Failed to connect to localhost'],
  ['rg: unrecognized flag --bad', 'rg: unrecognized flag --bad'],
  ['Error: listen EADDRINUSE: address already in use :::3000', '端口 3000 已被占用'],
  [
    'rg: D:/a b: IO error for operation on D:/a b: No such file or directory (os error 2)',
    '未找到指定的文件：D:/a b',
  ],
  [
    "sh: line 1: syntax error near unexpected token `fi'",
    "sh: line 1: syntax error near unexpected token `fi'",
  ],
])('从错误流提取诊断：%s', (stderr, text) => {
  expect(commandError(failed(stderr))?.text).toBe(text)
})

test('悬停详情保留 Python 报错中最后一处文件位置', () => {
  const error = commandError(
    failed(
      '  File "caller.py", line 1\n  File "path/to/main.py", line 32\nSyntaxError: invalid syntax',
    ),
  )
  expect(error?.detail).toBe('SyntaxError: invalid syntax，path/to/main.py 第 32 行\n命令退出码 1')
})

test('标准输出的编译诊断与合并冲突优先于错误流中的警告和进度', () => {
  const compiler = 'src/index.ts(86,5): error TS2322: Type A is not assignable to type B.'
  const progress = 'warning: EADDRINUSE: address already in use :::3000\n10%\r100%\n'
  expect(commandError(failed(progress, `\u001b[31m${compiler}\u001b[0m\r\n`, 2))?.text).toBe(
    compiler,
  )
  expect(
    commandError(failed('提示：正在合并', 'CONFLICT (content): Merge conflict in src/index.ts'))
      ?.text,
  ).toBe('合并冲突：src/index.ts')
})

test('只有日志、普通输出或管道状态时不推测原因，管道详情保留在悬停提示中', () => {
  const note = '（管道各段退出码依次为 1、0）'
  const item = failed('$ npm test\nwarning: check options\n', 'Error count: 0\n编译中', 1, note)
  expect(commandError(item)).toEqual({
    text: '命令退出码 1',
    suffix: '',
    detail: `命令退出码 1${note}`,
  })
  expect(commandError(failed('', '', 127))?.text).toBe('命令退出码 127')
  expect(commandError(failed('error: invalid input', '', 1, '。已保留原文件。'))?.detail).toContain(
    '已保留原文件',
  )
})

test('断言失败按用例计数，保留位置与实际值，不重复计入脚本退出行', () => {
  const item = failed(
    [
      'error: expect(received).toBe(expected)',
      'Expected: HTMLSpanElement {',
      '...省略...',
      'Received: null',
      '   at <anonymous> (C:\\app\\Status.test.tsx:324:49)',
      '(fail) 状态条 > 保留节点 [242.15ms]',
      'error: expect(received).toBe(expected)',
      'Expected: "正在操作网页"',
      'Received: ""',
      '   at <anonymous> (/app/Status.test.tsx:452:32)',
      '(fail) 状态条 > 切换会话 [6.79ms]',
      '(fail) 状态条 > 保留节点 [242.15ms]',
      '(fail) 状态条 > 切换会话 [6.79ms]',
      ' 2 fail',
      'error: script "test" exited with code 1',
    ].join('\n'),
  )
  const before = JSON.stringify(item)
  expect(commandError(item)).toEqual({
    text: '2 项测试未通过：Status.test.tsx:324:49 · 保留节点',
    suffix: '（退出码 1）',
    detail:
      'Status.test.tsx:324:49 · 状态条 > 保留节点\n' +
      'Status.test.tsx:452:32 · 状态条 > 切换会话，预期 "正在操作网页"，实际 ""\n命令退出码 1',
  })
  expect(JSON.stringify(item)).toBe(before)
})

test('格式检查定位到原文首个差异行，缺少差异时仅显示文件', () => {
  const head = 'lib/a.ts format ━━━━━\n\n  × Formatter would have printed the following content:\n'
  const diff = '  52  52 │   const value = 1\n  53     │ - const text=2\n'
  expect(commandError(failed(head + diff))?.text).toBe('文件格式不符合要求：lib/a.ts:53')
  expect(commandError(failed(head))?.text).toBe('文件格式不符合要求：lib/a.ts')
})

test('重复诊断只列一次，脚本退出信息不覆盖另一条流的实际错误', () => {
  const exit = 'error: script "test" exited with code 1'
  const reason = 'error: invalid input'
  for (const item of [failed(exit, reason), failed('', `${reason}\n${reason}\n${exit}`)]) {
    expect(commandError(item)).toEqual({
      text: reason,
      suffix: '（退出码 1）',
      detail: `${reason}\n命令退出码 1`,
    })
  }
  expect(commandError(failed(exit))?.text).toBe(exit)
})

test('其他工具、未执行与非退出类失败沿用原有说明', () => {
  const item = failed('error: invalid input')
  expect(commandError({ ...item, toolName: 'read_file' })).toBeUndefined()
  expect(commandError({ ...item, status: 'success' })).toBeUndefined()
  expect(commandError({ ...item, outcome: { ...item.outcome!, executed: false } })).toBeUndefined()
  expect(
    commandError({ ...item, outcome: { ...item.outcome!, errorKind: 'timeout' } }),
  ).toBeUndefined()
})
