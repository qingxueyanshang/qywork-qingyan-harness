/**
 * 个性化在界面一侧的读写：读取服务端的一套个性化交给外观权威（`../theme.ts`）应用，编辑时立即预览、
 * 停顿后保存，并在个性化变更时重新读取。
 */

import {
  type AccountSettings,
  DEFAULT_PERSONALIZATION,
  type Personalization,
  type PersonalizationEntry,
} from '@qywork/core'
import { createEffect, createRoot, createSignal, on } from 'solid-js'
import { awaitingDevice, interfaceClient as client } from '../devices.ts'
import { explainApiError } from '../settings.ts'
import { state } from '../state.ts'
import { paintedPersonalization, paintPersonalization } from '../theme.ts'
import { saveAccountSettings } from './preferences/changes.ts'

/** 最近一次保存或读取失败的说明（`explainApiError`）。成功后清空。 */
export const [personalizationError, setPersonalizationError] = createSignal<string | null>(null)

/**
 * 最近一次个性化变更（`personalization.changed`）的帧序号，`observePersonalization` 监听它重新读取。
 * 取帧序号，使连续两次变更都触发监听。
 */
export const [personalizationChange, setPersonalizationChange] = createSignal<number | null>(null)

/** 编辑停顿达到该时长后保存。拖动滑块时每一帧都预览，只在停顿后写入一次。 */
const DRAFT_SAVE_MS = 250

let draftTimer: ReturnType<typeof setTimeout> | undefined
let draftsInFlight = 0

/**
 * 有尚未写入或正在写入的编辑。
 *
 * 期间不按 `personalization.changed` 重新读取：先到达的是较早一次保存的结果，
 * 重新读取会使正在拖动的滑块回到旧值，再随下一次保存恢复。
 */
function drafting(): boolean {
  return draftTimer !== undefined || draftsInFlight > 0
}

/** 图片背景的直链。`v` 取修改时间：同名图片被替换后地址随之变化，浏览器不沿用缓存。 */
function imageUrlOf(entry: PersonalizationEntry): string | null {
  const bg = entry.personalization.background
  if (bg.kind !== 'image') return null
  const path = `/api/personalization/files/${encodeURIComponent(bg.file)}`
  return client.assetUrl(`${path}?v=${Math.round(entry.updatedAt)}`)
}

let deviceAppearance: PersonalizationEntry | undefined
let accountAppearance: Partial<Personalization> | undefined

function paint(entry: PersonalizationEntry): void {
  deviceAppearance = entry
  const personalization = { ...entry.personalization, ...accountAppearance }
  const bg = personalization.background
  const local = entry.personalization.background
  if (bg.kind === 'image' && (local.kind !== 'image' || bg.file !== local.file)) {
    personalization.background = local
  }
  paintPersonalization({ personalization, imageUrl: imageUrlOf({ ...entry, personalization }) })
}

const appearanceKeys = Object.keys(DEFAULT_PERSONALIZATION) as (keyof Personalization)[]

export function applyAccountAppearance(settings?: AccountSettings) {
  if (!settings) {
    clearTimeout(draftTimer)
    draftTimer = undefined
  }
  accountAppearance =
    settings &&
    Object.fromEntries(
      appearanceKeys.filter((k) => Object.hasOwn(settings, k)).map((k) => [k, settings[k]]),
    )
  if (deviceAppearance) paint(deviceAppearance)
  else
    paintPersonalization({
      personalization: { ...DEFAULT_PERSONALIZATION, ...accountAppearance },
      imageUrl: null,
    })
}

function publish(before: Personalization, next: Personalization, save: typeof saveAccountSettings) {
  if (!save || save !== saveAccountSettings) return
  const patch = Object.fromEntries(
    appearanceKeys
      .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(next[key]))
      .map((key) => [key, next[key]]),
  )
  accountAppearance = { ...accountAppearance, ...patch }
  save(patch)
}

/** 当前生效的个性化。尚未读取时为默认值。 */
export function currentPersonalization(): Personalization {
  return paintedPersonalization()?.personalization ?? DEFAULT_PERSONALIZATION
}

async function reload(): Promise<void> {
  try {
    paint(await client.api<PersonalizationEntry>('/api/personalization'))
    setPersonalizationError(null)
  } catch (e) {
    setPersonalizationError(explainApiError(e, '读取失败'))
  }
}

/**
 * 编辑个性化：立即预览，停顿后保存。
 *
 * 图片背景沿用正在显示的直链：编辑控件不更换图片文件，更换经 `setPersonalImage` 由服务端完成。
 */
export function editPersonalization(next: Personalization): void {
  const save = saveAccountSettings
  const before = currentPersonalization()
  const imageUrl =
    next.background.kind === 'image' ? (paintedPersonalization()?.imageUrl ?? null) : null
  paintPersonalization({ personalization: next, imageUrl })
  publish(before, next, save)
  clearTimeout(draftTimer)
  draftTimer = setTimeout(() => {
    draftTimer = undefined
    if (save !== saveAccountSettings) return
    draftsInFlight++
    client
      .api<PersonalizationEntry>('/api/personalization', {
        method: 'PUT',
        body: JSON.stringify(next),
      })
      .then((entry) => {
        if (save !== saveAccountSettings) return
        deviceAppearance = entry
        setPersonalizationError(null)
      })
      .catch((e: unknown) => setPersonalizationError(explainApiError(e, '保存失败')))
      .finally(() => {
        draftsInFlight--
      })
  }, DRAFT_SAVE_MS)
}

/** 恢复默认。未写入的编辑一并丢弃。 */
export async function resetPersonalization(): Promise<void> {
  clearTimeout(draftTimer)
  draftTimer = undefined
  const save = saveAccountSettings
  const entry = await client.api<PersonalizationEntry>('/api/personalization', { method: 'DELETE' })
  if (save !== saveAccountSettings) return
  accountAppearance = save && DEFAULT_PERSONALIZATION
  save?.(DEFAULT_PERSONALIZATION)
  paint(entry)
}

/** 把一张图片设为背景。文件名取原文件名，服务端校验扩展名。 */
export async function setPersonalImage(name: string, bytes: Blob): Promise<void> {
  const save = saveAccountSettings
  const before = currentPersonalization()
  const entry = await client.api<PersonalizationEntry>(
    `/api/personalization/image?name=${encodeURIComponent(name)}`,
    { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' } },
  )
  if (save !== saveAccountSettings) return
  publish(before, entry.personalization, save)
  paint(entry)
}

/**
 * 连接就绪时读取；个性化变更时重新读取（有未写入的编辑时不读取）。
 *
 * 由入口在挂载后调用，不在模块顶层执行：顶层的 effect 会随 import 在单测中运行并发起请求。
 * 每次重新连接都重新读取：断线期间个性化可能已在别处修改，期间的 `personalization.changed` 已丢失。
 */
export function observePersonalization(): () => void {
  return createRoot((dispose) => {
    createEffect(
      on(
        () => state.connection === 'ready',
        (ready) => {
          if (ready && !awaitingDevice()) void reload()
        },
      ),
    )
    createEffect(
      on(
        personalizationChange,
        (seq) => {
          if (seq !== null && !drafting()) void reload()
        },
        { defer: true },
      ),
    )
    return dispose
  })
}
