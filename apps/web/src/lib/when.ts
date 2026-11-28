const pad = (n: number) => String(n).padStart(2, '0')

/**
 * 列表行中的时间（毫秒时间戳）：今天显示时刻，昨天显示「昨天」，更早显示日期。侧栏会话行与画布检索面板共用。
 *
 * **不写「N 分钟前」**：相对时间需要定时重新渲染，否则渲染后即过期。
 * 按当日零点分界，不按「相差 24 小时」：前一天 23 点的消息在凌晨一点查看时应显示为「昨天」。
 */
export function fmtWhen(t: number): string {
  const d = new Date(t)
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (t >= today) return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (t >= new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()) return '昨天'
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}-${d.getDate()}`
  return `${String(d.getFullYear()).slice(2)}-${d.getMonth() + 1}-${d.getDate()}`
}
