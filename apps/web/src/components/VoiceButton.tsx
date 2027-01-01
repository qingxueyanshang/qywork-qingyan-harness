import { createSignal, onCleanup, Show } from 'solid-js'
import { androidHost } from '../lib/devices/target.ts'
import { type SpeechRecognitionLike, speechRecognitionCtor } from '../lib/store/index.ts'
import { IconMic } from './Icons.tsx'
import { PhoneVoice, type VoiceBridge, type VoiceInput } from './voice/PhoneVoice.tsx'

const VOICE_ERROR_MS = 5_000

export function VoiceButton(props: VoiceInput) {
  if (androidHost) {
    const bridge = (globalThis as { __QYWORK_VOICE__?: VoiceBridge }).__QYWORK_VOICE__
    return bridge && props.phone ? <PhoneVoice input={props} bridge={bridge} /> : null
  }
  return <BrowserDictation {...props} />
}

/**
 * 网页听写。
 *
 * 不经过服务端，与模型无关：使用浏览器内置的 `SpeechRecognition`，识别结果直接是文字，
 * 拼接到草稿即可。后端没有 STT 链路，不要在后端查找。
 *
 * 无法取得 API 时不渲染。Tauri 的 WebView2 不一定提供该 API；特性检测不通过时整个按钮不显示，
 * 而不是渲染一个点击无响应的麦克风按钮：用户会反复点击而没有任何反馈。
 *
 * 中间结果同样写入草稿。`interimResults` 已开启，说话过程中即可看到文字。基线是开始录音时的草稿，
 * 已定稿的部分追加在其后；不记录基线时，每段中间结果都会覆盖用户已输入的文字。
 */
function BrowserDictation(props: VoiceInput) {
  const Ctor = speechRecognitionCtor()
  const [recording, setRecording] = createSignal(false)
  const [failure, setFailure] = createSignal('')
  let rec: SpeechRecognitionLike | null = null
  let base = ''
  let settled = ''
  let failureTimer: ReturnType<typeof setTimeout> | undefined

  const clearFailure = () => {
    clearTimeout(failureTimer)
    setFailure('')
  }

  const fail = (message: string) => {
    rec = null
    setRecording(false)
    setFailure(message)
    if (message) failureTimer = setTimeout(clearFailure, VOICE_ERROR_MS)
  }

  onCleanup(() => {
    clearTimeout(failureTimer)
    const active = rec
    rec = null
    active?.abort()
  })

  /*
   * 提交与按钮停止的语义不同：按钮停止需要接收最后一段定稿；提交已按当前草稿发出，
   * 此后到达的 onresult 不得重新填充已清空的输入框。`abort()` 同时立即释放
   * 麦克风，避免 continuous 模式继续占用设备。
   */
  const stopForSubmit = () => {
    clearFailure()
    const active = rec
    if (!active) return
    rec = null
    setRecording(false)
    try {
      active.abort()
    } catch {
      // 识别实例已自行结束时 abort 可能抛出异常，不得因此阻止发送。
    }
  }
  props.bindSubmitStop?.(stopForSubmit)

  const start = () => {
    if (!Ctor) return
    clearFailure()
    const r = new Ctor()
    r.lang = 'zh-CN'
    r.interimResults = true
    r.continuous = true
    base = props.draft
    settled = ''
    r.onresult = (e) => {
      if (rec !== r) return
      let interim = ''
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const result = e.results[i]
        if (!result) continue
        const text = result[0]?.transcript ?? ''
        if (result.isFinal) settled += text
        else interim += text
      }
      props.onText(base + settled + interim)
    }
    r.onerror = (e) => {
      if (rec === r) fail(errorLabel(e.error))
    }
    r.onend = () => {
      // 旧实例在提交后才触发 onend 时，不得清除此后新建的实例。
      if (rec !== r) return
      setRecording(false)
      rec = null
    }
    rec = r
    setRecording(true)
    try {
      r.start()
    } catch {
      if (rec === r) fail('无法启动语音识别')
    }
  }

  return (
    <Show when={Ctor}>
      <span class="voice-wrap" data-tip={failure() || undefined}>
        <button
          class="icon-btn"
          classList={{ recording: recording(), bad: !!failure() }}
          type="button"
          aria-pressed={recording()}
          aria-label={failure() || (recording() ? '停止语音输入' : '语音输入')}
          data-tip={failure() || (recording() ? '停止' : '语音输入')}
          onClick={() => (recording() ? rec?.stop() : start())}
        >
          <IconMic size={15} />
        </button>
        {/* 失败原因显示在按钮旁边，不放入全局提示条：它只与该按钮有关，
            而全局提示会遮挡用户正在输入的文字。 */}
        <Show when={failure()}>
          <span class="voice-error truncate">{failure()}</span>
        </Show>
      </span>
    </Show>
  )
}

/** 识别服务不区分用户拒绝与宿主权限限制，提示不推断拒绝来源。 */
function errorLabel(code: string): string {
  const map: Record<string, string> = {
    'not-allowed': '麦克风不可用',
    'service-not-allowed': '语音服务不可用',
    network: '无法连接语音服务',
    'no-speech': '未检测到语音输入',
    'audio-capture': '未找到麦克风',
    aborted: '',
  }
  return map[code] ?? `语音识别失败：${code}`
}
