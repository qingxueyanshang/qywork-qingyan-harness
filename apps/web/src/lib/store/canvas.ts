/**
 * 画布的接口调用。读写与运行都由服务端画布服务执行，此处只发送请求并取回应用后的画布。
 *
 * 生成中由 `canvas.run` 推送单卡状态，结束时读取画布中的产物与失败原文。
 */

import type {
  CanvasCancelOutcome,
  CanvasListResponse,
  CanvasOp,
  CanvasView,
  MediaOutput,
  MediaQuote,
} from '@qywork/core'
import { createSignal } from 'solid-js'
import { client } from './client.ts'
import { state } from './state.ts'

/**
 * 大模型请求导出、尚未由画布页签接手的时间线（`canvas.export`）。打开该画布的页签读取完成后取走并执行导出；
 * 服务端以导出会话完成作为结果，取走之后的成败不在此记录。
 */
export const [exportRequests, setExportRequests] = createSignal<
  readonly { path: string; nodeId: string }[]
>([])

export interface CanvasEdit extends CanvasView {
  refs: Record<string, string>
  /** 本次写入磁盘前后的文档指纹；两者相同表示没有改动。 */
  step: { before: string; after: string }
}

export type CanvasQuote = MediaQuote

const post = <T>(path: string, body: unknown): Promise<T> =>
  client.api<T>(path, { method: 'POST', body: JSON.stringify(body) })

/** 新建一张空画布，返回它的工作区相对路径。省略 `path` 时在工作区根按时间命名；给出时必须以 `.canvas.json` 结尾，已存在则失败。 */
export async function createCanvas(path?: string): Promise<string> {
  return (await post<{ path: string }>('/api/canvas/new', path ? { path } : {})).path
}

/** 工作区中的全部画布与修改时间，最近修改的在前。 */
export async function listCanvases(): Promise<CanvasListResponse['canvases']> {
  return (await client.api<CanvasListResponse>('/api/canvas/list')).canvases
}

export function readCanvas(path: string): Promise<CanvasView> {
  return client.api<CanvasView>(`/api/canvas?path=${encodeURIComponent(path)}`)
}

/** 提交一批操作，整批生效或整批不生效；响应体是应用后的画布，不等待事件。 */
export function editCanvas(path: string, ops: CanvasOp[]): Promise<CanvasEdit> {
  return post<CanvasEdit>('/api/canvas/ops', { path, ops })
}

/** 发送：在同一次请求中先提交面板中的改动再运行。卡片标记为运行中后立即返回。 */
export function runCard(path: string, nodeId: string, ops: CanvasOp[] = []): Promise<CanvasView> {
  const conversationId = state.activeConversation
  return post<CanvasView>('/api/canvas/run', {
    path,
    nodeId,
    ...(conversationId ? { conversationId } : {}),
    ...(ops.length ? { ops } : {}),
  })
}

/**
 * 停止卡片：已提交时优先撤销，否则暂停等待并保留恢复记录；not_submitted 表示尚未发出生成请求。
 */
export async function cancelCard(path: string, nodeId: string): Promise<CanvasCancelOutcome> {
  return (
    await client.api<{ outcome: CanvasCancelOutcome }>('/api/canvas/cancel', {
      method: 'POST',
      body: JSON.stringify({ path, nodeId, conversationId: state.activeConversation ?? undefined }),
      signal: AbortSignal.timeout(15_000),
    })
  ).outcome
}

export function retrieveCard(path: string, nodeId: string, version?: string): Promise<CanvasView> {
  return post<CanvasView>('/api/canvas/retrieve', {
    path,
    nodeId,
    conversationId: state.activeConversation ?? undefined,
    ...(version ? { version } : {}),
  })
}

/** 发送前的预估花费或计费单价；没有可用价格时为 null。 */
export async function quoteCard(input: {
  output: MediaOutput
  provider?: string
  model?: string
  params: Record<string, unknown>
  inputs: { images: number; videos: number; audios: number }
}): Promise<CanvasQuote | null> {
  return (await post<{ quote: CanvasQuote | null }>('/api/canvas/quote', input)).quote
}

/** 将本机选择的文件交给服务端写入工作区 `uploads/`，并添加引用它的节点：以 `near` 为中心寻找空位，或排在 `beside` 节点右侧。 */
export async function uploadToCanvas(
  path: string,
  file: File,
  place: { near: { x: number; y: number } } | { beside: string },
): Promise<{ nodeId: string; path: string }> {
  const where =
    'beside' in place
      ? `beside=${encodeURIComponent(place.beside)}`
      : `x=${Math.round(place.near.x)}&y=${Math.round(place.near.y)}`
  return client.api(
    `/api/canvas/upload?path=${encodeURIComponent(path)}&name=${encodeURIComponent(file.name)}&${where}`,
    { method: 'POST', body: file, headers: { 'content-type': 'application/octet-stream' } },
  )
}

/** 撤销或重做：当前文件仍是指纹 `from` 对应的版本时换回 `to` 对应的版本；其间被修改过时返回 409。 */
export function restoreCanvas(path: string, from: string, to: string): Promise<CanvasEdit> {
  return client.api('/api/canvas/restore', {
    method: 'POST',
    body: JSON.stringify({ path, from, to }),
  })
}

/** 从系统拖入的本机文件（绝对路径）：工作区内的文件直接引用，工作区外的文件复制到 `uploads/`。返回新节点的 id。 */
export function importToCanvas(
  path: string,
  files: string[],
  near: { x: number; y: number },
): Promise<{ ids: string[] }> {
  return client.api('/api/canvas/import', {
    method: 'POST',
    body: JSON.stringify({ path, files, near }),
  })
}

/** 将浏览器截取的一帧交给服务端落盘，并在视频右侧添加一个节点。 */
export async function captureFrame(
  path: string,
  nodeId: string,
  label: string,
  png: Blob,
): Promise<{ nodeId: string; path: string }> {
  const query = new URLSearchParams({ path, nodeId, label })
  return client.api(`/api/canvas/frame?${query}`, {
    method: 'POST',
    body: png,
    headers: { 'content-type': 'image/png' },
  })
}

/**
 * 时间线导出的上传会话：开始时取得会话号，编码得到的字节块按位置写入服务端，完成后服务端重命名并落盘，在时间线右侧添加节点。
 * 中途失败或取消时须调用 `exportAbort`，否则服务端要到空闲超时才删除不完整的文件。
 * `requested` 表示按大模型的请求导出：请求已结束时服务端返回 409。
 */
export async function exportStart(
  path: string,
  nodeId: string,
  requested = false,
): Promise<string> {
  const r = await client.api<{ upload: string }>('/api/canvas/export/start', {
    method: 'POST',
    body: JSON.stringify({ path, nodeId, ...(requested ? { requested: true } : {}) }),
  })
  return r.upload
}

export async function exportWrite(
  upload: string,
  at: number,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<void> {
  await client.api(`/api/canvas/export/write?${new URLSearchParams({ upload, at: String(at) })}`, {
    method: 'POST',
    body: bytes,
    headers: { 'content-type': 'application/octet-stream' },
  })
}

export function exportFinish(upload: string): Promise<{ nodeId: string; path: string }> {
  return client.api('/api/canvas/export/finish', {
    method: 'POST',
    body: JSON.stringify({ upload }),
  })
}

export async function exportAbort(upload: string, workspaceId?: string): Promise<void> {
  const query = workspaceId ? `?ws=${encodeURIComponent(workspaceId)}` : ''
  await client.api(`/api/canvas/export/abort${query}`, {
    method: 'POST',
    body: JSON.stringify({ upload }),
  })
}
