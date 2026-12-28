/** 手机设置的单行导航、类目跳转与宽屏布局。先构建网页，再执行 node scripts/check-mobile-settings.mjs [网页目录]。 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright'

async function serve(t) {
  const tmp = resolve('.tmp')
  await mkdir(tmp, { recursive: true })
  const home = await mkdtemp(join(tmp, 'settings-'))
  const server = spawn(
    'bun',
    [
      'packages/cli/src/index.ts',
      'serve',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--cwd',
      home,
      '--static',
      resolve(process.argv[2] ?? 'apps/web/dist'),
      '--print-token',
      '--parent-pid',
      String(process.pid),
    ],
    { env: { ...process.env, QYWORK_HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] },
  )
  t.after(async () => {
    if (server.exitCode === null) {
      const done = once(server, 'exit')
      server.kill()
      await done
    }
    assert(home.startsWith(join(tmp, 'settings-')))
    await rm(home, { recursive: true, maxRetries: 3 })
  })
  let port, token
  for await (const line of createInterface({ input: server.stdout })) {
    if (line.startsWith('QYWORK_PORT=')) port = line.slice('QYWORK_PORT='.length)
    if (line.startsWith('QYWORK_TOKEN=')) token = line.slice('QYWORK_TOKEN='.length)
    if (port && token) return `http://127.0.0.1:${port}/#t=${token}`
  }
  throw new Error('未取得测试服务地址')
}

for (const engine of [webkit, chromium]) {
  test(`${engine.name()}：手机设置的返回键和类目同行，跳转后当前类目可见`, async (t) => {
    const url = await serve(t)
    const browser = await engine.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
    })
    await page.addInitScript(() => localStorage.setItem('qywork.fontScale', '1.1'))
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    const dialog = page.locator('.settings-dialog')
    const nav = dialog.locator('.settings-nav')
    const back = dialog.getByRole('button', { name: '返回', exact: true })
    await page.getByText('使用自己的 API key', { exact: true }).tap()
    await back.tap()
    await page.getByLabel('打开侧栏').tap()
    await page.getByLabel('系统设置', { exact: true }).tap()
    await dialog.getByText('偏好', { exact: true }).waitFor()
    const initial = await back.boundingBox()
    const general = await nav.getByText('通用').boundingBox()
    assert.equal(initial.y + initial.height / 2, general.y + general.height / 2)
    assert.equal(
      await dialog.getByText('通用', { exact: true }).filter({ visible: true }).count(),
      1,
    )
    const content = dialog.locator('.settings-scroll')
    assert.equal((await content.boundingBox()).y, 36)

    await page.setViewportSize({ width: 375, height: 540 })
    await content.evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })
    assert((await content.evaluate((el) => el.scrollTop)) > 0)
    await nav.getByText('权限').tap()
    const notice = content.getByText('「完全访问」模式不限制目录')
    await notice.waitFor()
    assert((await notice.boundingBox()).y >= 36)
    await nav.getByText('通用').tap()
    await nav.getByText('模块').tap()
    await dialog
      .locator('.settings-block-head')
      .filter({ hasText: '记忆管理' })
      .getByText('去配置')
      .tap()
    const current = nav.locator('[aria-current="page"]')
    assert.equal(await current.textContent(), '记忆')
    const desc = dialog.getByText('索引随每轮请求发送，正文按需读取').filter({ visible: true })
    await desc.waitFor()
    for (const [width, height] of [
      [375, 540],
      [812, 375],
      [320, 568],
    ]) {
      await page.setViewportSize({ width, height })
      // 视口尺寸变化后，须等浏览器完成本帧布局和 ResizeObserver 通知。
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      )
      assert.deepEqual(await back.boundingBox(), initial)
      const item = await current.boundingBox()
      const bar = await nav.boundingBox()
      assert(item.x >= bar.x - 1 && item.x + item.width <= bar.x + bar.width + 1)
    }
    assert.equal(await desc.count(), 1)
    await page.setViewportSize({ width: 1280, height: 900 })
    await dialog.locator('.settings-close').waitFor()
    assert.equal(await back.isVisible(), false)
    assert.equal((await nav.boundingBox()).width, 208)
    assert.equal(await dialog.getByRole('heading', { name: '记忆', exact: true }).isVisible(), true)
    assert.equal(await desc.count(), 1)
  })
}
