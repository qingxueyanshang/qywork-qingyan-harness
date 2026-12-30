/**
 * 另一台设备上的媒体在令牌更换之后继续可用。
 *
 * 图片、视频与音频的地址自带令牌，令牌到期后再加载（延迟加载的图片、稍后播放或拖动进度的视频）会失败。
 * 失败时换为当前令牌重试一次。不要改为续期时更新全部地址：每个文件都会经隧道重新下载，正在播放的媒体回到开头。
 */

import { client } from '../store/client.ts'

type MediaElement = HTMLImageElement | HTMLMediaElement

/** 地址中的令牌已更换时重新加载并返回真，视频与音频保留播放位置。其他原因的失败返回假。 */
export function reloadMedia(el: MediaElement): boolean {
  const url = client.renewedUrl(el.src)
  if (!url) return false
  if (!(el instanceof HTMLMediaElement)) {
    el.src = url
    return true
  }
  const { currentTime, paused } = el
  el.src = url
  el.currentTime = currentTime
  if (!paused) void el.play().catch(() => {})
  return true
}

/** 处理页面上全部媒体的加载失败。在捕获阶段处理：重试成功之前，组件不显示加载失败。 */
export function watchMedia(): () => void {
  const onError = (e: Event) => {
    const el = e.target
    if (!(el instanceof HTMLImageElement || el instanceof HTMLMediaElement)) return
    if (reloadMedia(el)) e.stopImmediatePropagation()
  }
  document.addEventListener('error', onError, true)
  return () => document.removeEventListener('error', onError, true)
}
