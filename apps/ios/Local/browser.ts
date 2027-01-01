/** 每轮绑定一个原生浏览器控制者。项目文件只经过本机传输接口，网页不接收路径。 */
import { Ports, provide, type ToolContext, type ToolSpec } from '@qywork/agent/loop'
import {
  createMobileBrowser,
  type MobileFiles,
} from '../../../packages/server/src/browser/mobile/port.ts'
import {
  identifier,
  MobileError,
  object,
  type TransferFile,
} from '../../../packages/server/src/browser/mobile/wire.ts'
import { BrowserPort } from '../../../packages/tools/src/browser/port.ts'
import { createBrowserTools } from '../../../packages/tools/src/browser/tools.ts'
import { file } from './native.ts'

function projectPath({ workspaceRoot }: ToolContext, path: string) {
  if (
    !/^\/projects\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(workspaceRoot) ||
    /^[a-z][a-z0-9+.-]*:/i.test(path) ||
    path.includes('\\') ||
    path.includes('\0') ||
    path
      .split('/')
      .some((part) => !part || part === '.' || part === '..' || /^\.qy(?:$|-stage-)/i.test(part))
  )
    throw new MobileError('invalid_argument')
  return `${workspaceRoot}/${path}`
}

function relative(ctx: ToolContext, path: string) {
  const value = path.slice(ctx.workspaceRoot.length + 1)
  if (projectPath(ctx, value) !== path) throw new MobileError('credential_path')
  return value
}

const { browserTools } = createBrowserTools({
  upload: projectPath,
  download: projectPath,
  display: relative,
  // 只复核共用端口为上传构造的文件地址；任务页本身不可加载本机文件。
  localFileCheck: (ctx) => async (url) => {
    try {
      if (url.startsWith('file:///') && !/%2f|[?#]/i.test(url)) {
        relative(ctx, decodeURIComponent(url.slice('file://'.length)))
        return null
      }
    } catch {
      return '文件路径无效'
    }
    return '请使用项目内的文件'
  },
})

function transfers(workspaceId: string, conversationId: string): MobileFiles {
  const transfer = <T>(input: Record<string, unknown>, signal?: AbortSignal) =>
    file<T>('browser.transfer', { command: { ...input, workspaceId, conversationId } }, signal)
  const discard = async (id: string) => {
    await transfer({ op: 'discard', id })
  }
  return {
    discard,
    async stage(paths, signal) {
      const result = await transfer<unknown>({ op: 'stage', paths }, signal)
      if (!Array.isArray(result)) throw new MobileError('invalid_argument')
      const ids = new Set<string>()
      for (const item of result) if (object(item) && identifier(item.id)) ids.add(item.id)
      const dispose = async () => {
        await Promise.all(Array.from(ids, discard))
      }
      try {
        signal.throwIfAborted()
        if (result.length !== paths.length || ids.size !== paths.length)
          throw new MobileError('invalid_argument')
        const files = result.map((item: unknown, i): TransferFile => {
          if (
            !object(item) ||
            !identifier(item.id) ||
            typeof item.name !== 'string' ||
            item.name !== paths[i]!.split('/').at(-1) ||
            typeof item.bytes !== 'number' ||
            !Number.isSafeInteger(item.bytes) ||
            item.bytes < 0
          )
            throw new MobileError('invalid_argument')
          return { id: item.id, name: item.name, bytes: item.bytes }
        })
        return { files, dispose }
      } catch (error) {
        await dispose()
        throw error
      }
    },
    async check(path, signal) {
      if ((await transfer({ op: 'check', path }, signal)) !== null)
        throw new MobileError('download_blocked')
    },
    save: (id, path, bytes, signal) => transfer<number>({ op: 'save', id, path, bytes }, signal),
  }
}

export async function openBrowser(
  workspaceId: string,
  conversationId: string,
): Promise<{ tools: ToolSpec[]; release: () => Promise<void> } | undefined> {
  if (!identifier(workspaceId) || !identifier(conversationId)) return undefined
  const browser = createMobileBrowser(
    (command, signal) => file('browser', { command }, signal),
    transfers(workspaceId, conversationId),
    () => true,
  )
  if (!(await browser.refresh())) return undefined
  const port = browser.portFor(conversationId, workspaceId)
  const bound = new Ports([provide(BrowserPort, port)])
  const tools = browserTools.map(
    (spec): ToolSpec => ({
      ...spec,
      requires: (spec.requires ?? []).filter((key) => !bound.has(key)),
      async fn(args, ctx) {
        if (ctx.conversationId !== conversationId)
          return {
            status: 'failure',
            executed: false,
            errorKind: 'permission_denied',
            message: '浏览器不属于当前会话',
          }
        return spec.fn(args, { ...ctx, port: (key) => bound.get(key) ?? ctx.port(key) })
      },
    }),
  )
  return { tools, release: port.release }
}
