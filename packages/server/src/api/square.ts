/**
 * 创作广场：`/api/square/*`，以本机登录的云端账号调用云端的创作广场接口（`/v1/square/*`）。
 *
 * - `GET items`、`GET items/:id`：转交云端，条目标注本机是否已有同名项（`SquareLocal`，`square/install.ts` 的 `markInstalled`）。
 * - `GET mine`、`DELETE items/:id`：原样转交云端。应答的形状见 `@qywork/core` 的 `square.ts`。
 * - `GET files/:hash`：文件内容，按哈希保存在本机后提供（`square/files.ts`）；`content-type` 按文件头判定图片与视频。
 * - `POST install`：正文 `{ id }`，安装该条目的最新已上架版本（`square/install.ts`），
 *   按 NDJSON 流返回 `SquareInstallEvent`（阶段、下载进度、结果或失败原因）。
 * - `POST uninstall`：正文 `{ id }`，卸载插件、技能或 MCP 条目在本机的同名项，返回 `{ message }`。
 * - `POST publish`：multipart，`manifest` 为 `{ title, summary, source, itemId? }`（`source` 见 `square/publish.ts`），
 *   可另带 `cover`：作品与画布的自定义封面，或插件、技能与 MCP 的图标（`PublishInput.cover`）。
 *   按 NDJSON 流返回 `SquarePublishEvent`（阶段、上传进度、结果或失败原因），客户端断开时中止上传。
 *
 * 未配置云端地址时 404；云端返回的失败按云端的状态码与说明返回，未取得云端答复时 400；安装失败以 409 或 422 返回原因。
 */

import {
  deviceFeatures,
  type SquareCard,
  type SquareDetail,
  type SquareInstallEvent,
  type SquarePublishEvent,
  type SquarePublishSource,
} from '@qywork/core'
import { CanvasFailure } from '../canvas/docs.ts'
import { CloudAccountError } from '../cloud/account.ts'
import { SquareFileError, squareFileResponse } from '../square/files.ts'
import {
  installSquareItem,
  markInstalled,
  supportsSquareKind,
  uninstallSquareItem,
} from '../square/install.ts'
import { inspectPublishSource, parsePublishSource, publishToSquare } from '../square/publish.ts'
import { type ApiHandler, json } from './types.ts'

const PREFIX = '/api/square/'

/** 预检与发布均在读取来源之前裁决。演示文稿需要本机渲染，图片和视频不需要。 */
function canPublish(source: SquarePublishSource, remote: boolean): boolean {
  if (source.kind === 'pet' && remote) return false
  if (source.kind === 'work' && /\.pptx$/i.test(source.path))
    return deviceFeatures(process.platform).office
  return supportsSquareKind(source.kind)
}

/** multipart 字段中的 JSON；不是字符串或无法解析时为 null。 */
function parseJson(field: unknown): unknown {
  if (typeof field !== 'string') return null
  try {
    return JSON.parse(field)
  } catch {
    return null
  }
}
const LIST_PARAMS = ['kind', 'q', 'before'] as const
const ENCODER = new TextEncoder()

/** 把已知异常转为流式错误事件中的状态码与说明；其余异常返回 null。 */
function failureOf(err: unknown): { status: number; message: string } | null {
  // 创作广场的失败（审核状态、许可证、校验）按云端的状态码与说明返回，不加账号服务的前缀。
  if (err instanceof CloudAccountError) {
    return { status: err.reply?.status ?? 400, message: err.reply?.message ?? err.message }
  }
  if (err instanceof CanvasFailure) return { status: err.status, message: err.message }
  if (err instanceof SquareFileError) return { status: 502, message: err.message }
  return null
}

/**
 * 把一次长耗时操作（发布或安装）包装为 `application/x-ndjson` 响应流，每行一个 JSON 事件。
 * 客户端中断连接或取消读取时中止 `signal`，由内部清理临时文件与网络请求。
 */
function eventStream<E>(
  reqSignal: AbortSignal,
  run: (emit: (event: E) => void, signal: AbortSignal) => Promise<void>,
  toError: (status: number, message: string) => E,
): Response {
  const abort = new AbortController()
  const onReqAbort = () => abort.abort(reqSignal.reason)
  if (reqSignal.aborted) abort.abort(reqSignal.reason)
  else reqSignal.addEventListener('abort', onReqAbort, { once: true })
  let closed = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: E) => {
        if (closed || abort.signal.aborted) return
        try {
          controller.enqueue(ENCODER.encode(`${JSON.stringify(event)}\n`))
        } catch {
          closed = true
        }
      }
      void (async () => {
        try {
          await run(emit, abort.signal)
        } catch (err) {
          if (!abort.signal.aborted) {
            const known = failureOf(err)
            emit(
              toError(
                known?.status ?? 500,
                known?.message ?? (err instanceof Error ? err.message : String(err)),
              ),
            )
          }
        } finally {
          reqSignal.removeEventListener('abort', onReqAbort)
          if (!closed) {
            closed = true
            try {
              controller.close()
            } catch {}
          }
        }
      })()
    },
    cancel() {
      closed = true
      abort.abort()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-cache',
    },
  })
}

export const handleSquareApi: ApiHandler = async (url, req, d) => {
  if (!url.pathname.startsWith(PREFIX)) return null
  const account = d.cloud
  if (!account) return json({ error: 'unavailable', message: '未配置云端服务' }, 404)
  const rest = url.pathname.slice(PREFIX.length)
  const [section = '', id = '', ...extra] = rest.split('/').map(decodeURIComponent)
  if (extra.length) return null
  try {
    if (section === 'items' && !id && req.method === 'GET') {
      const query = new URLSearchParams()
      for (const key of LIST_PARAMS) {
        const value = url.searchParams.get(key)
        if (value) query.set(key, value)
      }
      const page = await account.call<{ items: SquareCard[]; next: string | null }>(
        `/v1/square/items?${query}`,
      )
      return json({ ...page, items: await markInstalled(page.items, d.workspaceRoot) })
    }
    if (section === 'items' && id && req.method === 'GET') {
      const detail = await account.call<SquareDetail>(`/v1/square/items/${encodeURIComponent(id)}`)
      const [marked] = await markInstalled([detail], d.workspaceRoot)
      return json(marked)
    }
    if (section === 'items' && id && req.method === 'DELETE') {
      await account.call(`/v1/square/items/${encodeURIComponent(id)}`, { method: 'DELETE' })
      return json({ ok: true })
    }
    if (section === 'mine' && !id && req.method === 'GET') {
      return json(await account.call('/v1/square/mine'))
    }
    if (section === 'files' && id && req.method === 'GET') {
      return await squareFileResponse(account, id, req.headers.get('range'))
    }
    if (section === 'inspect' && !id && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { source?: unknown } | null
      const source = parsePublishSource(body?.source)
      if (typeof source === 'string') {
        return json({ error: 'invalid_request', message: source }, 400)
      }
      if (!canPublish(source, d.remoteClient))
        return json({ error: 'forbidden', message: '当前设备不支持此操作' }, 403)
      const inspected = await inspectPublishSource(source, {
        config: d.config,
        workspaceRoot: d.workspaceRoot,
      })
      return inspected.ok
        ? json({
            files: inspected.files,
            bytes: inspected.bytes,
            ...(inspected.note ? { note: inspected.note } : {}),
            ...(inspected.images ? { images: inspected.images } : {}),
          })
        : json({ error: 'invalid', message: inspected.error }, 422)
    }
    if (section === 'publish' && !id && req.method === 'POST') {
      const form = await req.formData().catch(() => null)
      const manifest = parseJson(form?.get('manifest')) as {
        title?: unknown
        summary?: unknown
        itemId?: unknown
        source?: unknown
      } | null
      const source = parsePublishSource(manifest?.source)
      if (!manifest || typeof source === 'string') {
        return json(
          { error: 'invalid_request', message: typeof source === 'string' ? source : '缺少清单' },
          400,
        )
      }
      if (!canPublish(source, d.remoteClient))
        return json({ error: 'forbidden', message: '当前设备不支持此操作' }, 403)
      const cover = form?.get('cover')
      const coverBytes = cover instanceof Blob ? new Uint8Array(await cover.arrayBuffer()) : null
      const input = {
        title: String(manifest.title ?? ''),
        summary: String(manifest.summary ?? ''),
        source,
        ...(typeof manifest.itemId === 'string' && manifest.itemId
          ? { itemId: manifest.itemId }
          : {}),
        ...(coverBytes ? { cover: coverBytes } : {}),
      }
      const ctx = { account, config: d.config, workspaceRoot: d.workspaceRoot, office: d.office }
      return eventStream<SquarePublishEvent>(
        req.signal,
        async (emit, signal) => {
          const result = await publishToSquare(input, ctx, { signal, onEvent: emit })
          if (result.ok) {
            emit({ type: 'done', id: result.id, version: result.version, status: result.status })
          } else {
            emit({ type: 'error', status: 422, message: result.error })
          }
        },
        (status, message) => ({ type: 'error', status, message }),
      )
    }
    if (section === 'uninstall' && !id && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { id?: unknown } | null
      if (typeof body?.id !== 'string' || !body.id) {
        return json({ error: 'invalid_request', message: '缺少条目 id' }, 400)
      }
      const card = await account.call<SquareCard>(`/v1/square/items/${encodeURIComponent(body.id)}`)
      const result = await uninstallSquareItem(card, d.workspaceRoot)
      return result.ok
        ? json({ message: result.message })
        : json({ error: 'uninstall_failed', message: result.error }, result.status)
    }
    if (section === 'install' && !id && req.method === 'POST') {
      const body = (await req.json().catch(() => null)) as { id?: unknown } | null
      if (typeof body?.id !== 'string' || !body.id) {
        return json({ error: 'invalid_request', message: '缺少条目 id' }, 400)
      }
      const itemId = body.id
      return eventStream<SquareInstallEvent>(
        req.signal,
        async (emit, signal) => {
          emit({ type: 'stage', stage: 'fetch' })
          const detail = await account.call<SquareDetail>(
            `/v1/square/items/${encodeURIComponent(itemId)}`,
            { signal },
          )
          const result = await installSquareItem(
            detail,
            { account, canvas: d.canvas, workspaceRoot: d.workspaceRoot },
            { signal, onEvent: emit },
          )
          if (result.ok) {
            emit({
              type: 'done',
              message: result.message,
              ...(result.canvas ? { canvas: result.canvas } : {}),
            })
          } else {
            emit({ type: 'error', status: result.status, message: result.error })
          }
        },
        (status, message) => ({ type: 'error', status, message }),
      )
    }
  } catch (err) {
    const known = failureOf(err)
    if (known) return json({ error: 'square_failed', message: known.message }, known.status)
    throw err
  }
  return null
}
