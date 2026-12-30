/**
 * 当前显示的宠物：选用的宠物包已读取时取它，否则取内置宠物。窗口内与桌面宠物共用。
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
  const [source, setSource] = createSignal<ReturnType<typeof activePet>>(builtin)
  createEffect(() => {
    const entry = petPack()
    setSource(builtin)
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
    const animation = createMemo(() => (perched() && pack.states.perch) || pack.states[petMood()])
    createEffect(() => {
      const names = [...new Set(animation().frames)]
      let current = true
      onCleanup(() => {
        current = false
      })
      const show = (first: string) => {
        if (current) setSource({ pack, frameUrl: (name) => loaded.get(name) ?? first })
      }
      const urls = names.map((name) => {
        const pending =
          frames.get(name) ??
          read(name).catch(() => {
            frames.delete(name)
            return ''
          })
        frames.set(name, pending)
        return pending
      })
      // 首帧可用即可显示，其余帧未到达时保持该姿态。
      void urls[0]?.then((url) => {
        if (url) show(url)
      })
      void Promise.all(urls).then((all) => {
        const first = all.find(Boolean)
        if (first) show(first)
        else if (current) setSource(builtin)
      })
    })
  })
  return source
}
