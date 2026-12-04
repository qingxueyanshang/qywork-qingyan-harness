/**
 * 发布窗口顶部的条目展示区与封面选择控件：支持图标上传（插件、技能、MCP）、
 * 自定义封面与画布选图（画布）、视频选帧与自定义封面（作品）及皮肤预览。
 */

import { GRADIENT_ANGLE, type SquareKind } from '@qywork/core'
import { createEffect, For, type JSX, Match, Show, Switch } from 'solid-js'
import { frameFileUrl, scaledFileUrl } from '../../lib/client.ts'
import { client } from '../../lib/store/client.ts'
import { paintedPersonalization } from '../../lib/store/index.ts'
import { formatDuration } from '../../lib/store/square.ts'
import { IconCheck, IconFile, IconPlus, IconUpload, IconX } from '../Icons.tsx'
import { KIND_VIEW } from './kinds.tsx'
import { IMAGE_RE, type PublishController, VIDEO_RE } from './publish-state.ts'

/** 作品文件的缩略图：图片按显示宽度取缩小的位图，视频取首帧，演示文稿为文件图标。 */
export function FileThumb(props: { path: string; width: number }) {
  const url = () => client.fileUrl(props.path, '')
  return (
    <Switch fallback={<img src={scaledFileUrl(url(), props.width)} alt="" loading="lazy" />}>
      <Match when={props.path.endsWith('.pptx')}>
        <IconFile size={20} />
      </Match>
      <Match when={VIDEO_RE.test(props.path)}>
        <video src={frameFileUrl(url(), 0)} muted preload="metadata" />
      </Match>
    </Switch>
  )
}

/**
 * 当前皮肤的缩略界面：背景（图片、渐变或纯色）之上是顶栏与侧栏（外框色）、会话区（内容色）与一个强调色按钮。
 * 外框色、内容色与强调色取界面正在使用的变量：当前皮肤已作用于这些变量，不透明度小于 1 时它们是半透明色。
 */
export function SkinPreview() {
  const p = () => paintedPersonalization()
  const backdrop = (): JSX.CSSProperties => {
    const bg = p()?.personalization.background
    if (bg?.kind === 'gradient') {
      return {
        background: `linear-gradient(${GRADIENT_ANGLE[bg.direction]}deg, ${bg.from}, ${bg.to})`,
      }
    }
    return { background: bg?.kind === 'color' && bg.color ? bg.color : 'var(--bg-app)' }
  }
  return (
    <div class="square-skin" style={backdrop()}>
      <Show when={p()?.imageUrl}>{(src) => <img class="square-skin-bg" src={src()} alt="" />}</Show>
      <div class="square-skin-top" />
      <div class="square-skin-side">
        <span class="square-skin-line" />
        <span class="square-skin-line short" />
        <span class="square-skin-line" />
      </div>
      <div class="square-skin-main">
        <span class="square-skin-line" />
        <span class="square-skin-line short" />
        <span class="square-skin-accent" />
      </div>
    </div>
  )
}

/** 作品为视频时的可拖动封面预览：拖动滑块同步定位视频帧。 */
function VideoCoverPreview(props: { ctrl: PublishController; path: string }) {
  let video!: HTMLVideoElement
  createEffect(() => {
    const t = props.ctrl.form.videoTime
    if (video && Number.isFinite(t) && Math.abs(video.currentTime - t) > 0.05) {
      video.currentTime = t
    }
  })
  return (
    <video
      ref={video}
      src={client.fileUrl(props.path, '')}
      muted
      playsinline
      preload="metadata"
      onLoadedMetadata={(e) => {
        const dur = e.currentTarget.duration
        if (Number.isFinite(dur) && dur > 0) {
          props.ctrl.setForm('videoDuration', Math.floor(dur * 10) / 10)
        }
      }}
    />
  )
}

/** 顶部条目信息区：左侧封面或图标，右侧标题与简介；下方按类型显示画布 4 格选图或视频选帧滑块。 */
export function PublishCover(props: { kind: SquareKind; ctrl: PublishController }) {
  let fileInput!: HTMLInputElement
  const view = KIND_VIEW[props.kind]
  const isVideo = () => props.kind === 'work' && VIDEO_RE.test(props.ctrl.form.picked)
  const isPptx = () => props.kind === 'work' && props.ctrl.form.picked.endsWith('.pptx')
  const isImageWork = () => props.kind === 'work' && IMAGE_RE.test(props.ctrl.form.picked)

  const coverTag = () => {
    if (props.ctrl.customCover()) return '自定义封面'
    if (props.kind === 'canvas') {
      return props.ctrl.canvasCoverPath() ? '取自画布' : ''
    }
    if (isVideo()) return `第 ${formatDuration(props.ctrl.form.videoTime)} 帧`
    if (isPptx()) return '默认首页'
    if (isImageWork()) return '原图封面'
    if (props.ctrl.existingCoverUrl()) return '沿用原封面'
    return ''
  }

  const hasCoverPreview = () =>
    Boolean(
      props.ctrl.customCover() ||
        (props.kind === 'canvas' && props.ctrl.canvasCoverPath()) ||
        isVideo() ||
        isImageWork() ||
        props.ctrl.existingCoverUrl(),
    )

  const acceptAttr = () =>
    props.ctrl.isIconKind
      ? 'image/png,image/jpeg,image/webp,image/gif'
      : 'image/png,image/jpeg,image/webp'

  const triggerPick = () => fileInput.click()

  return (
    <div class="square-cover-section">
      <Show when={props.ctrl.isIconKind || props.ctrl.isCoverKind}>
        <input
          ref={fileInput}
          type="file"
          accept={acceptAttr()}
          hidden
          onChange={(e) => {
            props.ctrl.pickCoverFile(e.currentTarget.files?.[0])
            e.currentTarget.value = ''
          }}
        />
      </Show>

      <div
        class="square-listing"
        classList={{ 'is-icon': props.ctrl.isIconKind, 'is-cover': !props.ctrl.isIconKind }}
      >
        <Switch>
          <Match when={props.ctrl.isIconKind}>
            <div class="square-listing-icon-wrap">
              <button
                type="button"
                class="square-listing-thumb"
                aria-label="上传图标"
                onClick={triggerPick}
              >
                <Switch
                  fallback={
                    <view.icon size={22} {...(view.iconClass ? { class: view.iconClass } : {})} />
                  }
                >
                  <Match when={props.ctrl.customCover()}>
                    {(c) => <img src={c().url} alt="" />}
                  </Match>
                  <Match when={props.ctrl.existingIconUrl()}>
                    {(src) => <img src={src()} alt="" />}
                  </Match>
                </Switch>
                <span class="square-thumb-hover">
                  {props.ctrl.customCover() || props.ctrl.existingIconUrl() ? '更换' : '上传图标'}
                </span>
              </button>
              <Show when={props.ctrl.customCover()}>
                <button
                  type="button"
                  class="square-cover-clear"
                  aria-label="移除图标"
                  data-tip="恢复默认图标"
                  onClick={props.ctrl.clearCustomCover}
                >
                  <IconX size={11} />
                </button>
              </Show>
              <span class="square-icon-caption">
                {props.ctrl.customCover()
                  ? '自定义图标'
                  : props.ctrl.existingIconUrl()
                    ? '沿用原图标'
                    : '上传图标'}
              </span>
            </div>
          </Match>

          <Match when={props.ctrl.isCoverKind}>
            <div class="square-cover-box">
              <button
                type="button"
                class="square-cover-stage"
                aria-label="上传封面"
                onClick={triggerPick}
              >
                <Switch
                  fallback={
                    <span class="square-cover-placeholder">
                      <IconUpload size={16} />
                      <span>上传封面</span>
                    </span>
                  }
                >
                  <Match when={props.ctrl.customCover()}>
                    {(c) => <img src={c().url} alt="" />}
                  </Match>
                  <Match when={props.kind === 'canvas' && props.ctrl.canvasCoverPath()}>
                    {(p) => <img src={scaledFileUrl(client.fileUrl(p(), ''), 360)} alt="" />}
                  </Match>
                  <Match when={isVideo()}>
                    <VideoCoverPreview ctrl={props.ctrl} path={props.ctrl.form.picked} />
                  </Match>
                  <Match when={isImageWork()}>
                    <img
                      src={scaledFileUrl(client.fileUrl(props.ctrl.form.picked, ''), 360)}
                      alt=""
                    />
                  </Match>
                  <Match when={isPptx()}>
                    <span class="square-cover-placeholder">
                      <IconFile size={20} />
                      <span>默认首页 · 可上传覆盖</span>
                    </span>
                  </Match>
                  <Match when={props.kind === 'canvas' && props.ctrl.form.picked}>
                    <span class="square-cover-placeholder">
                      <IconUpload size={16} />
                      <span>画布无图 · 点击上传</span>
                    </span>
                  </Match>
                  <Match when={props.ctrl.existingCoverUrl()}>
                    {(src) => <img src={src()} alt="" />}
                  </Match>
                </Switch>
                <Show when={coverTag()}>
                  {(tag) => <span class="square-cover-badge">{tag()}</span>}
                </Show>
                <span class="square-cover-hover">
                  <IconUpload size={13} />
                  <span>{hasCoverPreview() ? '更换封面' : '上传封面'}</span>
                </span>
              </button>
              <Show when={props.ctrl.customCover()}>
                <button
                  type="button"
                  class="square-cover-clear"
                  aria-label="移除封面"
                  data-tip="恢复默认封面"
                  onClick={props.ctrl.clearCustomCover}
                >
                  <IconX size={11} />
                </button>
              </Show>
            </div>
          </Match>

          <Match when={true}>
            <div class="square-cover-stage readonly" classList={{ contain: view.contain === true }}>
              <Switch
                fallback={
                  <view.icon size={22} {...(view.iconClass ? { class: view.iconClass } : {})} />
                }
              >
                <Match when={props.kind === 'skin' && paintedPersonalization()?.imageUrl}>
                  {(src) => <img src={src()} alt="" />}
                </Match>
                <Match when={props.ctrl.pickedOptionCover()}>
                  {(src) => <img src={src()} alt="" />}
                </Match>
              </Switch>
            </div>
          </Match>
        </Switch>

        <div class="square-listing-text">
          <input
            class="square-listing-name"
            aria-label="标题"
            placeholder="输入标题（必填）"
            maxLength={60}
            value={props.ctrl.form.title}
            onInput={(e) => props.ctrl.setTitle(e.currentTarget.value)}
          />
          <textarea
            class="square-listing-desc"
            aria-label="简介"
            placeholder="写一段简介，方便他人了解用途与亮点"
            maxLength={500}
            rows={3}
            value={props.ctrl.form.summary}
            onInput={(e) => props.ctrl.setSummary(e.currentTarget.value)}
          />
        </div>
      </div>

      <Show when={props.kind === 'canvas' && props.ctrl.form.picked}>
        <div class="square-cover-strip">
          <div class="square-cover-strip-head">
            <span class="square-cover-strip-label">画布封面</span>
            <span class="square-cover-strip-hint">
              {props.ctrl.canvasImages().length > 0
                ? `已从画布提取 ${props.ctrl.canvasImages().length} 张图片，点选或上传覆盖`
                : '该画布不含图片，请上传封面作为列表展示图'}
            </span>
          </div>
          <div class="square-cover-grid">
            <For each={props.ctrl.canvasImages().slice(0, 3)}>
              {(img) => {
                const selected = () =>
                  !props.ctrl.customCover() && props.ctrl.canvasCoverPath() === img
                return (
                  <button
                    type="button"
                    class="square-cover-opt"
                    classList={{ selected: selected() }}
                    aria-pressed={selected()}
                    onClick={() => props.ctrl.selectCanvasCover(img)}
                  >
                    <img src={scaledFileUrl(client.fileUrl(img, ''), 200)} alt="" loading="lazy" />
                    <Show when={selected()}>
                      <span class="square-cover-opt-check">
                        <IconCheck size={11} stroke={2.4} />
                      </span>
                    </Show>
                  </button>
                )
              }}
            </For>
            <button
              type="button"
              class="square-cover-opt upload"
              classList={{ selected: Boolean(props.ctrl.customCover()) }}
              aria-label="上传自定义封面"
              onClick={triggerPick}
            >
              <Show
                when={props.ctrl.customCover()}
                fallback={
                  <>
                    <IconPlus size={14} />
                    <span>上传封面</span>
                  </>
                }
              >
                {(c) => (
                  <>
                    <img src={c().url} alt="" />
                    <span class="square-cover-opt-check">
                      <IconCheck size={11} stroke={2.4} />
                    </span>
                  </>
                )}
              </Show>
            </button>
          </div>
        </div>
      </Show>

      <Show when={isVideo()}>
        <div class="square-video-scrubber">
          <span class="square-video-label">封面帧</span>
          <input
            type="range"
            class="square-video-range"
            aria-label="选择视频封面帧"
            min={0}
            max={Math.max(props.ctrl.form.videoDuration, 0.1)}
            step={0.1}
            value={props.ctrl.form.videoTime}
            onInput={(e) => props.ctrl.setVideoTime(Number(e.currentTarget.value))}
          />
          <span class="square-video-time">
            {formatDuration(props.ctrl.form.videoTime)} /{' '}
            {formatDuration(props.ctrl.form.videoDuration)}
          </span>
          <Show
            when={props.ctrl.customCover()}
            fallback={
              <button type="button" class="btn-ghost sm" onClick={triggerPick}>
                上传封面
              </button>
            }
          >
            <button type="button" class="btn-ghost sm" onClick={props.ctrl.clearCustomCover}>
              恢复视频帧
            </button>
          </Show>
        </div>
      </Show>
    </div>
  )
}
