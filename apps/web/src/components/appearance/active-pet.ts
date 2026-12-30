/**
 * 桌面窗口使用本机帧地址，应用内宠物按设备选择缓存动画。
 */

import type { PetPack } from '@qywork/core'
import { type Accessor, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import { petFrameUrl, petMood, petPack } from '../../lib/store/index.ts'
import { DEFAULT_PET, defaultPetFrame } from './pet-default.ts'

const builtin = { pack: DEFAULT_PET, frameUrl: defaultPetFrame }

export function activePet(): { pack: PetPack; frameUrl: (name: string) => string } {
  const entry = petPack()
  return entry ? { pack: entry.pack, frameUrl: (name) => petFrameUrl(entry, name) } : builtin
}

/** 设备隧道不缓存响应。动画和角标共用当前宠物已加载的帧，卸载或切换宠物时释放。 */
export function appPetSource(perched: Accessor<boolean>) {
  const [source, setSource] = createSignal<ReturnType<typeof activePet> | null>(null)
  // 重连、库变更和选择回执都可能返回同一版本。只在更换版本时释放已显示的帧。
  const selection = createMemo(petPack, undefined, {
    equals: (a, b) => a === b || (!!a && !!b && a.id === b.id && a.updatedAt === b.updatedAt),
  })
  createEffect(() => {
    const entry = selection()
    setSource(entry === null ? builtin : null)
    if (!entry) return
    const pack = entry.pack
    const controller = new AbortController()
    const frames = new Map<string, Promise<string>>()
    const loaded = new Map<string, string>()
    onCleanup(() => {
      controller.abort()
      for (const url of loaded.values()) URL.revokeObjectURL(url)
    })
    const read = async (name: string) => {
      const res = await fetch(petFrameUrl(entry, name), { signal: controller.signal })
      if (!res.ok) throw new Error('无法读取宠物动画')
      const blob = await res.blob()
      controller.signal.throwIfAborted()
      const url = URL.createObjectURL(blob)
      loaded.set(name, url)
      return url
    }
    const frame = (name: string) => {
      const existing = frames.get(name)
      if (existing) return existing
      const pending = read(name).catch(() => {
        frames.delete(name)
        return ''
      })
      frames.set(name, pending)
      return pending
    }
    const rest = pack.states.perch
    const standing = createMemo(() => pack.states[petMood()])
    const animation = createMemo(() => (perched() && rest) || standing())
    const restFrames = new Set(rest?.frames)
    let upright = ''
    createEffect(() => {
      // 同版本重新确认时，只补取上次失败的帧。
      if (petPack()?.id !== entry.id) return
      const pose = animation()
      const names = [...new Set(pose.frames)]
      let current = true
      onCleanup(() => {
        current = false
      })
      // 拖动时只用同一姿态的帧补缺，不能将趴姿带到输入框外。
      const show = (first: string) => {
        if (!current) return
        if (pose !== rest) upright = first
        setSource({
          pack,
          frameUrl: (name) =>
            loaded.get(name) ?? (restFrames.has(name) ? (pose === rest ? first : '') : upright),
        })
      }
      // 两种姿态各优先取一帧，另一种姿态的其余帧等实际切换时再取。
      if (names[0]) void frame(names[0])
      const other = (pose === rest ? standing() : rest)?.frames[0]
      if (other) void frame(other)
      let first = ''
      const urls = names.map(async (name) => {
        const url = await frame(name)
        if (url && !first) {
          first = url
          show(first)
        }
      })
      void Promise.all(urls).then(() => {
        if (first && names.length > 1) show(first)
      })
    })
  })
  return source
}
