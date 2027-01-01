/** 仅计算同表数值公式。解析和写入共用语法，既不执行脚本，也不把旧缓存当作输入。 */
export interface Recalculation {
  calculated: number
  skipped: number
}

/** null 表示空白；文本和逻辑值只在区域聚合时忽略；无法识别的值使依赖它的公式也不写缓存。 */
export type Input = number | null | 'ignore' | 'unknown' | { formula: string }
interface Point {
  row: number
  col: number
}
interface Range {
  fn: string
  from: Point
  to: Point
}
type Token = number | string | Range

export function column(n: number) {
  let name = ''
  for (; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name
  return name
}

function point(address: string): Point | null {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(address)
  if (!match) return null
  let col = 0
  for (const c of match[1]!) col = col * 26 + c.charCodeAt(0) - 64
  const row = Number(match[2])
  return col <= 16384 && row <= 1048576 ? { row, col } : null
}

const precedence = (op: string) =>
  op === '(' ? 0 : op === '+' || op === '-' ? 1 : op === '~' ? 3 : 2

/** 转为后缀表达式，避免嵌套括号和长运算链占用调用栈。 */
function parse(formula: string): Token[] | null {
  if (!formula || formula.length > 8192) return null
  if (/[^A-Za-z0-9$.:+*/()\s-]/.test(formula)) return null
  const input = formula.toUpperCase()
  const lex =
    /\s+|(?:SUM|MIN|MAX|AVERAGE|COUNT)\(\s*\$?[A-Z]{1,3}\$?[1-9]\d*\s*:\s*\$?[A-Z]{1,3}\$?[1-9]\d*\s*\)|\$?[A-Z]{1,3}\$?[1-9]\d*|\d+(?:\.\d+)?|[-+*/()]/y
  const result: Token[] = []
  const operators: string[] = []
  let operand = true
  while (lex.lastIndex < input.length) {
    const match = lex.exec(input)
    if (!match) return null
    const token = match[0].replace(/[\s$]/g, '')
    if (!token) continue
    if (operand) {
      if (token === '(' || token === '-') {
        operators.push(token === '-' ? '~' : '(')
        continue
      }
      if (token === '+') continue
      if (token.includes(':')) {
        const [fn, start, end] = token.split(/[(:)]/)
        const from = point(start!),
          to = point(end!)
        if (!from || !to) return null
        result.push({ fn: fn!, from, to })
      } else if (point(token)) result.push(token)
      else if (Number.isFinite(Number(token))) result.push(Number(token))
      else return null
      operand = false
    } else if (token === ')') {
      while (operators.length && operators.at(-1) !== '(') result.push(operators.pop()!)
      if (operators.pop() !== '(') return null
    } else {
      if (!['+', '-', '*', '/'].includes(token)) return null
      while (operators.length && precedence(operators.at(-1)!) >= precedence(token))
        result.push(operators.pop()!)
      operators.push(token)
      operand = true
    }
  }
  if (operand || operators.includes('(')) return null
  return result.concat(operators.reverse())
}

export function validFormula(value: string) {
  return parse(value) !== null
}

/** 只枚举实际存在的单元格，完整列高的稀疏区域不展开为空单元格数组。 */
function* region(range: Range, cells: Map<string, Input>) {
  const { from, to } = range
  const left = Math.min(from.col, to.col),
    right = Math.max(from.col, to.col)
  const top = Math.min(from.row, to.row),
    bottom = Math.max(from.row, to.row)
  if ((right - left + 1) * (bottom - top + 1) <= cells.size) {
    for (let row = top; row <= bottom; row++) {
      for (let col = left; col <= right; col++) {
        const address = `${column(col)}${row}`
        if (cells.has(address)) yield address
      }
    }
    return
  }
  for (const address of cells.keys()) {
    const p = point(address)!
    if (p.row >= top && p.row <= bottom && p.col >= left && p.col <= right) yield address
  }
}

type Value = Exclude<Input, { formula: string }>

function evaluate(
  tokens: Token[],
  cells: Map<string, Input>,
  cache: Map<string, number>,
): number | undefined {
  const get = (ref: string): Value => {
    const input = cells.get(ref) ?? null
    return input !== null && typeof input === 'object' ? (cache.get(ref) ?? 'unknown') : input
  }
  const stack: number[] = []
  for (const token of tokens) {
    if (typeof token === 'number') stack.push(token)
    else if (typeof token === 'object') {
      let count = 0,
        sum = 0,
        min = Infinity,
        max = -Infinity
      for (const ref of region(token, cells)) {
        const value = get(ref)
        if (value === 'unknown') return
        if (typeof value !== 'number') continue
        count++
        sum += value
        min = Math.min(min, value)
        max = Math.max(max, value)
      }
      switch (token.fn) {
        case 'COUNT':
          stack.push(count)
          break
        case 'SUM':
          stack.push(sum)
          break
        case 'AVERAGE':
          if (!count) return
          stack.push(sum / count)
          break
        case 'MIN':
          stack.push(count ? min : 0)
          break
        case 'MAX':
          stack.push(count ? max : 0)
          break
      }
    } else if (token === '~') stack.push(-stack.pop()!)
    else if (token.length === 1) {
      const b = stack.pop()!,
        a = stack.pop()!
      if (token === '/' && b === 0) return
      stack.push(token === '+' ? a + b : token === '-' ? a - b : token === '*' ? a * b : a / b)
    } else {
      const value = get(token)
      if (value !== null && typeof value !== 'number') return
      stack.push(value ?? 0)
    }
    if (!Number.isFinite(stack.at(-1))) return
  }
  return stack.length === 1 ? stack[0] : undefined
}

/** 先求值依赖项。循环、未知函数、除零及其下游均不写入数值。 */
export function recalculate(cells: Map<string, Input>, summary: Recalculation) {
  const formulas = new Map<string, Token[]>()
  const dependents = new Map<string, Set<string>>()
  const pending = new Map<string, number>()
  const ready: string[] = []
  const cache = new Map<string, number>()
  for (const [key, input] of cells) {
    if (!point(key)) throw new Error(`无效单元格地址：${key}`)
    if (input === null || typeof input !== 'object') continue
    summary.skipped++
    const tokens = parse(input.formula)
    if (tokens) formulas.set(key, tokens)
  }
  for (const [key, tokens] of formulas) {
    const needs = new Set<string>()
    for (const token of tokens) {
      if (typeof token === 'string' && formulas.has(token)) needs.add(token)
      if (typeof token === 'object')
        for (const ref of region(token, cells)) if (formulas.has(ref)) needs.add(ref)
    }
    for (const ref of needs) {
      const users = dependents.get(ref) ?? new Set<string>()
      users.add(key)
      dependents.set(ref, users)
    }
    if (needs.size) pending.set(key, needs.size)
    else ready.push(key)
  }
  for (const key of ready) {
    const value = evaluate(formulas.get(key)!, cells, cache)
    if (value === undefined) continue
    cache.set(key, value)
    summary.calculated++
    summary.skipped--
    for (const child of dependents.get(key) ?? []) {
      const count = pending.get(child)! - 1
      pending.set(child, count)
      if (count === 0) ready.push(child)
    }
  }
  return cache
}
