/**
 * 覆盖 `browser/search.ts`：必应结果页的等待、读取与失败说明。
 * 页会话是假对象：`Page.navigate` 按用例返回 errorText，`Runtime.evaluate` 依次返回用例给出的页面状态，
 * 其余方法记录后返回空结果。
 * 隐藏页的建页、关闭与浏览器不可用时的说明见 `coordinator.test.ts`。
 */

import { afterEach, expect, test } from 'bun:test'
import { CdpDisconnectedError, CdpError } from './cdp.ts'
import type { PageHandle } from './page.ts'
import { BING_SEARCH_URL, searchBing } from './search.ts'

interface State {
  ready: string
  host: string
  items: { title: string; url: string; site: string; snippet: string }[]
  none: boolean
  blank: boolean
}

const BING = 'cn.bing.com'
const ITEM = { title: '示例', url: 'https://example.com/a', site: 'example.com', snippet: '摘要' }
const loaded = (over: Partial<State> = {}): State => ({
  ready: 'complete',
  host: BING,
  items: [],
  none: false,
  blank: false,
  ...over,
})

/** 依次返回 `reads` 中的状态，读完后重复最后一项；`Error` 项表示该次读取失败。 */
function fakePage(reads: (State | Error)[], opts: { navigateError?: string } = {}) {
  const navigations: string[] = []
  const methods: string[] = []
  let i = 0
  const client = {
    send: (method: string, params: Record<string, unknown>) => {
      methods.push(method)
      if (method === 'Emulation.setScriptExecutionDisabled') return Promise.resolve({})
      if (method === 'Page.navigate') {
        navigations.push(String(params.url))
        return Promise.resolve(
          opts.navigateError ? { errorText: opts.navigateError } : { frameId: 'f' },
        )
      }
      const next = reads[Math.min(i, reads.length - 1)]
      i += 1
      return next instanceof Error
        ? Promise.reject(next)
        : Promise.resolve({ result: { value: next } })
    },
  }
  const page = { client, sessionId: 's', tabId: 't' } as unknown as PageHandle
  return { page, navigations, methods }
}

const input = (over: Partial<Parameters<typeof searchBing>[1]> = {}) => ({
  query: '北京 天气',
  count: 5,
  signal: new AbortController().signal,
  deadline: Date.now() + 5_000,
  ...over,
})

const realSleep = Bun.sleep
afterEach(() => {
  Bun.sleep = realSleep
})

test('停止页面脚本后导航到必应的结果页；文档解析完成之前与导航提交之前的页面不采用', async () => {
  const { page, navigations, methods } = fakePage([
    loaded({ host: '', ready: 'complete' }),
    loaded({ ready: 'loading', items: [ITEM] }),
    loaded({ ready: 'interactive', items: [ITEM, { ...ITEM, url: 'https://example.com/b' }] }),
  ])
  const r = await searchBing(page, input())
  expect(navigations).toEqual([`${BING_SEARCH_URL}%E5%8C%97%E4%BA%AC%20%E5%A4%A9%E6%B0%94`])
  expect(methods.slice(0, 2)).toEqual(['Emulation.setScriptExecutionDisabled', 'Page.navigate'])
  expect(r).toEqual({
    ok: true,
    hits: [
      { title: '示例', url: 'https://example.com/a', snippet: '摘要', site: 'example.com' },
      { title: '示例', url: 'https://example.com/b', snippet: '摘要', site: 'example.com' },
    ],
  })
})

test('按 count 截取；非 http(s) 地址与没有标题的条目不采用，站点名称为空时省略', async () => {
  const { page } = fakePage([
    loaded({
      items: [
        { ...ITEM, url: 'javascript:void(0)' },
        { ...ITEM, title: '' },
        { ...ITEM, site: '' },
        { ...ITEM, url: 'https://example.com/c' },
        { ...ITEM, url: 'https://example.com/d' },
      ],
    }),
  ])
  expect(await searchBing(page, input({ count: 2 }))).toEqual({
    ok: true,
    hits: [
      { title: '示例', url: 'https://example.com/a', snippet: '摘要' },
      { title: '示例', url: 'https://example.com/c', snippet: '摘要', site: 'example.com' },
    ],
  })
})

test('页面有「没有结果」标记时为没有结果', async () => {
  const { page } = fakePage([loaded({ none: true })])
  expect(await searchBing(page, input())).toEqual({ ok: true, hits: [] })
})

test('空白页面依次等待 0、500、1000 毫秒后重新加载，有结果即采用', async () => {
  const waits: number[] = []
  Bun.sleep = ((ms: number) => {
    waits.push(ms)
    return Promise.resolve()
  }) as typeof Bun.sleep
  const { page, navigations } = fakePage([
    loaded({ blank: true }),
    loaded({ blank: true }),
    loaded({ blank: true }),
    loaded({ items: [ITEM] }),
  ])
  expect(await searchBing(page, input())).toMatchObject({ ok: true, hits: [{ url: ITEM.url }] })
  expect(navigations).toHaveLength(4)
  expect(waits).toEqual([0, 500, 1000])
})

test('重新加载三次后仍为空白页面时失败，不再重新加载', async () => {
  Bun.sleep = (() => Promise.resolve()) as typeof Bun.sleep
  const { page, navigations } = fakePage([loaded({ blank: true })])
  expect(await searchBing(page, input())).toEqual({
    ok: false,
    reason: '必应返回空白页面',
    timeout: false,
  })
  expect(navigations).toHaveLength(4)
})

test('导航失败（errorText）时为无法连接', async () => {
  const { page } = fakePage([loaded()], { navigateError: 'net::ERR_NAME_NOT_RESOLVED' })
  expect(await searchBing(page, input())).toEqual({
    ok: false,
    reason: '无法连接',
    timeout: false,
  })
})

test('解析完成后既无结果也无「没有结果」标记时即判定为无法解析，不再等待', async () => {
  const { page, navigations } = fakePage([loaded({ ready: 'loading' }), loaded()])
  expect(await searchBing(page, input())).toEqual({
    ok: false,
    reason: '结果页面无法解析',
    timeout: false,
  })
  expect(navigations).toHaveLength(1)
})

test('截止时刻之前未取得结果时为请求超时', async () => {
  const { page } = fakePage([loaded({ ready: 'loading' })])
  expect(await searchBing(page, input({ deadline: Date.now() + 250 }))).toEqual({
    ok: false,
    reason: '请求超时',
    timeout: true,
  })
})

test('读取失败（执行上下文被替换）时继续等待；连接断开时抛出', async () => {
  const { page } = fakePage([
    new CdpError('Execution context was destroyed.'),
    loaded({ items: [ITEM] }),
  ])
  expect(await searchBing(page, input())).toMatchObject({ ok: true })

  const gone = fakePage([new CdpDisconnectedError('连接已断开')])
  await expect(searchBing(gone.page, input())).rejects.toBeInstanceOf(CdpDisconnectedError)
})

test('停止时抛出中止错误', async () => {
  const ac = new AbortController()
  ac.abort()
  const { page } = fakePage([loaded({ ready: 'loading' })])
  await expect(searchBing(page, input({ signal: ac.signal }))).rejects.toThrow()
})
