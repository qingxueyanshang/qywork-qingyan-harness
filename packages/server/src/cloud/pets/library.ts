/** 手机按本次设备登记隔离宠物。完整包经校验后原子替换，播放时只读取所需帧。 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isPetId, PET_BUNDLE_MAX_BYTES, petBundleIndex, petFrameFiles } from '@qywork/core'
import { configDir, selectedPetId, selectPet } from '@qywork/runtime'

export class MobilePets {
  private readonly dir: string

  constructor(origin: string, key: string) {
    const scope = createHash('sha256').update(`${origin}\n${key}`).digest('hex')
    this.dir = join(configDir(), 'account-pets', scope)
  }

  private async open(id: string) {
    if (!isPetId(id)) return null
    const file = Bun.file(join(this.dir, `${id}.pet`))
    if (!(await file.exists()) || file.size < 4 || file.size > PET_BUNDLE_MAX_BYTES) return null
    const length = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0)
    if (length > 256 * 1024) return null
    const meta = petBundleIndex(await file.slice(0, length + 4).bytes(), file.size)
    return meta?.entry.id === id ? { ...meta, file } : null
  }

  async read(id: string) {
    return (await this.open(id))?.entry ?? null
  }

  async selected() {
    const id = await selectedPetId(this.dir)
    return typeof id === 'string' ? this.read(id) : id
  }

  async options() {
    const files = await readdir(this.dir).catch(() => [] as string[])
    const pets = []
    for (const file of files.sort()) {
      if (!file.endsWith('.pet')) continue
      const entry = await this.read(file.slice(0, -4))
      if (entry) pets.push({ id: entry.id, name: entry.pack.name })
    }
    return pets
  }

  async frame(id: string, name: string) {
    if ((await selectedPetId(this.dir)) !== id) return null
    const meta = await this.open(id)
    if (!meta) return null
    const range = meta.ranges[petFrameFiles(meta.entry.pack).indexOf(name)]
    if (!range) return null
    return meta.file.slice(range.start, range.end, Bun.file(name).type)
  }

  select(id: string | null) {
    return selectPet(id, this.dir)
  }

  async install(id: string, data: Uint8Array, signal: AbortSignal) {
    if (!isPetId(id)) throw new Error('宠物编号无效')
    await mkdir(this.dir, { recursive: true })
    const temp = join(this.dir, `${crypto.randomUUID()}.tmp`)
    try {
      await writeFile(temp, data)
      signal.throwIfAborted()
      await rename(temp, join(this.dir, `${id}.pet`))
    } finally {
      await unlink(temp).catch(() => undefined)
    }
  }
}
