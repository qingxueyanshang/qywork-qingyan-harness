import type { Stats } from 'node:fs'
import { batchSequence, type ToolContext } from '@qywork/agent'

// 只保存上一批已经投递的、脱敏后的命中；不登记写入所需的正文版本。
const KEY = 'files.searchHandoff'
type Anchor = { line: number; text: string }
type Selection = { version: string; lines: Map<number, string> }
type Batches = Map<number, Map<string, Selection>>

// 授权目录只报告文件大小和修改时间，读取时仍按命中行正文核对定位。
type Stamp = Pick<Stats, 'size' | 'mtimeMs'> & Partial<Pick<Stats, 'dev' | 'ino' | 'ctimeMs'>>

function version(s: Stamp): string {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':')
}

export function offerSearchLines(ctx: ToolContext, path: string, lines: Anchor[], s: Stamp) {
  const turn = batchSequence(ctx.state)
  if (turn === undefined) return
  const batches: Batches = (ctx.state.get(KEY) as Batches | undefined) ?? new Map()
  ctx.state.set(KEY, batches)
  for (const index of batches.keys()) if (index < turn - 1) batches.delete(index)
  const batch = batches.get(turn) ?? new Map<string, Selection>()
  batches.set(turn, batch)
  const stamp = version(s)
  const prior = batch.get(path)
  const selected =
    prior?.version === stamp ? prior : { version: stamp, lines: new Map<number, string>() }
  for (const row of lines) selected.lines.set(row.line, row.text)
  batch.set(path, selected)
}

export function previousSearchLines(ctx: ToolContext, path: string, s: Stamp): Anchor[] {
  const turn = batchSequence(ctx.state)
  const found =
    turn === undefined
      ? undefined
      : (ctx.state.get(KEY) as Batches | undefined)?.get(turn - 1)?.get(path)
  return found?.version === version(s)
    ? Array.from(found.lines, ([line, text]) => ({ line, text })).sort((a, b) => a.line - b.line)
    : []
}
