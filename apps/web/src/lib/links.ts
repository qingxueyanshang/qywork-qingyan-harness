/** 把 Markdown 中的本地 HTML 链接解析到所属工作区，不以应用页面的 HTTP 地址作为基准。 */
export function localHtmlUrl(href: string, workspaceRoot: string): string | null {
  const value = href.trim()
  if (!value || /\p{Cc}/u.test(value)) return null
  const windowsPath = /^[a-z]:[/\\]/i.test(value) || value.startsWith('\\\\')
  if (!windowsPath && /^[^/?#\\]*:/.test(value) && !/^file:/i.test(value)) return null
  // //host/path 是网络链接；UNC 文件路径使用反斜杠或显式 file URL。
  if (value.startsWith('//')) return null
  try {
    const url = windowsPath
      ? fileUrl(value)
      : new URL(value.replaceAll('\\', '/'), fileUrl(`${workspaceRoot.replace(/[/\\]+$/, '')}/`))
    return url.protocol === 'file:' && /\.html?$/i.test(url.pathname) ? url.href : null
  } catch {
    return null
  }
}

/**
 * Markdown 中指向本机文件的地址：相对路径、Windows 或 POSIX 绝对路径。去除查询与锚点并解码后以正斜杠形式返回；
 * 支持 file URL；网址、其他协议、`//` 开头的网络地址与页内锚点返回 null。
 */
export function localPath(href: string): string | null {
  const value = href.trim()
  if (!value || value.startsWith('#') || value.startsWith('//') || /\p{Cc}/u.test(value))
    return null
  try {
    let path: string
    if (/^file:/i.test(value)) {
      const url = new URL(value)
      path = decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, '')
      if (url.hostname) path = `//${url.hostname}${path}`
    } else {
      if (!/^[a-z]:[/\\]/i.test(value) && /^[^/?#\\]*:/.test(value)) return null
      path = decodeURIComponent(value.replace(/[?#].*$/s, ''))
    }
    return path && !/\p{Cc}/u.test(path) ? path.replaceAll('\\', '/') : null
  } catch {
    return null
  }
}

export function absoluteFilePath(path: string): boolean {
  return path.startsWith('/') || /^[a-z]:\//i.test(path)
}

/** 文件链接的规范路径；其他工作区的文件保留绝对路径。 */
export function fileLinkPath(href: string, workspaceRoot: string): string | null {
  const raw = localPath(href)
  const path = raw && normalizePath(raw)
  if (!path) return null
  return relativeToWorkspace(path, workspaceRoot) ?? path
}

/** 本机文件地址 → 工作区相对路径；工作区外的图片不在文档中内嵌。 */
export function workspaceFile(href: string, workspaceRoot: string): string | null {
  const path = fileLinkPath(href, workspaceRoot)
  return path && !absoluteFilePath(path) ? path : null
}

function relativeToWorkspace(path: string, workspaceRoot: string): string | null {
  const windows = /^[a-z]:\//i.test(path) || path.startsWith('//')
  if (!windows && !path.startsWith('/')) return path
  const root = normalizePath(workspaceRoot.replaceAll('\\', '/'))?.replace(/\/+$/, '')
  if (root === null || root === undefined || !workspaceRoot) return null
  const inside = windows
    ? path.toLowerCase().startsWith(`${root.toLowerCase()}/`)
    : path.startsWith(`${root}/`)
  return inside ? path.slice(root.length + 1) : null
}

/** 将等价路径归一到文件树使用的路径；不允许相对路径越过工作区根。 */
function normalizePath(path: string): string | null {
  const prefix = path.match(/^(?:[a-z]:\/|\/\/|\/)/i)?.[0] ?? ''
  const parts: string[] = []
  for (const part of path.slice(prefix.length).split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.length) return null
      parts.pop()
    } else parts.push(part)
  }
  return prefix + parts.join('/')
}

/** 根目录与不带协议的 Windows 路径是文件系统字面值，其中的百分号、问号与井号不是 URL 分隔符。 */
export function fileUrl(path: string): URL {
  const normalized = path.replaceAll('\\', '/')
  const encoded = encodeURI(normalized).replaceAll('?', '%3F').replaceAll('#', '%23')
  return new URL(
    normalized.startsWith('//') ? `file:${encoded}` : `file:///${encoded.replace(/^\/+/, '')}`,
  )
}
