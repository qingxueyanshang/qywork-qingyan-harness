/** 节点中的媒体：图片、视频、Art 与音频；文本文件为文本预览，其余文件显示文件名。 */

import { canvasFileKind, type GenerateOutput } from '@qywork/core'
import { createMemo, createSignal, Match, onCleanup, Show, Switch } from 'solid-js'
import { IconFile } from '../../Icons.tsx'
import { ArtView } from '../ArtView.tsx'
import { Bitmap } from '../Bitmap.tsx'
import { useCanvas } from '../board/context.ts'
import { fileUrlOf } from '../GeneratePanel.tsx'
import { AudioPlayer, clock, VideoPlayer } from '../Player.tsx'
import { TextPreview } from './TextPreview.tsx'

/** `w` 是节点的画布宽度，图片按该宽度乘以当前缩放与设备像素比解码。 */
export function Media(p: {
  nodeId: string
  path: string
  kind: GenerateOutput | null
  w: number
  h: number
  controls: boolean
}) {
  const canvas = useCanvas()
  // 经 memo 取值：重新读取画布而文件未变时地址不变，媒体不重新载入。
  const src = createMemo(() => fileUrlOf(canvas.view(), p.path))
  const visible = createMemo(() => canvas.inView(p.nodeId))
  return (
    <Switch
      fallback={
        <Show
          when={canvasFileKind(p.path) === 'text'}
          fallback={
            <div class="canvas-media canvas-other">
              <IconFile size={20} />
              <span>{p.path.split('/').pop()}</span>
            </div>
          }
        >
          <TextPreview path={p.path} excerpt={canvas.excerptOfNode(p.nodeId)} />
        </Show>
      }
    >
      <Match when={p.kind === 'image'}>
        <div class="canvas-media">
          <Bitmap
            visible={visible()}
            src={src()}
            width={p.w * canvas.z() * window.devicePixelRatio}
            height={p.h * canvas.z() * window.devicePixelRatio}
          />
        </div>
      </Match>
      <Match when={p.kind === 'video'}>
        <div class="canvas-media">
          {/* 封面与时长属于文件，选中状态只决定是否挂载播放器。 */}
          <Show when={src()} keyed>
            {(url) => {
              const [length, setLength] = createSignal(0)
              return (
                <>
                  <Bitmap
                    kind="video"
                    visible={visible()}
                    src={url}
                    width={p.w * canvas.z() * window.devicePixelRatio}
                    height={p.h * canvas.z() * window.devicePixelRatio}
                    onDuration={setLength}
                  />
                  <Show when={p.controls}>
                    <VideoPlayer
                      src={url}
                      register={(player) => {
                        canvas.players.set(p.nodeId, player)
                        onCleanup(() => canvas.players.delete(p.nodeId))
                      }}
                      length={length()}
                      onDuration={setLength}
                    />
                  </Show>
                  <Show when={!p.controls && length()}>
                    {(s) => (
                      <span class="canvas-badge" style={{ right: '6px', bottom: '6px' }}>
                        {clock(s() * 1000)}
                      </span>
                    )}
                  </Show>
                </>
              )
            }}
          </Show>
        </div>
      </Match>
      <Match when={p.kind === 'art'}>
        <div class="canvas-media">
          {/* 只在单独选中时运行实时页面：同时运行的 WebGL 页面有数量上限，平移缩放时每个页面都要重绘。 */}
          <ArtView
            url={src()}
            w={p.w}
            h={p.h}
            z={canvas.z()}
            visible={visible()}
            live={p.controls && canvas.selected().size === 1}
            register={(live) => {
              if (live) canvas.arts.set(p.nodeId, live)
              else canvas.arts.delete(p.nodeId)
            }}
          />
        </div>
      </Match>
      <Match when={p.kind === 'audio'}>
        <Show when={src()} keyed>
          {(url) => <AudioPlayer src={url} active={canvas.props.active} />}
        </Show>
      </Match>
    </Switch>
  )
}
