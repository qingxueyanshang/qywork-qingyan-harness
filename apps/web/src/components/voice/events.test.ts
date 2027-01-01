/** 覆盖通话回复在排队、注入、终态、拒绝和跨会话迟到时的归属。 */
import { expect, test } from 'bun:test'
import { voiceEvent, voiceRejected, waitForVoiceReply } from './events.ts'

function reply() {
  const spoken: string[] = []
  const cancel = waitForVoiceReply({
    conversation: 'mine',
    requestId: 'q',
    speak: (t) => spoken.push(t),
    rejected: () => spoken.push('拒绝'),
  })
  let seq = 0
  const event = (type: string, fields: object = {}, conversationId = 'mine') =>
    voiceEvent({
      seq: ++seq,
      conversationId,
      event: { type, runId: 'current', conversationId, stepId: 'text', ...fields },
    } as never)
  return { event, spoken, cancel }
}

test('运行中追加只播报注入后的最终文字，不包含工具前说明、思考或重试内容', () => {
  const { event, spoken } = reply()
  event('run.started', { clientRequestId: 'other' })
  event('text.delta', { delta: '旧回答' })
  event('message.injected', { followUpId: 'q' })
  event('text.delta', { delta: '工具前说明' })
  event('tool.started')
  event('text.delta', { delta: '重试前' })
  event('run.retrying')
  event('thinking.delta', { delta: '推理' })
  event('text.delta', { runId: 'different', delta: '别的任务' })
  event('text.delta', { delta: '实际答复' })
  event('run.finished', { status: 'done' })
  expect(spoken).toEqual(['实际答复'])
})

test('接管、失败、其他人追加后不读出归属不确定的文字', () => {
  for (const terminal of ['cancel', 'failed', 'manual', 'error']) {
    const { event, spoken, cancel } = reply()
    event('run.started', { clientRequestId: 'q' })
    if (terminal === 'cancel') cancel()
    if (terminal === 'error') event('run.error')
    if (terminal === 'manual') event('message.injected', { followUpId: 'other' })
    event('text.delta', { delta: '不播报' })
    event('run.finished', { status: terminal === 'failed' ? 'failed' : 'done' })
    expect(spoken).toEqual([])
  }
})

test('旧通话清理不影响新通话，只有同一编号的拒绝回执有效', () => {
  const previous = reply()
  const current = reply()
  previous.cancel()
  voiceRejected('other')
  expect(current.spoken).toEqual([])
  voiceRejected('q')
  voiceRejected('q')
  expect(current.spoken).toEqual(['拒绝'])
  expect(previous.spoken).toEqual([])
})
