/** 覆盖命令退出状态的呈现：单条、管道、短路、历史页延迟加载。 */
import { expect, test } from 'bun:test'
import type { TranscriptItem } from '../store/state.ts'
import { toolStatus } from './status.ts'

function failure(command: string, pipe = '', stderr = ''): TranscriptItem {
  return {
    kind: 'tool',
    id: 'sample',
    text: '',
    toolName: 'run_command',
    args: { command },
    status: 'failure',
    outcome: {
      status: 'failure',
      executed: true,
      message: `命令退出码 1${pipe ? `（管道各段退出码依次为 ${pipe}）` : ''}`,
      data: { exitCode: 1, stdout: '', stderr },
    },
  }
}

test.each([
  ['rg -n hello example.txt', ''],
  ['grep -F "a && b" file.txt', ''],
  ["python -c 'print(42)' && rg -n 'a|b' x && rg 'c|d' notes.md | cut -c 1-220", '1、0'],
  ['cat file.txt | grep -i hello', '0、1'],
  ['rg -n a\\|b data.txt | sort | uniq', '1、0、0'],
])('仅搜索段退出码为 1：%s', (cmd, codes) => {
  const row = failure(cmd, codes)
  expect(toolStatus(row)).toEqual({
    failed: false,
    word: '未找到匹配内容',
    tip: row.outcome!.message,
  })
  expect(toolStatus(row, true)).toEqual(toolStatus(row))
  expect(row.outcome?.status).toBe('failure')
})

test.each([
  ['false', ''],
  ['echo "rg example"', ''],
  ['false && rg example', ''],
  ['false | cut -c 1-20 && rg example | cut -c 1-20', '1、0'],
  ['rg example | false', '0、1'],
  ['rg example | false', '1、1'],
  ['rg example | cut -c 1-20', ''],
  ['rg example || exit 1', ''],
  ['rg example; false', ''],
  ['rg example > missing/dir', ''],
  ['rg --files', ''],
  ['grep -v foo file', ''],
  ['grep -vn foo file', ''],
  ['rg "$(false)"', ''],
  ['rg example | cat && false', ''],
])('不能确认普通搜索无匹配时保留失败：%s', (cmd, codes) => {
  const row = failure(cmd, codes)
  expect(toolStatus(row)).toMatchObject({ failed: true, word: '失败' })
  expect(toolStatus(row, true)).toEqual(toolStatus(row))
})

test('有错误输出、执行未开始或尚无错误流时不按无匹配显示', () => {
  const item = failure('rg foo')
  expect(toolStatus(failure('rg foo', '', 'permission denied')).failed).toBe(true)
  expect(toolStatus({ ...item, toolName: 'other' }).failed).toBe(true)
  expect(toolStatus({ ...item, outcome: { ...item.outcome!, executed: false } }).failed).toBe(true)
  expect(
    toolStatus({ ...item, outcome: { ...item.outcome!, deferred: true, data: { exitCode: 1 } } })
      .failed,
  ).toBe(true)
  expect(
    toolStatus({
      ...item,
      outcome: { ...item.outcome!, deferred: true, data: { exitCode: 1, stderr: '' } },
    }).failed,
  ).toBe(false)
  expect(toolStatus({ ...item, outcome: { ...item.outcome!, errorKind: 'timeout' } }).word).toBe(
    '超时',
  )
})
