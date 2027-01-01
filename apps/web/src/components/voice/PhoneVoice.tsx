import { createEffect, createSignal, onCleanup, onMount, Show } from 'solid-js'
import { remoteTarget } from '../../lib/devices/target.ts'
import { cloudState } from '../../lib/store/cloud.ts'
import { isLocalExecution, switchingDevice } from '../../lib/store/devices.ts'
import { activeModel, activeModelRow, state, workspace } from '../../lib/store/index.ts'
import { IconHeadset, IconImage, IconMic } from '../Icons.tsx'
import { waitForVoiceReply } from './events.ts'
import { ImageReview } from './ImageReview.tsx'

export interface VoiceInput {
  draft: string
  onText: (next: string) => void
  bindSubmitStop?: (stop: () => void) => void
  phone?: {
    conversation: string
    blocked: boolean
    send: (text: string, requestId: string, image?: string) => boolean
    attach: (file: File) => Promise<string | undefined>
  }
}

interface Capabilities {
  dictation: boolean
  call: boolean
  screen: boolean
}
export type VoiceBridge = (request: {
  op:
    | 'capabilities'
    | 'start'
    | 'stop'
    | 'abort'
    | 'interrupt'
    | 'claim'
    | 'speak'
    | 'screen'
    | 'endScreen'
  session?: string
  mode?: 'call' | 'dictation'
  target?: string
  utterance?: string
  text?: string
}) => Promise<Capabilities | boolean>

interface PhoneEvent {
  session: string
  kind:
    | 'ready'
    | 'partial'
    | 'final'
    | 'barge'
    | 'muted'
    | 'ended'
    | 'handoff'
    | 'error'
    | 'frame'
    | 'screenEnded'
  text?: string
  utterance?: string
}

function owner(conversation: string | undefined) {
  const project = workspace()
  const item = state.conversations.find((c) => c.id === conversation)
  if (
    !project ||
    !item ||
    item.id !== state.activeConversation ||
    item.workspaceId !== project.id ||
    item.parentConversationId ||
    item.source ||
    switchingDevice() ||
    state.connection !== 'ready'
  )
    return null
  const account = cloudState()
  if (!account || (account.state === 'signed_in' && !account.accountId?.trim())) return null
  const model = activeModel()
  const row = activeModelRow()
  const device = remoteTarget?.name ?? '本机'
  return {
    key: JSON.stringify([
      account.state,
      account.state === 'signed_in' ? [account.deviceId, account.accountId] : null,
      remoteTarget?.deviceId,
      project.id,
      item.id,
      model?.provider,
      model?.model,
    ]),
    label: `${device} · ${project.name} / ${item.title || '新对话'}`,
    vision: row?.vision === true && !row.delisted,
    model: row?.label ?? model?.model ?? '',
    conversation: item.id,
  }
}

type Target = NonNullable<ReturnType<typeof owner>>
interface Interaction {
  session: string
  target: Target
  mode: 'call' | 'dictation' | 'screen'
  ready: boolean
  base: string
  muted: boolean
  last: string | null
}

/** 原生栏持有静音、结束和本机接管。网页仅在同一目标仍有效时消费该次回执。 */
export function PhoneVoice(props: { input: VoiceInput; bridge: VoiceBridge }) {
  const [caps, setCaps] = createSignal<Capabilities>()
  const [active, setActive] = createSignal<Interaction>()
  const [subtitle, setSubtitle] = createSignal('')
  const [error, setError] = createSignal('')
  const [preview, setPreview] = createSignal<{ target: Target; source?: Blob }>()
  const target = () => owner(props.input.phone?.conversation)
  const local = isLocalExecution()
  let closed = false
  let cancelReply: (() => void) | undefined
  let errorTimer: ReturnType<typeof setTimeout> | undefined
  let image: { key: string; path?: string } | undefined
  const fail = (reason: unknown) => {
    if (closed) return
    clearTimeout(errorTimer)
    setError(reason instanceof Error ? reason.message : String(reason))
    errorTimer = setTimeout(() => setError(''), 5000)
  }
  const owns = (session: Interaction) =>
    !closed && active() === session && session.target.key === target()?.key
  const end = (notify = true) => {
    const previous = active()
    if (previous?.mode === 'call') image = undefined
    setActive(undefined)
    setSubtitle('')
    cancelReply?.()
    cancelReply = undefined
    if (previous && notify)
      void props
        .bridge({
          op: previous.mode === 'screen' ? 'endScreen' : 'abort',
          session: previous.session,
        })
        .catch(fail)
  }
  const invalidate = () => {
    end()
    image = undefined
    setPreview(undefined)
  }
  createEffect(() => {
    const next = target()
    const current = active()
    const selected = preview()
    if (
      (current &&
        (current.target.key !== next?.key || (current.mode === 'screen' && !next.vision))) ||
      (selected && (selected.target.key !== next?.key || !next.vision))
    )
      invalidate()
    if (image && (image.key !== next?.key || !next.vision)) image = undefined
  })
  props.input.bindSubmitStop?.(() => {
    image = undefined
    const current = active()
    if (!current) return
    if (current.mode === 'dictation' || (current.mode === 'call' && !current.ready)) return end()
    if (current.mode === 'call') {
      current.last = null
      cancelReply?.()
      setSubtitle('')
      void props.bridge({ op: 'interrupt', session: current.session }).catch((reason) => {
        if (owns(current)) {
          end()
          fail(reason)
        }
      })
    }
  })

  const start = (mode: Interaction['mode']) => {
    const selected = target()
    if (
      !selected ||
      document.hidden ||
      active() ||
      props.input.phone?.blocked ||
      (mode === 'screen' && !selected.vision)
    )
      return
    const current: Interaction = {
      session: crypto.randomUUID(),
      target: selected,
      mode,
      base: props.input.draft,
      muted: false,
      ready: false,
      last: null,
    }
    setActive(current)
    setError('')
    setPreview(undefined)
    const command = mode === 'screen' ? { op: 'screen' as const } : { op: 'start' as const, mode }
    void props
      .bridge({
        ...command,
        session: current.session,
        target: mode === 'screen' ? `${selected.label} · ${selected.model}` : selected.label,
      })
      .catch((reason) => {
        if (owns(current)) {
          end(false)
          fail(reason)
        }
      })
  }

  const submit = async (current: Interaction, utterance: string, text: string) => {
    if (current.last === utterance) return
    current.last = utterance
    const session = current.session
    const allowed = await props.bridge({ op: 'claim', session, utterance, text })
    if (
      allowed !== true ||
      !owns(current) ||
      current.muted ||
      current.last !== utterance ||
      document.hidden
    )
      return
    const phone = props.input.phone
    if (!phone) return
    const shot = image?.key === current.target.key && target()?.vision ? image.path : undefined
    cancelReply?.()
    cancelReply = waitForVoiceReply({
      conversation: current.target.conversation,
      requestId: utterance,
      speak: (answer) => {
        if (owns(current) && !current.muted && !document.hidden)
          void props.bridge({ op: 'speak', session, utterance, text: answer }).catch((reason) => {
            if (owns(current)) fail(reason)
          })
      },
      rejected: () => {
        if (owns(current)) end()
      },
    })
    if (phone.blocked || !phone.send(text, utterance, shot)) {
      if (owns(current)) {
        const draft = props.input.draft
        props.input.onText(draft ? `${draft}\n\n${text}` : text)
        end()
        fail('语句未发送')
      }
      return
    }
    image = undefined
    setSubtitle('')
  }

  const receive = (e: Event) => {
    const message = (e as CustomEvent<PhoneEvent>).detail
    const current = active()
    if (!current || !message || message.session !== current.session || !owns(current)) return
    const text = message.text ?? ''
    if (
      message.kind === 'ended' ||
      message.kind === 'handoff' ||
      message.kind === 'error' ||
      message.kind === 'screenEnded'
    ) {
      end(false)
      if (text) fail(text)
      return
    }
    if (current.mode === 'screen') {
      if (message.kind === 'frame' && text && target()?.vision && !document.hidden) {
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
        setPreview({ target: current.target, source: new Blob([bytes], { type: 'image/jpeg' }) })
      }
      return
    }
    if (message.kind === 'ready') {
      if (document.hidden) return end()
      current.ready = true
      return
    }
    if (!current.ready || document.hidden) return
    if (message.kind === 'barge' || message.kind === 'muted') {
      cancelReply?.()
      current.last = null
      setSubtitle('')
      if (message.kind === 'muted') current.muted = text === 'true'
      return
    }
    if (current.muted || (message.kind !== 'partial' && message.kind !== 'final')) return
    if (current.mode === 'dictation' && props.input.draft !== current.base) return end()
    if (message.kind === 'partial') return setSubtitle(text)
    if (current.mode === 'dictation') {
      props.input.onText(current.base + text)
      end(false)
    } else if (text.trim() && message.utterance)
      void submit(current, message.utterance, text.trim()).catch((reason) => {
        if (owns(current)) {
          end()
          fail(reason)
        }
      })
  }

  onMount(() => {
    const visibility = () => {
      const current = active()
      // 系统选择器和明确授权的共享由原生层决定结束时刻，普通收音不得随页面恢复。
      if (!document.hidden) return
      image = undefined
      if (current?.ready && current.mode !== 'screen') end()
      if (preview()?.source) setPreview(undefined)
    }
    window.addEventListener('qywork-voice', receive)
    window.addEventListener('pagehide', invalidate)
    document.addEventListener('visibilitychange', visibility)
    void props
      .bridge({ op: 'capabilities' })
      .then((value) => {
        if (!closed && typeof value === 'object') setCaps(value)
      })
      .catch(() => setCaps(undefined))
    onCleanup(() => {
      closed = true
      window.removeEventListener('qywork-voice', receive)
      window.removeEventListener('pagehide', invalidate)
      document.removeEventListener('visibilitychange', visibility)
      clearTimeout(errorTimer)
      invalidate()
    })
  })
  const dictating = () => active()?.mode === 'dictation'
  const allowImage = () => local && target()?.vision && caps()?.screen
  return (
    <Show when={target() && (caps()?.dictation || allowImage())}>
      <span class="voice-wrap">
        <Show when={error()}>
          <span class="voice-error truncate" data-tip={error()}>
            {error()}
          </span>
        </Show>
        <Show when={subtitle()}>
          <span class="truncate" aria-live="polite">
            {subtitle()}
          </span>
        </Show>
        <Show when={caps()?.dictation && (!active() || dictating())}>
          <button
            type="button"
            class="icon-btn"
            classList={{ recording: dictating() }}
            aria-label={dictating() ? '停止语音输入' : '语音输入'}
            aria-pressed={dictating()}
            disabled={!dictating() && props.input.phone?.blocked}
            onClick={() => {
              const current = active()
              if (current)
                void props.bridge({ op: 'stop', session: current.session }).catch((reason) => {
                  if (owns(current)) {
                    end()
                    fail(reason)
                  }
                })
              else start('dictation')
            }}
          >
            <IconMic size={15} />
          </button>
        </Show>
        <Show when={!active() && local && caps()?.call && target()?.model}>
          <button
            type="button"
            class="icon-btn"
            aria-label="通话"
            data-tip="通话"
            disabled={props.input.phone?.blocked}
            onClick={() => start('call')}
          >
            <IconHeadset size={15} />
          </button>
        </Show>
        <Show when={!active() && allowImage()}>
          <button
            type="button"
            class="icon-btn"
            aria-label="共享画面"
            data-tip="共享画面"
            disabled={props.input.phone?.blocked}
            onClick={() => {
              const selected = target()
              if (selected?.vision) setPreview({ target: selected })
            }}
          >
            <IconImage size={15} />
          </button>
        </Show>
      </span>
      <Show when={preview()} keyed>
        {(selected) => (
          <ImageReview
            source={selected.source}
            target={`${selected.target.label} · ${selected.target.model}`}
            cancel={() => setPreview(undefined)}
            screen={() => start('screen')}
            accept={(file, forCall) => {
              if (
                preview() !== selected ||
                selected.target.key !== target()?.key ||
                !target()?.vision ||
                document.hidden ||
                props.input.phone?.blocked
              )
                return
              // 上传开始就绑定本次选择；切号再切回同一项目也不能恢复旧许可。
              const ticket = { key: selected.target.key }
              image = forCall ? ticket : undefined
              setPreview(undefined)
              void props.input.phone
                ?.attach(file)
                .then((path) => {
                  if (
                    closed ||
                    !path ||
                    ticket !== image ||
                    selected.target.key !== target()?.key ||
                    !target()?.vision
                  )
                    return
                  image = { ...ticket, path }
                })
                .catch(fail)
            }}
            call={caps()?.call === true}
          />
        )}
      </Show>
    </Show>
  )
}
