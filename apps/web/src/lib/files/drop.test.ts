/** 覆盖桌面拖入文件的二进制分段、空读、取消与资源释放。 */
import { afterEach, expect, test } from 'bun:test'
import { openDrop } from './drop.ts'

const globals = globalThis as Record<string, unknown>
afterEach(() => {
  delete globals.__TAURI_INTERNALS__
})

function dropSource(chunks: Uint8Array[]) {
  const released: number[] = []
  globals.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    invoke: async (cmd: string, args: { rid: number }) => {
      if (cmd === 'open_dropped_file') return [17, 4]
      if (cmd === 'read_dropped_file') return chunks.shift()?.buffer ?? new ArrayBuffer(0)
      if (cmd === 'plugin:resources|close') released.push(args.rid)
    },
  }
  return released
}

test('系统路径只在本机打开，传输文件只带文件名和完整字节', async () => {
  const released = dropSource([new Uint8Array([0, 255]), new Uint8Array([3, 4])])
  const file = await openDrop('C:\\private\\同名.png')()
  expect(file.name).toBe('同名.png')
  expect(file.type).toBe('image/png')
  expect(Array.from(new Uint8Array(await file.arrayBuffer()))).toEqual([0, 255, 3, 4])
  expect(released).toEqual([17])
})

test('分段读取遇到截断或取消时释放句柄，不返回部分文件', async () => {
  for (const abort of [true, false]) {
    const released = dropSource([new Uint8Array([2, 3])])
    const controller = new AbortController()
    const read = openDrop('/tmp/source.bin', controller.signal)
    if (abort) controller.abort()
    await expect(read()).rejects.toThrow()
    expect(released).toEqual([17])
  }
})
