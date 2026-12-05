/** 请求内的数字地址只用于摘要模型输入；返回前还原，所以落库、正文归档与 read_history 始终使用实际地址。 */
export function summaryReferences(prompt: string): {
  prompt: string
  restore: (text: string) => string
} {
  const plain = { prompt, restore: (text: string) => text }
  // 只替换本应用的完整记录地址；占位符、资源编号以及正文中原有的短地址不作解释。
  const full = /\[(?:message:ms_[a-z0-9]+|(?:message|action):rn_[a-z0-9]+:(?:st_[a-z0-9]+|\d+))\]/g
  if (!full.test(prompt)) return plain
  full.lastIndex = 0
  const short = /\[(?:message|action):\d+\]/g
  const reserved = new Set(prompt.match(short) ?? [])
  const encoded = new Map<string, string>()
  const decoded = new Map<string, string>()
  let next = 1
  const body = prompt.replace(full, (address) => {
    const known = encoded.get(address)
    if (known) return known
    const prefix = address.slice(0, address.indexOf(':') + 1)
    let key: string
    do {
      key = `${prefix}${next++}]`
    } while (reserved.has(key))
    encoded.set(address, key)
    decoded.set(key, address)
    return key
  })
  const note = '本次摘要请求中的数字地址请照录；返回后由程序还原为历史地址。\n\n'
  if (body.length + note.length >= prompt.length) return plain
  return {
    prompt: note + body,
    restore: (text) => text.replace(short, (key) => decoded.get(key) ?? key),
  }
}
