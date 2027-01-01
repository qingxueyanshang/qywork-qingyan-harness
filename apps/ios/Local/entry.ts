// 构建顺序有意义：共用模块在初始化时已使用 UTF-8 解码器。
import './environment.ts'
import { applyTransportCapabilities, lookupModel, transmittableEffortLevels } from '@qywork/ai/text'
import { type EffortLevel, setLogSink } from '@qywork/core'
import {
  createMobileRuntime,
  type MobileCommand,
  type MobileHost,
} from '../../../packages/runtime/src/mobile.ts'
import { openBrowser } from './browser.ts'
import { canvasGenerationTools } from './canvas/generation.ts'
import { canvasTools, dispatchCanvas } from './canvas.ts'
import { database } from './database.ts'
import { gitReadTool } from './git.ts'
import { openMobileMcp } from './mcp.ts'
import { call, deliver, file, stream } from './native.ts'
import { officeTools } from './office.ts'
import { projectSkillIndex, projectSkillTools } from './project-tools.ts'
import { cloudWebTools } from './project-web.ts'

interface Selection {
  id: string
  protocol: 'openai_chat_completions'
  browser?: boolean
  mcp?: boolean
  office?: boolean
  charges?: boolean
  web?: boolean
  media?: unknown[]
  effort?: EffortLevel
  spec?: { base?: string; vision?: boolean; contextWindow?: number; maxOutputTokens?: number }
}

function createSHA256() {
  const id = call<number>('hash.start')
  return {
    update(bytes: Uint8Array) {
      call('hash.update', { id, bytes: Array.from(bytes) })
    },
    digest(_encoding: 'hex') {
      return call<string>('hash.end', { id })
    },
  }
}

function modelOf(selected: Selection) {
  if (!selected.id || selected.protocol !== 'openai_chat_completions')
    throw new Error('不支持此型号或协议')
  return applyTransportCapabilities(
    lookupModel(selected.id, selected.protocol, Date.now(), selected.spec?.base),
    undefined,
    selected.spec,
  )
}

function levels(raw: string) {
  return transmittableEffortLevels(modelOf(JSON.parse(raw)))
}

function open(raw: string) {
  const selected: Selection = JSON.parse(raw)
  setLogSink(({ level, scope }) => call('log', { level, scope }))
  let tick: ((conversationId: string) => Promise<void>) | undefined
  let foreground: string | undefined
  const host: MobileHost = {
    projectSkillIndex,
    onScheduleTick(check) {
      tick = check
      return () => {
        tick = undefined
      }
    },
    ...(selected.id ? { model: modelOf(selected) } : {}),
    ...(selected.effort ? { effort: selected.effort } : {}),
    db: database(0),
    content: database(1),
    createRoot: () => call<string>('createRoot'),
    removeEmptyRoot: (root: string) => call<void>('removeEmptyRoot', { root }),
    files: {
      read: (root, path, signal) => file('read', { root, path }, signal),
      list: (root, path, signal) => file('list', { root, path }, signal),
      remove: (root, path, expected, signal) =>
        file('memory.remove', { root, path, expected }, signal),
      write: (root, path, text, expected, signal) =>
        file('write', { root, path, text, expected }, signal),
    },
    async openTools(workspaceId, conversationId, signal, accounting) {
      const interactive = !foreground || conversationId === foreground
      const mcp = selected.mcp && interactive ? await openMobileMcp(workspaceId, signal) : undefined
      if (mcp?.failures.length)
        call('event', {
          event: { type: 'mcp.failed', conversationId, message: mcp.failures.join('；') },
        })
      let browser: Awaited<ReturnType<typeof openBrowser>>
      try {
        if (selected.browser && interactive)
          browser = await openBrowser(workspaceId, conversationId)
      } catch (error) {
        await mcp?.release()
        throw error
      }
      return {
        tools: [
          gitReadTool,
          ...projectSkillTools,
          ...(selected.web ? cloudWebTools(accounting.spend) : []),
          ...canvasTools,
          ...canvasGenerationTools(selected.media, accounting),
          ...(mcp?.tools ?? []),
          ...(selected.office ? officeTools : []),
          ...(browser?.tools ?? []),
        ],
        async release() {
          await Promise.all([browser?.release(), mcp?.release()])
        },
      }
    },
    emit: (event) => call('event', { event }),
    emitSubagent: (parentId, childId, child) =>
      call('event', { event: { type: 'child.event', parentId, childId, child } }),
    createSHA256,
    sha256: (input: string | Uint8Array) => {
      if (typeof input === 'string') return call<string>('sha256', { input })
      const hash = createSHA256()
      hash.update(input)
      return hash.digest('hex')
    },
    randomUUID: () => crypto.randomUUID(),
    stream,
    ...(selected.charges ? { charges: (body, signal) => file('charges', { body }, signal) } : {}),
  }
  const app = createMobileRuntime(host)
  return async (id: number, command: string) => {
    try {
      const input = command ? JSON.parse(command) : null
      if (input?.type === 'schedule.tick') {
        if (!tick || !input.conversationId) throw new Error('当前会话不能自动发送')
        foreground = input.conversationId
        await tick(input.conversationId)
        call('result', { id, value: null })
        return
      }
      const value =
        command === ''
          ? await app.close()
          : input?.type === 'canvas'
            ? await dispatchCanvas(input)
            : await app.dispatch(input as MobileCommand)
      call('result', { id, value: value ?? null })
    } catch (err) {
      const failure = {
        message: err instanceof Error ? err.message : String(err),
        code: (err as { code?: string })?.code ?? 'runtime_error',
      }
      call('result', { id, failure })
    }
  }
}

Object.assign(globalThis, { qyLocal: { open, deliver, levels } })
