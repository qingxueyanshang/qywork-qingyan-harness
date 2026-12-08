/** 覆盖成员与命令行的轮末等待：不让一条未结束的命令阻塞其他命令的失败回执。 */
import { expect, test } from 'bun:test'
import type { ConversationId } from '@qywork/core'
import { Store } from '@qywork/store'
import { CommandTaskTable, settleAfterRound } from './table.ts'

test('轮末等待转入后台的任务时，其他命令失败也能唤醒执行者', async () => {
  const cv = 'cv_wait' as ConversationId
  const store = new Store({ path: ':memory:' })
  const commands = new CommandTaskTable(() => {}, store)
  const receipts: string[] = []
  const slow = Promise.withResolvers<{ receipt: string | null; fileChanges: [] }>()
  const failing = Promise.withResolvers<{ receipt: string | null; fileChanges: [] }>()
  const task = {
    stepId: 'st_wait',
    runId: 'rn_wait',
    command: 'slow',
    input: null,
    output: () => ({ stdout: '', stderr: '', dropped: { stdout: 0, stderr: 0 } }),
    stop: () => {},
  }
  commands.adopt(cv, { ...task, settled: slow.promise }, (f) => receipts.push(f.content))
  const id = commands.adopt(
    cv,
    {
      ...task,
      command: 'fail',
      input: { write: () => true, end: () => {} },
      settled: failing.promise,
    },
    (f) => receipts.push(f.content),
  )
  let returned = false
  const wait = settleAfterRound(
    commands,
    cv,
    () => receipts.length > 0,
    new AbortController().signal,
  ).then(() => {
    returned = true
  })
  try {
    failing.reject(new Error('命令执行失败'))
    await commands.ended(cv, id)
    await Bun.sleep(0)
    expect(receipts[0]).toContain('命令执行失败')
    expect(returned).toBe(true)
    expect(commands.listOf(cv).map((t) => t.command)).toEqual(['slow'])
  } finally {
    slow.resolve({ receipt: null, fileChanges: [] })
    await wait
    store.close()
  }
})
