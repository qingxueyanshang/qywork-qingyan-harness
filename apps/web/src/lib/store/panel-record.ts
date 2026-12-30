/**
 * 右侧面板记录（`ui.ts` 的 `panels`：各工作区打开的页与当前页）在本机的存储。
 *
 * 存在 IndexedDB 中，不用 localStorage：Chromium（含桌面端的 WebView2）把 localStorage 的修改延迟写入磁盘，
 * 并按每小时提交次数限速，一次修改可能一分钟后才落盘；其间进程被强制结束（开发时重启外壳、结束进程、崩溃）时
 * 该修改丢失，重启后恢复的是更早的记录。实测：收起面板 3 秒后结束浏览器进程，重启后面板恢复为展开。
 * IndexedDB 的事务完成即已写入，同样条件下保留。
 *
 * 连接在模块加载时打开（顶层 await），`ui.ts` 由此在首次渲染之前同步取得记录。
 * 无法使用 IndexedDB 时（部分隐私模式、测试环境中的 DOM 不提供）读取为空、写入不生效，应用照常启动。
 */

import { scopedKey } from '../devices/target.ts'

const DB_NAME = 'qywork.panel'
const STORE = 'panels'
/** 另一台设备的记录带设备前缀，与本机的记录分开存放。 */
const KEY = scopedKey('tabs')

function open(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1)
      request.onupgradeneeded = () => request.result.createObjectStore(STORE)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

const db = await open()

/** 读取记录。没有记录或无法读取时为空对象：没有可恢复的页。 */
export function readPanelRecord<T>(): Promise<Record<string, T>> {
  return new Promise((resolve) => {
    if (!db) return resolve({})
    const request = db.transaction(STORE).objectStore(STORE).get(KEY)
    request.onsuccess = () => resolve((request.result as Record<string, T> | undefined) ?? {})
    request.onerror = () => resolve({})
  })
}

/**
 * 写入记录，整份覆盖。调用方不必等待：同一存储上的读写事务按创建顺序执行，后一次写入不会被前一次覆盖。
 * 返回的 Promise 在事务完成后兑现，供需要确认已写入的调用方（测试的预置记录）使用；写入失败同样兑现，
 * 本次修改已在界面生效，失败只影响下次启动。
 */
export function writePanelRecord<T>(all: Readonly<Record<string, T>>): Promise<void> {
  return new Promise((resolve) => {
    if (!db) return resolve()
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(all, KEY)
    tx.oncomplete = () => resolve()
    tx.onerror = () => resolve()
    tx.onabort = () => resolve()
  })
}

/** 删除不在 `keep` 中的设备的记录。本机的记录没有前缀，不受影响。 */
export function purgePanelRecords(keep: ReadonlySet<string>): void {
  if (!db) return
  const store = db.transaction(STORE, 'readwrite').objectStore(STORE)
  const request = store.getAllKeys()
  request.onsuccess = () => {
    for (const key of request.result) {
      const id = typeof key === 'string' ? /^@([^/]+)\//.exec(key)?.[1] : undefined
      if (id && !keep.has(id)) store.delete(key)
    }
  }
}
