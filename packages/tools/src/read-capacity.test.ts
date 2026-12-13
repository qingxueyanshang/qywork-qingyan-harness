/**
 * `read_file` 按本次决策的投递额度交付文本。
 *
 * 覆盖范围：`files.ts` 的 `read_file` 文本分支（整份优先、部分投递与续读位置、部分投递记为触及单次上限、
 * 单行超出额度时经 `sink.ts` 的 `deliverReadable` 存入正文库并按字节续读）与读取记录的登记时机（失败的读取
 * 不能作为全部替换的版本依据）。
 *
 * 窗口与密度采用 DeepSeek V4.1 Flash（`deepseek-flash`）的模型目录规格：原始失败发生在 1M 窗口。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  batchCapped,
  openBatchBudget,
  outcomeTokens,
  type SinkPort,
  softLimit,
  type ToolContext,
  ToolRegistry,
} from '@qywork/agent'
import { lookupModel } from '@qywork/ai'
import { registerBuiltinTools } from './index.ts'
import { MIN_DELIVERY_BYTES } from './sink.ts'

const flash = lookupModel('deepseek-flash', 'openai_chat_completions')
const MARKER = 'END_OF_FILE_MARKER'

function fakeSink(): SinkPort & { landed: Uint8Array[] } {
  const landed: Uint8Array[] = []
  return {
    landed,
    land(input) {
      landed.push(input.body)
      return { resourceId: `rs_${landed.length}`, contentHash: 'sha:x' }
    },
    read: () => null,
    stat: () => null,
  }
}

function ctx(root: string, room: number, sink: SinkPort | null = null): ToolContext {
  return {
    workspaceRoot: root,
    conversationId: 'cv_test',
    runId: 'rn_test',
    model: flash.id,
    contextWindow: flash.contextWindow,
    density: flash.density,
    vision: null,
    state: openBatchBudget(new Map(), room, Math.floor(flash.contextWindow / 8)),
    sink,
    port: () => null,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

function registry(): ToolRegistry {
  const r = new ToolRegistry()
  registerBuiltinTools(r)
  return r
}

/** 超过 2000 行、三万余 token 的源码文件，末行为标记。 */
async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'qy-read-capacity-'))
  const lines = Array.from({ length: 2400 }, (_, i) => `const v${i} = f(${i})`)
  await writeFile(join(root, 'big.ts'), [...lines, MARKER].join('\n'))
  return root
}

const contentOf = (r: { data?: Record<string, unknown> }) => (r.data as { content: string }).content

describe('整份优先', () => {
  /** 原始失败形状：三万余 token 的整份读取被 30,000 token 的单次上限拒绝。 */
  test('1M 窗口下中型文件默认分页；显式指定 offset 或 limit 后完整读取', async () => {
    const root = await workspace()
    const c = ctx(
      root,
      softLimit({ contextWindow: flash.contextWindow, compactPercent: 80 }) - 20_000,
    )
    const reg = registry()
    const page = await reg.execute('read_file', { path: 'big.ts' }, c)
    expect(outcomeTokens(page, flash.density)).toBeLessThanOrEqual(12_000)
    expect(page.data?.nextOffset).toBe(Number(page.data?.endLine) + 1)
    expect(batchCapped(c.state)).toBe(false)
    for (const range of [{ offset: 1 }, { limit: 2401 }]) {
      const r = await reg.execute('read_file', { path: 'big.ts', range }, c)
      expect(r.status).toBe('success')
      expect(outcomeTokens(r, flash.density)).toBeGreaterThan(30_000)
      expect(contentOf(r).endsWith(`2401\t${MARKER}`)).toBe(true)
      expect(r.data?.nextOffset).toBeUndefined()
    }
  })

  test('显式范围不被扩大为整份', async () => {
    const root = await workspace()
    const r = await registry().execute(
      'read_file',
      { path: 'big.ts', range: { offset: 10, limit: 5 } },
      ctx(root, 1_000_000),
    )
    expect(contentOf(r).split('\n')).toHaveLength(5)
    expect(contentOf(r).startsWith('10\t')).toBe(true)
  })
})

describe('大 JSON 默认预览', () => {
  test('同一页的数值和行号保留，长字段可以按行重新读取；预览不能作为覆盖原文的依据', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-json-preview-'))
    try {
      const value = '带有引号 "、反斜线 \\ 和换行\n的实验文本。'.repeat(110)
      const rows = Array.from({ length: 30 }, (_, i) => ({
        name: `记录${i}`,
        text: value,
        real: 5000 + i,
      }))
      const path = 'results.JSON'
      const source = JSON.stringify(rows, null, 2)
      await writeFile(join(root, path), source)
      const r = registry(),
        c = ctx(root, 1_000_000)
      const page = await r.execute('read_file', { path }, c)
      expect(page.data?.preview).toBe(true)
      expect(page.data?.truncated).toBe(true)
      expect(contentOf(page)).toContain('3\t    "name": "记录0"')
      expect(contentOf(page)).toContain('4\t    "text": [长字符串未展开]')
      expect(contentOf(page)).toContain('5\t    "real": 5000')
      const end = Number(page.data?.endLine)
      expect(page.data?.nextOffset).toBe(end + 1)
      expect(contentOf(page)).not.toContain('实验文本')
      expect(
        (await r.execute('write_file', { path, mode: 'overwrite', content: '[]' }, c)).status,
      ).toBe('failure')
      const raw = await r.execute('read_file', { path, range: { offset: 1, limit: end } }, c)
      expect(contentOf(raw)).toBe(
        source
          .split('\n')
          .slice(0, end)
          .map((line, i) => `${i + 1}\t${line}`)
          .join('\n'),
      )
      expect(outcomeTokens(page, flash.density)).toBeLessThan(outcomeTokens(raw, flash.density) / 4)
      const next = await r.execute('read_file', { path, range: { offset: end + 1, limit: 1 } }, c)
      expect(contentOf(next)).toBe(`${end + 1}\t${source.split('\n')[end]}`)
      expect(next.data?.truncated).toBe(false)
      expect(next.data?.nextOffset).toBe(end + 2)
      expect(
        (await r.execute('write_file', { path, mode: 'overwrite', content: '[]' }, c)).status,
      ).toBe('success')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('小 JSON 和显式行段不预览；长字符串同行的其他字段不隐藏', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-json-raw-'))
    try {
      const path = 'fields.json',
        r = registry(),
        c = ctx(root, 1_000_000)
      const big = '中'.repeat(1800)
      const sameLine = `  "mixed": "${big}", "id": 73,`
      const head = `{\n${sameLine}\n  "scalar": "${big}",\n`
      await writeFile(join(root, path), `${head}  "rest": 1\n}`)
      const small = await r.execute('read_file', { path }, c)
      expect(small.data?.preview).toBeUndefined()
      expect(contentOf(small)).toContain(`3\t  "scalar": "${big}"`)
      await writeFile(join(root, path), `${head}  "rest": ${JSON.stringify(big.repeat(50))}\n}`)
      const page = await r.execute('read_file', { path, range: null }, c)
      expect(page.data?.preview).toBe(true)
      expect(contentOf(page)).toContain(`2\t${sameLine}`)
      expect(contentOf(page)).toContain('3\t  "scalar": [长字符串未展开]')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('第一个长字段跨过分页边界时仍可定位；回执中的相邻字段保持脱敏', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-json-edge-'))
    try {
      const path = 'large.json',
        secret = 'preview-test-sensitive-value',
        r = registry(),
        c = ctx(root, 1_000_000)
      c.secrets = { values: [secret] }
      await writeFile(
        join(root, path),
        JSON.stringify({ short: secret, body: '文'.repeat(50_000), count: 9 }, null, 2),
      )
      const page = await r.execute('read_file', { path }, c)
      expect(page.data?.preview).toBe(true)
      expect(contentOf(page)).not.toContain(secret)
      expect(contentOf(page)).toContain('3\t  "body": [长字符串未展开]')
      expect(page.data?.nextOffset).toBe(4)
      const tail = await r.execute('read_file', { path, range: { offset: 4, limit: 1 } }, c)
      expect(contentOf(tail)).toContain('"count": 9')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('无法容纳时部分投递并给出续读位置', () => {
  /** 占用接近软阈值（790K / 800K）时余量只有 10K：投递可容纳的部分，不拒绝。 */
  test('投递可容纳的最长行前缀，沿 nextOffset 续读可逐行拼接出整份内容', async () => {
    const root = await workspace()
    const r = registry()
    const first = await r.execute('read_file', { path: 'big.ts' }, ctx(root, 10_000))
    expect(first.status).toBe('success')
    expect(outcomeTokens(first, flash.density)).toBeLessThanOrEqual(10_000)
    const next = first.data?.nextOffset as number
    expect(next).toBeGreaterThan(1)
    expect(next).toBe(Number(first.data?.endLine) + 1)

    // 下一次决策重新计算额度。
    const rest = await r.execute(
      'read_file',
      { path: 'big.ts', range: { offset: next } },
      ctx(root, 1_000_000),
    )
    const whole = await r.execute(
      'read_file',
      { path: 'big.ts', range: { offset: 1 } },
      ctx(root, 1_000_000),
    )
    expect(`${contentOf(first)}\n${contentOf(rest)}`).toBe(contentOf(whole))
  })

  /**
   * 执行工具之前的检查点据此在下一次决策开始前收纳该段（`@qywork/agent` 的 `batchCapped`）。
   * 余量 10K 时整份准入被拒绝；余量 3K 时按上限换算的扫描字节数不到文件末尾，不经过整份准入。
   */
  test('部分投递记为触及单次上限，整份投递不记', async () => {
    const root = await workspace()
    const r = registry()
    for (const room of [10_000, 3_000]) {
      const c = ctx(root, room)
      const part = await r.execute('read_file', { path: 'big.ts' }, c)
      expect(typeof part.data?.nextOffset).toBe('number')
      expect(batchCapped(c.state)).toBe(true)
    }
    const whole = ctx(root, 1_000_000)
    await r.execute('read_file', { path: 'big.ts' }, whole)
    expect(batchCapped(whole.state)).toBe(false)
  })

  test('单行无法容纳：该行存储一次，投递开头部分并给出按字节续读的位置与下一行', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-read-line-'))
    const line = `${'中文正文🙂'.repeat(20_000)}${MARKER}`
    await writeFile(join(root, 'one.txt'), `${line}\nsecond`)
    const sink = fakeSink()
    const r = await registry().execute('read_file', { path: 'one.txt' }, ctx(root, 5_000, sink))
    expect(r.status).toBe('success')
    const head = contentOf(r).replace(/^1\t/, '')
    expect(line.startsWith(head)).toBe(true)
    expect(head.length).toBeLessThan(line.length)
    expect(new TextDecoder().decode(sink.landed[0]!)).toBe(line)
    expect(r.message).toContain('read_resource')
    expect(r.message).toContain(`offset=${new TextEncoder().encode(head).byteLength}`)
    expect(r.message).toContain('offset=2')
    expect(r.resources?.[0]?.resourceId).toBeTruthy()
  })
})

describe('失败的读取不计为已读', () => {
  /** 报告失败的回合不产出正文；余量为 0 时仍从开头投递最小的整行内容，并给出续读位置。 */
  test('余量为 0 时仍投递开头的整行，不报告失败', async () => {
    const root = await workspace()
    const r = registry()
    const c = ctx(root, 0)
    const read = await r.execute('read_file', { path: 'big.ts' }, c)
    expect(read.status).toBe('success')
    const data = read.data as {
      content: string
      startLine: number
      endLine: number
      nextOffset?: number
    }
    expect(data.startLine).toBe(1)
    expect(data.nextOffset).toBe(data.endLine + 1)
    expect(Buffer.byteLength(data.content)).toBeLessThanOrEqual(MIN_DELIVERY_BYTES)
  })

  test('参数非法的读取不登记', async () => {
    const root = await workspace()
    const r = registry()
    const c = ctx(root, 1_000_000)
    expect(
      (await r.execute('read_file', { path: 'big.ts', range: { offset: 'x' } }, c)).status,
    ).toBe('failure')
    const edit = {
      path: 'big.ts',
      edits: [{ old_string: `const v7 = f(7)`, new_string: `const v7 = f(70)`, replace_all: true }],
    }
    expect((await r.execute('edit_file', edit, c)).errorKind).toBe('stale_write')
  })
})
