/**
 * 画布文档的读取与写入：对 `*.canvas.json` 的写入只经由本类执行，生成、导出与素材都经它读写文档。
 *
 * - 写入次序：同一个画布文件的修改串行执行（读取 → 应用 → 核对原件并写入）。队列与提交是私有的，
 *   新的写入方式加在本类中，不要在本类之外另行写入画布文件。
 * - 本服务之外还有其他写入者（Agent 的 `write_file`、CLI 会话、外部编辑器），因此改名前复读，授权目录由宿主核对原件哈希：
 *   字节已变化时在新内容上重新应用，不覆盖其他写入者的改动。
 */

import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { isOutsideRelative, mediaDurationOfFile, movieMetadataOfFile } from '@qywork/agent'
import { type MediaModelSpec, validateMediaCall } from '@qywork/ai'
import {
  type AgentEvent,
  applyCanvasOps,
  artMediaRefs,
  type CanvasClip,
  type CanvasDoc,
  type CanvasGenerateNode,
  type CanvasNodeState,
  type CanvasOp,
  type CanvasPixels,
  type CanvasResult,
  type CanvasRunRecord,
  type CanvasTaskInfo,
  type CanvasView,
  CHAT_MENTION,
  canvasFileKind,
  canvasGenerationParams,
  cloudMediaParams,
  compilePrompt,
  displayNameOf,
  emptyCanvas,
  type GenerateOutput,
  inputsOf,
  isChatOutput,
  isCloudMediaKind,
  isTextCard,
  type MediaOutput,
  type MediaParamDefinition,
  type MentionStyle,
  mediaInputsOf,
  mimeOf,
  parseCanvas,
  promptInputProblems,
  promptRelabels,
  resolveArtRef,
  serializeCanvas,
  TASK_SUFFIX,
  textPathOf,
  textReferenceProblems,
  toPosixPath,
  validateCanvas,
} from '@qywork/core'
import { renameWithRetry, resolveInWorkspace, resolveWritablePath, treeFs } from '@qywork/tools'
import { findByName } from '../files.ts'
import { mediaSizeOf } from '../media-size.ts'
import { agentView, checkActiveParams, prepareAgentOps } from './agent-ops.ts'
import { createDocument, fileInfo, readTextFile } from './files.ts'
import { type CanvasStates, keyOf } from './states.ts'

/** 画布文件的后缀。文件树按它把文件交给画布页签打开。 */
export const CANVAS_SUFFIX = '.canvas.json'

/** 画布服务的失败。`status` 是 HTTP 状态码；`message` 由界面直接显示，由工具原样交给模型。 */
export class CanvasFailure extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 422,
  ) {
    super(message)
  }
}

/** 读写文件的函数。只在测试中替换，用于在写入中途插入外部改动或故障。 */
export interface CanvasIo {
  readFile(path: string): Promise<string>
  writeFile(path: string, text: string): Promise<void>
  rename(from: string, to: string): Promise<void>
}

const DEFAULT_IO: CanvasIo = {
  readFile: readTextFile,
  writeFile: (path, text) => writeFile(path, text, 'utf8'),
  rename: renameWithRetry,
}

/** 每个画布文件为撤销与重做保留的整份文档数，超出时丢弃最早的一份。 */
const SNAPSHOTS = 100

/** 文档内容的指纹。撤销请求据此确认当前文件仍是该次编辑写入的内容。 */
function fingerprint(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/** 一次写入前后两份文档的指纹；没有改动时两者相同。 */
export interface CanvasStep {
  before: string
  after: string
}

/** 改名前复读发现文件已变化时，重新应用的次数上限。 */
const MAX_REAPPLY = 5

/** 卡片选定的接口与模型；未选定时为 undefined，使用默认模型。 */
export function pickOf(node: CanvasGenerateNode): { provider: string; model: string } | undefined {
  return node.provider !== undefined && node.model !== undefined
    ? { provider: node.provider, model: node.model }
    : undefined
}

/** 可选的 `size` 字段：无法读取尺寸时不写入该键。 */
export function sizeField(size: CanvasPixels | null | undefined): { size?: CanvasPixels } {
  return size ? { size } : {}
}

/** 文档读写所需的依赖，由 `CanvasService` 的依赖中取用。 */
export interface CanvasDocsDeps {
  /** 当前模型的参数表，用于投影画布偏好为实际发送参数。 */
  paramSpecsOf?(
    output: GenerateOutput,
    pick: { provider: string; model: string } | undefined,
  ): readonly MediaParamDefinition[] | undefined
  /** 已配置模型 `model` 的接口名，大模型只给出 model 时据此补上 provider（`prepareAgentOps`）。 */
  providersOf?(output: GenerateOutput, model: string): readonly string[]
  /** 接口下为该模型保存的显示名称，核对大模型的修改时报错中按它提及模型（`prepareAgentOps`）。 */
  displayNameOf?(
    output: GenerateOutput,
    pick: { provider: string; model: string },
  ): string | undefined
  workspaceIdOf?(root: string): string | undefined
  /** 发送一条全局事件（不带会话 id）。 */
  publish(event: AgentEvent): void
  /** 当前型号的完整规格，用于编译提示词和校验实际输入。 */
  mediaSpecOf?(
    output: MediaOutput,
    pick: { provider: string; model: string } | undefined,
  ): MediaModelSpec | undefined
  /** 只替换给出的函数，其余使用默认实现。 */
  io?: Partial<CanvasIo>
  /** 新节点、新连线的 id。只在测试中注入，使两条路径写出的文件可以逐字节比较。 */
  newId?: () => string
}

/** 画布所在的项目：根目录用于定位文件，id 写入 `canvas.run` 事件。 */
export interface CanvasWorkspace {
  id: string
  root: string
  /** 发起操作的顶层会话，用于停止生成与定位导出，不参与文件寻址。 */
  ownerConversationId?: string
}

export class CanvasDocs {
  private readonly queues = new Map<string, Promise<unknown>>()
  /** 按画布文件的绝对路径记录本服务读取或写入过的文档（规范化后的文本），键为指纹。只增不改，超出上限时丢弃最早的一份。 */
  private readonly snapshots = new Map<string, Map<string, string>>()
  private readonly io: CanvasIo

  constructor(
    private readonly deps: CanvasDocsDeps,
    private readonly states: CanvasStates,
  ) {
    this.io = { ...DEFAULT_IO, ...deps.io }
  }

  /** 画布文件的绝对路径。不在工作区中、不存在或不是画布文件时，均按参数错误返回 422 / 404。 */
  async locate(workspaceRoot: string, path: string): Promise<string> {
    if (!path.endsWith(CANVAS_SUFFIX)) throw new CanvasFailure(`${path} 不是画布文件`, 422)
    try {
      return await resolveInWorkspace(workspaceRoot, path, { mustExist: true, literal: true })
    } catch (err) {
      if (treeFs.owns(workspaceRoot) && (err as NodeJS.ErrnoException).code) throw err
      throw new CanvasFailure(`${path} 不存在或不在当前项目中`, 404)
    }
  }

  /** 新建空画布：指定路径时不覆盖已有文件；省略路径时在根目录按时间命名。 */
  async create(workspaceRoot: string, opts: { path?: string; now?: Date } = {}): Promise<string> {
    if (opts.path !== undefined && !opts.path.endsWith(CANVAS_SUFFIX))
      throw new CanvasFailure('画布路径必须以 .canvas.json 结尾', 422)
    const now = opts.now ?? new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    const stamp =
      `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-` +
      `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
    for (let n = 1; ; n++) {
      const name = opts.path ?? `canvas-${stamp}${n === 1 ? '' : `-${n}`}${CANVAS_SUFFIX}`
      const abs = await resolveWritablePath(workspaceRoot, name, {
        literal: true,
        followFinalSymlink: false,
      })
      try {
        await createDocument(abs, serializeCanvas(emptyCanvas()))
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          if (opts.path !== undefined)
            throw new CanvasFailure(`${name} 已存在，请使用 edit_canvas 修改或指定其他路径`, 409)
          continue
        }
        throw err
      }
      const path = await this.relativeTo(workspaceRoot, abs)
      this.changed(workspaceRoot, path)
      return path
    }
  }

  /**
   * 导入一份画布：在工作区根目录新建以 `title` 命名的目录（已存在时加序号），把 `files` 复制到其中的相对路径，
   * 再写入 `build(目录)` 返回的文档。文档不满足不变式时拒绝，已复制的文件随目录一并删除。返回画布文件的工作区相对路径。
   */
  async importDoc(
    workspaceRoot: string,
    title: string,
    files: readonly { path: string; source: string }[],
    build: (folder: string) => CanvasDoc,
  ): Promise<string> {
    const base =
      title
        .replace(/[\\/:*?"<>|\p{Cc}]+/gu, '-')
        .trim()
        .slice(0, 60) || 'canvas'
    const tree = treeFs.owns(workspaceRoot)
    let folder = base
    let root: string
    for (let n = 2; ; n++) {
      root = await resolveWritablePath(workspaceRoot, folder, {
        literal: true,
        followFinalSymlink: false,
      })
      try {
        if (tree) await treeFs.mkdir(root)
        else await mkdir(root)
        break
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        folder = `${base}-${n}`
      }
    }
    try {
      for (const f of files) {
        const dest = await resolveWritablePath(root, f.path, { literal: true })
        if (tree) {
          await treeFs.mkdir(dirname(dest), true)
          await treeFs.write(dest, await readFile(f.source))
        } else {
          await mkdir(dirname(dest), { recursive: true })
          await copyFile(f.source, dest)
        }
      }
      const doc = build(folder)
      const problem = validateCanvas(doc)
      if (problem) throw new CanvasFailure(`画布不合法：${problem}`, 422)
      const abs = await resolveWritablePath(workspaceRoot, `${folder}/${base}${CANVAS_SUFFIX}`, {
        literal: true,
        followFinalSymlink: false,
      })
      await createDocument(abs, serializeCanvas(doc))
      const path = await this.relativeTo(workspaceRoot, abs)
      this.changed(workspaceRoot, path)
      return path
    } catch (err) {
      if (tree) await treeFs.remove(root)
      else await rm(root, { recursive: true, force: true })
      throw err
    }
  }

  /** 任务记录中的任务号、接口与模型；无法读取时返回 null（取消时视为无法撤销）。 */
  async readTask(
    root: string,
    record: string,
  ): Promise<(CanvasTaskInfo & { taskId: string }) | null> {
    try {
      const r = JSON.parse(await readTextFile(join(root, record))) as Record<string, unknown>
      const { taskId, provider, model, output } = r
      return typeof taskId === 'string' &&
        typeof provider === 'string' &&
        typeof model === 'string' &&
        typeof output === 'string'
        ? { taskId, provider, model, output, record }
        : null
    } catch {
      return null
    }
  }

  /**
   * 工作区中引用文本文件 `path` 的画布卡片，以及其中按文件当前内容已无法定位的摘录卡。
   * 供文件工具在写入 .md / .txt 后告知模型：改动会进入哪些卡下次发送的提示词、哪些摘录卡须重新给出摘录。
   * 同一文件可有多张文本卡（整篇卡与各摘录卡）。无法读取的画布跳过：它们在被读取或运行时各自报错。
   */
  async textReferences(workspaceRoot: string, path: string): Promise<string[]> {
    const lines: string[] = []
    const cache = new Map<string, string | null>()
    for (const canvas of await this.list(workspaceRoot)) {
      let doc: CanvasDoc
      try {
        doc = await this.load(await this.locate(workspaceRoot, canvas))
      } catch {
        continue
      }
      const cards = doc.nodes.filter((n) => n.type === 'file' && n.path === path)
      if (!cards.length) continue
      const ids = new Set(cards.map((n) => n.id))
      const users = [
        ...new Set(doc.edges.filter((e) => ids.has(e.from) && e.role === 'text').map((e) => e.to)),
      ].filter((id) => {
        const node = doc.nodes.find((n) => n.id === id)
        return node?.type === 'generate' && this.generationParams(doc, node).acceptsPrompt
      })
      if (users.length) {
        const names = users.map((id) => {
          const n = doc.nodes.find((x) => x.id === id)
          return n ? displayNameOf(n) : id
        })
        lines.push(
          `画布 ${canvas} 中 ${users.length} 张卡引用此文件（${names.join('、')}），下次运行时发送修改后的内容。`,
        )
      }
      for (const card of cards) {
        const texts = await this.textsOf(workspaceRoot, doc, card.id, cache)
        for (const p of textReferenceProblems(doc, card.id, texts)) {
          lines.push(
            `引用失效：画布 ${canvas} 的「${displayNameOf(card)}」${p}；用 edit_canvas 的 update 给出新的 excerpt。`,
          )
        }
      }
    }
    return lines
  }

  generationParams(doc: CanvasDoc, node: CanvasGenerateNode) {
    const pick = pickOf(node)
    const spec = isChatOutput(node.output) ? undefined : this.deps.mediaSpecOf?.(node.output, pick)
    const edges = mediaInputsOf(doc, node.id)
    const roles = edges.map((e) => e.role)
    const params = canvasGenerationParams(
      node.output,
      roles,
      node.params,
      spec?.params ?? this.deps.paramSpecsOf?.(node.output, pick),
    )
    return {
      ...params,
      active:
        spec && isCloudMediaKind(spec.kind)
          ? cloudMediaParams(params.resolved, params.active)
          : params.active,
      spec,
      edges,
      style: isChatOutput(node.output) ? CHAT_MENTION : (spec?.mention ?? {}),
    }
  }

  /** 读取画布与运行共用。界面只用文件元数据，实际发送时生成端口再次按所读字节核对。 */
  checkInputs(
    doc: CanvasDoc,
    node: CanvasGenerateNode,
    settings: ReturnType<CanvasDocs['generationParams']>,
    texts: ReadonlyMap<string, string> | null,
    sizes: ReadonlyMap<string, number>,
  ) {
    const { spec, style, edges, operation, active } = settings
    const required = spec?.inputs.requiredMentions
    const prompt = texts ? compilePrompt(doc, node.id, style, texts, required) : ''
    const problems = texts ? promptInputProblems(doc, node.id, texts, prompt) : []
    if (spec && operation !== 'text' && operation !== 'art') {
      const inputs = edges.flatMap(({ from, role }) => {
        const source = doc.nodes.find((n) => n.id === from)
        const path =
          source?.type === 'file'
            ? source.path
            : source?.type === 'generate'
              ? source.versions.find((v) => v.id === source.current)?.path
              : undefined
        const size = path && sizes.get(path)
        return path && !path.endsWith(TASK_SUFFIX) && typeof size === 'number'
          ? [{ role, mime: mimeOf(path), size }]
          : []
      })
      const count = (role: (typeof edges)[number]['role']) =>
        edges.filter((e) => e.role === role).length
      problems.push(
        ...validateMediaCall(
          spec,
          operation,
          active,
          {
            images: count('reference'),
            videos: count('video'),
            audios: count('audio'),
            firstFrames: count('first_frame'),
            lastFrames: count('last_frame'),
          },
          { prompt, inputs },
        ),
      )
    }
    return { prompt, problems: [...new Set(problems)] }
  }

  /**
   * 文本卡文件当前的内容，按节点 id：`nodeId` 为生成卡时是它引用的文本卡，为文本卡时是它本身；文本生成卡为当前版本的产物（`textPathOf`）。
   * 文件不存在、无法读取或文本生成卡尚无结果时不提供该项，由 `textReferenceProblems` 报为失效（文本生成卡由运行时拒绝）。
   * `cache` 按路径复用同一次读取画布中已读的文件。
   */
  async textsOf(
    root: string,
    doc: CanvasDoc,
    nodeId: string,
    cache = new Map<string, string | null>(),
  ): Promise<Map<string, string>> {
    const texts = new Map<string, string>()
    const sources = [
      nodeId,
      ...inputsOf(doc, nodeId)
        .filter((e) => e.role === 'text')
        .map((e) => e.from),
    ]
    for (const id of sources) {
      const source = doc.nodes.find((n) => n.id === id)
      const path = source && textPathOf(source)
      if (!source || !path) continue
      if (!cache.has(path)) {
        cache.set(path, await readTextFile(join(root, path)).catch(() => null))
      }
      const text = cache.get(path)
      if (typeof text === 'string') texts.set(source.id, text)
    }
    return texts
  }

  /**
   * 工作区中的画布文件（工作区相对路径），按名称搜索，跳过依赖与构建产物目录（与文件树的搜索一致）。
   * `skip` 为另外不进入的目录，见 `findByName`。判定生成归属与启动时取回不得跳过任何目录：任意位置的画布都可能有已付费的生成。
   */
  async list(workspaceRoot: string, skip?: ReadonlySet<string>): Promise<string[]> {
    const { matches } = await findByName(
      workspaceRoot,
      CANVAS_SUFFIX,
      { hits: Number.POSITIVE_INFINITY, entries: Number.POSITIVE_INFINITY },
      undefined,
      skip,
    )
    return matches
      .filter((m) => m.kind === 'file' && m.path.endsWith(CANVAS_SUFFIX))
      .map((m) => m.path)
  }

  /** 定位和读取都按同一画布的写入顺序执行，避免文件替换期间解析到已删除的旧文件。 */
  readDocument(workspaceRoot: string, path: string): Promise<{ abs: string; doc: CanvasDoc }> {
    return this.enqueue(keyOf(workspaceRoot, path), async () => {
      const abs = await this.locate(workspaceRoot, path)
      return { abs, doc: await this.load(abs) }
    })
  }

  /**
   * 读取画布与各节点状态。文件格式错误时返回 422，原文件不变。
   * `agent` 为真时生成卡的参数为实际发送的参数（`agentView`）；界面需要卡片保存的全部偏好，不使用该投影。
   */
  async read(workspaceRoot: string, path: string, agent = false): Promise<CanvasView> {
    const { abs, doc } = await this.readDocument(workspaceRoot, path)
    // 节点引用检查不占用文档队列。
    const canvasKey = keyOf(workspaceRoot, path)
    const states: Record<string, CanvasNodeState> = {}
    const tasks: Record<string, CanvasTaskInfo> = {}
    const references: Record<string, string[]> = {}
    const relabels: Record<string, string[]> = {}
    const mentions: Record<string, MentionStyle> = {}
    const requiredMentions: Record<string, readonly MediaOutput[]> = {}
    const read = new Map<string, string | null>()
    // 各张卡的文件检查互不依赖，并行执行；文本卡引用的文件先一次读入 `read`，`textsOf` 只取缓存。
    const textPaths = new Set<string>()
    for (const node of doc.nodes) {
      const path = textPathOf(node)
      if (path) textPaths.add(path)
    }
    await Promise.all(
      [...textPaths].map(async (p) => {
        read.set(p, await readTextFile(join(workspaceRoot, p)).catch(() => null))
      }),
    )
    const { revisions, sizes } = await this.revisionsOf(workspaceRoot, doc)
    const lastRuns = new Map<string, CanvasRunRecord>()
    /** 各节点最近一次生成（不含取回）建立的版本。 */
    const newest = new Map<string, string>()
    for (const r of doc.runs ?? []) {
      lastRuns.set(r.node, r)
      if (r.action === 'run' && r.version) newest.set(r.node, r.version)
    }
    const results = await Promise.all(
      doc.nodes.map(async (node) => {
        const settings = node.type === 'generate' ? this.generationParams(doc, node) : null
        const texts = (settings ? settings.acceptsPrompt : isTextCard(node))
          ? await this.textsOf(workspaceRoot, doc, node.id, read)
          : null
        const state = this.states.stateOf(
          workspaceRoot,
          canvasKey,
          node,
          sizes,
          lastRuns.get(node.id),
          newest.get(node.id),
        )
        const nodeTasks =
          node.type === 'generate'
            ? await Promise.all(
                node.versions
                  .filter((v) => v.path.endsWith(TASK_SUFFIX))
                  .map(async (v) => [v.id, await this.readTask(workspaceRoot, v.path)] as const),
              )
            : []
        const style = settings?.style ?? {}
        const required = settings?.spec?.inputs.requiredMentions
        const broken = texts ? textReferenceProblems(doc, node.id, texts) : []
        if (node.type === 'generate' && settings && !broken.length) {
          broken.push(...this.checkInputs(doc, node, settings, texts, sizes).problems)
        }
        return {
          node,
          style,
          required,
          relabeled: settings && texts ? promptRelabels(doc, node.id, style, texts, required) : [],
          broken,
          state,
          nodeTasks,
        }
      }),
    )
    for (const { node, style, required, relabeled, broken, state, nodeTasks } of results) {
      if (required?.length) requiredMentions[node.id] = required
      if (broken.length) references[node.id] = broken
      if (relabeled.length) relabels[node.id] = relabeled
      if (Object.keys(style).length) mentions[node.id] = style
      states[node.id] = state
      for (const [id, task] of nodeTasks) if (task) tasks[id] = task
    }
    const view: CanvasView = {
      path: await this.relativeTo(workspaceRoot, abs),
      doc,
      states,
      ...(Object.keys(tasks).length ? { tasks } : {}),
      ...(Object.keys(references).length ? { references } : {}),
      ...(Object.keys(relabels).length ? { relabels } : {}),
      ...(Object.keys(mentions).length ? { mentions } : {}),
      ...(Object.keys(requiredMentions).length ? { requiredMentions } : {}),
      ...(Object.keys(revisions).length ? { revisions } : {}),
    }
    return agent ? agentView(view, this.deps.paramSpecsOf) : view
  }

  /** `CanvasView.revisions`：卡片显示的文件与 Art 页面引用的图片与视频，各自的修改时间；页面的版本连接页面与各文件的版本。 */
  private async revisionsOf(workspaceRoot: string, doc: CanvasDoc) {
    const sizes = new Map<string, number>()
    const shown = doc.nodes.flatMap((n) =>
      n.type === 'file'
        ? [n.path]
        : n.type === 'generate'
          ? n.versions.filter((v) => v.id === n.current).map((v) => v.path)
          : n.clips.map((c) => c.path),
    )
    // 并行读取的结果按卡片顺序收集，不在完成时写入：完成先后不定，同一份画布两次读取的键序会不同。
    const media = new Map(
      await Promise.all(
        shown
          .filter((p) => canvasFileKind(p) === 'art')
          .map(async (page) => {
            const html = await readTextFile(join(workspaceRoot, page)).catch(() => '')
            const refs = artMediaRefs(html).flatMap((ref) => resolveArtRef(page, ref) ?? [])
            return [page, refs] as const
          }),
      ),
    )
    const revisions: Record<string, string> = Object.fromEntries(
      await Promise.all(
        [...new Set([...shown, ...[...media.values()].flat()])].map(async (p) => {
          const s = await fileInfo(join(workspaceRoot, p)).catch(() => null)
          if (s) sizes.set(p, s.size)
          return [p, s ? String(s.mtimeMs) : ''] as const
        }),
      ),
    )
    for (const [page, refs] of media)
      revisions[page] = [revisions[page], ...refs.map((p) => revisions[p])].join('|')
    return { revisions, sizes }
  }

  /**
   * 应用一批界面操作并写入，整批成立才写入，返回应用后的文档与批内名称对照。
   * 文件节点的路径先按工作区核实，并规范化为正斜杠相对路径；运行中的卡片不能删除（409）。
   * 大模型的操作经由 `applyAgent`。
   */
  apply(
    workspaceRoot: string,
    path: string,
    ops: CanvasOp[],
  ): Promise<{ doc: CanvasDoc; refs: Record<string, string>; step: CanvasStep }> {
    return this.enqueue(keyOf(workspaceRoot, path), async () => {
      const abs = await this.locate(workspaceRoot, path)
      const normalized = await Promise.all(ops.map((op) => this.normalizePath(workspaceRoot, op)))
      const r = await this.commit(workspaceRoot, abs, (doc) => {
        this.refuseRemovingRunning(workspaceRoot, path, doc, normalized)
        return applyCanvasOps(doc, normalized, this.deps.newId)
      })
      return { doc: r.doc, refs: r.refs, step: r.step }
    })
  }

  /**
   * 大模型提交的一批操作：逐条生效。某条不成立时跳过并记录原因（`at` 为该条在 `ops` 中的序号），
   * 其余照常执行；引用了被跳过操作的批内名称的操作同样不成立。每条按大模型的规则核对（`prepareAgentOps`）。
   *
   * 全部成立时整批应用一次，与界面相同。有不成立的条目时，依次把每一条加入已保留的条目试应用，成立才保留，
   * 最后把保留的条目整批应用一次：未给出位置的新卡于本批全部连线之后按组排位（core `arrangeNew`），
   * 逐条分别写入会使新卡先于连线排位。
   */
  applyAgent(
    workspaceRoot: string,
    path: string,
    ops: CanvasOp[],
  ): Promise<{
    before: CanvasDoc
    doc: CanvasDoc
    refs: Record<string, string>
    step: CanvasStep
    skipped: { at: number; error: string }[]
  }> {
    return this.enqueue(keyOf(workspaceRoot, path), async () => {
      const abs = await this.locate(workspaceRoot, path)
      const unready: { at: number; error: string }[] = []
      const ready: { at: number; op: CanvasOp }[] = []
      for (const [at, op] of ops.entries()) {
        try {
          ready.push({ at, op: await this.normalizePath(workspaceRoot, op) })
        } catch (err) {
          if (!(err instanceof CanvasFailure)) throw err
          unready.push({ at, error: err.message })
        }
      }
      let before: CanvasDoc = emptyCanvas()
      let skipped: { at: number; error: string }[] = []
      const specs = this.deps.paramSpecsOf
      const attempt = (doc: CanvasDoc, list: CanvasOp[], newId?: () => string): CanvasResult => {
        try {
          const prepared = prepareAgentOps(
            doc,
            list,
            specs,
            this.deps.providersOf,
            this.deps.displayNameOf,
          )
          this.refuseRemovingRunning(workspaceRoot, path, doc, prepared)
          const applied = applyCanvasOps(doc, prepared, newId)
          if (applied.ok) checkActiveParams(doc, applied.doc, prepared, specs)
          return applied
        } catch (err) {
          return { ok: false, error: (err as Error).message }
        }
      }
      const r = await this.commit(workspaceRoot, abs, (doc) => {
        before = doc
        skipped = [...unready]
        const all = attempt(
          doc,
          ready.map((x) => x.op),
          this.deps.newId,
        )
        if (all.ok || ready.length === 0) {
          return all.ok ? all : { ok: true, doc, refs: {} }
        }
        // 试应用使用另一个 id 来源：结果只用于判定，不应消耗最终写入所用的 id。
        const kept: CanvasOp[] = []
        for (const { at, op } of ready) {
          const tried = attempt(doc, [...kept, op])
          if (tried.ok) kept.push(op)
          else skipped.push({ at, error: tried.error })
        }
        if (kept.length === 0) return { ok: true, doc, refs: {} }
        const final = attempt(doc, kept, this.deps.newId)
        if (!final.ok) throw new CanvasFailure(final.error, 422)
        return final
      })
      skipped.sort((a, b) => a.at - b.at)
      return { before, doc: r.doc, refs: r.refs, step: r.step, skipped }
    })
  }

  /**
   * 撤销与重做：当前文件的指纹仍为 `from` 时，恢复为本服务记录的、指纹为 `to` 的文档。
   * 期间文件被其他写入者修改（Agent、生成回写、手动编辑）时返回 409，不覆盖；`to` 已不在记录中时返回 404。
   * 恢复的文档均由本服务读取或写入过，版本记录与实际内容一致。
   */
  restore(workspaceRoot: string, path: string, from: string, to: string): Promise<CanvasStep> {
    return this.enqueue(keyOf(workspaceRoot, path), async () => {
      const abs = await this.locate(workspaceRoot, path)
      const text = this.snapshots.get(abs)?.get(to)
      if (text === undefined) throw new CanvasFailure('该步骤已无法撤销', 404)
      const target = this.parse(text)
      const r = await this.commit(workspaceRoot, abs, (doc) => {
        if (fingerprint(serializeCanvas(doc)) !== from) {
          throw new CanvasFailure('画布在此之后已被修改，无法撤销', 409)
        }
        return { ok: true, doc: target, refs: {} }
      })
      return r.step
    })
  }

  /**
   * 串行修改一个画布文件。`change` 抛出 `CanvasFailure` 或返回 `ok: false` 时均不写入。
   *
   * 调用时立即进入队列，路径解析在队列中执行：若先解析再排队，同一客户端连续发送的两次修改
   * 可能按解析完成的先后落盘，导致后发送的先写入。
   */
  mutate(
    workspaceRoot: string,
    path: string,
    change: (doc: CanvasDoc) => CanvasResult,
  ): Promise<Extract<CanvasResult, { ok: true }> & { step: CanvasStep }> {
    return this.enqueue(keyOf(workspaceRoot, path), async () =>
      this.commit(workspaceRoot, await this.locate(workspaceRoot, path), change),
    )
  }

  /** 记录一份文档，返回其指纹。 */
  private remember(abs: string, text: string): string {
    const fp = fingerprint(text)
    let kept = this.snapshots.get(abs)
    if (!kept) {
      kept = new Map()
      this.snapshots.set(abs, kept)
    }
    kept.delete(fp)
    kept.set(fp, text)
    for (const oldest of kept.keys()) {
      if (kept.size <= SNAPSHOTS) break
      kept.delete(oldest)
    }
    return fp
  }

  /**
   * 应用前后字节相同时不写入、不发送通知。原件变化时重新应用。
   * 前后两份均按规范化文本记录，供撤销恢复。
   */
  private async commit(
    workspaceRoot: string,
    abs: string,
    change: (doc: CanvasDoc) => CanvasResult,
  ): Promise<Extract<CanvasResult, { ok: true }> & { step: CanvasStep }> {
    for (let attempt = 0; attempt < MAX_REAPPLY; attempt++) {
      const before = await this.readText(abs)
      const current = this.parse(before)
      const r = change(current)
      if (!r.ok) throw new CanvasFailure(r.error, 422)
      const was = this.remember(abs, serializeCanvas(current))
      const text = serializeCanvas(r.doc)
      if (text === before) return { ...r, step: { before: was, after: was } }
      if (treeFs.owns(abs)) {
        // 核对原件的完整哈希，不能用规范化后的撤销指纹代替。
        try {
          await treeFs.write(abs, text, createHash('sha256').update(before).digest('hex'))
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ESTALE') continue
          throw err
        }
      } else {
        const part = `${abs}.part`
        try {
          await this.io.writeFile(part, text)
          if ((await this.readText(abs)) !== before) continue
          await this.io.rename(part, abs)
        } finally {
          await rm(part, { force: true })
        }
      }
      const after = this.remember(abs, text)
      this.changed(workspaceRoot, await this.relativeTo(workspaceRoot, abs), after)
      return { ...r, step: { before: was, after } }
    }
    throw new CanvasFailure('画布文件正在被连续修改，请稍后重试', 409)
  }

  /** 删除节点或正在生成的版本：目标运行中时拒绝，否则生成成功后无法找到回写位置。 */
  private refuseRemovingRunning(
    workspaceRoot: string,
    path: string,
    doc: CanvasDoc,
    ops: CanvasOp[],
  ): void {
    const canvasKey = keyOf(workspaceRoot, path)
    for (const op of ops) {
      if (op.op !== 'remove') continue
      // 大模型按卡片名称引用，先按 id、再按名称找到节点。
      const node =
        doc.nodes.find((n) => n.id === op.id) ?? doc.nodes.find((n) => displayNameOf(n) === op.id)
      if (!node || !this.states.entryOf(workspaceRoot, canvasKey, node)) continue
      const inFlight =
        op.version === undefined ||
        (node?.type === 'generate' &&
          node.versions.some((v) => v.id === op.version && v.path.endsWith(TASK_SUFFIX)))
      if (inFlight) throw new CanvasFailure('该卡片正在生成，请在生成结束后删除', 409)
    }
  }

  /**
   * `add_file` / `update` 中的文件路径：必须是工作区中已有的文件，写为正斜杠相对路径；
   * 同时从文件头读取像素宽高填入 `size`，节点框按文件的比例确定。操作已给出 `w` / `h` 时不读取。
   */
  private async normalizePath(workspaceRoot: string, op: CanvasOp): Promise<CanvasOp> {
    if ((op.op === 'add_timeline' || op.op === 'update') && op.clips !== undefined) {
      const clips = await Promise.all(op.clips.map((c) => this.normalizeClip(workspaceRoot, c)))
      op = { ...op, clips }
    }
    if ((op.op !== 'add_file' && op.op !== 'update') || op.path === undefined) return op
    const abs = await this.existingFile(workspaceRoot, op.path)
    const path = await this.relativeTo(workspaceRoot, abs)
    if (op.w !== undefined || op.h !== undefined) return { ...op, path }
    return { ...op, path, ...sizeField(await mediaSizeOf(abs)) }
  }

  /** 时间线片段：文件按 `normalizePath` 的规则核实；出点超过视频时长（可读取时长时）返回 422。 */
  private async normalizeClip(workspaceRoot: string, clip: CanvasClip): Promise<CanvasClip> {
    const abs = await this.existingFile(workspaceRoot, clip.path)
    const path = await this.relativeTo(workspaceRoot, abs)
    // 授权目录的交接文件只有随机文件名，不能依赖它的扩展名判断视频类型。
    const duration = treeFs.owns(abs)
      ? await treeFs.withFile(abs, async (local) => movieMetadataOfFile(local)?.duration ?? null)
      : mediaDurationOfFile(abs)
    // 容差为一帧：界面按播放器读取的时长裁剪，与 `mvhd` 的取整值可能相差数毫秒。
    if (duration !== null && clip.out > duration + 1 / 30) {
      throw new CanvasFailure(
        `片段超出视频时长：${path} 时长为 ${Math.round(duration * 100) / 100} 秒，出点为 ${clip.out} 秒`,
        422,
      )
    }
    return { ...clip, path }
  }

  private async existingFile(workspaceRoot: string, path: string): Promise<string> {
    try {
      const abs = await resolveInWorkspace(workspaceRoot, path, { literal: true })
      if (!(await fileInfo(abs))) throw new CanvasFailure(`${path} 不是文件`, 422)
      return abs
    } catch (err) {
      if (err instanceof CanvasFailure) throw err
      const code = (err as NodeJS.ErrnoException).code
      if (treeFs.owns(workspaceRoot) && code && code !== 'ENOENT') throw err
      throw new CanvasFailure(`${path} 不存在或不在当前项目中`, 422)
    }
  }

  async relativeTo(workspaceRoot: string, abs: string): Promise<string> {
    const rel = relative(
      treeFs.owns(workspaceRoot) ? workspaceRoot : await realpath(workspaceRoot),
      abs,
    )
    if (!rel || isOutsideRelative(rel)) {
      throw new CanvasFailure(`${abs} 不在工作区中，画布只引用工作区中的文件`, 422)
    }
    return toPosixPath(rel)
  }

  async load(abs: string): Promise<CanvasDoc> {
    return this.parse(await this.readText(abs))
  }

  private parse(text: string): CanvasDoc {
    const r = parseCanvas(text)
    if (!r.ok) throw new CanvasFailure(`画布文件格式错误：${r.error}`, 422)
    return r.doc
  }

  private async readText(abs: string): Promise<string> {
    try {
      return await this.io.readFile(abs)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new CanvasFailure('画布文件不存在', 404)
      }
      throw err
    }
  }

  /** 磁盘内容已变化：更新各客户端的文件快照，不计入「本轮改动」。 */
  private changed(root: string, path: string, revision?: string): void {
    const workspaceId = this.deps.workspaceIdOf?.(root)
    this.deps.publish({
      type: 'file.changed',
      runId: null,
      changes: [],
      canvas: { path, ...(workspaceId ? { workspaceId } : {}), ...(revision ? { revision } : {}) },
    })
  }

  /** 同卡的运行与取回只排队到登记运行状态，不等待远端结果。文档写入仍按文件排队。 */
  startCard<T>(root: string, path: string, nodeId: string, start: () => Promise<T>): Promise<T> {
    return this.enqueue(`${keyOf(root, path)}\u0000${nodeId}`, start)
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const next = previous.then(task, task)
    const settled = next.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(key, settled)
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key)
    })
    return next
  }
}
