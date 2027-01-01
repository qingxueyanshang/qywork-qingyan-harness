/** 离线渲染页只接收本机字体的排版表，画布按同一族名调用系统字体。 */
import { writeSfnt } from '../../../packages/ooxml/src/font/sfnt.ts'
import type { HostFamilies } from '../../../packages/ooxml/src/text/index.ts'

interface Face {
  bold: boolean
  italic: boolean
  tables: Record<string, string>
}

interface FontBridge {
  postMessage(body: { family?: string }): Promise<HostFamilies | Face[]>
}

function bridge(): FontBridge {
  return (globalThis as unknown as { webkit: { messageHandlers: { officeFonts: FontBridge } } })
    .webkit.messageHandlers.officeFonts
}

export async function hostFamilies(): Promise<HostFamilies> {
  return (await bridge().postMessage({})) as HostFamilies
}

export async function hostFont(family: string) {
  const faces = (await bridge().postMessage({ family })) as Face[]
  return faces.map(({ bold, italic, tables }) => {
    const parts = Object.entries(tables).map(([tag, data]) => ({
      tag,
      bytes: Uint8Array.from(atob(data), (c) => c.charCodeAt(0)),
    }))
    return { bold, italic, bytes: writeSfnt(0x00010000, parts) }
  })
}

/** 文稿自带的内嵌字体只在当前页面注册。 */
export async function register(
  family: string,
  bytes: Uint8Array<ArrayBuffer>,
  bold: boolean,
  italic: boolean,
) {
  const face = new FontFace(family, bytes, {
    weight: bold ? '700' : '400',
    style: italic ? 'italic' : 'normal',
  })
  if (!(await face.load().catch(() => null))) return false
  document.fonts.add(face)
  return true
}
