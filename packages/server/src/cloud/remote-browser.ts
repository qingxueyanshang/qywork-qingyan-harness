/** 远程浏览器按项目检查页签、HTML 预览和文件子资源。 */
import { fileURLToPath } from 'node:url'
import { type LocalFileCheck, resolveInWorkspace } from '@qywork/tools'
import { protectedRemoteFile } from '../api/remote-file.ts'
import type { BrowserBridge } from '../browser/bridge.ts'
import type { CdpClient } from '../browser/cdp.ts'
import { type BrowserPages, browserPages } from '../browser/remote/pages.ts'

export function remoteFileCheck(root: string): LocalFileCheck {
  return async (value) => {
    const url = URL.parse(value)
    if (!url || url.protocol !== 'file:' || url.host) return '本机文件地址无效'
    try {
      const path = await resolveInWorkspace(root, fileURLToPath(url), {
        literal: true,
        mustExist: true,
      })
      return (await protectedRemoteFile(path)) ? '文件不可远程访问' : null
    } catch {
      return '项目文件不可用'
    }
  }
}

export async function remoteBrowserUrl(root: string, value: string): Promise<boolean> {
  if (value === 'about:blank') return true
  const url = URL.parse(value)
  if (url?.protocol === 'file:') return (await remoteFileCheck(root)(value)) === null
  return url?.protocol === 'http:' || url?.protocol === 'https:'
}

export function remoteBrowserPages(
  bridge: BrowserBridge,
  workspace: string,
  root: string,
): BrowserPages {
  const pages = browserPages(bridge)
  function checkTab(id: string) {
    if (bridge.tab(id)?.workspaceId !== workspace) throw new Error('页面不属于当前项目')
  }
  async function checkUrl(url: string | undefined) {
    if (url !== undefined && !(await remoteBrowserUrl(root, url)))
      throw new Error('页面不可远程访问')
  }
  return {
    async create(id, url, hidden, conversation) {
      await checkUrl(url)
      return pages.create(id, url, hidden, conversation)
    },
    async navigate(id, action, url) {
      await checkUrl(url)
      checkTab(id)
      return pages.navigate(id, action, url)
    },
    async close(id) {
      checkTab(id)
      return pages.close(id)
    },
    async upload(id, name, body) {
      checkTab(id)
      return pages.upload(id, name, body)
    },
  }
}

interface Frame {
  frame: { url: string }
  resources?: { url: string; failed?: boolean }[]
  childFrames?: Frame[]
}

/** 在发送首帧之前核对已加载的资源，后续 file 请求由 CDP 逐一裁决。 */
export async function checkViewFiles(client: CdpClient, sessionId: string, check: LocalFileCheck) {
  await client.send('Fetch.enable', { patterns: [{ urlPattern: 'file://*' }] }, { sessionId })
  const { frameTree } = await client.send<{ frameTree: Frame }>(
    'Page.getResourceTree',
    {},
    { sessionId },
  )
  const frames = [frameTree]
  for (const node of frames) {
    frames.push(...(node.childFrames ?? []))
    for (const resource of [node.frame, ...(node.resources ?? [])]) {
      if ('failed' in resource && resource.failed) continue
      if (/^file:/i.test(resource.url) && (await check(resource.url)) !== null)
        throw new Error('页面包含不可访问的文件')
    }
  }
}
