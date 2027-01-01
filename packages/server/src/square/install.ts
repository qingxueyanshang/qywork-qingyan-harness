/**
 * 安装创作广场中的条目：按类型交给电脑端现有的安装入口，本文件不另写落盘逻辑。
 *
 * - 插件：`readPluginDir` 校验后 `copyPluginDir` 复制到全局插件目录；已安装同一 id 时拒绝，与插件页的导入相同。
 * - 技能：`importSkills` 安装到全局层。
 * - MCP：`mergeMcpServers` 写入全局层的 `mcp.json`；同名 server 已存在时拒绝。
 * - 宠物：`savePet` 新建一只宠物。皮肤：`savePersonalization` 替换当前的个性化。
 * - 画布：文件放入当前项目的新目录，画布文档经 `CanvasDocs.importDoc` 写入。
 *
 * 作品没有安装：作品在线查看，作品的提示词由界面放入输入框。
 * 插件、技能与 MCP 是否已安装由 `markInstalled` 按同一组同名冲突判定得出；
 * `uninstallSquareItem` 删除的也是同一处（全局插件目录、全局层技能目录、全局层 `mcp.json`）。
 */

import { readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  type CanvasDoc,
  deviceFeatures,
  isSquareNamedKind,
  parseCanvas,
  parsePersonalization,
  parsePetPack,
  petFrameFiles,
  type SquareCard,
  type SquareDetail,
  type SquareInstallEvent,
  type SquareKind,
  type SquareLocal,
  type SquareMetaByKind,
  type SquareNamedKind,
  type SquarePublishSource,
} from '@qywork/core'
import {
  globalPluginsDir,
  mcpServerNames,
  mergeMcpServers,
  removeMcpServer,
  savePersonalization,
  savePet,
} from '@qywork/runtime'
import { importSkills, skillDirInLayer, skillNamesInLayer } from '@qywork/tools'
import { copyPluginDir, installedPluginIds, readPluginDir } from '../api/plugins.ts'
import type { CanvasService } from '../canvas/service.ts'
import type { CloudAccount } from '../cloud/account.ts'
import { stageSnapshot } from './files.ts'

/** 浏览与使用分开判定。未提供相应宿主功能时，不读取本机安装目录或配置。 */
export function supportsSquareKind(kind: SquareKind): boolean {
  const features = deviceFeatures(process.platform)
  if (!features.square) return false
  if (kind === 'plugin') return features.extensions
  if (kind === 'mcp') return features.mcpHttp && features.mcpStdio
  if (kind === 'pet') return features.pet
  return true
}

/** 广场快照含有本机资源时，预检、界面和会话发布都在读取来源前判定。 */
export function canPublish(source: SquarePublishSource, remote: boolean): boolean {
  if (!supportsSquareKind(source.kind)) return false
  if (source.kind === 'pet') return !remote
  return (
    source.kind !== 'work' ||
    !/\.pptx$/i.test(source.path) ||
    deviceFeatures(process.platform).office
  )
}

export type InstallableKind = Exclude<SquareKind, 'work'>

export type InstallResult =
  | { ok: true; message: string /** 导入的画布文件，工作区相对路径。 */; canvas?: string }
  | { ok: false; status: 403 | 409 | 422; error: string }

export interface InstallContext {
  account: CloudAccount
  canvas: CanvasService
  workspaceRoot: string
}

export interface InstallOptions {
  signal?: AbortSignal
  onEvent?: (event: SquareInstallEvent) => void
}

type Installer = (
  detail: SquareDetail,
  ctx: InstallContext,
  opts?: InstallOptions,
) => Promise<InstallResult>

/** 把快照放入临时目录交给 `use`，结束后删除临时目录。 */
async function withSnapshot<T>(
  detail: SquareDetail,
  ctx: InstallContext,
  name: string,
  opts: InstallOptions | undefined,
  use: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await stageSnapshot(ctx.account, detail.files, name, {
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(opts?.onEvent
      ? {
          onStage: (stage) => opts.onEvent?.({ type: 'stage', stage }),
          onProgress: (p) => opts.onEvent?.({ type: 'progress', ...p }),
        }
      : {}),
  })
  try {
    opts?.signal?.throwIfAborted()
    opts?.onEvent?.({ type: 'stage', stage: 'apply' })
    return await use(dir)
  } finally {
    await rm(dirname(dir), { recursive: true, force: true })
  }
}

/** 快照中的图片文件，按文件名（宠物帧与皮肤背景都位于快照根目录）。 */
async function images(dir: string, names: readonly string[]) {
  return Promise.all(names.map(async (name) => ({ name, bytes: await readFile(join(dir, name)) })))
}

/** 文件卡、生成卡各版本（含生成时的输入）与时间线片段的路径加上前缀 `folder/`。 */
function relocate(doc: CanvasDoc, folder: string): CanvasDoc {
  const at = (p: string) => `${folder}/${p}`
  return {
    ...doc,
    nodes: doc.nodes.map((n) =>
      n.type === 'file'
        ? { ...n, path: at(n.path) }
        : n.type === 'generate'
          ? {
              ...n,
              versions: n.versions.map((v) => ({
                ...v,
                path: at(v.path),
                made: { ...v.made, inputs: v.made.inputs.map((i) => ({ ...i, path: at(i.path) })) },
              })),
            }
          : { ...n, clips: n.clips.map((c) => ({ ...c, path: at(c.path) })) },
    ),
  }
}

const INSTALLERS: Record<InstallableKind, Installer> = {
  plugin: (detail, ctx, opts) =>
    withSnapshot(detail, ctx, 'plugin', opts, async (dir) => {
      const found = await readPluginDir(dir)
      if (!found.ok || !found.id)
        return { ok: false, status: 422, error: found.error ?? '清单不合法' }
      if (found.replacing) {
        return { ok: false, status: 409, error: `已安装同名插件 ${found.id}，请先卸载` }
      }
      const done = await copyPluginDir(dir, found.id, { replace: false })
      return done.ok
        ? { ok: true, message: `已安装插件 ${found.name}，重启后加载` }
        : { ok: false, status: 422, error: done.error ?? '安装失败' }
    }),

  skill: (detail, ctx, opts) => {
    const meta = detail.meta as SquareMetaByKind['skill']
    return withSnapshot(detail, ctx, meta.name, opts, async (dir) => {
      const result = await importSkills(ctx.workspaceRoot, 'global', dir)
      if (result.ok) return { ok: true, message: `已安装全局技能 ${meta.name}` }
      const conflict = result.failures.some((f) => f.kind === 'conflict')
      return {
        ok: false,
        status: conflict ? 409 : 422,
        error: result.failures.map((f) => f.error).join('；'),
      }
    })
  },

  async mcp(detail, ctx, opts) {
    opts?.onEvent?.({ type: 'stage', stage: 'apply' })
    const { name, server } = detail.meta as SquareMetaByKind['mcp']
    const result = await mergeMcpServers(ctx.workspaceRoot, 'global', { [name]: server })
    if (result.ok) return { ok: true, message: `已添加全局 MCP ${name}` }
    return { ok: false, status: result.kind === 'conflict' ? 409 : 422, error: result.error }
  },

  // 快照可以带其他文件（仓库中的说明与许可证），只取宠物包与皮肤引用的图片。
  pet: (detail, ctx, opts) =>
    withSnapshot(detail, ctx, 'pet', opts, async (dir) => {
      const parsed = parsePetPack(JSON.parse(await readFile(join(dir, 'pet.json'), 'utf8')))
      if (!parsed.ok) return { ok: false, status: 422, error: parsed.error }
      const frames = petFrameFiles(parsed.value)
      const saved = await savePet(null, parsed.value, await images(dir, frames))
      return saved.ok
        ? { ok: true, message: `已添加宠物 ${saved.entry.pack.name}` }
        : { ok: false, status: 422, error: saved.error }
    }),

  skin: (detail, ctx, opts) =>
    withSnapshot(detail, ctx, 'skin', opts, async (dir) => {
      const parsed = parsePersonalization(
        JSON.parse(await readFile(join(dir, 'skin.json'), 'utf8')),
      )
      if (!parsed.ok) return { ok: false, status: 422, error: parsed.error }
      const bg = parsed.value.background
      const pictures = bg.kind === 'image' ? [bg.file] : []
      const saved = await savePersonalization(parsed.value, await images(dir, pictures))
      return saved.ok
        ? { ok: true, message: '已应用皮肤' }
        : { ok: false, status: 422, error: saved.error }
    }),

  canvas: (detail, ctx, opts) =>
    withSnapshot(detail, ctx, 'canvas', opts, async (dir) => {
      const parsed = parseCanvas(await readFile(join(dir, 'canvas.json'), 'utf8'))
      if (!parsed.ok) return { ok: false, status: 422, error: parsed.error }
      const files = detail.files
        .filter((f) => f.path.startsWith('files/'))
        .map((f) => ({
          path: f.path.slice('files/'.length),
          source: join(dir, ...f.path.split('/')),
        }))
      const path = await ctx.canvas.docs.importDoc(
        ctx.workspaceRoot,
        detail.title,
        files,
        (folder) => relocate(parsed.doc, folder),
      )
      return { ok: true, message: `已导入画布 ${path}`, canvas: path }
    }),
}

export function isInstallable(kind: SquareKind): kind is InstallableKind {
  return kind in INSTALLERS
}

/** 安装一个条目的最新已上架版本。`detail` 取自云端的条目详情。 */
export function installSquareItem(
  detail: SquareDetail,
  ctx: InstallContext,
  opts?: InstallOptions,
): Promise<InstallResult> {
  if (!isInstallable(detail.kind)) {
    return Promise.resolve({ ok: false, status: 422, error: `${detail.kind} 类型的条目不能安装` })
  }
  if (!supportsSquareKind(detail.kind))
    return Promise.resolve({ ok: false, status: 403, error: '当前设备不支持此操作' })
  return INSTALLERS[detail.kind](detail, ctx, opts)
}

type InstalledNames = (workspaceRoot: string) => Promise<ReadonlySet<string>>

export type UninstallResult =
  | { ok: true; message: string }
  | { ok: false; status: 403 | 404 | 422; error: string }

/**
 * 本机已有项的删除，按类型。各项与 `INSTALLED` 读取同一处：界面显示为已安装的条目，卸载的就是该项。
 * `name` 取自条目的 `installName`（云端给出），按本机已有的名称匹配后才删除，不拼接任意路径。
 */
const UNINSTALLERS: Record<
  SquareNamedKind,
  (name: string, workspaceRoot: string) => Promise<UninstallResult>
> = {
  async plugin(name) {
    if (!(await installedPluginIds()).includes(name)) {
      return { ok: false, status: 404, error: `未安装插件 ${name}` }
    }
    await rm(join(globalPluginsDir(), name), { recursive: true, force: true })
    return { ok: true, message: `已卸载插件 ${name}，重启后生效` }
  },
  async skill(name, workspaceRoot) {
    const dir = await skillDirInLayer(workspaceRoot, 'global', name)
    if (!dir) return { ok: false, status: 404, error: `未安装全局技能 ${name}` }
    await rm(dir, { recursive: true, force: true })
    return { ok: true, message: `已卸载全局技能 ${name}` }
  },
  async mcp(name, workspaceRoot) {
    const removed = await removeMcpServer(workspaceRoot, 'global', name)
    if (removed.ok) return { ok: true, message: `已卸载全局 MCP ${name}` }
    return { ok: false, status: removed.kind === 'missing' ? 404 : 422, error: removed.error }
  },
}

/** 卸载插件、技能或 MCP 条目在本机的同名项。其余类型没有卸载，返回 422。 */
export function uninstallSquareItem(
  card: SquareCard,
  workspaceRoot: string,
): Promise<UninstallResult> {
  if (!supportsSquareKind(card.kind))
    return Promise.resolve({ ok: false, status: 403, error: '当前设备不支持此操作' })
  if (!isSquareNamedKind(card.kind) || !card.installName) {
    return Promise.resolve({ ok: false, status: 422, error: `${card.kind} 类型的条目不能卸载` })
  }
  return UNINSTALLERS[card.kind](card.installName, workspaceRoot)
}

/**
 * 本机已有的名称，按类型。各项与 `INSTALLERS` 中同名时以 409 拒绝的判定读取同一处：两处读取不同位置时，
 * 显示为未安装的条目点击安装后可能被拒绝。
 */
const INSTALLED: Record<SquareNamedKind, InstalledNames> = {
  plugin: async () => new Set(await installedPluginIds()),
  skill: (workspaceRoot) => skillNamesInLayer(workspaceRoot, 'global'),
  mcp: async (workspaceRoot) => new Set(await mcpServerNames(workspaceRoot, 'global')),
}

/** 为云端返回的条目标注本机是否已有同名项。每种类型只读取一次。 */
export async function markInstalled<T extends SquareCard>(
  cards: readonly T[],
  workspaceRoot: string,
): Promise<SquareLocal<T>[]> {
  const names = new Map<SquareNamedKind, Promise<ReadonlySet<string>>>()
  const namesOf = (kind: SquareNamedKind) => {
    let found = names.get(kind)
    if (!found) {
      found = INSTALLED[kind](workspaceRoot)
      names.set(kind, found)
    }
    return found
  }
  return Promise.all(
    cards.map(async (card) => {
      const name = card.installName
      const installed =
        name !== null &&
        isSquareNamedKind(card.kind) &&
        supportsSquareKind(card.kind) &&
        (await namesOf(card.kind)).has(name)
      return { ...card, installed }
    }),
  )
}
