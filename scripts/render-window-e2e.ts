#!/usr/bin/env bun
/**
 * 后台渲染窗口的端到端检查：真实的本机服务（`serve`）、模拟的模型服务与开发构建的外壳。
 * 模型经 view_office 依次查看一份两页的 pptx 与一份 docx，外壳创建的后台渲染窗口绘制页面；每次查看的结果中应有所查看页数的页面图。
 * 两份文件的文字为中文且未指定字体：macOS 与 Linux 上没有宋体时，缺字字体取主机上与之对应的中文字体。
 * pptx 第二页的正文使用一个主机没有的字体（`ABSENT_FONT`）：查看结果中应列出该字体。
 *
 *   cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml
 *   bun run scripts/render-window-e2e.ts
 *
 * 必须使用开发构建的外壳：它加载 devUrl（本脚本启动 Vite），并连接 `QYWORK_PORT` 指向的服务；
 * 发布构建自行启动 sidecar，无法连接本脚本的服务。Linux 上需要显示服务（CI 中经 xvfb-run 运行）。
 * 日志、请求记录与临时文件写入 `.tmp/render-e2e/`。退出码 0 为通过。
 */

import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildDocx, p, r } from '../packages/ooxml/src/docx/test-helper.ts'
import {
  buildPptx,
  para,
  run,
  slideXml,
  sp,
  text,
  xfrm,
} from '../packages/ooxml/src/pptx/test-helper.ts'
import { configPath, loadConfig, type QyConfig } from '../packages/runtime/src/index.ts'
import { serve } from '../packages/server/src/server.ts'
import { ContentStore, contentPathFor, Store } from '../packages/store/src/index.ts'

const ROOT = join(import.meta.dir, '..')
const TOKEN = 'render-e2e-token-0123456789abcdef'
const HOST_KEY = 'render-e2e-host-key-0123456789abcdef'
const WEB = 'http://localhost:5180'
/** view_office 答复渲染窗口未响应时重新查看的次数上限：外壳与 WebView 冷启动的耗时随机器而异。 */
const ATTEMPTS = 8
const NOT_RESPONDING = '渲染窗口未响应'
/** 任何主机上都没有的字体名。 */
const ABSENT_FONT = 'QyWork 检查用缺失字体'

const shellArg = process.argv.indexOf('--shell')
const SHELL =
  shellArg >= 0
    ? (process.argv[shellArg + 1] ?? '')
    : join(
        ROOT,
        '.tmp',
        'cargo-target',
        'debug',
        process.platform === 'win32' ? 'qywork-dev.exe' : 'qywork-dev',
      )

mkdirSync(join(ROOT, '.tmp', 'render-e2e'), { recursive: true })
const work = mkdtempSync(join(ROOT, '.tmp', 'render-e2e', 'run-'))
const ws = join(work, 'ws')
mkdirSync(ws)

function slide(title: string, body: string, font?: string): { xml: string } {
  return {
    xml: slideXml(
      sp(2, {
        txBox: true,
        spPr: xfrm(838200, 914400, 10515600, 1325563),
        body: text(para(run(title, '<a:rPr lang="zh-CN" sz="4000"/>'))),
      }) +
        sp(3, {
          txBox: true,
          spPr: xfrm(838200, 2743200, 10515600, 2400000),
          body: text(
            para(
              run(
                body,
                font
                  ? `<a:rPr lang="zh-CN" sz="2400"><a:latin typeface="${font}"/><a:ea typeface="${font}"/></a:rPr>`
                  : '<a:rPr lang="zh-CN" sz="2400"/>',
              ),
            ),
          ),
        }),
    ),
  }
}
writeFileSync(
  join(ws, 'deck.pptx'),
  buildPptx({
    slides: [
      slide('第一页标题', '中文正文与 English text 混排。'),
      slide('第二页', '渲染窗口端到端检查。', ABSENT_FONT),
    ],
  }),
)
writeFileSync(
  join(ws, 'doc.docx'),
  buildDocx({
    body:
      p(r('文档标题', '<w:sz w:val="44"/>')) +
      p(r('正文段落：中文与 English 混排，检查分页与绘制。')) +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800"/></w:sectPr>',
  }),
)

/** 模型依次调用的工具；`pages` 为该次查看应得的页面图数。 */
const STEPS: readonly {
  name: string
  args: { path?: string; [k: string]: unknown }
  pages?: number
}[] = [
  { name: 'load_tool', args: { names: ['view_office'] } },
  { name: 'view_office', args: { path: 'deck.pptx', pages: ['1', '2'] }, pages: 2 },
  { name: 'view_office', args: { path: 'doc.docx', pages: ['1'] }, pages: 1 },
]

/** 模型服务的应答（Responses 协议的事件流）。 */
function sse(events: { type: string; [k: string]: unknown }[]): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`
}
const completed = (id: string) => ({
  type: 'response.completed',
  response: {
    id,
    status: 'completed',
    usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
  },
})
function toolCall(id: string, name: string, args: unknown): string {
  return sse([
    { type: 'response.created', response: { id } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: `fc_${id}`,
      delta: JSON.stringify(args),
    },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } },
    completed(id),
  ])
}
function reply(id: string, t: string): string {
  return sse([
    { type: 'response.created', response: { id } },
    { type: 'response.output_text.delta', delta: t },
    completed(id),
  ])
}

/** 请求中最后一个工具结果的文字与图片数；没有工具结果时为 null。图片以 data URL 内联，不计入文字。 */
function lastOutput(body: string): { text: string; images: number } | null {
  const items = (JSON.parse(body) as { input?: { type: string; output?: unknown }[] }).input ?? []
  const out = items.filter((i) => i.type === 'function_call_output').at(-1)
  if (!out) return null
  const parts =
    typeof out.output === 'string'
      ? [{ type: 'input_text', text: out.output }]
      : (out.output as { type: string; text?: string }[])
  return {
    text: parts
      .filter((x) => x.type === 'input_text')
      .map((x) => x.text ?? '')
      .join(''),
    images: parts.filter((x) => x.type === 'input_image').length,
  }
}

/** 每次请求的正文，结束时写入 `requests.json`。 */
const bodies: string[] = []
/** 每份文件最终的查看结果（答复未响应而重新查看的不计）。 */
const views: { path: string; expected: number; text: string; images: number }[] = []
let step = 0
let attempts = 0
const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.text()
    bodies.push(body)
    const id = `r${bodies.length}`
    // 每次模型请求的时刻：失败时据此判断查看等待了多久。
    process.stdout.write(`[${new Date().toISOString()}] 模型请求 ${bodies.length}\n`)
    const done = step > 0 ? STEPS[step - 1] : undefined
    const last = lastOutput(body)
    let next: (typeof STEPS)[number] | undefined
    if (done?.name === 'view_office' && last) {
      if (last.text.includes(NOT_RESPONDING) && attempts < ATTEMPTS) {
        attempts++
        next = done
      } else {
        views.push({ path: String(done.args.path), expected: done.pages ?? 0, ...last })
      }
    }
    if (next === undefined && step < STEPS.length) {
      next = STEPS[step++]
      attempts = 0
    }
    const answer = next === undefined ? reply(id, '已查看。') : toolCall(id, next.name, next.args)
    return new Response(answer, { headers: { 'content-type': 'text/event-stream' } })
  },
})

process.env.QYWORK_HOME = join(work, 'home')
mkdirSync(process.env.QYWORK_HOME)
const config = {
  active: { provider: 'fake', model: 'vision-model' },
  providers: {
    fake: {
      kind: 'openai_responses',
      apiKey: 'sk-fake',
      baseUrl: `http://127.0.0.1:${provider.port}/v1`,
      models: { 'vision-model': { vision: true } },
    },
  },
  mode: 'auto',
  // CI 的 Office 解释器（`.github/actions/setup-build`）；未设置时按 PATH 查找。
  ...(process.env.QYWORK_TEST_PYTHON ? { officePython: process.env.QYWORK_TEST_PYTHON } : {}),
} as QyConfig
writeFileSync(configPath(), JSON.stringify(config), 'utf8')
const dbPath = join(work, 'e2e.sqlite3')
const server = serve({
  store: new Store({ path: dbPath }),
  config: await loadConfig(),
  workspaceRoot: ws,
  content: new ContentStore(contentPathFor(dbPath)),
  port: 0,
  host: '127.0.0.1',
  token: TOKEN,
  hostKey: HOST_KEY,
})

const children: ReturnType<typeof Bun.spawn>[] = []
let cleaned = false
/** 结束全部子进程并停止本地服务；同时登记在进程退出与信号钩子上，避免中断后残留占用 5180 端口的 Vite。 */
function cleanup(): void {
  if (cleaned) return
  cleaned = true
  for (const child of children) {
    try {
      if (process.platform === 'win32') {
        Bun.spawnSync(['taskkill', '/PID', String(child.pid), '/T', '/F'], {
          stdout: 'ignore',
          stderr: 'ignore',
        })
      } else {
        child.kill()
      }
    } catch {
      /* 子进程已退出。 */
    }
  }
  server.stop()
  provider.stop(true)
}
process.on('exit', cleanup)
process.on('SIGINT', () => finish(130, '收到 SIGINT，已中断'))
process.on('SIGTERM', () => finish(143, '收到 SIGTERM，已中断'))

let finishing = false
function finish(code: number, message: string): never {
  if (finishing) process.exit(code)
  finishing = true
  process.stdout.write(`${message}\n`)
  cleanup()
  // 失败时输出外壳日志的末尾：CI 中的日志目录只能作为制品下载，体积较大。
  const shellLog = join(work, 'shell.log')
  if (code !== 0 && existsSync(shellLog)) {
    const tail = readFileSync(shellLog, 'utf8').split(/\r?\n/).slice(-80).join('\n')
    process.stdout.write(`外壳日志的最后 80 行：\n${tail}\n`)
  }
  // 不在此处删除：子进程尚未退出时目录中的日志与数据库仍被占用（Windows 上删除失败）。
  process.stdout.write(`日志与临时文件：${work}\n`)
  process.exit(code)
}

const log = (name: string) => openSync(join(work, name), 'w')
children.push(
  Bun.spawn([process.execPath, join(ROOT, 'apps/web/node_modules/vite/bin/vite.js')], {
    cwd: join(ROOT, 'apps/web'),
    stdout: log('vite.log'),
    stderr: log('vite.log'),
    stdin: 'ignore',
  }),
)
const viteDeadline = Date.now() + 60_000
for (;;) {
  const up = await fetch(WEB).then(
    (r) => r.ok,
    () => false,
  )
  if (up) break
  if (Date.now() > viteDeadline) finish(1, 'Vite 未在 60 秒内启动')
  await Bun.sleep(500)
}

children.push(
  Bun.spawn([SHELL], {
    cwd: join(ROOT, 'apps/desktop/src-tauri'),
    env: {
      ...process.env,
      QYWORK_PORT: String(server.port),
      QYWORK_TOKEN: TOKEN,
      QYWORK_HOST_KEY: HOST_KEY,
    },
    stdout: log('shell.log'),
    stderr: log('shell.log'),
    stdin: 'ignore',
  }),
)

const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
const base = `http://127.0.0.1:${server.port}`
const created = (await (
  await fetch(`${base}/api/conversations`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ title: 'render e2e' }),
  })
).json()) as { conversation: { id: string } }
const conversationId = created.conversation.id
const socket = new WebSocket(`ws://127.0.0.1:${server.port}/stream?token=${TOKEN}&origin=cli`)
const ended = Promise.withResolvers<void>()
socket.addEventListener('message', (e) => {
  const msg = JSON.parse(String(e.data))
  if (msg.type === 'hello.ok') {
    socket.send(
      JSON.stringify({
        type: 'message.send',
        clientRequestId: crypto.randomUUID(),
        conversationId,
        content: '查看 deck.pptx',
      }),
    )
    return
  }
  const type = msg.event?.type
  if (type === 'run.finished' || type === 'run.error') ended.resolve()
})
socket.addEventListener('open', () =>
  socket.send(
    JSON.stringify({ type: 'hello', token: TOKEN, origin: 'cli', subscribe: [conversationId] }),
  ),
)
const timer = setTimeout(() => ended.reject(new Error('超时')), 300_000)
await ended.promise.catch(() => finish(1, '本轮未在 5 分钟内结束'))
clearTimeout(timer)

writeFileSync(join(work, 'requests.json'), JSON.stringify(bodies))
const failed: string[] = []
for (const view of views) {
  process.stdout.write(`${view.path}：页面图 ${view.images} 张；${view.text.slice(0, 300)}\n`)
  if (view.images !== view.expected)
    failed.push(`${view.path} 的页面图 ${view.images} 张，应为 ${view.expected} 张`)
}
const viewed = STEPS.filter((s) => s.name === 'view_office').length
const deck = views.find((v) => v.path === 'deck.pptx')
const listed = /已以其他字体代替：([^。]*)。/.exec(deck?.text ?? '')?.[1]?.split('、') ?? []
if (deck && !listed.includes(ABSENT_FONT))
  failed.push(`deck.pptx 的结果未列出主机没有的字体 ${ABSENT_FONT}`)
if (views.length !== viewed) failed.push(`查看了 ${views.length} 份文件，应为 ${viewed} 份`)
if (failed.length) finish(1, `未通过：${failed.join('；')}`)
finish(0, '通过：渲染窗口绘制了全部页面')
