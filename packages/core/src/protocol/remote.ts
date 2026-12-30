/** 本人配对允许管理目标设备。登录凭据、其他设备的控制权和本机路径导入不经隧道转交。 */
export function remoteOperation(path: string, method: string): boolean {
  if (path.startsWith('/api/cloud/')) {
    return /^\/api\/cloud\/(state|account|requests|release-notes|announcements|support|avatar|name|recharge|redeem)(?:\/|$)/.test(
      path,
    )
  }
  if (
    method === 'POST' &&
    [
      '/api/canvas/import',
      '/api/mcp/import',
      '/api/skills/import',
      '/api/plugins/install',
    ].includes(path)
  )
    return false
  if (path.startsWith('/api/plugins/')) return method === 'DELETE'
  return /^\/api\/(workspaces|workspace|conversations|requests|runs|files|fonts|canvas|attachments|browser|panel|git|tools|models|team|config|probe|usage|memory|skills|mcp|plugins|schedules|host|square|personalization|preferences|client-log)(?:\/|$)/.test(
    path,
  )
}
