import { expect, test } from 'bun:test'
import { AgentLoop, Ports, provide, TodoPort, ToolRegistry } from '@qywork/agent'
import { baseCtx, call, fakeAdapter, noopPersistence } from '@qywork/agent/fixtures.test-helper'
import type { AgentEvent, RunId, TodoItem } from '@qywork/core'
import { pauseRunTool } from './pause-run.ts'
import { TodoBroadcast } from './todos/port.ts'
import { writeTodosTool } from './todos.ts'

test('明确暂停独占本批：两侧写入均未执行、请求不续发、待办保持原样；新一轮可以继续', async () => {
  let todos: TodoItem[] = [{ id: 'todo_1', content: '保存结果', status: 'in_progress' }]
  const initial = structuredClone(todos)
  const finish = () =>
    call('write_todos', { todos: [{ content: '保存结果', status: 'completed' }] })
  const scripted = fakeAdapter([[finish(), call('pause_run'), finish()], [finish()], null])
  const requests: string[] = []
  const registry = new ToolRegistry()
  registry.register(writeTodosTool)
  registry.register(pauseRunTool)
  const loop = new AgentLoop({
    adapter: {
      ...scripted,
      async *stream(req) {
        requests.push(req.model)
        yield* scripted.stream(req)
      },
    },
    registry,
    systemPrompt: '测试',
    persist: noopPersistence(),
    makeToolContext: (id) => ({
      ...baseCtx(id),
      port: new Ports([
        provide(TodoPort, { read: () => todos }),
        provide(TodoBroadcast, (next) => {
          todos = next
        }),
      ]).get,
    }),
  })
  async function ask(id: string, text: string) {
    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      runId: id as RunId,
      history: [{ role: 'user', content: text }],
      compactPercent: 60,
      signal: new AbortController().signal,
    }))
      events.push(ev)
    return events
  }
  const paused = await ask('rn_pause', '先停一下，等我说继续。')
  expect(requests).toHaveLength(1)
  expect(todos).toEqual(initial)
  expect(
    paused.filter((e) => e.type === 'tool.finished').map((e) => [e.status, e.outcome.executed]),
  ).toEqual([
    ['failure', false],
    ['success', true],
    ['failure', false],
  ])
  expect(paused.at(-1)).toMatchObject({
    type: 'run.finished',
    status: 'interrupted',
    stopReason: 'user_interrupt',
  })
  const resumed = await ask('rn_resume', '继续')
  expect(requests).toHaveLength(3)
  expect(todos[0]?.status).toBe('completed')
  expect(resumed.at(-1)).toMatchObject({ type: 'run.finished', stopReason: 'completed' })
})

test('讨论暂停不是控制信号：无暂停动作时照常结束答复', async () => {
  const registry = new ToolRegistry()
  registry.register(pauseRunTool)
  const loop = new AgentLoop({
    adapter: fakeAdapter([null]),
    systemPrompt: '测试',
    persist: noopPersistence(),
    registry,
    makeToolContext: baseCtx,
  })
  let last: AgentEvent | undefined
  for await (const e of loop.run({
    runId: 'rn_question' as RunId,
    history: [{ role: 'user', content: '如果我说先停一下会怎样？' }],
    compactPercent: 60,
    signal: new AbortController().signal,
  }))
    last = e
  expect(last).toMatchObject({ type: 'run.finished', stopReason: 'completed' })
})
