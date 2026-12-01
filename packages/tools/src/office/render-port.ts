import { definePort } from '@qywork/agent'

/** 渲染器能处理的格式。PDF 原件由 worker 直接栅格化，不经过渲染器。 */
export type RenderFormat = 'docx' | 'xlsx' | 'pptx'

/** 渲染出的一页。`key` 为页码（xlsx 为「工作表名:页码」），`range` 只有 xlsx 的页有。 */
export interface RenderedPage {
  readonly key: string
  readonly label: string
  readonly width: number
  readonly height: number
  readonly range: string | null
  readonly png: Uint8Array
}

/** xlsx 的工作表：可见工作表的页数与各页区域；隐藏的工作表不渲染。 */
export interface RenderedSheet {
  readonly name: string
  readonly pages: number
  readonly ranges: readonly string[] | null
  readonly hidden?: true
}

export type RenderResult =
  | {
      readonly ok: true
      readonly pages: readonly RenderedPage[]
      readonly sheets: readonly RenderedSheet[] | null
      /** 引擎未显示的内容（「未显示：图表 2、SmartArt 1」）；全部显示时为 null。 */
      readonly unsupported: string | null
      /** 文件本身使用而主机没有、文件也未嵌入的字体名；页面中这些文字以其他字体绘制。 */
      readonly missingFonts: readonly string[]
    }
  | { readonly ok: false; readonly message: string }

/**
 * 页面渲染：桌面端的后台渲染窗口以自研引擎（`@qywork/ooxml`）绘制 docx、xlsx、pptx 的每一页，与界面预览为同一引擎。
 * 由服务端注入；未注入（命令行运行）时无法查看页面。
 */
export interface RenderPort {
  render(path: string, format: RenderFormat, signal: AbortSignal): Promise<RenderResult>
}

export const RenderPort = definePort<RenderPort>('render')

/** 没有渲染窗口时的答复：命令行运行，或服务不是由桌面端启动。 */
export const NO_RENDERER =
  '页面渲染需要 QyWork 桌面端提供的渲染窗口。当前以命令行方式运行，无法渲染页面；文件的读取、制作与结构检查不受影响。'
