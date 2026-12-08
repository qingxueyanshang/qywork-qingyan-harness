/** 优先返回有明确起止的函数或样式规则。不能确定边界时仅给出命中附近的原文。 */
export function focusLength(path: string, rows: string[], fromSearch = false): number {
  const first = rows[0] ?? ''
  const indent = first.length - first.trimStart().length
  const name = first.trim()
  const isFunction =
    /\.[cm]?[jt]sx?$/iu.test(path) &&
    /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+\w+/u.test(name)
  const isRule = /\.css$/iu.test(path) && /^[.#][^{]+\{$/u.test(name)
  if (fromSearch && !isFunction && !isRule && !name.endsWith('{')) return 1
  let body = 0
  if (isFunction && !name.endsWith('{') && name.endsWith('(')) {
    body = rows.findIndex(
      (line, i) => i > 0 && line.trim() !== '' && line.length - line.trimStart().length <= indent,
    )
    if (body < 0 || !/^\)\s*(?::[^{;]*)?\{\s*$/u.test(rows[body]!.trim())) body = -1
  }
  if ((isRule || isFunction) && body >= 0 && rows[body]?.trimEnd().endsWith('{')) {
    for (let i = body + 1; i < rows.length; i++) {
      const row = rows[i]!
      if (!row.trim() || row.length - row.trimStart().length > indent) continue
      // 内联对象参数与函数体可以使用相同缩进，以函数签名的收尾行区分。
      if (/^\}\)\s*(?::[^{;]*)?\{\s*$/u.test(row.trim())) continue
      if (/^\};?$/u.test(row.trim())) return i + 1
      break
    }
  }
  const view = rows.slice(0, 24)
  const opens = /[{:]\s*$/u.test(first)
  const boundary = view.findIndex(
    (line, i) =>
      i > 0 &&
      (opens ? !!line.trim() && line.length - line.trimStart().length <= indent : !line.trim()),
  )
  return boundary < 0
    ? opens
      ? view.length
      : Math.min(5, view.length)
    : boundary + Number(opens && /^\s*[}\])]/u.test(view[boundary]!))
}
