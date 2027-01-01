/**
 * 外观：个性化、界面偏好与宠物库的读写与图片。
 *
 * 三者都是本机级数据（`<configDir>/personalization/`、`<configDir>/preferences.json`、`<configDir>/pets/`），
 * 与项目无关，接口忽略 `?ws=`。本人远程选择宠物只需选项的编号和名称，只有当前宠物可读取包和引用帧。
 *
 * 每次保存与恢复默认都经 `announcePersonalization` 广播 `personalization.changed`：设置页与
 * `personalize` 工具修改同一份个性化，其他屏幕据此重新读取。界面偏好保存后经 `announcePreferences`
 * 广播 `preferences.changed`，携带保存后的内容。
 */

import { isPersonalImageName, petFrameFiles, revealBackdrop } from '@qywork/core'
import {
  deletePet,
  listPets,
  PERSONAL_IMAGE_MAX_BYTES,
  type PersonalizationSaveResult,
  personalImagePath,
  petImagePath,
  readPersonalization,
  readPet,
  readUiPreferences,
  resetPersonalization,
  savePersonalization,
  saveUiPreferences,
  selectedPet,
  selectPet,
} from '@qywork/runtime'
import { announcePersonalization, announcePet, announcePreferences } from '../appearance.ts'
import type { EventBus } from '../bus.ts'
import { type ApiHandler, json } from './types.ts'

function saved(bus: EventBus, r: PersonalizationSaveResult): Response {
  if (!r.ok) return json({ error: r.error }, 422)
  announcePersonalization(bus)
  return json(r.entry)
}

export const handleAppearanceApi: ApiHandler = async (url, req, d) => {
  const p = url.pathname

  if (p === '/api/personalization') {
    if (req.method === 'PUT') {
      const body = await req.json().catch(() => undefined)
      return saved(d.bus, await savePersonalization(body))
    }
    if (req.method === 'DELETE') {
      const entry = await resetPersonalization()
      announcePersonalization(d.bus)
      return json(entry)
    }
    const r = await readPersonalization()
    return r.ok ? json(r.entry) : json({ error: r.error }, 422)
  }

  // 界面偏好：PUT 的请求体只含修改的字段，按字段合并后整体校验。
  if (p === '/api/preferences') {
    if (req.method === 'PUT') {
      const r = await saveUiPreferences(await req.json().catch(() => undefined))
      if (!r.ok) return json({ error: r.error }, 422)
      announcePreferences(d.bus, r.entry.preferences)
      return json(r.entry)
    }
    const r = await readUiPreferences()
    return r.ok ? json(r.entry) : json({ error: r.error }, 422)
  }

  /*
   * 设置背景图片：写入图片并把背景改为该图片，一次完成。
   *
   * 不拆为「上传图片」与「修改背景」两个请求：目录中只保留当前引用的图片（见 `savePersonalization`），
   * 单独上传的图片在下一次保存时即被删除。填充方式、遮罩与模糊沿用原图片背景的值，原背景不是图片时取默认值。
   * 背景不可见时，不透明度在同一次保存中按 `revealBackdrop` 调整。
   */
  if (p === '/api/personalization/image' && req.method === 'PUT') {
    const name = url.searchParams.get('name') ?? ''
    if (!isPersonalImageName(name)) return json({ error: `图片文件名不合法：${name}` }, 422)
    const current = await readPersonalization()
    if (!current.ok) return json({ error: current.error }, 422)
    const bytes = new Uint8Array(await req.arrayBuffer())
    if (bytes.byteLength > PERSONAL_IMAGE_MAX_BYTES) {
      return json({ error: `图片超过 ${PERSONAL_IMAGE_MAX_BYTES / 1024 / 1024} MB` }, 422)
    }
    const value = current.entry.personalization
    const bg = value.background
    const rest =
      bg.kind === 'image'
        ? { fit: bg.fit, dim: bg.dim, blur: bg.blur }
        : { fit: 'cover' as const, dim: 0.2, blur: 0 }
    const next = revealBackdrop(value, {
      ...value,
      background: { kind: 'image', file: name, ...rest },
    })
    return saved(d.bus, await savePersonalization(next, [{ name, bytes }]))
  }

  // 图片直链：`<img>` 与 CSS 背景无法携带 Authorization 头，令牌经查询串传入（`/api/` 统一校验）。
  const file = /^\/api\/personalization\/files\/([^/]+)$/.exec(p)
  if (file) {
    const path = await personalImagePath(decodeURIComponent(file[1] as string))
    if (!path) return json({ error: '图片不存在' }, 404)
    return new Response(Bun.file(path), { headers: { 'cache-control': 'no-cache' } })
  }

  const mobile = p.startsWith('/api/personalization/pet') ? d.cloud?.pets.mobile() : null
  const sameLibrary = () => mobile === d.cloud?.pets.mobile()
  const changedLibrary = () => json({ error: '账号已变更' }, 401)
  const petReply = (value: unknown) => (sameLibrary() ? json(value) : changedLibrary())
  if (p === '/api/personalization/pet/options') {
    if (req.method !== 'GET') return json({ error: '只允许读取宠物选项' }, 405)
    if (mobile) return petReply({ pets: await mobile.options() })
    const { pets } = await listPets()
    return petReply({ pets: pets.map(({ id, pack }) => ({ id, name: pack.name })) })
  }
  if (p === '/api/personalization/pet') {
    const selected = () => (mobile ? mobile.selected() : selectedPet())
    if (req.method === 'GET') return petReply((await selected()) ?? null)
    if (req.method !== 'PUT') return json({ error: '只允许读取或选择宠物' }, 405)
    const body = (await req.json().catch(() => null)) as {
      id?: unknown
      initialize?: boolean
    } | null
    if (d.remoteClient && body?.initialize) return json({ error: '只能在本机迁入宠物选择' }, 403)
    const id = body?.id
    if (id !== null && typeof id !== 'string') return json({ error: '请选择宠物' }, 422)
    const current = await selected()
    if (body?.initialize && current !== undefined) return petReply(current)
    const entry = id === null ? null : mobile ? await mobile.read(id) : await readPet(id)
    if (id !== null && !entry && !body?.initialize) return json({ error: '宠物不存在' }, 404)
    if (!sameLibrary()) return changedLibrary()
    if (mobile) {
      d.cloud?.pets.cancel()
      await mobile.select(entry?.id ?? null)
    } else await selectPet(entry?.id ?? null)
    if (!sameLibrary()) return changedLibrary()
    const changed = entry ?? current
    if (changed) announcePet(d.bus, changed.id, false)
    return json(entry)
  }

  /*
   * 宠物库。帧图片随宠物包一起由 `pet` 工具写入；界面只读取、选用与删除，
   * 设置页不提供逐帧编辑，因此没有写接口。
   */
  if (p === '/api/pets') return json(await listPets())
  const pet = /^\/api\/pets\/([^/]+)$/.exec(p)
  if (pet) {
    const id = decodeURIComponent(pet[1] as string)
    if (req.method === 'DELETE') {
      if (!(await deletePet(id))) return json({ error: `宠物不存在：${id}` }, 404)
      announcePet(d.bus, id, true)
      return json({ ok: true })
    }
    const entry = await readPet(id)
    return entry ? json(entry) : json({ error: `宠物不存在：${id}` }, 404)
  }
  const petFile = /^\/api\/(pets|personalization\/pet)\/([^/]+)\/files\/([^/]+)$/.exec(p)
  if (petFile && req.method === 'GET') {
    const id = decodeURIComponent(petFile[2] as string)
    const name = decodeURIComponent(petFile[3] as string)
    if (petFile[1] === 'personalization/pet') {
      if (mobile) {
        const frame = await mobile.frame(id, name)
        if (!frame || !sameLibrary()) return json({ error: '图片不存在' }, 404)
        return new Response(frame, {
          headers: {
            'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; sandbox",
            'x-content-type-options': 'nosniff',
          },
        })
      }
      const selected = await selectedPet()
      if (!selected || selected.id !== id || !petFrameFiles(selected.pack).includes(name))
        return json({ error: '图片不存在' }, 404)
    }
    const path = await petImagePath(id, name)
    if (!path) return json({ error: '图片不存在' }, 404)
    return new Response(Bun.file(path), { headers: { 'cache-control': 'no-cache' } })
  }

  return null
}
