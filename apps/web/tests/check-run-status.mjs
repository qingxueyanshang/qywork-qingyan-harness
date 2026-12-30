/** RunStatusBar 的流动色、实际宽度、数值滚动与全文提示。执行 node --test apps/web/tests/check-run-status.mjs。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, webkit } from 'playwright'
import { build } from 'vite'
import solid from 'vite-plugin-solid'

const { output } = await build({
  root: fileURLToPath(new URL('../', import.meta.url)),
  configFile: false,
  plugins: [solid()],
  build: {
    target: 'es2022',
    write: false,
    rollupOptions: {
      input: fileURLToPath(new URL('run-status.tsx', import.meta.url)),
      output: { inlineDynamicImports: true },
    },
  },
})

async function flowColors() {
  const block = document.querySelector('.run-strip:not(.done) .run-galaxy > span')
  const done = document.querySelector('.run-strip.done .run-galaxy > span')
  const animation = block.getAnimations().find((a) => a.animationName === 'run-blocks')
  animation.pause()
  await animation.ready
  const duration = animation.effect.getTiming().duration
  return ['#3b82f6', '#16a34a', null].map((flow) => {
    window.setFlow(flow)
    const live = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6].map((phase) => {
      animation.currentTime = duration * phase
      return getComputedStyle(block).backgroundColor
    })
    return { live, done: getComputedStyle(done).backgroundImage }
  })
}

function measure({ width, scale, cost }) {
  window.setReadout(width, scale, cost)
  const rect = (el) => el.getBoundingClientRect()
  return Array.from(document.querySelectorAll('.run-strip'), (bar) => {
    const values = bar.querySelector('.run-values')
    const label = values.nextElementSibling
    const { left, right, width: visible } = rect(label)
    const gap = left - rect(values).right
    values.scrollLeft = values.scrollWidth
    const end = rect(values.lastElementChild).right
    const stationary = rect(label).left === left
    values.scrollLeft = 0
    return {
      width: rect(bar.closest('.main, .side-panel')).width,
      height: rect(bar).height,
      font: Number.parseFloat(getComputedStyle(label).fontSize),
      cost: !!values.querySelector('.run-cost'),
      text: label.textContent,
      visible,
      clipped: label.scrollWidth > label.clientWidth,
      ellipsis: getComputedStyle(label).textOverflow === 'ellipsis',
      inside: gap > 0 && right <= rect(bar).right && rect(bar).top === rect(label).top,
      scrollable: getComputedStyle(values).overflowX === 'auto',
      reachable: stationary && values.clientWidth > 0 && end <= rect(values).right + 1,
    }
  })
}

for (const engine of [chromium, webkit]) {
  test(`${engine.name()}：读数条跟随流动色，数值独立滚动，右侧短状态完整，长原因可查看`, async (t) => {
    const browser = await engine.launch()
    t.after(() => browser.close())
    for (const mobile of [true, false]) {
      const widths = mobile ? [320, 360, 390, 711] : [337, 380, 480]
      const page = await browser.newPage({
        isMobile: mobile,
        hasTouch: mobile,
        viewport: { width: mobile ? 320 : 1440, height: 780 },
      })
      await page.route('http://localhost/', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div></html>',
        }),
      )
      await page.goto('http://localhost/')
      await page.addStyleTag({ content: output.find((f) => f.fileName.endsWith('.css')).source })
      await page.addScriptTag({
        type: 'module',
        content: output.find((f) => f.type === 'chunk').code,
      })
      await page.waitForFunction(() => !!window.setReadout)
      const [blue, green, defaults] = await page.evaluate(flowColors)
      assert.equal(blue.live[2], 'rgb(59, 130, 246)')
      assert.equal(green.live[2], 'rgb(22, 163, 74)')
      assert.equal(defaults.live[2], 'rgb(139, 92, 246)')
      assert(blue.live.every((color, i) => color !== green.live[i]))
      assert.notEqual(blue.done, green.done)
      for (const width of widths) {
        if (mobile) await page.setViewportSize({ width, height: 780 })
        for (const scale of [1, 1.3]) {
          for (const cost of [false, true]) {
            const rows = await page.evaluate(measure, { width, scale, cost })
            const context = `${width}px ${scale * 100}% ${cost ? '有' : '无'}金额`
            assert.deepEqual(
              rows.map((r) => r.text),
              [
                '正在执行…',
                '等待用户回复',
                '已中断',
                '模型执行出错，多次重复，已暂停',
                'HTTP 502 网关错误',
                '服务进程退出',
              ],
            )
            for (const row of rows) {
              const info = `${context} ${JSON.stringify(row)}`
              assert.equal(row.width, width, info)
              assert.equal(row.cost, cost && row.text !== '服务进程退出', info)
              assert.equal(row.height, 16, info)
              assert.equal(row.font, 11 * scale, info)
              assert(row.inside && row.scrollable && row.reachable, info)
              if (row === rows[3]) assert(row.ellipsis && row.visible >= 6 * row.font, info)
              else assert(!row.clipped, info)
            }
            t.diagnostic(
              `${context} 运行、等待、长原因宽度：${[0, 1, 3].map((i) => rows[i].visible.toFixed(2)).join(' / ')} px`,
            )
          }
        }
        if (width !== widths[0]) continue
        const tip = page.locator('.tooltip.show')
        for (const [text, full] of [
          ['模型执行出错，多次重复，已暂停', '模型执行出错，多次重复，已暂停'],
          ['HTTP 502 网关错误', 'HTTP 502 网关错误：HTTP 502'],
        ]) {
          const reason = page.getByText(text, { exact: true })
          if (mobile) await reason.tap()
          else await reason.hover()
          assert.equal(await tip.textContent({ timeout: 3000 }), full)
          if (mobile) await page.touchscreen.tap(12, 500)
          else await page.mouse.move(12, 500)
          await tip.waitFor({ state: 'hidden' })
        }
      }
      await page.close()
    }
  })
}
