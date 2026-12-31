/** 同步账号选中的宠物。传输独立于偏好请求，不占用字号和其他设置的提交队列。 */
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DOWNLOAD_IDLE_MS, UPLOAD_IDLE_MS } from '@qywork/ai'
import {
  deviceFeatures,
  encodePetBundle,
  log,
  PET_BUNDLE_MAX_BYTES,
  PET_IMAGE_MAX_BYTES,
  type PetEntry,
  parsePetBundle,
  petFrameFiles,
  type UiPreferencesEntry,
} from '@qywork/core'
import { petsDir, selectedPet } from '@qywork/runtime'
import type { CloudAccount } from '../account.ts'
import { MobilePets } from './library.ts'

const path = '/api/me/ui-preferences/pet'

/** 只发送本机当前选择引用的普通文件，不跟随目录、清单或图片链接。 */
async function bundle(entry: PetEntry, signal: AbortSignal) {
  const dir = join(petsDir(), entry.id)
  if (!(await lstat(dir)).isDirectory() || !(await lstat(join(dir, 'pet.json'))).isFile())
    throw new Error('宠物目录无效')
  const frames = []
  let total = 0
  for (const name of petFrameFiles(entry.pack)) {
    signal.throwIfAborted()
    const file = join(dir, name)
    const info = await lstat(file)
    total += info.size
    if (!info.isFile() || info.size > PET_IMAGE_MAX_BYTES || total > PET_BUNDLE_MAX_BYTES)
      throw new Error('宠物图片不符合传输要求')
    frames.push(await readFile(file))
  }
  const current = await selectedPet()
  if (current?.id !== entry.id || current.updatedAt !== entry.updatedAt) return null
  return encodePetBundle(entry, frames)
}

async function download(res: Response) {
  const reader = res.body?.getReader()
  if (!reader) throw new Error('宠物包为空')
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return Buffer.concat(chunks, length)
    length += value.byteLength
    if (length > PET_BUNDLE_MAX_BYTES) {
      await reader.cancel()
      throw new Error('宠物同步包超过大小限制')
    }
    chunks.push(value)
  }
}

export class AccountPets {
  private job?: { name: string; abort: AbortController } | undefined
  private latest = -1
  private device = ''
  private cache: { key: string; library: MobilePets } | undefined

  constructor(
    private readonly account: CloudAccount,
    private readonly origin: string,
    private readonly key: () => string | undefined,
    private readonly changed: (id: string) => void,
  ) {}

  /** 冷启动时由本机已有的登记确定目录，不依赖在线请求或远程控制会话。 */
  mobile() {
    if (deviceFeatures(process.platform).desktop) return null
    const key = this.key()
    if (!key) return null
    if (this.cache?.key !== key) this.cache = { key, library: new MobilePets(this.origin, key) }
    return this.cache.library
  }

  cancel() {
    this.job?.abort.abort()
    this.job = undefined
  }

  sync(device: string, entry: UiPreferencesEntry) {
    if (this.device === device && entry.updatedAt < this.latest) return
    this.device = device
    this.latest = entry.updatedAt
    const id = entry.settings?.petId
    const version = entry.petVersion
    const name = JSON.stringify([device, id, version])
    if (this.job?.name === name) return
    this.cancel()
    if (id === undefined || (id !== null && version === undefined)) return
    const mobile = this.mobile()
    if (!mobile && !id) return
    const abort = new AbortController()
    this.job = { name, abort }
    void this.transfer(device, mobile, id, version, abort.signal)
      .catch((error) => {
        if (!abort.signal.aborted) log.warn('cloud', '同步宠物文件失败', { error: String(error) })
      })
      .finally(() => {
        if (this.job?.abort === abort) this.job = undefined
      })
  }

  private async transfer(
    device: string,
    mobile: MobilePets | null,
    id: string | null,
    version: number | null | undefined,
    signal: AbortSignal,
  ) {
    const headers = { 'X-QyWork-Device-Id': device, 'X-QyWork-Pet-Id': id ?? '' }
    const current = () => !signal.aborted && this.account.matchesDevice(device)
    if (!mobile) {
      const choice = await selectedPet()
      if (!choice || choice.id !== id || choice.updatedAt <= (version ?? 0) || !current()) return
      const bytes = await bundle(choice, signal)
      if (!bytes || !current()) return
      await this.account.request(
        path,
        {
          method: 'PUT',
          signal,
          redirect: 'error',
          headers: {
            ...headers,
            'content-type': 'application/octet-stream',
            'content-length': String(bytes.length),
          },
          body: new Blob([bytes]).stream(),
        },
        UPLOAD_IDLE_MS,
      )
      return
    }
    const previous = await mobile.selected()
    if (!current()) return
    if (!id) {
      if (!previous) return
      await mobile.select(null)
      if (current()) this.changed(previous.id)
      return
    }
    const local = previous?.id === id ? previous : await mobile.read(id)
    if (!current()) return
    if (version && local?.updatedAt !== version) {
      const res = await this.account.request(
        path,
        { headers, signal, redirect: 'error' },
        DOWNLOAD_IDLE_MS,
      )
      const bytes = await download(res)
      const parsed = parsePetBundle(bytes)
      if (!parsed || parsed.entry.id !== id || parsed.entry.updatedAt !== version)
        throw new Error('宠物包与账号版本不一致')
      if (!current()) return
      await mobile.install(id, bytes, signal)
    } else if (!local || previous?.id === id) return
    if (!current()) return
    if (previous?.id !== id) await mobile.select(id)
    if (current()) this.changed(id)
  }
}
