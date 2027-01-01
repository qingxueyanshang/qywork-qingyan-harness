/** 每次执行只持有本轮观察。手动接管撤销单页，执行结束撤销该执行者的全部在途调用。 */
import type {
  BrowserElement,
  BrowserObservation,
  BrowserPort,
  BrowserSelectOption,
  BrowserTabInfo,
  LocalFileCheck,
} from '@qywork/tools'
import { mobilePageScript, type PageInput } from './page.ts'
import {
  type Data,
  exchange,
  external,
  failure,
  identifier,
  MobileError,
  type MobileFiles,
  type MobileRequest,
  type Operation,
  type Owner,
  object,
} from './wire.ts'

interface Page {
  id: string
  controller: AbortController
  documentId?: string
  refs: Set<string>
  chooser?: { id: string; multiple: boolean; documentId: string }
  busy: boolean
}

function tab(data: unknown): BrowserTabInfo {
  if (
    !object(data) ||
    !identifier(data.tabId) ||
    typeof data.controlled !== 'boolean' ||
    typeof data.url !== 'string' ||
    typeof data.title !== 'string'
  )
    throw new MobileError('browser_disconnected')
  const url = data.url === '' || data.url === 'about:blank' ? data.url : external(data.url)
  return { tabId: data.tabId, controlled: data.controlled, url, title: data.title }
}
/** 只编码已裁决的绝对路径。不能交给外站地址解析器，也不能折叠路径段后再检查。 */
function uploadUrl(path: string): string {
  const drive = /^[a-z]:\\/i.test(path)
  if ((!drive && !path.startsWith('/')) || path.includes('\0'))
    throw new MobileError('invalid_argument')
  const parts = drive ? path.slice(3).split('\\') : path.slice(1).split('/')
  if (parts.some((part) => !part || part === '.' || part === '..' || /[/\\]/.test(part)))
    throw new MobileError('invalid_argument')
  const prefix = drive ? `file:///${path.slice(0, 2)}/` : 'file:///'
  try {
    return prefix + parts.map(encodeURIComponent).join('/')
  } catch {
    throw new MobileError('invalid_argument')
  }
}
function requireRef(page: Page, ref: string) {
  if (!page.documentId || !page.refs.has(ref)) throw new MobileError('stale_ref')
  return page.documentId
}
function reset(page: Page) {
  delete page.documentId
  delete page.chooser
  page.refs.clear()
}
function options(value: unknown): BrowserSelectOption[] {
  if (!Array.isArray(value)) throw new MobileError('browser_disconnected')
  return value.map((o: unknown) => {
    if (!object(o) || typeof o.label !== 'string' || typeof o.value !== 'string')
      throw new MobileError('browser_disconnected')
    return {
      label: o.label,
      value: o.value,
      ...(o.disabled === true ? { disabled: true } : {}),
      ...(o.selected === true ? { selected: true } : {}),
    }
  })
}
/** 只投递观察字段，不转交脚本回包中的表单值、截图或控制信息。 */
function element(row: unknown): BrowserElement {
  if (
    !object(row) ||
    !identifier(row.ref) ||
    typeof row.tag !== 'string' ||
    typeof row.role !== 'string' ||
    typeof row.name !== 'string'
  )
    throw new MobileError('browser_disconnected')
  if (row.inputType === 'password') throw new MobileError('browser_login_required')
  return {
    ref: row.ref,
    name: row.name,
    role: row.role,
    tag: row.tag,
    ...(identifier(row.frame) ? { frame: row.frame } : {}),
    ...(typeof row.inputType === 'string' ? { inputType: row.inputType } : {}),
    ...(typeof row.checked === 'boolean' ? { checked: row.checked } : {}),
    ...(row.disabled === true ? { disabled: true } : {}),
    ...(row.tag === 'select' && typeof row.optionsTotal === 'number'
      ? {
          options: options(row.options),
          optionsTotal: row.optionsTotal,
          ...(row.optionsTruncated === true ? { optionsTruncated: true } : {}),
        }
      : {}),
  }
}
function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const end = () => {
      clearTimeout(timer)
      reject(new MobileError('aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', end)
      resolve()
    }, ms)
    if (signal.aborted) end()
    else signal.addEventListener('abort', end, { once: true })
  })
}

export function execution(
  identity: Owner,
  request: MobileRequest,
  files: MobileFiles,
  available: () => boolean,
  forget: () => void,
) {
  const pages = new Map<string, Page>()
  const released = new AbortController()
  let releasing: Promise<void> | undefined
  let callSignal: AbortSignal | undefined
  let localFiles: LocalFileCheck | undefined
  const verify = (signal: AbortSignal, effect = false) => {
    if (signal.aborted || released.signal.aborted) throw new MobileError('aborted', effect)
    if (!available()) throw new MobileError('browser_unavailable', effect)
  }
  const send = async (op: Operation, signal: AbortSignal, effect = false) => {
    verify(signal)
    const data = await exchange(request, { ...op, ...identity }, signal, effect)
    verify(signal, effect)
    return data
  }
  function takeOver(tabId: string) {
    const page = pages.get(tabId)
    if (page) {
      reset(page)
      page.controller.abort()
    }
  }
  async function list(signal: AbortSignal) {
    const data = await send({ op: 'tabs' }, signal)
    if (!Array.isArray(data.tabs)) throw new MobileError('browser_disconnected')
    return data.tabs.map(tab)
  }
  async function onPage<T>(
    tabId: string,
    body: (p: Page, s: AbortSignal) => Promise<T>,
    bind = false,
  ): Promise<T> {
    if (!identifier(tabId)) throw new MobileError('invalid_argument')
    let p = pages.get(tabId)
    if (!p) {
      p = { id: tabId, controller: new AbortController(), refs: new Set(), busy: false }
      pages.set(tabId, p)
    }
    if (p.controller.signal.aborted) throw new MobileError('browser_unavailable')
    if (p.busy) throw new MobileError('browser_busy')
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const signals = [p.controller.signal, released.signal, ...(callSignal ? [callSignal] : [])]
    p.busy = true
    try {
      for (const s of signals) {
        verify(s)
        s.addEventListener('abort', cancel, { once: true })
      }
      const info = (await list(controller.signal)).find((t) => t.tabId === tabId)
      if (!info || (!bind && !info.controlled)) throw new MobileError('invalid_argument')
      return await body(p, controller.signal)
    } catch (err) {
      if (err instanceof MobileError && err.errorKind === 'browser_login_required') takeOver(tabId)
      throw err
    } finally {
      p.busy = false
      for (const s of signals) s.removeEventListener('abort', cancel)
    }
  }
  async function evaluate(p: Page, signal: AbortSignal, input: PageInput, documentId?: string) {
    const effect = ['fill', 'select', 'scroll'].includes(input.op)
    const data = await send(
      {
        op: 'page',
        tabId: p.id,
        script: mobilePageScript(input),
        ...(documentId ? { documentId } : {}),
      },
      signal,
      effect,
    )
    if (!identifier(data.documentId) || !object(data.result))
      throw new MobileError('browser_disconnected', effect)
    const result = data.result
    if (result.private === true) throw new MobileError('browser_login_required', effect)
    if (documentId && documentId !== data.documentId) throw new MobileError('stale_ref', effect)
    if (result.errorKind) throw failure(result.errorKind, result.executed === true)
    if (p.documentId !== data.documentId) reset(p)
    p.documentId = data.documentId
    return result
  }
  async function observe(
    p: Page,
    s: AbortSignal,
    filter: { query?: string; frame?: string } = {},
  ): Promise<BrowserObservation> {
    const { query, frame } = filter
    const result = await evaluate(p, s, {
      op: 'observe',
      ...(query ? { query } : {}),
      ...(frame ? { frame } : {}),
    })
    if (
      !Array.isArray(result.elements) ||
      typeof result.url !== 'string' ||
      typeof result.title !== 'string'
    )
      throw new MobileError('browser_disconnected')
    const elements = result.elements.map(element)
    const unavailableFrames = Array.isArray(result.unavailableFrames)
      ? result.unavailableFrames.filter(identifier)
      : []
    const url = external(result.url)
    for (const e of elements) p.refs.add(e.ref)
    return {
      tabId: p.id,
      url,
      title: result.title,
      elements,
      ...(unavailableFrames.length ? { unavailableFrames } : {}),
    }
  }
  async function follow(p: Page, s: AbortSignal) {
    try {
      return { observation: await observe(p, s) }
    } catch (err) {
      if (err instanceof MobileError && err.errorKind === 'browser_login_required')
        throw new MobileError('browser_login_required', true)
      return { observation: null, observationError: '未能确认操作后的页面，请重新观察' } as const
    }
  }
  async function locate(
    p: Page,
    s: AbortSignal,
    ref: string,
    extra: { files?: number; point?: { x: number; y: number } } = {},
  ) {
    const documentId = requireRef(p, ref)
    const { x, y } = await evaluate(p, s, { op: 'point', ref, ...extra }, documentId)
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 ||
      y < 0
    )
      throw new MobileError('target_blocked')
    return { x, y, documentId }
  }
  const port: BrowserPort = {
    localFiles(check, signal) {
      localFiles = check
      callSignal = signal
    },
    tabs: () => list(released.signal),
    async open(url) {
      const opened = tab(await send({ op: 'open', url: external(url) }, released.signal, true))
      if (!opened.controlled) throw new MobileError('browser_login_required', true)
      return opened
    },
    bind: (tabId) =>
      onPage(
        tabId,
        async (p, s) => {
          const bound = tab(await send({ op: 'bind', tabId }, s, true))
          if (bound.tabId !== tabId || !bound.controlled)
            throw new MobileError('browser_unavailable', true)
          reset(p)
          return bound
        },
        true,
      ),
    close: (tabId) =>
      onPage(tabId, async (_p, s) => {
        await send({ op: 'close', tabId }, s, true)
        takeOver(tabId)
      }),
    navigate: (input) =>
      onPage(input.tabId, async (p, s) => {
        if (input.screenshot) throw new MobileError('unsupported')
        const url = input.action === 'goto' ? external(input.url ?? '') : undefined
        reset(p)
        await send(
          { op: 'navigate', tabId: p.id, action: input.action, ...(url ? { url } : {}) },
          s,
          true,
        )
        return follow(p, s)
      }),
    observe: (input) =>
      onPage(input.tabId, async (p, s) => {
        if (input.screenshot) throw new MobileError('unsupported')
        if (!input.optionsFor) return observe(p, s, input)
        const { ref, offset = 0 } = input.optionsFor
        const r = await evaluate(p, s, { op: 'options', ref, offset }, requireRef(p, ref))
        const items = options(r.items)
        if (typeof r.total !== 'number' || !Number.isSafeInteger(r.total) || r.total < items.length)
          throw new MobileError('browser_disconnected')
        const next = offset + items.length
        return {
          tabId: p.id,
          ref,
          items,
          total: r.total,
          offset,
          ...(next < r.total ? { nextOffset: next } : {}),
        }
      }),
    act: (input) =>
      onPage(input.tabId, async (p, s) => {
        const { action, ref } = input
        if (
          input.screenshot ||
          input.keys?.length ||
          input.holdMs ||
          !['click', 'scroll', 'fill', 'select'].includes(action)
        )
          throw new MobileError('unsupported')
        const doc = ref ? requireRef(p, ref) : p.documentId
        if (action === 'click' && ref) {
          const target = await locate(p, s, ref, input.point ? { point: input.point } : {})
          delete p.chooser
          const tap = await send({ op: 'tap', tabId: p.id, ...target }, s, true)
          if (identifier(tap.chooserId) && typeof tap.multiple === 'boolean')
            p.chooser = { id: tap.chooserId, multiple: tap.multiple, documentId: target.documentId }
          const after = await follow(p, s)
          return {
            execution: { state: 'completed' as const },
            ...after,
            ...(p.chooser ? { activity: { fileChooser: { multiple: p.chooser.multiple } } } : {}),
          }
        }
        let args: PageInput
        if (action === 'scroll')
          args = {
            op: action,
            ...(ref ? { ref } : {}),
            deltaX: input.deltaX ?? 0,
            deltaY: input.deltaY ?? 0,
          }
        else if ((action === 'fill' || action === 'select') && ref && input.text !== undefined)
          args = { op: action, ref, text: input.text }
        else throw new MobileError('invalid_argument')
        const result = await evaluate(p, s, args, doc)
        if (result.ok !== true) throw new MobileError('browser_disconnected', true)
        return follow(p, s)
      }),
    wait: (input) =>
      onPage(input.tabId, async (p, s) => {
        if (input.screenshot) throw new MobileError('unsupported')
        const until = Date.now() + input.timeoutMs
        const { selector, state, expected } = input
        for (;;) {
          let result: Data
          try {
            result = await evaluate(
              p,
              s,
              { op: 'wait', selector, state, ...(expected !== undefined ? { expected } : {}) },
              p.documentId,
            )
          } catch (err) {
            if (err instanceof MobileError && err.errorKind === 'stale_ref')
              return { met: false, reason: 'gone', ...(await follow(p, s)) }
            throw err
          }
          if (typeof result.met !== 'boolean') throw new MobileError('browser_disconnected')
          const left = until - Date.now()
          if (result.met || left <= 0)
            return {
              met: result.met,
              ...(!result.met ? { reason: 'timeout' } : {}),
              ...(await follow(p, s)),
            }
          await sleep(Math.min(100, left), s)
        }
      }),
    upload: (input) =>
      onPage(input.tabId, async (p, s) => {
        const { paths, ref } = input
        const check = localFiles
        const chooser = p.chooser
        if (
          !check ||
          !paths.length ||
          (!ref && !chooser) ||
          (!ref && !chooser?.multiple && paths.length > 1)
        )
          throw new MobileError('invalid_argument')
        if (ref) requireRef(p, ref)
        for (const path of paths) {
          if ((await check(uploadUrl(path))) !== null) throw new MobileError('credential_path')
        }
        verify(s)
        const batch = await files.stage(paths, s).catch((err: unknown) => {
          verify(s)
          if (err instanceof MobileError) throw err
          throw new MobileError('invalid_argument')
        })
        try {
          if (batch.files.length !== paths.length) throw new MobileError('invalid_argument')
          let target:
            | { x: number; y: number; documentId: string }
            | { chooserId: string; documentId: string }
          if (ref) target = await locate(p, s, ref, { files: paths.length })
          else {
            if (!chooser || p.chooser !== chooser) throw new MobileError('stale_ref')
            delete p.chooser
            const result = await evaluate(p, s, { op: 'check' }, chooser.documentId)
            if (result.ok !== true) throw new MobileError('stale_ref')
            target = { chooserId: chooser.id, documentId: chooser.documentId }
          }
          delete p.chooser
          const result = await send(
            { op: 'upload', tabId: p.id, files: batch.files, ...target },
            s,
            true,
          )
          if (result.count !== paths.length) throw new MobileError('browser_disconnected', true)
          return { files: paths }
        } finally {
          await batch.dispose()
        }
      }),
    download: (input) =>
      onPage(input.tabId, async (p, s) => {
        const { absolutePath: path, ref, idleMs } = input
        requireRef(p, ref)
        await files.check(path, s).catch(() => {
          verify(s)
          throw new MobileError('download_blocked')
        })
        const target = await locate(p, s, ref)
        const downloadId = crypto.randomUUID()
        try {
          const reply = await send(
            { op: 'download', downloadId, idleMs, tabId: p.id, ...target },
            s,
            true,
          )
          if (
            reply.downloadId !== downloadId ||
            typeof reply.bytes !== 'number' ||
            !Number.isSafeInteger(reply.bytes) ||
            reply.bytes < 0
          )
            throw new MobileError('download_blocked', true)
          const bytes = await files.save(downloadId, path, reply.bytes, s).catch(() => {
            throw new MobileError('download_blocked', true)
          })
          verify(s, true)
          if (bytes !== reply.bytes) throw new MobileError('download_blocked', true)
          return { path, bytes }
        } finally {
          await files.discard(downloadId)
        }
      }),
    release() {
      if (!releasing) {
        released.abort()
        pages.clear()
        forget()
        releasing = exchange(request, { ...identity, op: 'release' }).then(() => {})
      }
      return releasing
    },
  }
  return { port, takeOver }
}
