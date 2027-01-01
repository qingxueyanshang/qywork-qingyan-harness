/** 同步摘要由当前循环所属的宿主提供，不能用非加密指纹替代用户输入标识。 */
export function digestText(text: string, digest?: (value: string) => string): string {
  if (!digest) throw new Error('当前执行端未提供 SHA-256')
  const value = digest(text)
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('执行端返回的 SHA-256 格式无效')
  return value
}

export const media: typeof import('./bun-host.ts').media | null = null
