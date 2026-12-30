/** 向画布添加文件：从文件树或系统拖入、从工作区选择、从本机上传、从生成面板添加素材。 */

import type { CanvasNode } from '@qywork/core'
import { openDrop } from '../../../lib/files/drop.ts'
import { isRemoteWorkspace, switchingDevice } from '../../../lib/store/devices.ts'
import {
  type DropSink,
  explainApiError,
  importToCanvas,
  uploadToCanvas,
  workspace,
} from '../../../lib/store/index.ts'
import type { CanvasController } from '../board/controller.ts'
import { addClips, dropOnTracks, gapFor, onTracksAt, timelineAt } from './clips.ts'

/** 浏览器中从系统拖入的文件；桌面外壳中的系统拖放由外壳截获，经由 `dropSink` 处理。 */
export const onDragOver = (e: DragEvent) => {
  const dt = e.dataTransfer
  if (!dt?.types.includes('Files')) return
  e.preventDefault()
  dt.dropEffect = 'copy'
}

export const onDrop = (canvas: CanvasController, e: DragEvent) => {
  const files = [...(e.dataTransfer?.files ?? [])]
  if (!files.length) return
  e.preventDefault()
  const into = timelineAt(canvas, e.clientX, e.clientY)
  if (into) void uploadClips(canvas, into, files, gapFor(canvas, into, e.clientX, dropOnTracks(e)))
  else void uploadFiles(canvas, files, canvas.toWorld(e.clientX, e.clientY))
}

/** 从文件树拖入的工作区文件：落在缺失的文件节点上即替换该节点的路径，落在时间线上即插入轨道，其余添加为节点。 */
const dropTreeFile = (canvas: CanvasController, path: string, pos: { x: number; y: number }) => {
  const target = document.elementFromPoint(pos.x, pos.y)?.closest<HTMLElement>('[data-node]')
  const onto = target ? canvas.byId(target.dataset.node!) : undefined
  if (onto?.type === 'file' && canvas.view()?.states[onto.id]?.state === 'missing') {
    void canvas.apply([{ op: 'update', id: onto.id, path }])
    return
  }
  if (onto?.type === 'timeline') {
    const gap = gapFor(canvas, onto.id, pos.x, onTracksAt(onto.id, pos.x, pos.y))
    void addClips(canvas, onto.id, [path], gap)
    return
  }
  const at = canvas.toWorld(pos.x, pos.y)
  void canvas.apply([{ op: 'add_file', path, x: Math.round(at.x - 110), y: Math.round(at.y - 80) }])
}

export const pickFile = (canvas: CanvasController, path: string, first: boolean) => {
  canvas.picks = canvas.picks.then(async () => {
    const after =
      !first && canvas.lastPicked && canvas.byId(canvas.lastPicked) ? canvas.lastPicked : null
    const r = await canvas.apply([
      {
        op: 'add_file',
        ref: '$f',
        path,
        ...(after ? { beside: after } : { near: canvas.center() }),
      },
    ])
    if (r?.refs.$f) canvas.lastPicked = r.refs.$f
  })
}

/** 通过时间线的「+」从本机上传的视频：先添加到画布（时间线右侧），再按路径插入轨道。 */
export const uploadClips = async (
  canvas: CanvasController,
  id: string,
  files: File[],
  gap?: number,
) => {
  const owner = workspace()?.id
  const paths: string[] = []
  for (const file of files) {
    if (switchingDevice() || owner !== workspace()?.id) return
    try {
      paths.push((await uploadToCanvas(canvas.props.path, file, { beside: id })).path)
    } catch (e) {
      canvas.setFault(explainApiError(e, `上传失败：${file.name}`))
      break
    }
  }
  if (switchingDevice() || owner !== workspace()?.id) return
  await canvas.load()
  if (paths.length && !switchingDevice() && owner === workspace()?.id)
    await addClips(canvas, id, paths, gap)
}

/** 逐个上传从本机选择的文件：第一个放在视野中央附近的空位，之后的依次放在上一个右侧。任一文件失败即停止并报告原因。 */
export const uploadFiles = async (
  canvas: CanvasController,
  files: File[],
  near = canvas.center(),
) => {
  const owner = workspace()?.id
  let prev: string | null = null
  for (const file of files) {
    if (switchingDevice() || owner !== workspace()?.id) return
    try {
      const r = await uploadToCanvas(canvas.props.path, file, prev ? { beside: prev } : { near })
      prev = r.nodeId
      canvas.setFault(null)
    } catch (e) {
      canvas.setFault(explainApiError(e, `上传失败：${file.name}`))
      break
    }
  }
  if (!switchingDevice() && owner === workspace()?.id) void canvas.load()
}

/**
 * 从生成面板添加到画布的素材：放在卡片左侧、与卡片中线对齐的空位（连线从左向右进入卡片）。
 * 本机文件先上传；返回新节点的 id，添加失败时返回 `null` 并报告原因。
 */
export const placeInput = async (
  canvas: CanvasController,
  card: CanvasNode,
  source: { path: string } | { file: File },
): Promise<string | null> => {
  const at = canvas.pos(card)
  const near = { x: at.x - 210, y: at.y + card.h / 2 }
  if ('path' in source) {
    const r = await canvas.apply([{ op: 'add_file', ref: '$f', path: source.path, near }])
    return r?.refs.$f ?? null
  }
  try {
    const r = await uploadToCanvas(canvas.props.path, source.file, { near })
    canvas.setFault(null)
    await canvas.load()
    return r.nodeId
  } catch (e) {
    canvas.setFault(explainApiError(e, `上传失败：${source.file.name}`))
    return null
  }
}

/** 画布区作为拖放的接收方：系统拖入的文件（外壳提供绝对路径）与从文件树拖入的文件。 */
export const dropSink = (canvas: CanvasController): DropSink => ({
  file: (path, pos) => dropTreeFile(canvas, path, pos),
  hit: (pos) => {
    if (!canvas.props.active) return false
    const r = canvas.stage.getBoundingClientRect()
    return pos.x >= r.left && pos.x <= r.right && pos.y >= r.top && pos.y <= r.bottom
  },
  over: (on) => canvas.stage.classList.toggle('drop-over', on),
  paths: (paths, pos) => {
    if (!paths.length || switchingDevice()) return
    const owner = workspace()?.id
    const here = () => !switchingDevice() && owner === workspace()?.id
    // 拖放到时间线上：先添加到画布，再把其中的视频插入轨道。
    const into = timelineAt(canvas, pos.x, pos.y)
    const gap = into ? gapFor(canvas, into, pos.x, onTracksAt(into, pos.x, pos.y)) : undefined
    const near = canvas.toWorld(pos.x, pos.y)
    if (isRemoteWorkspace()) {
      const readers = paths.map((path) => openDrop(path))
      void Promise.all(readers.map((read) => read())).then(
        (files) => {
          if (!here()) return
          if (into) void uploadClips(canvas, into, files, gap)
          else void uploadFiles(canvas, files, near)
        },
        (e: unknown) => canvas.setFault(explainApiError(e, '无法读取文件')),
      )
      return
    }
    void importToCanvas(canvas.props.path, paths, near).then(
      async ({ ids }) => {
        if (!here()) return
        canvas.setFault(null)
        await canvas.load()
        if (!into || !here()) return
        const added = ids.flatMap((id) => {
          const n = canvas.byId(id)
          return n?.type === 'file' ? [n.path] : []
        })
        await addClips(canvas, into, added, gap)
      },
      (e: unknown) => canvas.setFault(explainApiError(e, '无法添加到画布')),
    )
  },
})
