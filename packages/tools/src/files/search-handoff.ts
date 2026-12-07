import type { Stats } from 'node:fs'
import { batchSequence, type ToolContext } from '@qywork/agent'

// 只传递上一批工具已返回的定位，不保存文件正文，也不替代读取后的写入校验。
const KEY = 'files.searchHandoff'
type Anchor = { line: number; text: string; version: string }
type Batches = Map<number, Map<string, Anchor | null>>

function version(s: Stats): string {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':')
}

export function offerSearchLine(
  ctx: ToolContext,
  path: string,
  line: number,
  text: string,
  s: Stats,
) {
  const turn = batchSequence(ctx.state)
  if (turn === undefined) return
  const batches: Batches = (ctx.state.get(KEY) as Batches | undefined) ?? new Map()
  ctx.state.set(KEY, batches)
  for (const index of batches.keys()) if (index < turn - 1) batches.delete(index)
  const batch = batches.get(turn) ?? new Map<string, Anchor | null>()
  batches.set(turn, batch)
  const previous = batch.get(path)
  const stamp = version(s)
  // 同批检索分别指向同一文件的不同位置时，不替调用方选择。
  batch.set(
    path,
    previous === undefined ||
      (previous?.line === line && previous.text === text && previous.version === stamp)
      ? { line, text, version: stamp }
      : null,
  )
}

export function previousSearchLine(ctx: ToolContext, path: string, s: Stats): Anchor | undefined {
  const turn = batchSequence(ctx.state)
  if (turn === undefined) return
  const batch = (ctx.state.get(KEY) as Batches | undefined)?.get(turn - 1)
  const anchor = batch?.get(path)
  return anchor?.version === version(s) ? anchor : undefined
}
