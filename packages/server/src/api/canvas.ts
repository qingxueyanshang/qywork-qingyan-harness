/**
 * 画布接口：列出、读取、修改、新建、运行、取回、截取帧、发送前的花费。
 *
 * 写入与生成全部交给 `canvas/service.ts` 的画布服务，此处只负责入参校验与返回结构。入参不合法时返回 422 且不写入磁盘，
 * 运行中的冲突返回 409；运行与取回在校验通过、卡片已标为运行中之后立即返回，不占用请求：
 * 关闭标签页不会中断已付费的调用，结果经 `canvas.run` 与 `file.changed` 事件送达。
 */

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { MediaError } from '@qywork/ai'
import {
  type CanvasListResponse,
  type CanvasOp,
  type CanvasView,
  MEDIA_OUTPUTS,
  type MediaOutput,
  type MediaQuote,
  parseCanvasOps,
} from '@qywork/core'
import { makeMediaPort, resolveMediaModel } from '@qywork/runtime'
import { recordUsage } from '@qywork/store'
import { CanvasFailure, type CanvasStep } from '../canvas/docs.ts'
import { canvasMediaQuote } from '../canvas/quote.ts'
import { type ApiHandler, type ApiRequestDeps, json } from './types.ts'

/** `POST /api/canvas/ops` 的响应体：应用后的画布与本批操作的名称对照表。 */
export interface CanvasOpsResponse extends CanvasView {
  refs: Record<string, string>
  /** 本次写入前后的文档指纹，供撤销与重做使用。 */
  step: CanvasStep
}

/** `POST /api/canvas/quote` 的响应体，包含本次金额或已知的计费单价。 */
export interface CanvasQuoteResponse {
  quote: MediaQuote | null
}

/** 截取画面的名称：视频的首帧、尾帧或时刻（`12.4s`），Art 节点的截图。名称会写入文件名，只接受这四种格式。 */
const FRAME_LABEL = /^(首帧|尾帧|截图|\d{1,5}(\.\d)?s)$/

/** 导出会话号：由服务端 `randomUUID` 生成。 */
const EXPORT_ID = /^[0-9a-f-]{36}$/

/**
 * 画布检索面板不进入的目录：工作区临时目录。其中是会话临时文件与测试产物，工作区观察器同样固定排除它；
 * 它可能占工作区条目的绝大部分（本仓库实测约 20 万条中占 19 万余条），进入后列表要数秒才能返回。
 */
const PICKER_SKIP: ReadonlySet<string> = new Set(['.tmp'])

function failed(err: unknown): Response {
  if (!(err instanceof CanvasFailure)) throw err
  const error = err.status === 404 ? 'not_found' : err.status === 409 ? 'conflict' : 'invalid'
  return json({ error, message: err.message }, err.status)
}

function invalid(message: string): Response {
  return json({ error: 'invalid', message }, 422)
}

async function body(req: Request): Promise<Record<string, unknown> | null> {
  const value = (await req.json().catch(() => null)) as unknown
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

/**
 * 界面发起的生成所用的端口：花费记为一行 `kind='media'`、无轮次、无会话、带项目的账目。
 * Agent 发起的生成不经过此处，使用其本轮的生成端口，花费计入本轮。Office 端口供对话生成为参考视频抽帧。
 */
export function uiMediaPort(
  d: Pick<ApiRequestDeps, 'config' | 'store' | 'workspaceId' | 'office'>,
) {
  return makeMediaPort(
    d.config,
    (spend) => {
      recordUsage(d.store, {
        kind: 'media',
        runId: null,
        conversationId: null,
        workspaceId: d.workspaceId,
        model: spend.model,
        provider: spend.kind,
        inputTokens: 0,
        outputTokens: 0,
        cost: spend.cost,
        currency: spend.currency,
        occurredAt: spend.at,
      })
    },
    d.office?.port(),
  )
}

export const handleCanvasApi: ApiHandler = async (url, req, d) => {
  const p = url.pathname
  if (p !== '/api/canvas' && !p.startsWith('/api/canvas/')) return null
  const ws = { id: d.workspaceId, root: d.workspaceRoot }

  try {
    if (p === '/api/canvas' && req.method === 'GET') {
      const path = url.searchParams.get('path')
      if (!path) return invalid('缺少画布路径')
      return json(await d.canvas.docs.read(d.workspaceRoot, path))
    }

    // 画布检索面板的列表：只对画布文件读取修改时间，数量小。列出与读取之间被删除的文件不列入。
    if (p === '/api/canvas/list' && req.method === 'GET') {
      const entries = await Promise.all(
        (await d.canvas.docs.list(d.workspaceRoot, PICKER_SKIP)).map(async (path) => {
          const info = await stat(join(d.workspaceRoot, path)).catch(() => null)
          return info ? { path, modifiedAt: info.mtimeMs } : null
        }),
      )
      const res: CanvasListResponse = {
        canvases: entries.filter((e) => e !== null).sort((a, b) => b.modifiedAt - a.modifiedAt),
      }
      return json(res)
    }

    if (req.method !== 'POST') return null

    // 截取帧：请求体是浏览器导出的 PNG 字节，其余参数位于查询字符串中。
    if (p === '/api/canvas/frame') {
      const q = url.searchParams
      const path = q.get('path')
      const nodeId = q.get('nodeId')
      const label = q.get('label') ?? ''
      if (!path || !nodeId) return invalid('缺少画布路径或节点 id')
      if (!FRAME_LABEL.test(label)) return invalid(`帧名称不合法：${label}`)
      const bytes = new Uint8Array(await req.arrayBuffer())
      return json(await d.canvas.assets.captureFrame(d.workspaceRoot, path, nodeId, label, bytes))
    }

    // 时间线导出：开始时取得会话号，按位置写入字节块，完成时写入磁盘，或放弃。写入请求的请求体是字节，位置位于查询字符串中。
    if (p === '/api/canvas/export/start') {
      const b = await body(req)
      const path = text(b?.path)
      const nodeId = text(b?.nodeId)
      if (!path || !nodeId) return invalid('缺少画布路径或节点 id')
      return json({
        upload: await d.canvas.exports.exportStart(
          d.workspaceRoot,
          path,
          nodeId,
          b?.requested === true,
        ),
      })
    }
    if (p === '/api/canvas/export/write') {
      const q = url.searchParams
      const upload = q.get('upload')
      const at = Number(q.get('at'))
      if (!upload || !EXPORT_ID.test(upload)) return invalid('缺少导出会话号')
      if (!Number.isSafeInteger(at) || at < 0) return invalid('写入位置不合法')
      await d.canvas.exports.exportWrite(
        d.workspaceRoot,
        upload,
        at,
        new Uint8Array(await req.arrayBuffer()),
      )
      return json({ ok: true })
    }
    if (p === '/api/canvas/export/finish' || p === '/api/canvas/export/abort') {
      const upload = text((await body(req))?.upload)
      if (!upload || !EXPORT_ID.test(upload)) return invalid('缺少导出会话号')
      if (p.endsWith('/abort')) {
        await d.canvas.exports.exportAbort(d.workspaceRoot, upload)
        return json({ ok: true })
      }
      return json(await d.canvas.exports.exportFinish(d.workspaceRoot, upload))
    }

    if (p === '/api/canvas/upload') {
      const q = url.searchParams
      const path = q.get('path')
      const name = q.get('name')
      if (!path || !name) return invalid('缺少画布路径或文件名')
      const beside = q.get('beside')
      // 先判断参数是否存在：`Number(null)` 为 0，缺少参数时会被当作原点。
      const x = q.has('x') ? Number(q.get('x')) : Number.NaN
      const y = q.has('y') ? Number(q.get('y')) : Number.NaN
      if (!beside && !(Number.isFinite(x) && Number.isFinite(y))) return invalid('缺少位置')
      const bytes = new Uint8Array(await req.arrayBuffer())
      return json(
        await d.canvas.assets.upload(
          d.workspaceRoot,
          path,
          name,
          bytes,
          beside ? { beside } : { near: { x, y } },
        ),
      )
    }

    const b = await body(req)
    if (!b) return invalid('请求体不是 JSON 对象')

    if (p === '/api/canvas/restore') {
      const path = text(b.path)
      const from = text(b.from)
      const to = text(b.to)
      if (!path || !from || !to) return invalid('缺少画布路径或指纹')
      const step = await d.canvas.docs.restore(d.workspaceRoot, path, from, to)
      const res: CanvasOpsResponse = {
        ...(await d.canvas.docs.read(d.workspaceRoot, path)),
        refs: {},
        step,
      }
      return json(res)
    }

    if (p === '/api/canvas/import') {
      const path = text(b.path)
      const files = Array.isArray(b.files)
        ? b.files.filter((f): f is string => typeof f === 'string')
        : []
      const near = b.near as { x?: unknown; y?: unknown } | undefined
      if (!path || !files.length) return invalid('缺少画布路径或文件')
      if (typeof near?.x !== 'number' || typeof near.y !== 'number') return invalid('缺少位置')
      return json({
        ids: await d.canvas.assets.importPaths(d.workspaceRoot, path, files, {
          x: near.x,
          y: near.y,
        }),
      })
    }

    if (p === '/api/canvas/new') {
      const path = text(b.path)
      return json({ path: await d.canvas.docs.create(d.workspaceRoot, path ? { path } : {}) })
    }

    if (p === '/api/canvas/quote') {
      const output = b.output as MediaOutput
      if (!MEDIA_OUTPUTS.includes(output)) return invalid('output 不合法')
      const provider = text(b.provider)
      const model = text(b.model)
      const target = resolveMediaModel(
        d.config,
        output,
        provider && model ? { provider, model } : undefined,
      )
      const params = b.params && typeof b.params === 'object' ? b.params : {}
      const inputs = b.inputs as { images?: number; videos?: number; audios?: number } | undefined
      const counts = {
        images: inputs?.images ?? 0,
        videos: inputs?.videos ?? 0,
        audios: inputs?.audios ?? 0,
      }
      if (!Object.values(counts).every((n) => Number.isSafeInteger(n) && n >= 0))
        return invalid('素材数量不合法')
      const res: CanvasQuoteResponse = {
        quote: target
          ? await canvasMediaQuote(target, params as Record<string, unknown>, counts, req.signal)
          : null,
      }
      return json(res)
    }

    const path = text(b.path)
    if (!path) return invalid('缺少画布路径')
    let ops: CanvasOp[] = []
    if (b.ops !== undefined) {
      const parsed = parseCanvasOps(b.ops)
      if (!parsed.ok) return invalid(parsed.error)
      ops = parsed.ops
    }

    if (p === '/api/canvas/ops') {
      if (ops.length === 0) return invalid('缺少操作')
      const { refs, step } = await d.canvas.docs.apply(d.workspaceRoot, path, ops)
      const res: CanvasOpsResponse = {
        ...(await d.canvas.docs.read(d.workspaceRoot, path)),
        refs,
        step,
      }
      return json(res)
    }

    const nodeId = text(b.nodeId)
    if (!nodeId) return invalid('缺少节点 id')

    // 优先撤销可取消的任务；无法撤销时暂停本地等待，保留原任务供取回。
    if (p === '/api/canvas/cancel') {
      try {
        const outcome = await d.canvas.runs.cancel(
          d.workspaceRoot,
          path,
          nodeId,
          d.canvas.runs.cancelTask,
        )
        return json({ outcome })
      } catch (err) {
        if (!(err instanceof MediaError)) throw err
        return json({ error: 'upstream', message: `取消失败：${err.message}` }, 502)
      }
    }

    // 发送即在同一次请求中先提交面板中的改动再运行：运行使用的正是刚提交的版本。
    if (p === '/api/canvas/run') {
      if (ops.length > 0) await d.canvas.docs.apply(d.workspaceRoot, path, ops)
      await d.canvas.runs.run(ws, path, nodeId, { media: uiMediaPort(d) })
      return json(await d.canvas.docs.read(d.workspaceRoot, path))
    }

    if (p === '/api/canvas/retrieve') {
      await d.canvas.runs.retrieve(ws, path, nodeId, text(b.version), { media: uiMediaPort(d) })
      return json(await d.canvas.docs.read(d.workspaceRoot, path))
    }
  } catch (err) {
    return failed(err)
  }
  return null
}
