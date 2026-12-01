/**
 * 后台渲染窗口的字体：经 `/api/fonts` 取得主机上的完整字体文件，以文件中的字体名注册为 `FontFace`。
 *
 * 不按文档裁剪（预览的做法）：渲染的文件可以在工作区之外，裁剪接口只接受工作区中的文档；
 * 完整字体在本页面的生命周期内按字体名缓存，同一字体不重复下载；主机上没有的字体名不缓存。页面空闲后重新加载以释放字体（`main.ts`）。
 * 排版度量与绘制来自同一份字节：调用方从 `bytes` 读取度量，绘制按字体名引用已注册的 `FontFace`。
 */

import type { HostFamilies } from '@qywork/ooxml/text'
import { call, json } from './api.ts'

export interface HostFont {
  readonly bold: boolean
  readonly italic: boolean
  readonly bytes: Uint8Array<ArrayBuffer>
}

interface FaceInfo {
  readonly id: string
  readonly bold: boolean
  readonly italic: boolean
}

const families = new Map<string, Promise<readonly HostFont[]>>()

/** 主机上名为 `name` 的各字体；主机上没有时为空数组。 */
export function hostFont(name: string): Promise<readonly HostFont[]> {
  let pending = families.get(name)
  if (!pending) {
    pending = (async () => {
      const found = await json<{ faces: FaceInfo[] }>(`/api/fonts?name=${encodeURIComponent(name)}`)
      const out: HostFont[] = []
      for (const info of found?.faces ?? []) {
        const url = `/api/fonts/file?name=${encodeURIComponent(name)}&id=${encodeURIComponent(info.id)}`
        const res = await call(url)
        if (!res.ok) throw new Error(`${url} 请求失败（${res.status}）`)
        const bytes = new Uint8Array(await res.arrayBuffer())
        await register(name, bytes, info.bold, info.italic)
        out.push({ bold: info.bold, italic: info.italic, bytes })
      }
      return out
    })()
    families.set(name, pending)
    // 主机上没有的字体不缓存：用户或模型安装该字体后，下一次渲染即取得。
    pending.then(
      (out) => {
        if (out.length === 0) families.delete(name)
      },
      () => families.delete(name),
    )
  }
  return pending
}

/** 主机字体的族名，供排版对主机没有的字体名做前缀匹配。 */
export async function hostFamilies(): Promise<HostFamilies> {
  const got = await json<HostFamilies>('/api/fonts/families')
  if (!got) throw new Error('无法读取主机字体清单')
  return got
}

/** 以 `family` 注册字体字节；浏览器拒绝该字体时返回 false。 */
export async function register(
  family: string,
  bytes: Uint8Array<ArrayBuffer>,
  bold: boolean,
  italic: boolean,
): Promise<boolean> {
  const face = new FontFace(family, bytes, {
    weight: bold ? '700' : '400',
    style: italic ? 'italic' : 'normal',
  })
  if ((await face.load().catch(() => null)) === null) return false
  document.fonts.add(face)
  return true
}
