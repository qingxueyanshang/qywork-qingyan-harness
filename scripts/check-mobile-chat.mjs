/** 手机会话的输入框、正文和进度条在浏览器布局中的相对位置。执行 node --test scripts/check-mobile-chat.mjs。 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright'

const css = [
  'tokens',
  'base',
  'app/shell',
  'app/transcript',
  'app/composer',
  'pet-window',
  'app/utility',
]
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

  test(`${engine.name()}：停靠和拖离不改变运行标签的宽度、中线和读数位置`, async (t) => {
    const browser = await engine.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ isMobile: true, hasTouch: true })
    await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>
      <div class="app"><header class="topbar"></header><main class="main">
        <div class="conversation-scroll transcript"><div class="conversation-stream-inner transcript-inner">
          <article style="height:1200px">正文</article>
          <div class="run-strip"><span></span><span class="run-readout">
            <span class="run-values"><span class="run-metric">647.9s ↓266K ↑17K 命中 92%</span></span>
            <span class="run-live">正在执行…</span>
          </span></div>
        </div></div>
        <div class="composer-wrap">
          <div class="run-status"><div class="changes-chip">
            <button class="run-jump">已完成 3 / 5</button><span class="sep">·</span>
            <button class="run-jump">7 个文件<span class="add">+133</span><span class="del">-28</span></button>
          </div></div>
          <div class="composer-body" style="height:111px"></div>
        </div>
        <div class="petw-layer"><div class="petw-dock" style="width:172px;--pet-height:158px;--pet-trim:0px">
          <div class="petw-grab"></div>
        </div></div>
      </main></div>`)
    for (const width of [320, 375, 430, 712]) {
      await page.setViewportSize({ width, height: 812 })
      const [away, docked] = await page.evaluate(() => {
        const scroll = document.querySelector('.transcript')
        scroll.scrollTop = scroll.scrollHeight
        const pet = document.querySelector('.petw-dock')
        const input = document.querySelector('.composer-body').getBoundingClientRect()
        const layer = pet.parentElement.getBoundingClientRect()
        return [false, true].map((dock) => {
          pet.classList.toggle('docked', dock)
          pet.style.transform = `translate(${layer.width - 172}px, ${dock ? input.y - layer.top - 149 : 0}px)`
          const chip = document.querySelector('.changes-chip').getBoundingClientRect()
          const controls = Array.from(document.querySelectorAll('.run-live, .run-jump'))
          const grab = document.querySelector('.petw-grab').getBoundingClientRect()
          return {
            width: chip.width,
            top: chip.top,
            readout: document.querySelector('.run-strip').getBoundingClientRect().top,
            center: chip.x + chip.width / 2 - (input.x + input.width / 2),
            readable: controls.every((el) => {
              const r = el.getBoundingClientRect()
              const x = r.x + r.width / 2
              const y = r.y + r.height / 2
              const target =
                grab.left <= x && x < grab.right && grab.top <= y && y < grab.bottom ? pet : el
              return (
                el.clientWidth > 0 &&
                el.scrollWidth <= el.clientWidth &&
                target.contains(document.elementFromPoint(x, y))
              )
            }),
          }
        })
      })
      assert.deepEqual(docked, away)
      assert(
        Math.abs(docked.center) < 1 && docked.readable,
        `${width}px：${JSON.stringify(docked)}`,
      )
    }
  })

  test(`${engine.name()}：回看长回复时正文滚到输入框边缘，宠物与状态条不占整行`, async (t) => {
    const browser = await engine.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ isMobile: true, hasTouch: true })
    await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>
      <div class="app"><header class="topbar"></header><main class="main">
        <div class="conversation-scroll transcript"><div class="conversation-stream-inner transcript-inner">
          <article class="row assistant"><div class="prose markdown">${'<p>回看长回复，正文继续滚动。</p>'.repeat(100)}</div></article>
          <div class="run-strip done">已完成</div>
        </div></div>
        <div class="composer-wrap">
          <form class="composer"><div class="composer-rails"></div><div class="composer-body" style="height:111px"></div></form>
        </div>
        <div class="petw-layer"><div class="petw-dock perched docked" style="width:172px;--pet-height:158px;--pet-trim:50px">
          <div class="petw-grab"><span class="petw-badge">1</span></div>
        </div></div>
      </main></div>`)
    for (const width of [375, 712, 1280]) {
      await page.setViewportSize({ width, height: 812 })
      const layout = await page.evaluate(async () => {
        const scroll = document.querySelector('.transcript')
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect()
        const dock = document.querySelector('.petw-dock')
        await document.fonts.ready
        await new Promise(requestAnimationFrame)
        const body = rect('.composer-body')
        const layer = rect('.petw-layer')
        dock.style.transform = `translate(${body.right - layer.left - 160}px, ${body.top - layer.top - 149}px)`
        scroll.scrollTop = scroll.scrollHeight
        const pet = rect('.petw-grab')
        const end = rect('.run-strip').bottom
        scroll.scrollTop -= 350
        await new Promise(requestAnimationFrame)
        const hit = (x, y) => document.elementFromPoint(x, y)
        const left = hit(body.left + 50, body.top - 10)
        const right = hit(pet.left + 80, body.top - 30)
        return {
          gap: body.top - rect('.transcript').bottom,
          lastVisible: Math.abs(body.top - end - 36) < 1,
          reading: !!left.closest('.assistant'),
          floating: dock.contains(right),
        }
      })
      assert.deepEqual(
        layout,
        { gap: 0, lastVisible: true, reading: true, floating: true },
        `${width}px：${JSON.stringify(layout)}`,
      )
    }
  })

  test(`${engine.name()}：队列保持单行，显示、移开和关闭浮层不改变消息列表的布局`, async (t) => {
    const browser = await engine.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ isMobile: true, hasTouch: true })
    await page.setContent(`<meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>
      <div class="app"><header class="topbar"></header><main class="main">
        <div class="conversation-scroll transcript"><div class="conversation-stream-inner transcript-inner">
          <article style="height:1200px">正文</article><div class="row user">最后一条消息</div>
          <div class="run-strip"><span></span><span class="run-readout">
            <span class="run-values">78.3s ↓266K ↑17K 命中 90.25%</span><span class="run-live">等待响应…</span>
          </span></div>
        </div></div>
        <div class="composer-wrap">
          <div class="run-status"><div class="changes-chip"><button class="run-jump">已完成 8 / 10</button>
            <button class="run-jump">16 个文件 +229 −73</button></div></div>
          <form class="composer" style="--perch-rise:103px;--perch-inset:160px">
            <div class="composer-rails"><div class="followup-cards"><div class="followup-card">
              <span class="followup-label">调整</span><span class="followup-text truncate">[后台任务回执] 任务已完成</span>
              <div class="followup-actions"><button type="button" class="followup-act">加入队列</button>
                <button type="button" class="followup-act icon">改</button><button type="button" class="followup-act icon">删</button>
              </div>
            </div></div></div>
            <div class="composer-body"><div class="composer-field">
              <textarea rows="1" class="composer-input" oninput="this.parentElement.dataset.text=this.value"></textarea>
            </div><div class="composer-bar"><button type="button">发送</button></div></div>
          </form>
        </div>
        <div class="petw-layer"><div class="petw-dock docked perched" style="width:172px;--pet-height:158px;--pet-trim:46px">
          <div class="petw-grab"><span class="petw-badge">0/11</span></div>
        </div></div>
      </main></div>`)
    for (const [width, height] of [
      [375, 812],
      [320, 655],
      [712, 1139],
      [375, 405],
    ]) {
      await page.setViewportSize({ width, height })
      await page.locator('textarea').fill(height < 500 ? '多行草稿\n'.repeat(12) : '')
      const layout = await page.evaluate(() => {
        const rect = (selector) => document.querySelector(selector).getBoundingClientRect()
        const scroll = document.querySelector('.transcript')
        const body = rect('.composer-body')
        const layer = rect('.petw-layer')
        const dock = document.querySelector('.petw-dock')
        dock.style.transform = `translate(${layer.width - 172}px, ${body.top - layer.top - 149}px)`
        scroll.scrollTop = scroll.scrollHeight
        const chip = rect('.changes-chip')
        const end = rect('.run-strip').bottom
        const viewport = rect('.transcript')
        const message = rect('.row.user')
        const queue = rect('.composer-rails')
        const positions = () =>
          JSON.stringify(
            [
              '.transcript',
              '.row.user',
              '.run-strip',
              '.changes-chip',
              '.composer-rails',
              '.followup-actions',
              '.composer-body',
            ].map(rect),
          )
        const docked = positions()
        dock.style.transform = 'translate(0,-158px)'
        dock.classList.remove('docked')
        const moved = positions()
        const overlay = dock.parentElement
        overlay.remove()
        const hidden = positions()
        document.querySelector('.main').append(overlay)
        dock.classList.add('docked')
        scroll.scrollTop -= 30
        return {
          unchanged: docked === moved && moved === hidden,
          readable:
            end <= chip.top && message.bottom <= chip.top && message.top >= viewport.top - 1,
          separate: chip.bottom <= queue.top && viewport.bottom === queue.top,
          floating:
            rect('.run-strip').bottom > chip.top && rect('.row.user').bottom > message.bottom,
          queue:
            queue.width === body.width - 24 &&
            rect('.followup-card').height === 36 &&
            rect('.followup-text').width > 0,
          visible: body.bottom <= innerHeight && rect('.composer-input').height > 0,
          accessible: Array.from(document.querySelectorAll('button')).every((button) => {
            const r = button.getBoundingClientRect()
            return button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
          }),
        }
      })
      assert(Object.values(layout).every(Boolean), `${width}×${height}：${JSON.stringify(layout)}`)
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
