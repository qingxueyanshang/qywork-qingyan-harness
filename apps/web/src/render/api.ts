/**
 * 后台渲染窗口访问本机服务：地址与令牌取自外壳注入的 `__QYWORK__`（与主界面相同的初始化脚本）。
 * 安卓隔离渲染页使用专用令牌，不处理扫码与浏览器访问的接入方式。
 */

interface Injected {
  readonly token?: string
  readonly base?: string
}

const injected = (globalThis as Record<string, unknown>).__QYWORK__ as Injected | undefined
const base = injected?.base ?? location.origin
const token = injected?.token ?? ''

/** 带令牌的请求；网络失败时抛出 `TypeError`，由调用方重试。 */
export function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? {})
  headers.set('authorization', `Bearer ${token}`)
  return fetch(`${base}${path}`, { ...init, headers })
}

/** JSON 请求；状态码为 404 或 422 时为 null（主机上没有该字体、字体名不合法），其余失败抛出。 */
export async function json<T>(path: string): Promise<T | null> {
  const res = await call(path)
  if (res.status === 404 || res.status === 422) return null
  if (!res.ok) throw new Error(`${path} 请求失败（${res.status}）`)
  return (await res.json()) as T
}
