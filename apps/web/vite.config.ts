import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import solid from 'vite-plugin-solid'

/** sidecar 的端口。由 `scripts/dev.ts` 传入，单独运行 vite 时使用默认值。 */
const AGENT_PORT = process.env.QYWORK_PORT ?? '7717'
/**
 * 桌面源码开发时，前后端代码的更新由 `scripts/dev.ts` 统一协调。
 *
 * 活动 run 期间 sidecar 必须用旧代码执行完毕；此时若 Vite 先通过 HMR 加载新 UI，页面与
 * 后端来自两个版本的源码。新 UI 只识别新后端登记的子会话 busy 状态，旧后端没有该登记，
 * 新建 subagent 后状态条不显示。协调模式下关闭 HMR，空闲后 sidecar 重启，页面根据新的
 * streamId 整页刷新，前后端同时更新。
 */
const COORDINATED_RELOAD = process.env.QYWORK_COORDINATED_RELOAD === '1'

/**
 * pdf.js 在其 Worker 中按「目录地址 + 文件名」读取的数据：未嵌入字体的 PDF 所需的字符映射表（中文文档常见）与标准字体，
 * JPEG 2000、JBIG2 图片与 ICC 色彩的解码模块。按原文件名发布在 `assets/pdfjs-<内容哈希>/` 下：文件名不能带各自的哈希；
 * 目录带全部内容的哈希，云端与浏览器按 `assets/` 长期缓存，更换 pdf.js 版本后不会取到其他版本的解码模块。
 * 脚本沙箱（quickjs）不发布：预览不执行 PDF 中的脚本。
 * 没有扩展名的许可证文件（`LICENSE_FOXIT` 等）以 `.txt` 扩展名发布：桌面安装包内嵌界面时资源名为「名称-哈希.扩展名」，
 * 没有扩展名时以点结尾，Windows 上的 Tauri 无法读取该资源，外壳编译失败。pdf.js 不按名称读取这些文件。
 */
const PDFJS_ROOT = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
const PDFJS_FILES = new Map<string, Buffer>(
  ['cmaps', 'standard_fonts', 'wasm', 'iccs'].flatMap((dir) =>
    readdirSync(join(PDFJS_ROOT, dir))
      .filter((name) => !/quickjs/i.test(name))
      .map(
        (name) =>
          [
            `${dir}/${name.includes('.') ? name : `${name}.txt`}`,
            readFileSync(join(PDFJS_ROOT, dir, name)),
          ] as const,
      ),
  ),
)
const PDFJS_BASE = `assets/pdfjs-${createHash('sha256')
  .update(
    [...PDFJS_FILES]
      .map(([rel, bytes]) => `${rel}\u0000${createHash('sha256').update(bytes).digest('hex')}`)
      .join('\n'),
  )
  .digest('hex')
  .slice(0, 12)}/`

function pdfjsData(): Plugin {
  return {
    name: 'pdfjs-data',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0] ?? ''
        if (!path.startsWith(`/${PDFJS_BASE}`)) return next()
        const bytes = PDFJS_FILES.get(path.slice(PDFJS_BASE.length + 1))
        res.statusCode = bytes ? 200 : 404
        res.setHeader('content-type', 'application/octet-stream')
        res.end(bytes ?? '')
      })
    },
    generateBundle() {
      for (const [rel, bytes] of PDFJS_FILES) {
        this.emitFile({ type: 'asset', fileName: `${PDFJS_BASE}${rel}`, source: bytes })
      }
    },
  }
}

export default defineConfig(({ command }) => ({
  define: {
    __QYWORK_UPDATE_ENDPOINT__:
      command === 'serve' ? (process.env.QYWORK_UPDATE_ENDPOINT ?? 'null') : 'null',
    __QYWORK_PATCH_TITLE__: JSON.stringify(
      command === 'build' && ['patch', 'web'].includes(process.env.QYWORK_UPDATE_KIND ?? '')
        ? (process.env.QYWORK_UPDATE_NOTES?.split(/\r?\n/, 1)[0] ?? '')
        : '',
    ),
    __PDFJS_DATA__: JSON.stringify(PDFJS_BASE),
  },
  plugins: [solid(), pdfjsData()],
  server: {
    port: 5180,
    // 必须显式绑定 127.0.0.1：不设置 host 时 vite 只监听 `::1`，而 Tauri CLI 探测
    // `devUrl` 中的 `localhost` 使用 IPv4，两者无法连通，`tauri dev` 停滞在
    // 「Waiting for your frontend dev server」直至 180s 超时。
    host: '127.0.0.1',
    // 端口被占用时直接失败，不要顺延到 5181：顺延后 vite 正常运行，但 Tauri 的 devUrl
    // 仍指向 5180，`tauri dev` 同样停滞至超时，无法据此判断原因是端口占用。
    strictPort: true,
    ...(COORDINATED_RELOAD ? { hmr: false } : {}),
    // 开发时前端与 qy serve 分别运行，经代理转发，无需配置 CORS。
    // 端口跟随 `QYWORK_PORT`：`scripts/dev.ts` 无法占用 7717 时会顺延一个端口
    // （之前的后台进程可能仍占用该端口），在此固定端口会代理到无服务监听的端口。
    proxy: {
      '/api': { target: `http://127.0.0.1:${AGENT_PORT}`, changeOrigin: true },
      '/stream': { target: `ws://127.0.0.1:${AGENT_PORT}`, ws: true },
      // Art 页面的引导页与库文件由 qy serve 提供（见 packages/server/src/art.ts）。
      '/art': { target: `http://127.0.0.1:${AGENT_PORT}`, changeOrigin: true },
      // 工作台页面由 qy serve 从已安装的插件目录提供（见 packages/server/src/plugin-ui.ts）。
      '/plugin-ui': { target: `http://127.0.0.1:${AGENT_PORT}`, changeOrigin: true },
    },
  },
  // mediabunny 只经动态导入使用（时间线导出、Art 录制）。不预先声明时，开发服务器在第一次导出时才打包它
  // 并作废已加载的依赖地址，这次导出以「Failed to fetch dynamically imported module」失败。
  optimizeDeps: { include: ['mediabunny'] },
  build: {
    target: 'es2022',
    // 不要手动把 @codemirror/@lezer 归入同一个 chunk。
    // 语言包通过动态 import 加载，手动归组会把它们全部合并到同一个 chunk
    // （实测 593 kB），按需加载失效。由 Vite 按动态导入边界自动切分。
    //
    // 上限取 800 kB：最大的 chunk 是 mediabunny（2026-11-16 约 708 kB），只在导出时间线与 Art 录制时经动态导入加载，
    // 不在启动路径上；它需要读取任意格式的视频（`ALL_FORMATS`），各格式的解封装器无法按需剔除。
    // 出现超限警告时先查明是哪个 chunk、是否在启动时加载，不要直接上调。
    chunkSizeWarningLimit: 800,
    // 三个页面：主界面、桌面宠物窗口与后台渲染窗口（外壳以 `WebviewUrl::App("pet.html")`、`WebviewUrl::App("render.html")` 加载）。
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        pet: fileURLToPath(new URL('./pet.html', import.meta.url)),
        render: fileURLToPath(new URL('./render.html', import.meta.url)),
      },
    },
  },
}))
