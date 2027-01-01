/**
 * 配置读写。
 *
 * 没有该接口时，修改配置只有两种方式：手动编辑 JSON，或运行 `qy init` 重新覆盖。
 *
 * 明文 key 不离开本进程：GET 只返回 `hasApiKey` 布尔值，PUT 时若某档案
 * 未携带 apiKey 但标记了 hasApiKey，则沿用已存储的值。否则「打开设置页、不做修改直接保存」
 * 会静默清除用户的 key，直到下一次调用模型才报错。
 */

import { createHash } from 'node:crypto'
import { type DeviceFeatures, deviceFeatures, log } from '@qywork/core'
import {
  configNotices,
  configPath,
  diagnoseConfig,
  diagnoseRunnable,
  loadConfig,
  type QyConfig,
  type StoredProvider,
  saveConfig,
} from '@qywork/runtime'
import { renameConversationProvider } from '@qywork/store'
import { DEFAULT_ENV_ALLOW, withFileLocks } from '@qywork/tools'
import { type ApiHandler, json } from './types.ts'

/**
 * 配置内容的版本指纹，用于保存时的乐观并发校验（见 PUT 分支）。采用内容哈希而非自增
 * 计数：自增计数需额外持久化并跨重启维护，哈希仅由当前配置内容决定。哈希基于完整配置
 * （含明文 key），故 key 变更亦改变版本。
 */
function configVersion(cfg: QyConfig): string {
  return createHash('sha1').update(JSON.stringify(cfg)).digest('hex').slice(0, 16)
}

/**
 * 接口对外的数据结构：`apiKey` 替换为布尔值 `hasApiKey`，`headers` 不下发。
 *
 * 请求头中可能写有凭证（`Authorization`、`x-api-key`），而设置页没有请求头的编辑入口，
 * 下发只会使凭证离开本进程。
 */
export type RedactedProvider = Omit<StoredProvider, 'apiKey' | 'headers'> & { hasApiKey: boolean }
export type RedactedConfig = Omit<QyConfig, 'providers'> & {
  providers: Record<string, RedactedProvider>
}

/**
 * 明文 key 不离开本进程。移除 `apiKey`（替换为表示是否已配置的布尔值）与 `headers`。
 */
export function redactConfig(cfg: QyConfig): RedactedConfig {
  const providers: Record<string, RedactedProvider> = {}
  for (const [name, p] of Object.entries(cfg.providers)) {
    const { apiKey, headers: _headers, ...rest } = p
    providers[name] = { ...rest, hasApiKey: Boolean(apiKey) }
  }
  const config = { ...cfg, providers }
  // 整份回传时不能让旧设备的权限阻止保存模型。读取不修改磁盘，写入仍须校验请求。
  if (!deviceFeatures(process.platform).fullAccess) {
    if (config.mode === 'full') config.mode = 'auto'
    if (config.additionalDirectories !== undefined) config.additionalDirectories = []
  }
  return config
}

/**
 * 将前端提交的脱敏配置合并回真实配置。
 *
 * 接口带 `hasApiKey: true` 但未带 `apiKey` 时，沿用已存储的值。
 * 否则「打开设置页，修改 baseUrl，保存」会把 key 清除为 undefined；保存时没有任何反馈，
 * 下一次调用模型时才失败，此时难以将失败与此前修改的 baseUrl 关联。
 *
 * 显式传入空串表示清除，与未携带区分：前者是用户意图，后者是脱敏的副作用。
 *
 * `apiKey` 必须从 `rest` 中解构出去。若留在 `rest` 中，末尾的
 * `...(apiKey ? { apiKey } : {})` 守卫永远不起作用：清除 key 时传入的空串
 * 仍会随 `rest` 写入 config.json。功能上没有错误（下游把空串视为未配置），
 * 但该守卫失效，而失效的守卫比没有守卫更容易造成误判。
 * `config.test.ts` 锁定该行为。
 */
export function mergeConfig(
  current: QyConfig,
  incoming: RedactedConfig,
  renameProvider?: { from: string; to: string },
): QyConfig {
  const providers: Record<string, StoredProvider> = {}
  for (const [name, p] of Object.entries(incoming.providers ?? {})) {
    const { hasApiKey, apiKey: explicit, ...rest } = p as RedactedProvider & { apiKey?: string }
    const source = renameProvider?.to === name ? renameProvider.from : name
    const prior = current.providers[source]?.apiKey
    const apiKey = explicit !== undefined ? explicit : hasApiKey ? prior : undefined
    // 请求头不下发，客户端提交的配置中没有它：按改名映射沿用已存储的值。
    const headers = current.providers[source]?.headers
    providers[name] = {
      ...(rest as StoredProvider),
      ...(apiKey ? { apiKey } : {}),
      ...(headers ? { headers } : {}),
    }
  }
  const merged: QyConfig = { ...current, ...incoming, providers }
  /*
   * active 与 mediaDefaults 不脱敏，以前端提交的值为准：未携带即表示没有默认模型（最后一个模型已删除）。
   * 不要用 `{ ...current, ...incoming }` 保留旧的默认值：删除全部模型后，保存会被 422 拒绝
   * （默认值指向已删除的接口或模型）。
   */
  if (incoming.active) merged.active = incoming.active
  else delete merged.active
  if (incoming.mediaDefaults) merged.mediaDefaults = incoming.mediaDefaults
  else delete merged.mediaDefaults
  return merged
}

/**
 * 将进程内的配置就地替换为 `next`。必须就地替换而不是替换引用：`d.config` 被 run、权限、模型解析各处按引用持有。
 *
 * 不要只用 `Object.assign`：它不删除 `next` 中没有的键。已删除的默认模型（`active`、`mediaDefaults`）会留在内存中，
 * 由下一次 GET 返回设置页、随下一次保存提交，被校验以「默认模型不在配置中」拒绝。
 */
function adoptConfig(target: QyConfig, next: QyConfig): void {
  for (const key of Object.keys(target)) {
    if (!(key in next)) Reflect.deleteProperty(target, key)
  }
  Object.assign(target, next)
}

/** 只比较模块开关，不将配置正文、接口名称或用户输入写入日志。 */
function switchChanges(current: QyConfig, next: Partial<QyConfig>): string {
  const changes: string[] = []
  for (const key of [
    'desktopEnabled',
    'desktopForeground',
    'browserEnabled',
    'officeEnabled',
    'mediaEnabled',
  ] as const) {
    const before = current[key] !== false
    const after = next[key] !== false
    if (before !== after) changes.push(`${key}:${before}->${after}`)
  }
  return changes.join(',')
}

async function refreshConfig(live: QyConfig): Promise<void> {
  try {
    const disk = await loadConfig()
    const changes = switchChanges(live, disk)
    adoptConfig(live, disk)
    if (changes) log.info('config', '从文件更新模块开关', { changes })
  } catch (err) {
    log.error('config', '读取配置失败')
    throw err
  }
}

/** 配置按整份提交。旧配置中没有修改的宿主选项不应阻止保存模型。 */
const HOST_FIELDS: Partial<Record<keyof QyConfig, keyof DeviceFeatures>> = {
  desktopEnabled: 'desktop',
  desktopForeground: 'desktop',
  browserEnabled: 'browser',
  officeEnabled: 'office',
  officePython: 'office',
  sandboxNetwork: 'shell',
  envAllowList: 'shell',
}

export const handleConfigApi: ApiHandler = async (url, req, d) => {
  const p = url.pathname

  if (p === '/api/config' && req.method === 'GET') {
    return withFileLocks([configPath()], async () => {
      /*
       * 每次都从磁盘读取，不返回进程启动时的配置。
       *
       * 保存流程是「读取完整配置 → 修改一项 → 整体写回」，此处返回的内容会被下一次 PUT
       * 写入文件。若返回启动时的配置，进程运行期间由其他来源写入文件的改动
       * （`qy probe` 写入的校准结果、手动编辑的 JSON、另一个 QyWork 实例）会在用户下一次
       * 修改任意设置项时被整体覆盖，且没有提示。
       *
       * 进程内不存在仅在内存中、磁盘上没有的配置状态：全仓只有 `writeConfig` 写入 `d.config`，
       * 它在写入前读取磁盘、写入后落盘，因此整体替换不会丢失字段。
       */
      await refreshConfig(d.config)
      return json({
        path: configPath(),
        config: redactConfig(d.config),
        // 客户端保存时回传该值，服务端据此检测读取与写入之间配置是否被其他位置修改（见 PUT）。
        version: configVersion(d.config),
        notices: configNotices(d.config),
        // 保存时拒绝结构不合法的配置（`diagnoseConfig`）；未配置 key 只显示、不阻止保存（`diagnoseRunnable`）。
        // 设置页将两者合并为一列显示；PUT 只依据前者返回 422，见下。
        problems: [...diagnoseConfig(d.config), ...diagnoseRunnable(d.config)],
        // `envAllowList` 留空时实际生效的名单。设置页将其作为占位符显示；
        // 不下发时界面只能显示「留空使用默认名单」，无法得知名单内容。
        defaultEnvAllowList: DEFAULT_ENV_ALLOW,
      })
    })
  }

  if (p === '/api/config' && req.method === 'PUT') {
    const deviceId = req.headers.get('x-qywork-device-id')
    if (deviceId !== null && d.remoteClient)
      return json({ error: 'forbidden', message: '请在本机操作' }, 403)
    const body = (await req.json().catch(() => null)) as {
      config?: RedactedConfig
      baseVersion?: string
      renameProvider?: { from: string; to: string }
    } | null
    if (!body?.config) {
      log.warn('config', '保存请求缺少配置', { status: 400 })
      return json({ error: 'bad request', message: '缺少 config' }, 400)
    }
    const incoming = body.config
    const features = deviceFeatures(process.platform)
    const result = await writeConfig(d.config, (current) => {
      // 账号同步必须在锁内刷新配置后核对设备，不能以版本冲突重试另一账号的修改。
      if (deviceId !== null && !d.cloud?.matchesDevice(deviceId))
        return json({ error: 'cloud', message: '账号或设备已变更' }, 401)
      /*
       * 乐观并发校验：多个客户端同时修改时，后发起的写入基于修改前的完整配置，整体回写
       * 会覆盖前一次已保存的字段（典型为 API Key）。基线版本不一致时拒绝，由客户端重新
       * 读取并重放本次修改。未携带 baseVersion 的旧客户端不受此校验限制。
       *
       * 比较基准是磁盘上的当前内容（`writeConfig` 先读取磁盘）。不要只与进程内的配置比较：它只在 GET 时刷新，
       * 两次请求之间其他进程（`qy probe`、另一个 QyWork 实例）写入文件的改动会被整体覆盖。
       */
      const reject = (status: number, reason: string) => {
        log.warn('config', '配置保存被拒绝', {
          status,
          reason,
          changes: switchChanges(current, { ...current, ...incoming }),
        })
      }
      if (typeof body.baseVersion === 'string' && body.baseVersion !== configVersion(current)) {
        reject(409, '版本冲突')
        return json({ error: 'conflict', message: '配置已在其他位置修改，已基于最新内容重试' }, 409)
      }
      // 接入开关只经配对接口变更，配置保存不得替代该操作。
      if (d.remoteClient && incoming.remote !== undefined && incoming.remote !== current.remote) {
        return json({ error: 'forbidden', message: '请在设备上修改远程访问开关' }, 403)
      }
      const rename = body.renameProvider
      if (
        rename !== undefined &&
        (!rename ||
          typeof rename.from !== 'string' ||
          typeof rename.to !== 'string' ||
          !rename.from.trim() ||
          !rename.to.trim() ||
          rename.from === rename.to ||
          !Object.hasOwn(current.providers, rename.from) ||
          Object.hasOwn(current.providers, rename.to) ||
          Object.hasOwn(incoming.providers ?? {}, rename.from) ||
          !Object.hasOwn(incoming.providers ?? {}, rename.to))
      ) {
        reject(422, '接口重命名无效')
        return json(
          { error: 'invalid', message: '接口重命名无效：原名称不存在或新名称已被使用' },
          422,
        )
      }
      // 新名称不能靠 hasApiKey 推断旧密钥来源；缺少改名关系时拒绝保存，避免静默丢失。
      if (
        Object.entries(incoming.providers ?? {}).some(
          ([name, provider]) =>
            provider.hasApiKey &&
            !('apiKey' in provider) &&
            !Object.hasOwn(current.providers, name) &&
            rename?.to !== name,
        )
      ) {
        reject(422, '无法保留接口密钥')
        return json({ error: 'invalid', message: '无法保留接口密钥，请重新加载设置后重试' }, 422)
      }
      const next = mergeConfig(current, incoming, rename)
      if (
        !features.fullAccess &&
        (next.mode === 'full' ||
          (next.additionalDirectories !== undefined &&
            (!Array.isArray(next.additionalDirectories) || next.additionalDirectories.length > 0)))
      ) {
        return json({ error: 'invalid_config', message: '仅可访问当前项目和已授权的文件' }, 422)
      }
      for (const key of Object.keys(HOST_FIELDS) as (keyof QyConfig)[]) {
        if (
          !features[HOST_FIELDS[key]!] &&
          !(key === 'officeEnabled' && features.mobileOffice) &&
          !(
            key === 'browserEnabled' &&
            d.mobileBrowser?.capability().connected &&
            !d.remoteClient
          ) &&
          JSON.stringify(current[key]) !== JSON.stringify(next[key])
        )
          return json({ error: 'invalid_config', message: '当前设备不支持此设置' }, 422)
      }
      return next
    })
    if (result instanceof Response) return result
    if ('problems' in result) return json({ error: 'invalid', problems: result.problems }, 422)
    // 接口改名后，记录旧名的会话改为新名并逐一广播：会话按记录的接口发送，不改时它们的下一轮按不存在的接口失败。
    // 角色与画布卡写在各工作区的文件中，不在此改写；它们在派发与生成时报告接口不存在。
    if (body.renameProvider) {
      const { from, to } = body.renameProvider
      for (const conv of renameConversationProvider(d.store, from, to)) {
        d.bus.publish(
          {
            type: 'conversation.updated',
            conversationId: conv.id,
            provider: conv.provider,
            model: conv.model,
            title: conv.title,
            mode: conv.mode,
            updatedAt: conv.updatedAt,
          },
          conv.id,
        )
      }
    }
    return json({ ok: true, config: redactConfig(d.config), notices: configNotices(d.config) })
  }

  return null
}

/**
 * 配置的唯一写入路径：按文件加锁 → 读取磁盘上的当前内容 → 由 `change` 生成新配置 → 校验 → 落盘 → 就地替换运行中的配置。
 * 设置页保存与云端登录、退出都经此写入；不要在其他位置调用 `saveConfig` 或修改运行中的配置对象。
 *
 * - 加锁使读取、比较与落盘不被另一次写入穿插；只原子替换文件不够，两次写入仍可能都读取到旧内容并同时通过校验。
 * - 只依据 `diagnoseConfig`（结构不合法）拒绝。不要加入 `diagnoseRunnable`：未配置 key 是配置中间态，
 *   拒绝会使「新增接口 → 新增模型 → 再填写 key」这一流程无法完成。结构不合法时不落盘：写入后 CLI 将无法启动。
 * - `change` 返回 Response 时不写入，原样返回该 Response（版本冲突等拒绝）。
 * - 落盘后调用 `watchConfig` 为该配置对象登记的回调；没有修改时不调用。
 */
export async function writeConfig(
  live: QyConfig,
  change: (current: QyConfig) => QyConfig | Response,
): Promise<{ config: QyConfig } | { problems: string[] } | Response> {
  return withFileLocks([configPath()], async () => {
    await refreshConfig(live)
    const next = change(live)
    if (next instanceof Response) return next
    // 返回原对象表示没有修改，不写入文件。
    if (next === live) return { config: live }
    const changes = switchChanges(live, next)
    const invalidFields = new Set<string>()
    const problems = diagnoseConfig(next, invalidFields)
    if (problems.length) {
      log.warn('config', '配置校验失败，未保存', {
        changes,
        invalidFields: [...invalidFields].join(','),
        count: problems.length,
      })
      return { problems }
    }
    try {
      await saveConfig(next)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      log.error('config', '写入配置文件失败', { changes, code: code ?? null })
      throw err
    }
    adoptConfig(live, next)
    if (changes) log.info('config', '模块开关已保存', { changes })
    watchers.get(live)?.()
    return { config: live }
  })
}

const watchers = new WeakMap<QyConfig, () => void>()

/**
 * 登记配置落盘后的回调，按运行中的配置对象登记，每个对象一个。
 * 回调在 `writeConfig` 内调用，因此全部写入方都会触发，调用方不需要各自通知。
 */
export function watchConfig(live: QyConfig, onWritten: () => void): void {
  watchers.set(live, onWritten)
}
