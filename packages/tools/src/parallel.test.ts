import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { readCanvasTool } from './canvas.ts'
import { readFileTool } from './files.ts'
import { deleteMemoryTool } from './memory.ts'
import { readOfficeTool } from './office.ts'
import { openInPanelTool } from './panel.ts'
import { readResourceTool } from './resources.ts'

test('不同读取工具对同一工作区路径采用相同资源键', () => {
  const root = import.meta.dir
  const key = readFileTool.resourceKeys!({ path: 'dir/../book%2Exlsx' }, root)
  expect(key).toHaveLength(1)
  expect(readOfficeTool.resourceKeys!({ path: join(root, 'book.xlsx') }, root)).toEqual(key)
  expect(readCanvasTool.resourceKeys!({ path: './book.xlsx' }, root)).toEqual(key)
  expect(readFileTool.resourceKeys!({ path: 'dir/book.xlsx' }, root)).not.toEqual(key)
  if (process.platform === 'win32') {
    expect(readFileTool.resourceKeys!({ path: 'BOOK.xlsx' }, root)).toEqual(key)
  }
})

test('只读正文按查询和起点区分；删除记忆、渲染画布和切换同一面板不得互相抢占', () => {
  const keys = (query: string, offset?: number) =>
    readResourceTool.resourceKeys!({ resource_id: 'rs_a', query, offset }, import.meta.dir)
  expect(keys('甲')).toEqual(keys('甲', 0))
  expect(keys('甲')).not.toEqual(keys('乙'))
  expect(keys('甲')).not.toEqual(keys('甲', 10))
  expect(deleteMemoryTool.parallelSafe).toBe(false)
  const safe = readCanvasTool.parallelSafe
  expect(typeof safe === 'function' && safe({ path: 'a' })).toBe(true)
  expect(typeof safe === 'function' && safe({ path: 'a', render: ['a'] })).toBe(false)
  const panel = openInPanelTool.resourceKeys!
  expect(panel({ path: 'a' }, import.meta.dir)).toEqual(panel({ path: 'b' }, import.meta.dir))
})
