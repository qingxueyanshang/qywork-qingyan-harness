/** 输入区的附件来源、传输与待发送附件。只有执行端可读的文件才能进入消息草稿。 */

import type { Attachment } from '@qywork/core'
import { attachmentTypeOf, baseNameOf, isInlineImage, mimeOf, toPosixPath } from '@qywork/core'
import { For, onCleanup, Show } from 'solid-js'
import { openDrop } from '../lib/files/drop.ts'
import { sessionSignal } from '../lib/session.ts'
import { isRemoteWorkspace, switchingDevice } from '../lib/store/devices.ts'
import {
  explainApiError,
  isDesktopShell,
  pickFiles,
  setState,
  state,
  uploadAttachment,
  workspace,
} from '../lib/store/index.ts'
import { AttachmentThumb } from './AttachmentThumb.tsx'
import { IconPlus, IconX } from './Icons.tsx'

export type SetPending = (
  next: Attachment[] | ((current: Attachment[]) => Attachment[]),
  conversationId?: string | null,
) => void

type Target = { workspaceId: string; conversationId: string; remote: boolean }

/** 选择器打开时确定归属，不在系统返回文件后读取当前项目。 */
function target(): Target | null {
  const workspaceId = workspace()?.id
  const conversationId = state.activeConversation
  if (!workspaceId || !conversationId || switchingDevice()) return null
  return { workspaceId, conversationId, remote: isRemoteWorkspace() }
}

type Transfer = {
  owner: Target
  name: string
  cancel: () => void
  error?: string
  retry?: (file?: File) => void
  reselect?: boolean
}

export function createAttachmentIntake(setPending: SetPending) {
  // 文件句柄不跨页面保存。切回设备时保留未完成项，必须重新选择原件或者明确移除。
  const [jobs, setJobs] = sessionSignal<Transfer[]>('qywork.attachmentUploads', [], {
    save: (all) => all.map(({ owner, name }) => ({ owner, name })),
    load: (raw) =>
      (raw as Pick<Transfer, 'owner' | 'name'>[]).map(({ owner, name }) =>
        failed(owner, name, '请重新选择文件'),
      ),
  })
  const uploading = () =>
    jobs().filter(
      ({ owner }) =>
        owner.conversationId === state.activeConversation && owner.workspaceId === workspace()?.id,
    )
  const localThumbs = new Map<string, string>()
  const thumbKey = (conversation: string, path: string) => `${conversation}:${path}`
  const thumbProps = (path: string): { localUrl?: string } => {
    const localUrl = localThumbs.get(thumbKey(state.activeConversation ?? '', path))
    return localUrl ? { localUrl } : {}
  }
  const controllers = new Set<AbortController>()
  // 页面重载未必卸载组件。已登记的名称留给原会话重新选择，不接受旧页面的回执。
  const abortUploads = () => {
    for (const controller of controllers) controller.abort()
  }
  window.addEventListener('pagehide', abortUploads)
  onCleanup(() => {
    window.removeEventListener('pagehide', abortUploads)
    abortUploads()
    for (const url of localThumbs.values()) URL.revokeObjectURL(url)
  })

  function remove(job: Transfer) {
    setJobs((all) => all.filter((item) => item !== job))
  }

  function failed(owner: Target, name: string, error: string, file?: File): Transfer {
    const job: Transfer = {
      owner,
      name,
      error,
      reselect: !file,
      cancel: () => remove(job),
      retry: (replacement) => {
        const source = replacement ?? file
        if (!source || !jobs().includes(job) || switchingDevice()) return
        remove(job)
        void enqueue([source], owner)
      },
    }
    return job
  }

  /** 整批先登记，再逐个上传；未完成和失败的文件均阻止该草稿提交。 */
  async function enqueue(sources: (File | string)[], owner: Target) {
    if (!sources.length || switchingDevice() || owner.remote !== isRemoteWorkspace()) return
    const batch = sources.map((source) => {
      const controller = new AbortController()
      controllers.add(controller)
      const job: Transfer = {
        owner,
        name: typeof source === 'string' ? baseNameOf(source) : source.name,
        cancel: () => {
          controller.abort()
          remove(job)
        },
      }
      const input = typeof source === 'string' ? openDrop(source, controller.signal) : source
      return { job, controller, input }
    })
    setJobs((all) => [...all, ...batch.map(({ job }) => job)])
    for (const { job, controller, input } of batch) {
      const { signal } = controller
      let file: File | undefined
      try {
        file = typeof input === 'function' ? await input() : input
        if (signal.aborted) continue
        const a = await uploadAttachment(file, owner.conversationId, owner.workspaceId, signal)
        if (signal.aborted) continue
        if (isInlineImage(a.path)) {
          localThumbs.set(thumbKey(owner.conversationId, a.path), URL.createObjectURL(file))
        }
        setPending((prev) => [...prev, a], owner.conversationId)
        remove(job)
      } catch (error) {
        if (signal.aborted) continue
        const failure = failed(
          owner,
          job.name,
          explainApiError(error, '上传失败'),
          file?.size ? file : undefined,
        )
        setJobs((all) => all.map((item) => (item === job ? failure : item)))
      } finally {
        controllers.delete(controller)
      }
    }
  }

  const takeFiles = (files: FileList | File[], owner = target()) => {
    if (owner) return enqueue(Array.from(files), owner)
  }
  const reference = (paths: string[], owner: Target) => {
    const next = paths.filter(Boolean).map((raw) => {
      const path = toPosixPath(raw)
      const name = baseNameOf(path)
      return { type: attachmentTypeOf(name), name, mime: mimeOf(name), size: 0, path }
    })
    if (next.length) setPending((prev) => [...prev, ...next], owner.conversationId)
  }
  const takePaths = (paths: string[], owner = target()) => {
    if (!owner || switchingDevice() || owner.remote !== isRemoteWorkspace()) return
    if (owner.remote) void enqueue(paths, owner)
    else reference(paths, owner)
  }
  const takeTreeFile = (path: string) => {
    const owner = target()
    if (owner) reference([path], owner)
  }
  return { uploading, thumbProps, takePaths, takeFiles, takeTreeFile }
}

type AttachmentIntake = ReturnType<typeof createAttachmentIntake>

/** 只有同机桌面项目使用返回路径的原生选择器。其余入口由系统向页面交付 File。 */
export function AttachButton(props: Pick<AttachmentIntake, 'takePaths' | 'takeFiles'>) {
  let filePicker!: HTMLInputElement
  let pickedFor: Target | null = null
  return (
    <>
      <input
        ref={filePicker}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const fs = e.currentTarget.files
          if (fs) void props.takeFiles(fs, pickedFor)
          pickedFor = null
          e.currentTarget.value = ''
        }}
      />
      <button
        class="icon-btn"
        type="button"
        aria-label="添加附件"
        data-tip="添加附件，也可直接粘贴或拖入"
        disabled={!target()}
        onClick={() => {
          const owner = target()
          if (!owner) return
          if (isDesktopShell() && !owner.remote) {
            void pickFiles()
              .then((paths) => props.takePaths(paths, owner))
              .catch((e: unknown) =>
                setState('notice', {
                  reason: 'attachment_pick_failed',
                  message: `无法选择文件：${explainApiError(e, '请求失败')}`,
                }),
              )
            return
          }
          pickedFor = owner
          filePicker.click()
        }}
      >
        <IconPlus size={16} />
      </button>
    </>
  )
}

function TransferChip(props: { job: Transfer; count: number }) {
  let picker!: HTMLInputElement
  return (
    <span
      class="attach-chip busy"
      data-tip={props.job.error ? `${props.job.name}：${props.job.error}` : props.job.name}
    >
      <span class="attach-name truncate">{props.job.name}</span>
      <Show
        when={props.job.error}
        fallback={<span class="attach-status">上传中 {props.count}</span>}
      >
        <input
          ref={picker}
          type="file"
          hidden
          onChange={(e) => {
            const file = e.currentTarget.files?.[0]
            if (file) props.job.retry?.(file)
            e.currentTarget.value = ''
          }}
        />
        <button
          type="button"
          disabled={switchingDevice()}
          onClick={() => (props.job.reselect ? picker.click() : props.job.retry?.())}
        >
          {props.job.reselect ? '重新选择' : '重试'}
        </button>
      </Show>
      <button
        class="attach-x"
        type="button"
        aria-label={`${props.job.error ? '移除' : '取消上传'} ${props.job.name}`}
        onClick={() => props.job.cancel()}
      >
        <IconX size={11} />
      </button>
    </span>
  )
}

export function PendingAttachments(props: {
  pending: Attachment[]
  uploading: Transfer[]
  thumbProps: AttachmentIntake['thumbProps']
  setPending: SetPending
}) {
  return (
    <Show when={props.pending.length > 0 || props.uploading.length > 0}>
      <div class="attach-row pending">
        <For each={props.pending}>
          {(a, i) => (
            <Show
              when={isInlineImage(a.path)}
              fallback={
                <span class="attach-chip file" data-tip={a.name}>
                  <AttachmentThumb
                    path={a.path}
                    name={a.name}
                    box={20}
                    {...props.thumbProps(a.path)}
                  />
                  <span class="attach-name truncate">{a.name}</span>
                  <button
                    class="attach-x"
                    type="button"
                    aria-label={`移除 ${a.name}`}
                    onClick={() => props.setPending((prev) => prev.filter((_, j) => j !== i()))}
                  >
                    <IconX size={11} />
                  </button>
                </span>
              }
            >
              <span class="attach-image" data-tip={a.name}>
                <AttachmentThumb
                  path={a.path}
                  name={a.name}
                  box={72}
                  {...props.thumbProps(a.path)}
                />
                <button
                  class="attach-image-x"
                  type="button"
                  aria-label={`移除 ${a.name}`}
                  onClick={() => props.setPending((prev) => prev.filter((_, j) => j !== i()))}
                >
                  <IconX size={10} />
                </button>
              </span>
            </Show>
          )}
        </For>
        <For each={props.uploading}>
          {(job) => (
            <TransferChip job={job} count={props.uploading.filter((item) => !item.error).length} />
          )}
        </For>
      </div>
    </Show>
  )
}
