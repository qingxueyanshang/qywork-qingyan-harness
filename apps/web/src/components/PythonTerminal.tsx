/** 安卓本机的 Python 交互解释器。标准输入按行提交，输出是纯文本，不解析终端控制序列。 */
import { createEffect, createRoot, createSignal, Show } from 'solid-js'
import { isLocalExecution, targetFeatures } from '../lib/devices/features.ts'
import { androidHost } from '../lib/devices/target.ts'
import { client } from '../lib/store/client.ts'
import { holdPanelTab, workspace } from '../lib/store/ui.ts'

const path = '/api/python/terminal'
export function hasPythonTerminal() {
  return androidHost && isLocalExecution() && targetFeatures().mobilePython === true
}

function createConsole(owner: string) {
  const [text, setText] = createSignal('')
  const [current, setCurrent] = createSignal('')
  const [status, setStatus] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [closed, setClosed] = createSignal(false)
  const [opening, setOpening] = createSignal(false)
  let active: AbortController | undefined
  const allowed = () => hasPythonTerminal() && !!owner && workspace()?.id === owner
  const append = (chunk: string) => setText((value) => (value + chunk).slice(-1024 * 1024))
  function close() {
    active?.abort()
    active = undefined
    setCurrent('')
    setBusy(false)
    setOpening(false)
  }
  async function open() {
    close()
    if (!allowed()) {
      setStatus('请在项目所在设备使用')
      return
    }
    const run = new AbortController()
    active = run
    setClosed(false)
    setOpening(true)
    setText('')
    setStatus('正在启动 Python')
    try {
      const response = await client.raw(path, { method: 'POST', signal: run.signal })
      if (!response.ok || !response.body) throw new Error('本机隔离 Python 不可用')
      const reader = response.body.getReader()
      let pending = ''
      const decoder = new TextDecoder()
      for (;;) {
        const { done, value } = await reader.read()
        if (run.signal.aborted) return
        if (done) throw new Error('Python 连接已断开')
        pending += decoder.decode(value, { stream: true })
        const frames = pending.split('\n')
        pending = frames.pop()!
        for (const line of frames) {
          if (!line) continue
          const event = JSON.parse(line)
          if (event.error) throw new Error(event.error)
          if (event.id) {
            setCurrent(event.id)
            setOpening(false)
            setStatus('')
          }
          if (typeof event.text === 'string') append(event.text)
          if (typeof event.exitCode === 'number') {
            setStatus(`已退出，退出码 ${event.exitCode}`)
            return
          }
        }
      }
    } catch (error) {
      if (!run.signal.aborted)
        setStatus(error instanceof Error ? error.message : 'Python 连接已断开')
    } finally {
      if (active === run) close()
    }
  }
  async function send(action: 'write' | 'stop' | 'end', line = '') {
    const run = active
    const id = current()
    if (!run || !id || busy() || (closed() && action !== 'stop')) return
    if (!allowed()) {
      close()
      setStatus('项目已切换')
      return
    }
    setBusy(true)
    if (action === 'write') append(`${line}\n`)
    else setClosed(true)
    try {
      await client.api(`${path}/input`, {
        method: 'POST',
        body: JSON.stringify({ id, action, ...(action === 'write' ? { text: `${line}\n` } : {}) }),
        signal: run.signal,
      })
    } catch {
      if (active === run) {
        close()
        setStatus('Python 连接已断开')
      }
    } finally {
      if (active === run) setBusy(false)
    }
  }
  void open()
  return { text, status, busy, current, closed, opening, open, close, send }
}

// 页签移出文档时仍保留输出；只在关闭、切换项目或宿主失效时释放进程。
const consoles = new Map<string, ReturnType<typeof createConsole>>()
export function PythonTerminal(props: { id: string }) {
  const id = props.id
  const owner = workspace()?.id ?? ''
  const session =
    consoles.get(id) ??
    createRoot((release) => {
      const terminal = createConsole(owner)
      consoles.set(id, terminal)
      const dispose = () => {
        terminal.close()
        consoles.delete(id)
        release()
      }
      holdPanelTab(id, dispose)
      createEffect(() => {
        if (!hasPythonTerminal() || workspace()?.id !== owner) dispose()
      })
      return terminal
    })
  let output!: HTMLPreElement
  let input!: HTMLInputElement
  createEffect(() => {
    session.text()
    output.scrollTop = output.scrollHeight
  })
  return (
    <div class="terminal-panel">
      <pre
        ref={output}
        class="term-slot"
        style={{
          overflow: 'auto',
          'white-space': 'pre-wrap',
          'overflow-wrap': 'anywhere',
          margin: 0,
        }}
      >
        {session.text()}
      </pre>
      <form
        class="term-foot"
        onSubmit={(e) => {
          e.preventDefault()
          if (session.current() && !session.busy()) {
            void session.send('write', input.value)
            input.value = ''
          }
        }}
      >
        <Show
          when={session.current()}
          fallback={
            <>
              <span>{session.status()}</span>
              <Show when={hasPythonTerminal() && !session.opening()}>
                <button class="btn-ghost" type="button" onClick={() => void session.open()}>
                  重开
                </button>
              </Show>
            </>
          }
        >
          <input
            ref={input}
            disabled={session.closed()}
            aria-label="Python 标准输入"
            placeholder="Python"
            style={{ flex: 1, 'min-width': 0 }}
            autocapitalize="off"
            autocomplete="off"
            spellcheck={false}
          />
          <button class="btn-ghost" type="submit" disabled={session.busy() || session.closed()}>
            发送
          </button>
          <button
            class="btn-ghost"
            type="button"
            disabled={session.busy() || session.closed()}
            onClick={() => void session.send('end')}
          >
            结束输入
          </button>
          <button
            class="btn-ghost"
            type="button"
            disabled={session.busy()}
            onClick={() => void session.send('stop')}
          >
            停止
          </button>
        </Show>
      </form>
    </div>
  )
}
