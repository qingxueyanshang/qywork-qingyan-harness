/**
 * JSON 列的读写辅助函数：null 与 'null' 必须能够区分。
 *
 * `fallback` 只用于列为 NULL 或空串。内容无法解析时抛出，错误信息带 `column`（`表.列`）：
 * 不要改为返回 `fallback`，否则损坏的列会显示为空，且没有任何记录指向损坏位置。
 */
export function readJson<T>(raw: string | null, fallback: T, column: string): T {
  if (raw === null || raw === '') return fallback
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`JSON 列 ${column} 无法解析：${detail}`, { cause: err })
  }
}

export function writeJson(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value)
}
