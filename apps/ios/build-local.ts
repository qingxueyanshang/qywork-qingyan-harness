// 只为 iOS 主目标打包签名资源。构建机使用 Bun，目标上下文不提供 Bun 或 Node。

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'

if (!process.argv[2]) throw new Error('缺少本机执行资源的输出路径')
const output = resolve(process.argv[2])
const browserCheck = process.argv[3] && resolve(process.argv[3])
const officePage = process.argv[4] && resolve(process.argv[4])
// Bun 将模块路径写入产物。命令行与 Xcode 的工作目录不同，但同一检出必须生成相同字节。
process.chdir(resolve(import.meta.dir, '../..'))
const result = await Bun.build({
  entrypoints: [resolve(import.meta.dir, 'Local/entry.ts')],
  format: 'iife',
  target: 'browser',
  plugins: [
    {
      name: 'ios-host-boundary',
      setup(build) {
        build.onResolve({ filter: /^(bun|node):/ }, ({ path, importer }) => {
          throw new Error(`本机脚本不能引入 ${path}：${importer}`)
        })
      },
    },
  ],
})
if (!result.success || result.outputs.length !== 1) throw new Error('本机执行资源构建失败')
const source = await result.outputs[0]!.text()
if (/\bBun\s*\./.test(source)) throw new Error('本机执行资源仍依赖 Bun')
const version = (await Bun.file(resolve(import.meta.dir, '../../VERSION')).text()).trim()
const data = `// QyWork ${version}\n${source}`
// 仅执行本次从源码构建的脚本，不能加载来自归档或外部路径的代码。
const context: { qyLocal?: { open?: unknown; deliver?: unknown } } = {}
runInNewContext(data, context)
if (typeof context.qyLocal?.open !== 'function' || typeof context.qyLocal.deliver !== 'function') {
  throw new Error('本机执行资源缺少宿主接口')
}
await mkdir(dirname(output), { recursive: true })
await writeFile(output, data)
await writeFile(`${output}.sha256`, `${Bun.CryptoHasher.hash('sha256', data, 'hex')}\n`)

// 原生激活与文件交付前复用同一份页面检查。只将检查表达式编入应用，不向网页提供宿主接口。
if (browserCheck) {
  const { mobilePageScript } = await import('../../packages/server/src/browser/mobile/page.ts')
  const check = mobilePageScript({ op: 'check' })
  await writeFile(browserCheck, `let browserPageCheck = ##"""\n${check}\n"""##\n`)
}

// WebKit 使用独立资源，字体只能取自本机；不能打包控制端客户端、服务地址或运行时桥。
if (officePage) {
  const renderDir = resolve(import.meta.dir, '../web/src/render')
  const page = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'Local/office-page.ts')],
    format: 'iife',
    target: 'browser',
    minify: true,
    plugins: [
      {
        name: 'offline-office',
        setup(build) {
          build.onResolve({ filter: /^(?:node|bun):|^\.\/fonts\.ts$/ }, ({ path, importer }) => {
            if (path === './fonts.ts') {
              if (dirname(importer) === renderDir)
                return { path: resolve(import.meta.dir, 'Local/office-fonts.ts') }
              return
            }
            throw new Error(`离线渲染页不能引入 ${path}`)
          })
        },
      },
    ],
  })
  if (!page.success || page.outputs.length !== 1) throw new Error('离线渲染页构建失败')
  const script = await page.outputs[0]!.text()
  if (
    /__qyNative|__QYWORK__|\bfetch\s*\(|\bWebSocket\b|\bXMLHttpRequest\b|\bBun\s*\.|\bBuffer\./.test(
      script,
    )
  )
    throw new Error('离线渲染页包含非本机接口')
  const delimiter = '########'
  if (script.includes(`"""${delimiter}`) || script.includes(`\\${delimiter}`))
    throw new Error('渲染脚本包含原始字符串分隔符')
  await mkdir(dirname(officePage), { recursive: true })
  await writeFile(
    officePage,
    `let officePageScript = ${delimiter}"""\n${script}\nreturn await globalThis.officeRender(job);\n"""${delimiter}\n`,
  )
}
