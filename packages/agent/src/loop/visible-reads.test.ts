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
    definitions: null,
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

test('grep 的命中保留原文，只有当前可见且逐行相同的邻域才引用；压缩和文件变化不产生错误引用', () => {
  const body = 'x'.repeat(500)
  const data = {
    startLine: 4,
    endLine: 6,
    totalLines: 20,
    content: `4\t  ${body}\n5\t${body}\n6\tneedle`,
  }
  const first = read('origin', data)
  const g = { matches: [`a\n4-${body}\n5-${body}\n6:needle\n7-new`], scanComplete: true, total: 1 }
  const later = read('query', g, { path: 'a', pattern: 'needle', context: 2 }, 'grep')
  const last = (ms: WireMessage[]) => JSON.parse(String(ms.at(-1)?.content)).result
  const projected = assemble([...first, ...later])
  expect(last(projected).matches).toEqual(['a\n@1:4–5\n6:needle\n7-new'])
  expect(last(projected).context_sources).toEqual(['run:origin'])
  expect(projected.slice(0, 2)).toEqual(assemble(first))
  expect(
    last(
      assemble([...first, ...later], (items) =>
        items.map((m, i) => (i < 2 ? condenseMessage(m) : m)),
      ),
    ),
  ).toEqual(g)
  const change = read(
    'query2',
    { matches: [`a\n4-${body}changed\n5-${body}\n6:needle`] },
    { path: 'a', pattern: 'needle' },
    'grep',
  )
  expect(last(assemble([...first, ...change])).matches[0]).toContain('changed')
})

test('部分重叠只引用实际可见且相同的行，其他行逐字发送且不改变原请求前缀', () => {
  const span = (id: string, start: number, values: string[]) =>
    read(
      id,
      {
        content: values.map((v, i) => `${start + i}\t${v.repeat(120)}`).join('\n'),
        startLine: start,
        endLine: start + values.length - 1,
        totalLines: 15,
      },
      { path: 'a', offset: start, limit: values.length },
    )
  const first = span('one', 4, ['A', 'B', 'C', 'D']),
    second = span('two', 5, ['B', 'X', 'D', 'E'])
  const body = (messages: WireMessage[]) => JSON.parse(String(messages.at(-1)?.content)).result
  const sent = assemble([...first, ...second])
  expect(sent.slice(0, 2)).toEqual(assemble(first))
  expect(body(sent).same_ranges).toEqual([
    { startLine: 5, endLine: 5, step_id: 'run:one' },
    { startLine: 7, endLine: 7, step_id: 'run:one' },
  ])
  expect(body(sent).content).toBe(`6\t${'X'.repeat(120)}\n8\t${'E'.repeat(120)}`)
  const third = span('three', 5, ['B', 'X', 'D', 'E'])
  const all = assemble([...first, ...second, ...third])
  expect(body(all).content).toBeUndefined()
  expect(body(all).same_ranges.map((r: { step_id: string }) => r.step_id)).toEqual([
    'run:one',
    'run:two',
    'run:one',
    'run:two',
  ])
  const folded = assemble([...first, ...second], (rows) =>
    rows.map((r, i) => (i < 2 ? condenseMessage(r) : r)),
  )
  expect(body(folded)).toEqual(body(second))
})

test('收纳保留较晚出现的文件与实际命中行，不把相邻展示行标成命中', () => {
  const groups = Array.from(
    { length: 15 },
    (_, i) => `dir/file${i}.css\n${100 * i + 1}:@media screen {\n${100 * i + 2}-.pane${i} {`,
  )
  const evidence = toolEvidence('grep', { matches: groups })
  expect(evidence).toContain('dir/file14.css:1401')
  expect(evidence).not.toContain('1402')
  expect(evidence!.length).toBeLessThan(groups.join('\n').length)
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
  const commandEvidence = toolEvidence('run_command', {
    exitCode: 0,
    stdout: 'links OK, references count: 9\r\n',
    stderr:
      '单项测试结果\n'.repeat(80) +
      '\nRan 113 tests in 5.529s\n\nOK\n\n[完整输出已保存：rs_123，共 13,788 字节。用 read_resource 读取。]',
  })!
  expect(commandEvidence).toContain('references count: 9')
  expect(commandEvidence).toContain('Ran 113 tests in 5.529s OK')
  expect(commandEvidence).not.toContain('rs_123')
  expect(commandEvidence.length).toBeLessThanOrEqual(160)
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
