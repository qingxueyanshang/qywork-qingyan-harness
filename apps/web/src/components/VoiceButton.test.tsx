/** 覆盖语音错误提示的有效期、重试与识别结果的提交边界。 */
import { afterAll, beforeAll, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { SpeechRecognitionLike } from '../lib/store/index.ts'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})
afterAll(async () => {
  delete (globalThis as { SpeechRecognition?: unknown }).SpeechRecognition
  await GlobalRegistrator.unregister()
})

type ResultEvent = Parameters<NonNullable<SpeechRecognitionLike['onresult']>>[0]

function click(button: HTMLButtonElement) {
  const event = new MouseEvent('click', { bubbles: true })
  const delegated = (button as unknown as { $$click?: (event: MouseEvent) => void }).$$click
  if (delegated) {
    delegated.call(button, event)
    return
  }
  button.dispatchEvent(event)
}

class RecognitionStub implements SpeechRecognitionLike {
  static latest: RecognitionStub | null = null

  lang = ''
  interimResults = false
  continuous = false
  starts = 0
  stops = 0
  aborts = 0
  onresult: SpeechRecognitionLike['onresult'] = null
  onerror: SpeechRecognitionLike['onerror'] = null
  onend: SpeechRecognitionLike['onend'] = null

  constructor() {
    RecognitionStub.latest = this
  }

  start() {
    this.starts++
  }

  stop() {
    this.stops++
  }

  abort() {
    this.aborts++
  }
}

async function mount() {
  // 其他 DOM 测试会注册与注销各自的 happy-dom 全局对象；此处显式重设属性描述符，
  // 避免沿用旧 window 上的转发属性导致赋值无效。
  Object.defineProperty(globalThis, 'SpeechRecognition', {
    configurable: true,
    writable: true,
    value: RecognitionStub,
  })
  const { render } = await import('solid-js/web')
  const { VoiceButton } = await import('./VoiceButton.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  let text = ''
  let submitStop = () => {}
  const dispose = render(
    () => (
      <VoiceButton
        draft=""
        onText={(next) => {
          text = next
        }}
        bindSubmitStop={(stop) => {
          submitStop = stop
        }}
      />
    ),
    host as unknown as HTMLElement,
  )
  const button = host.querySelector('button') as HTMLButtonElement
  click(button)
  const recognition = RecognitionStub.latest
  if (!recognition) throw new Error('未创建语音识别实例')
  return {
    button,
    dispose: () => {
      dispose()
      host.remove()
    },
    recognition,
    submitStop,
    text: () => text,
  }
}

function result(transcript: string): ResultEvent {
  return {
    resultIndex: 0,
    results: Object.assign([{ isFinal: false, 0: { transcript } }], { length: 1 }),
  }
}

describe('语音输入的错误提示', () => {
  test('在当前页自动清除提示、错误样式和按钮说明，不改变已有文字', async () => {
    const { button, dispose, recognition, text } = await mount()
    try {
      jest.useFakeTimers()
      recognition.onresult?.(result('保留的文字'))
      recognition.onerror?.({ error: 'not-allowed' })
      recognition.onend?.()
      expect(button.getAttribute('aria-pressed')).toBe('false')
      expect(button.classList.contains('bad')).toBe(true)
      jest.advanceTimersByTime(4999)
      const label = button.parentElement?.querySelector('.voice-error')
      expect(label?.textContent).toBe('麦克风不可用')
      expect(button.parentElement?.dataset.tip).toBe(label?.textContent)
      jest.advanceTimersByTime(1)
      expect(button.parentElement?.querySelector('.voice-error')).toBeNull()
      expect(button.classList.contains('bad')).toBe(false)
      expect(button.parentElement?.dataset.tip).toBeUndefined()
      expect(button.getAttribute('aria-label')).toBe('语音输入')
      expect(button.dataset.tip).toBe('语音输入')
      expect(text()).toBe('保留的文字')
    } finally {
      dispose()
      jest.useRealTimers()
    }
  })

  test('启动异常也会结束录音状态，切换会话时清除计时器', async () => {
    const { button, dispose, recognition } = await mount()
    const start = RecognitionStub.prototype.start
    try {
      jest.useFakeTimers()
      recognition.onend?.()
      RecognitionStub.prototype.start = () => {
        throw new Error('start failed')
      }
      click(button)
      expect(button.getAttribute('aria-pressed')).toBe('false')
      expect(button.parentElement?.textContent).toBe('无法启动语音识别')
      dispose()
      // 先处理测试文档卸载节点产生的即时任务，语音提示的计时器此时不应存在。
      jest.advanceTimersByTime(1)
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      RecognitionStub.prototype.start = start
      jest.useRealTimers()
    }
  })

  test('重试清除旧提示，迟到的事件和旧计时器不影响再次失败及后续识别', async () => {
    const { button, dispose, recognition, text } = await mount()
    try {
      jest.useFakeTimers()
      recognition.onerror?.({ error: 'no-speech' })
      jest.advanceTimersByTime(3000)
      click(button)
      const retry = RecognitionStub.latest!
      expect(button.parentElement?.querySelector('.voice-error')).toBeNull()
      recognition.onend?.()
      expect(button.getAttribute('aria-pressed')).toBe('true')
      retry.onerror?.({ error: 'no-speech' })
      jest.advanceTimersByTime(2000)
      expect(button.parentElement?.textContent).toBe('未检测到语音输入')
      jest.advanceTimersByTime(3000)
      expect(button.parentElement?.querySelector('.voice-error')).toBeNull()
      click(button)
      retry.onerror?.({ error: 'network' })
      RecognitionStub.latest?.onresult?.(result('重试成功'))
      expect(text()).toBe('重试成功')
      expect(button.classList.contains('recording')).toBe(true)
      expect(button.classList.contains('bad')).toBe(false)
    } finally {
      dispose()
      jest.useRealTimers()
    }
  })
})

describe('语音输入的停止边界', () => {
  test('点击麦克风停止时调用 stop，保留浏览器随后送达的最终识别结果', async () => {
    const { button, dispose, recognition } = await mount()

    click(button)

    expect(recognition.stops).toBe(1)
    expect(recognition.aborts).toBe(0)
    dispose()
  })

  test('提交时立即调用 abort，迟到的识别结果不会重新填入已清空的草稿', async () => {
    const { button, dispose, recognition, submitStop, text } = await mount()
    const lateResult = recognition.onresult

    submitStop()
    lateResult?.(result('迟到的半句话'))

    expect(recognition.aborts).toBe(1)
    expect(recognition.stops).toBe(0)
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(text()).toBe('')
    dispose()
  })
})
