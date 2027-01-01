/**
 * MCP 配置的唯一写入实现。
 *
 * server 的导入接口与模型工具都经由此处写入。解析使用 mcp 包的解析器，作用域路径使用 tools 包的
 * 根目录规则，避免出现界面可以导入、而模型写入的配置因另一套规则被忽略的情况。
 */

import { createHash } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { deviceFeatures, type McpConfig, parseMcpConfig } from '@qywork/core'
import { toolNamePrefix } from '@qywork/mcp'
import {
  formatCommandLine,
  type McpActivation,
  type McpConfigPort,
  resolveWritablePath,
  scopeDir,
  scopeRoots,
  treeFs,
  withFileLocks,
} from '@qywork/tools'
import {
  acquireExtensions,
  MCP_CONFIG,
  MCP_FILE,
  readMcpFile,
  refreshExtensions,
  supportsMcp,
} from './extensions.ts'
import { approveMcpServers } from './mcp-approvals.ts'

type ApprovedSpec = McpConfig['servers'][string]

export type WritableMcpScope = 'project' | 'global'

interface LayerDocument {
  file: string
  raw: string | null
  root: Record<string, unknown>
  key: 'servers' | 'mcpServers'
  servers: Record<string, unknown>
}

type LayerResult = { ok: true; doc: LayerDocument } | { ok: false; error: string }

function configFile(workspaceRoot: string, scope: WritableMcpScope): string {
  const root = scopeDir(scopeRoots(workspaceRoot), scope, '')
  if (root === null) throw new Error('该层不可写')
  return join(root, MCP_FILE)
}

async function loadLayer(workspaceRoot: string, scope: WritableMcpScope): Promise<LayerResult> {
  const file = configFile(workspaceRoot, scope)
  let raw: string | null
  try {
    raw = await readMcpFile(workspaceRoot, scope, file)
  } catch {
    return { ok: false, error: `无法读取 ${scope} 层 MCP 配置` }
  }
  if (raw === null || !raw.trim()) {
    return { ok: true, doc: { file, raw, root: {}, key: 'mcpServers', servers: {} } }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return { ok: false, error: `${scope} 层的 mcp.json 解析失败，请先修复：${String(err)}` }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: `${scope} 层的 mcp.json 顶层不是对象` }
  }
  const root = parsed as Record<string, unknown>
  const key = 'servers' in root ? 'servers' : 'mcpServers'
  const value = root[key] ?? {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: `${scope} 层的 ${key} 不是对象` }
  }
  return {
    ok: true,
    doc: { file, raw, root, key, servers: value as Record<string, unknown> },
  }
}

const shownPath = (file: string) => (treeFs.owns(file) ? MCP_CONFIG : file)
const digest = (data: string) => createHash('sha256').update(data).digest('hex')

async function saveLayer(doc: LayerDocument): Promise<void> {
  doc.root[doc.key] = doc.servers
  const text = `${JSON.stringify(doc.root, null, 2)}\n`
  if (treeFs.owns(doc.file)) {
    await treeFs.mkdir(dirname(doc.file), true)
    await treeFs.write(doc.file, text, doc.raw === null ? undefined : digest(doc.raw))
    return
  }
  await mkdir(dirname(doc.file), { recursive: true })
  const temporary = `${doc.file}.${crypto.randomUUID()}.tmp`
  try {
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, doc.file)
  } finally {
    await unlink(temporary).catch(() => undefined)
  }
}

/** 迁移失败时仅回退本次写入的授权目录版本。 */
async function restoreLayer(doc: LayerDocument): Promise<void> {
  if (treeFs.owns(doc.file)) {
    const written = `${JSON.stringify(doc.root, null, 2)}\n`
    if (doc.raw !== null) return treeFs.write(doc.file, doc.raw, digest(written))
    if ((await treeFs.read(doc.file)).toString('utf8') !== written) throw new Error('原配置已变更')
    return treeFs.remove(doc.file)
  }
  if (doc.raw === null) await unlink(doc.file).catch(() => undefined)
  else await writeFile(doc.file, doc.raw, 'utf8')
}

function validateServer(
  name: string,
  raw: unknown,
): { ok: true; value: ApprovedSpec } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: '单个 server 配置必须是 JSON 对象' }
  }
  const parsed = parseMcpConfig(JSON.stringify({ servers: { [name]: raw } }))
  const value = parsed.servers[name]
  if (!value) return { ok: false, error: parsed.error ?? 'server 配置缺少 command 或 url' }
  if (parsed.error) return { ok: false, error: parsed.error }
  if (!supportsMcp(value)) return { ok: false, error: '执行设备不支持此 MCP 传输方式' }
  return { ok: true, value }
}

/** 仅支持部分传输的设备不能覆盖、迁移或删除其他种类的配置。 */
function restrictedEntry(doc: LayerDocument, name: string): string | null {
  const features = deviceFeatures(process.platform)
  if ((features.mcpStdio && features.mcpHttp) || !Object.hasOwn(doc.servers, name)) return null
  const checked = validateServer(name, doc.servers[name])
  return checked.ok ? null : checked.error
}

async function activate(
  workspaceRoot: string,
  global: boolean,
  names: string[],
): Promise<McpActivation> {
  try {
    await refreshExtensions(workspaceRoot, global, names)
    const ext = await acquireExtensions(workspaceRoot)
    try {
      const config = ext.mcpConfig
      const selected = new Set(names)
      const failures = ext.mcp.failures.filter(
        (f) => selected.has(f.server) || f.server === '.agents/mcp.json',
      )
      const inactive = names.filter((name) => config.servers[name]?.enabled === false)
      const active = names.filter((name) => !inactive.includes(name))
      return {
        connected:
          failures.length === 0 &&
          active.every((name) => ext.mcp.servers.some((server) => server.name === name)),
        toolNames: ext.mcp.toolSpecs
          .filter((spec) => active.some((name) => spec.name.startsWith(toolNamePrefix(name))))
          .map((spec) => spec.name),
        failures,
        inactive,
        effectiveScopes: Object.fromEntries(
          names.filter((name) => config.scopeOf[name]).map((name) => [name, config.scopeOf[name]!]),
        ),
      }
    } finally {
      await ext.stop()
    }
  } catch (error) {
    return {
      connected: false,
      toolNames: [],
      inactive: [],
      failures: [{ server: names.join('、'), reason: String(error) }],
    }
  }
}

export async function mergeMcpServers(
  workspaceRoot: string,
  scope: WritableMcpScope,
  incoming: Record<string, unknown>,
): Promise<
  | { ok: true; saved: true; path: string; names: string[]; activation: McpActivation }
  | { ok: false; kind: 'invalid' | 'conflict'; error: string; names?: string[] }
> {
  return withFileLocks([configFile(workspaceRoot, scope)], async () => {
    const layer = await loadLayer(workspaceRoot, scope)
    if (!layer.ok) return { ok: false, kind: 'invalid', error: layer.error }
    const names = Object.keys(incoming)
    const clash = names.filter((name) => name in layer.doc.servers)
    const approved: Record<string, ApprovedSpec> = {}
    if (clash.length) {
      return {
        ok: false,
        kind: 'conflict',
        error: `该层已有同名 server：${clash.join('、')}`,
        names: clash,
      }
    }
    for (const name of names) {
      const checked = validateServer(name, incoming[name])
      if (!checked.ok) return { ok: false, kind: 'invalid', error: `${name}：${checked.error}` }
      layer.doc.servers[name] = checked.value
      approved[name] = checked.value
    }
    await saveLayer(layer.doc)
    // 导入由用户在设置页发起：写入项目层的条目即已确认。
    if (scope === 'project') await approveMcpServers(workspaceRoot, approved)
    return {
      ok: true,
      saved: true,
      path: shownPath(layer.doc.file),
      names,
      activation: await activate(workspaceRoot, scope === 'global', names),
    }
  })
}

/**
 * 从该层的 `mcp.json` 中删除一个 server，并刷新同一配置根的连接。该层没有此 server 时返回 `missing`，
 * 文件无法解析时返回 `invalid`，不改写文件。
 */
export async function removeMcpServer(
  workspaceRoot: string,
  scope: WritableMcpScope,
  name: string,
): Promise<{ ok: true } | { ok: false; kind: 'invalid' | 'missing'; error: string }> {
  const removed = await withFileLocks([configFile(workspaceRoot, scope)], async () => {
    const layer = await loadLayer(workspaceRoot, scope)
    if (!layer.ok) return { ok: false as const, kind: 'invalid' as const, error: layer.error }
    if (!Object.hasOwn(layer.doc.servers, name)) {
      return {
        ok: false as const,
        kind: 'missing' as const,
        error: `该层没有名为 ${name} 的 server`,
      }
    }
    const problem = restrictedEntry(layer.doc, name)
    if (problem) return { ok: false as const, kind: 'invalid' as const, error: problem }
    delete layer.doc.servers[name]
    await saveLayer(layer.doc)
    if (scope === 'project') await approveMcpServers(workspaceRoot, { [name]: null })
    return { ok: true as const }
  })
  if (removed.ok) await refreshExtensions(workspaceRoot, scope === 'global').catch(() => {})
  return removed
}

/** 该层已配置的 server 名称，与 `mergeMcpServers` 的同名冲突判定读取同一文件；文件无法解析时为空数组。 */
export async function mcpServerNames(
  workspaceRoot: string,
  scope: WritableMcpScope,
): Promise<string[]> {
  const layer = await loadLayer(workspaceRoot, scope)
  return layer.ok ? Object.keys(layer.doc.servers) : []
}

export function makeMcpConfigPort(workspaceRoot: string): McpConfigPort {
  return {
    async writeServer(input) {
      const { targetProject, scope } = input
      if (targetProject !== undefined && (scope !== 'project' || !isAbsolute(targetProject))) {
        return { ok: false, error: 'target_project 仅接受项目层的绝对根目录' }
      }
      const root = targetProject ?? workspaceRoot
      const savedOnly = relative(workspaceRoot, root) !== ''
      if (savedOnly && !deviceFeatures(process.platform).fullAccess)
        return { ok: false, error: '仅可管理当前项目的 MCP 服务' }
      const file = configFile(root, scope)
      return withFileLocks([file], async () => {
        let raw: unknown
        try {
          raw = JSON.parse(input.configJson)
        } catch (err) {
          return { ok: false, error: `config_json 不是合法 JSON：${String(err)}` }
        }
        const checked = validateServer(input.name, raw)
        if (!checked.ok) return { ok: false, error: checked.error }
        if (targetProject !== undefined && deviceFeatures(process.platform).fullAccess) {
          // 桌面端显式指定目标时额外核验链接；受限设备的项目配置统一在读取时核验。
          try {
            const actual = await resolveWritablePath(root, file, { literal: true })
            if (relative(file, actual))
              return { ok: false, error: '目标项目 MCP 配置路径指向其他位置' }
          } catch (err) {
            return { ok: false, error: `无法核验目标项目 MCP 配置路径：${String(err)}` }
          }
        }
        const layer = await loadLayer(root, scope)
        if (!layer.ok) return { ok: false, error: layer.error }
        const problem = restrictedEntry(layer.doc, input.name)
        if (problem) return { ok: false, error: problem }
        const replaced = Object.hasOwn(layer.doc.servers, input.name)
        layer.doc.servers[input.name] = checked.value
        try {
          await saveLayer(layer.doc)
          const result = { ok: true, path: shownPath(layer.doc.file), replaced, saved: true }
          if (savedOnly) return { ...result, savedOnly: true }
          // 本项目经工具写入即确认：auto 下其命令已经过 `decideCommand`。
          if (input.scope === 'project') {
            await approveMcpServers(workspaceRoot, { [input.name]: checked.value })
          }
          return {
            ...result,
            activation: await activate(workspaceRoot, input.scope === 'global', [input.name]),
          }
        } catch (err) {
          return { ok: false, error: `写入 ${input.scope} 层 MCP 配置失败：${String(err)}` }
        }
      })
    },

    async moveServer(input) {
      return withFileLocks(
        [configFile(workspaceRoot, input.fromScope), configFile(workspaceRoot, input.toScope)],
        async () => {
          if (input.fromScope === input.toScope) {
            return { ok: false, error: '迁移的来源层和目标层不能相同' }
          }
          const source = await loadLayer(workspaceRoot, input.fromScope)
          if (!source.ok) return { ok: false, error: source.error }
          const target = await loadLayer(workspaceRoot, input.toScope)
          if (!target.ok) return { ok: false, error: target.error }
          if (!(input.name in source.doc.servers)) {
            return { ok: false, error: `${input.fromScope} 层没有 MCP 服务 ${input.name}` }
          }
          if (input.name in target.doc.servers) {
            return {
              ok: false,
              error: `${input.toScope} 层已有同名 MCP 服务 ${input.name}，未迁移任何配置`,
            }
          }

          const problem = restrictedEntry(source.doc, input.name)
          if (problem) return { ok: false, error: problem }
          target.doc.servers[input.name] = source.doc.servers[input.name]
          try {
            await saveLayer(target.doc)
          } catch (err) {
            return { ok: false, error: `写入目标层失败，原配置未修改：${String(err)}` }
          }
          if (input.toScope === 'project') {
            const checked = validateServer(input.name, target.doc.servers[input.name])
            if (checked.ok) {
              await approveMcpServers(workspaceRoot, {
                [input.name]: checked.value,
              })
            }
          }

          delete source.doc.servers[input.name]
          try {
            await saveLayer(source.doc)
          } catch (err) {
            try {
              await restoreLayer(target.doc)
            } catch (rollbackError) {
              return {
                ok: false,
                error: `删除来源层配置失败，且目标层回滚失败：${String(err)}；${String(rollbackError)}`,
              }
            }
            return {
              ok: false,
              error: `删除来源层配置失败，目标层已回滚，原配置保留：${String(err)}`,
            }
          }

          if (input.fromScope === 'project')
            await approveMcpServers(workspaceRoot, { [input.name]: null })
          return {
            ok: true,
            fromPath: shownPath(source.doc.file),
            toPath: shownPath(target.doc.file),
            saved: true,
            activation: await activate(workspaceRoot, true, [input.name]),
          }
        },
      )
    },

    async commandLineOf(input) {
      const layer = await loadLayer(workspaceRoot, input.scope)
      if (!layer.ok || !(input.name in layer.doc.servers)) return null
      const checked = validateServer(input.name, layer.doc.servers[input.name])
      if (!checked.ok) return null
      const spec = checked.value
      return 'url' in spec ? null : formatCommandLine(spec.command, spec.args ?? [])
    },

    async enableServer({ name }) {
      return withFileLocks([configFile(workspaceRoot, 'project')], async () => {
        const layer = await loadLayer(workspaceRoot, 'project')
        if (!layer.ok) return { ok: false, error: layer.error }
        if (!Object.hasOwn(layer.doc.servers, name)) {
          return { ok: false, error: `项目配置中没有 MCP 服务 ${name}` }
        }
        const checked = validateServer(name, layer.doc.servers[name])
        if (!checked.ok) return { ok: false, error: checked.error }
        if (checked.value.enabled === false)
          return { ok: false, error: '该服务已在配置中禁用，请先修改配置' }
        await approveMcpServers(workspaceRoot, { [name]: checked.value })
        return { ok: true, activation: await activate(workspaceRoot, false, [name]) }
      })
    },
  }
}
