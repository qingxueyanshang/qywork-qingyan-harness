/** 桌面和安卓服务的浏览器文件裁决。页面工具及结果处理与本机脚本共用。 */
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ToolContext } from '@qywork/agent'
import type { LocalFileCheck } from './browser/port.ts'
import { createBrowserTools } from './browser/tools.ts'
import { ArgError } from './desktop/shared/args.ts'
import { fileInfo } from './files/scan.ts'
import { resolveInWorkspace, resolveWritablePath, rootsOf } from './paths.ts'
import { endsOnMessage } from './shell/detach.ts'

/**
 * 本地路径从第一个 `?` 起是查询串（其中从 `#` 起是片段），只有之前的部分参与路径裁决；
 * Windows 文件名不含 `?`。`?` 之前的 `#` 是文件名的一部分，不要按片段拆分：文件名含 `#`
 * 是常见写法。需要为不带查询串的本地路径添加片段时，使用 file URL。
 */
async function localUrl(value: string, ctx: ToolContext, parsed?: URL): Promise<string> {
  let candidate: string
  let suffix: { search: string; hash: string }
  if (parsed) {
    try {
      candidate = fileURLToPath(parsed)
    } catch {
      throw new ArgError(`本地文件地址无法解析：${value}`)
    }
    suffix = parsed
  } else {
    const cut = value.indexOf('?')
    candidate = cut < 0 ? value : value.slice(0, cut)
    suffix = new URL(cut < 0 ? '' : value.slice(cut), 'file:///')
  }
  const absolute = await resolveInWorkspace(rootsOf(ctx), candidate, {
    mustExist: true,
    literal: true,
  })
  if (!(await fileInfo(absolute)).isFile()) {
    throw new ArgError(`路径不是文件：${candidate}。请指定要预览的 HTML 或其他文件。`)
  }
  const url = pathToFileURL(absolute)
  url.search = suffix.search
  url.hash = suffix.hash
  return url.toString()
}

/** 页面经 file 协议读取本机文件时与文件工具使用同一读取范围。无法裁决的读取不放行。 */
function localFileCheck(ctx: ToolContext): LocalFileCheck {
  const roots = rootsOf(ctx)
  return async (url) => {
    try {
      await resolveInWorkspace(roots, fileURLToPath(url), { literal: true })
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }
}

export const {
  browserTabsTool,
  browserNavigateTool,
  browserObserveTool,
  browserActTool,
  browserWaitTool,
  browserUploadTool,
  browserDownloadTool,
  browserTools,
} = createBrowserTools(
  {
    localUrl,
    localFileCheck,
    async upload(ctx, value) {
      const path = await resolveInWorkspace(rootsOf(ctx), value, { mustExist: true })
      if (!(await fileInfo(path)).isFile()) throw new ArgError('只能上传普通文件')
      return path
    },
    download: (ctx, value) => resolveWritablePath(rootsOf(ctx), value),
    display: (_ctx, path) => path,
  },
  endsOnMessage,
)
