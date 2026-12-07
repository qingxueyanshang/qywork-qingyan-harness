import { expect, test } from 'bun:test'
import type { WireMessage } from '@qywork/ai'
import { condenseMessage, toolEvidence } from '../compaction.ts'
import { assembleMessages, omitImages, toolMessageContent } from './request.ts'

const rawText = `1\t${'未改动的行'.repeat(150)}`
function read(
  id: string,
  data: Record<string, unknown>,
  args: Record<string, unknown> = { path: 'a' },
  name = 'read_file',
): WireMessage[] {
  return [
    { role: 'assistant', content: '', toolCalls: [{ id, name, arguments: args }] },
    {
      role: 'tool',
      toolCallId: id,
      _record: `run:${id}`,
      content: toolMessageContent(name, {
        status: 'success',
        executed: true,
        message: '读取 a',
        data,
      }),
    },
  ]
}
const text = (content = rawText) => ({ content, startLine: 1, endLine: 1, totalLines: 180 })
const pic = (resourceId: string, contentHash: string) => ({
  images: [
    { resourceId, contentHash, mime: 'image/png', bytes: 50000, size: { width: 400, height: 400 } },
  ],
})
const assemble = (raw: WireMessage[], project = (r: WireMessage[]) => r) =>
  assembleMessages(raw, project, {
    caps: { image: true, video: null },
    replay: { text: 'none', opaque: false },
    envelope: 'test',
  }).messages

test('未压缩时同区间相同正文只发送一次，追加结果不改前缀；更新文件或明确取历史时完整返回', () => {
  const first = read('one', text()),
    second = read('two', text())
  const raw = [...first, ...second]
  const sent = assemble(raw)
  expect(sent.slice(0, 2)).toEqual(assemble(first))
  expect(JSON.parse(String(sent[3]!.content)).result.content).toBeUndefined()
  expect(String(sent[3]!.content)).toContain('run:one')
  expect(JSON.parse(String(raw[3]!.content)).result.content).toBe(rawText)
  for (const fresh of [
    read('three', text(`${rawText}变化`)),
    read('three', text(), { path: 'b' }),
    read('three', text(), { path: 'a', offset: 2 }),
    read('three', text(), { step_id: 'run:one' }, 'read_history'),
  ])
    expect(assemble([...raw, ...fresh]).at(-1)?.content).toEqual(fresh[1]!.content)
})

test('收纳后的文件回执保留实际返回区间与回查地址，不能代替原文；再次取回时重新发送', () => {
  const raw = [...read('one', text()), ...read('two', text())]
  const sent = assemble(raw, (rows) => rows.map((m, i) => (i < 2 ? condenseMessage(m) : m)))
  expect(JSON.parse(String(sent[1]!.content))).toMatchObject({
    step_id: 'run:one',
    evidence: '已返回第 1–1 行，共 180 行。',
    result_omitted: true,
  })
  expect(JSON.parse(String(sent[3]?.content)).result.content).toBe(rawText)
  expect(condenseMessage(sent[1]!)).toEqual(sent[1]!)
})

test('同一图片内容在相同视图中可复用；更换像素、改区域、已有图被缩小或移出时新图仍可用', () => {
  const first = read('one', pic('rs1', 'sha1'))
  const fresh = read('two', pic('rs2', 'sha1'))
  const raw = [...first, ...fresh]
  expect(assemble(raw).at(-1)!.content).toContain('run:one')
  for (const alt of [
    read('two', pic('rs2', 'sha2')),
    read('two', pic('rs2', 'sha1'), {
      path: 'a',
      region: { left: 0, top: 0, width: 0.5, height: 0.5 },
    }),
  ])
    expect(assemble([...first, ...alt]).at(-1)!.content).toEqual(alt[1]!.content)
  for (const level of ['thumbnail', 'omitted'] as const)
    expect(
      assemble(raw, (rows) => rows.map((m, i) => (i === 1 ? omitImages(m, level) : m))).at(-1)!
        .content,
    ).toEqual(fresh[1]!.content)
})

test('压缩留下已取得的定位和检查证据，不根据一次成功读图推断视觉结论', () => {
  expect(
    toolEvidence('grep', { matches: ['a.ts\n25:function layout() {', 'b.ts:9:layout()'] }),
  ).toContain('25:function layout')
  expect(
    toolEvidence('run_command', { exitCode: 1, stdout: '', stderr: 'failed layout test' }),
  ).toContain('退出码 1；输出摘录：failed layout test')
  const local = '2711\t  .toolbar .filter {\n2712\t    flex: 1 1 auto;'
  expect(
    toolEvidence('read_file', { content: local, startLine: 2711, endLine: 2712, totalLines: 3188 }),
  ).toContain(local)
  expect(toolEvidence('read_file', pic('rs', 'hash'))).toBeUndefined()
  const note: WireMessage = {
    role: 'assistant',
    content: '观察到标题被按钮遮挡；尚未核实手机视口。',
  }
  expect(condenseMessage(note)).toBe(note)
})
