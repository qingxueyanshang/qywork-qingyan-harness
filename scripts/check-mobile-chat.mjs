/** 手机会话的输入框、正文和进度条在浏览器布局中的相对位置。执行 node --test scripts/check-mobile-chat.mjs。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright'

const css = ['tokens', 'base', 'app/shell', 'app/transcript', 'app/composer', 'app/utility']
  .map((file) =>
    readFileSync(new URL(`../apps/web/src/styles/${file}.css`, import.meta.url), 'utf8'),
  )
  .join('\n')

for (const engine of [webkit, chromium]) {
  test(`${engine.name()}：发送长消息时展开按钮出现前后气泡高度不变`, async (t) => {
    const browser = await engine.launch()
    t.after(() => browser.close())
    const page = await browser.newPage()
    await page.setContent(`<style>${css}</style>
      <div class="row user"><div class="user-col">
        <div class="bubble"><div class="user-bubble-viewport"><div class="user-bubble-copy"></div></div></div>
      </div></div>`)
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 780 })
      for (const lines of [1, 6, 7, 12]) {
        const [first, settled] = await page.locator('.bubble').evaluate((bubble, count) => {
          bubble.style.setProperty('--user-message-preview-height', '126px')
          bubble.querySelector('.user-bubble-copy').textContent = Array(count)
            .fill('测试消息')
            .join('\n')
          const height = () => bubble.getBoundingClientRect().height
          const initial = height()
          if (count > 6) {
            bubble.classList.add('collapsible')
            bubble.insertAdjacentHTML(
              'beforeend',
              '<button class="user-bubble-toggle">展开全部</button>',
            )
          }
          const result = height()
          bubble.querySelector('button')?.remove()
          bubble.classList.remove('collapsible')
          return [initial, result]
        }, lines)
        assert.equal(first, settled, `${width}px，${lines} 行`)
        if (lines <= 6) assert(first < 143)
      }
    }
  })

  test(`${engine.name()}：手机端输入框随换行伸缩，状态条悬浮不压缩滚动正文`, async (t) => {
    const browser = await engine.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({
      viewport: { width: 390, height: 780 },
      isMobile: true,
      hasTouch: true,
    })
    await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>
      <div class="app"><header class="topbar"></header><main class="main">
        <div class="conversation-scroll transcript"><div class="conversation-stream-inner transcript-inner">
          <article style="height:3000px">正文</article>
        </div></div>
        <div class="composer-wrap"><div class="composer-body">
          <div class="composer-field"><textarea class="composer-input" rows="1" oninput="this.parentElement.dataset.text=this.value"></textarea></div>
        </div></div>
      </main></div>`)
    const field = page.locator('textarea')
    const height = () => field.evaluate((el) => el.clientHeight)
    const initial = await height()
    await field.fill('第一行\n第二行\n')
    assert((await height()) > initial)
    await field.fill('测试\n'.repeat(30))
    assert.equal(await height(), 200)
    await field.fill('')
    assert.equal(await height(), initial)

    const scroll = page.locator('.transcript')
    const before = await scroll.boundingBox()
    const bottom = () =>
      scroll.evaluate((el) => {
        el.scrollTop = el.scrollHeight
        return el.querySelector('article').getBoundingClientRect().bottom
      })
    const atRest = await bottom()
    await page.locator('.composer-wrap').evaluate((el) => {
      el.insertAdjacentHTML(
        'afterbegin',
        '<div class="run-status"><div class="changes-chip">已完成 1 / 2</div></div>',
      )
    })
    assert.equal(await bottom(), atRest)
    const chip = await page.locator('.changes-chip').boundingBox()
    assert(atRest <= chip.y)
    const after = await scroll.boundingBox()
    assert.equal(after.height, before.height)
    for (const top of [240, 1780, 720]) {
      await scroll.evaluate((el, y) => {
        el.scrollTop = y
      }, top)
      assert.equal(await scroll.evaluate((el) => el.scrollTop), top)
    }
  })
}
