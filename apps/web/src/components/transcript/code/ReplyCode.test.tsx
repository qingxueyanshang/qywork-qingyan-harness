/** 会话源码的流式解析、SVG 图片隔离与原文复制、文件链接及普通代码块。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { until } from '@qywork/core/until.test-helper'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(async () => GlobalRegistrator.unregister())

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 760">
  <defs>
    <style>.ink { stroke: #38444C; }</style>

    <!-- 手记纸张柔和肌理 -->
    <filter id="paper-grain"><feTurbulence baseFrequency="0.65"/></filter>
  </defs>
  <svg x="20"><text>湖畔 &amp; 风车</text></svg>
  <circle r="4"><animate attributeName="r" values="4;8;4" dur="2s" repeatCount="indefinite"/></circle>
</svg>`

async function mount(text: string, live = false) {
  const { render } = await import('solid-js/web')
  const { createSignal } = await import('solid-js')
  const { TranscriptRows } = await import('../TranscriptRows.tsx')
  const { copyCode } = await import('../../../App.tsx')
  const [running, setRunning] = createSignal(live)
  const [body, setBody] = createSignal(text)
  const host = document.createElement('div')
  document.body.append(host)
  host.addEventListener('click', copyCode)
  const dispose = render(
    () => <TranscriptRows items={[{ id: 'reply', kind: 'text', text: body() }]} live={running} />,
    host,
  )
  return {
    host,
    setBody,
    setRunning,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

test('空行和缩进不拆分独立 SVG，定稿后在消息内预览，源码、复制与下载使用完整原文', async () => {
  const { host, setBody, setRunning, dispose } = await mount(svg.slice(0, -6), true)
  try {
    expect(host.querySelectorAll('.code-block')).toHaveLength(1)
    expect(host.querySelector('code')?.textContent).toBe(svg.slice(0, -6))
    expect(host.querySelector('img')).toBeNull()
    setBody(svg)
    setRunning(false)
    expect(host.querySelectorAll('.svg-card')).toHaveLength(1)
    const image = host.querySelector('img')!
    expect(image.hidden).toBe(false)
    expect(image.src).toStartWith('blob:')
    expect(host.querySelector('filter, animate, style')).toBeNull()
    expect(host.querySelector('.svg-title')?.textContent).toContain('1200 × 760')
    host.querySelector<HTMLButtonElement>('.code-copy')!.click()
    expect(await navigator.clipboard.readText()).toBe(svg)
    const buttons = host.querySelectorAll<HTMLButtonElement>('.svg-modes button')
    buttons[1]!.click()
    expect(image.hidden).toBe(true)
    expect(host.querySelector('code')?.textContent).toBe(svg)
    const { highlightReady } = await import('../../../lib/markdown.ts')
    await until(() => highlightReady(), '源码高亮库加载')
    expect(host.querySelector('.hljs-tag')).not.toBeNull()
    expect(host.querySelector('code')?.textContent).toBe(svg)
    buttons[0]!.click()
    expect(image.hidden).toBe(false)
    const original = HTMLAnchorElement.prototype.click
    const createUrl = URL.createObjectURL
    let download: Promise<string> | undefined
    URL.createObjectURL = (blob) => {
      if (blob instanceof Blob) download = blob.text()
      return createUrl.call(URL, blob)
    }
    HTMLAnchorElement.prototype.click = function () {
      expect(this.download).toEndWith('.svg')
      expect(this.href).toStartWith('blob:')
    }
    try {
      host.querySelector<HTMLButtonElement>('[aria-label="下载 SVG"]')!.click()
      expect(await download).toBe(svg)
    } finally {
      HTMLAnchorElement.prototype.click = original
      URL.createObjectURL = createUrl
    }
    host.querySelector<HTMLButtonElement>('[aria-label="放大"]')!.click()
    expect(host.querySelector('dialog[open] img')).toBe(image)
    host.querySelector<HTMLButtonElement>('[aria-label="还原"]')!.click()
    await until(() => !host.querySelector('dialog img'), '还原预览')
    expect(host.querySelector('img')).toBe(image)
  } finally {
    dispose()
  }
})

test('长代码折叠不截断复制，展开状态跨流式更新与定稿保留，短代码不折叠', async () => {
  const raw = Array.from({ length: 18 }, (_, i) => `    print("第 ${i} 行 & 内容")`).join('\n')
  const prefix = '```js\nalert(1)\n```\n\n```python\n'
  const { host, setBody, setRunning, dispose } = await mount(prefix + raw, true)
  const toggle = () => host.querySelector<HTMLButtonElement>('.code-toggle')!
  try {
    expect(host.querySelectorAll('.code-block')).toHaveLength(2)
    expect(host.querySelectorAll('.code-toggle')).toHaveLength(1)
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(toggle().textContent).toContain('18 行')
    toggle().click()
    setBody(`${prefix}${raw}\n    pass\n\`\`\`\n\n结束`)
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    setRunning(false)
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    toggle().click()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    host.querySelectorAll<HTMLButtonElement>('.code-copy')[1]!.click()
    expect(await navigator.clipboard.readText()).toBe(`${raw}\n    pass`)
  } finally {
    dispose()
  }
})

test('围栏 SVG 与相邻段落共存；行内示例、普通源码和工作区链接不转为预览', async () => {
  const { host, dispose } = await mount(
    `示例 \`<svg/>\`\n\n\`\`\`svg\n<svg viewBox="0 0 30 40"><rect/></svg>\n\`\`\`\n\n**下一段**\n\n\`\`\`html\n<html><body>${svg}</body></html>\n\`\`\`\n\n[图](作品.svg) [文档](记录.docx) ![图片](照片.png)`,
  )
  try {
    expect(host.querySelectorAll('.svg-card')).toHaveLength(1)
    expect(host.querySelectorAll('img')).toHaveLength(1)
    expect(host.querySelector('strong')?.textContent).toBe('下一段')
    expect(Array.from(host.querySelectorAll('a'), (a) => a.getAttribute('href'))).toEqual([
      '作品.svg',
      '记录.docx',
      '照片.png',
    ])
    expect(host.querySelector('.code-body code')?.textContent).toBe(
      `<html><body>${svg}</body></html>`,
    )
  } finally {
    dispose()
  }
})

test('未闭合的源码仍能完整复制，HTML 文档仅显示为代码', async () => {
  for (const text of [
    svg.slice(0, -6),
    `<!DOCTYPE html>\n<html>\n\n    <body>\n${svg}\n    </body>\n</html>`,
  ]) {
    const { host, dispose } = await mount(text)
    try {
      expect(host.querySelector('img')).toBeNull()
      expect(host.querySelectorAll('pre')).toHaveLength(1)
      expect(host.querySelector('code')?.textContent).toBe(text)
    } finally {
      dispose()
    }
  }
})
