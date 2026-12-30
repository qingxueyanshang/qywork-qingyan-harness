/**
 * 在手机上由随包的 Bun 运行，把电脑上 `tree.ts` 的请求转给宿主套接字，并代为存取交接目录中的文件。
 * 由测试包的 `TreeDeviceTest.serveTreeProxy` 启动，不进入安装包。
 *
 * - `POST /tree`：原样转发。
 * - `PUT | GET | DELETE /file/<name>`：交接目录中的文件。
 * - `POST /stop`：结束。
 */
import { mkdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

const { TREE_SOCKET, TREE_TRANSFER, TREE_PORT, TREE_KEY } = process.env

// 标准输入关闭表示宿主已登记本进程，此前的连接会被拒绝。
await Bun.stdin.text()
mkdirSync(TREE_TRANSFER, { recursive: true, mode: 0o700 })

Bun.serve({
  hostname: '127.0.0.1',
  port: Number(TREE_PORT),
  idleTimeout: 0,
  maxRequestBodySize: 1024 ** 3,
  async fetch(req) {
    if (req.headers.get('x-key') !== TREE_KEY) return new Response(null, { status: 401 })
    const { pathname } = new URL(req.url)
    if (pathname === '/stop') {
      setTimeout(() => process.exit(0), 50)
      return new Response()
    }
    if (pathname === '/tree') {
      const res = await fetch('http://host/tree', {
        unix: TREE_SOCKET,
        method: 'POST',
        body: await req.text(),
        timeout: false,
      })
      return new Response(await res.text(), { status: res.status })
    }
    const file = join(TREE_TRANSFER, pathname.slice('/file/'.length))
    if (req.method === 'PUT') await Bun.write(file, await req.arrayBuffer())
    else if (req.method === 'DELETE') await rm(file, { force: true })
    else if (await Bun.file(file).exists()) return new Response(Bun.file(file))
    else return new Response(null, { status: 404 })
    return new Response()
  },
})
