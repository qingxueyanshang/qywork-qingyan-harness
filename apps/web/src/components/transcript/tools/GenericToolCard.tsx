import { createMemo, For, Show, useContext } from 'solid-js'
import { toolStatus } from '../../../lib/command/status.ts'
import { actionDetail } from '../../../lib/render-items.ts'
import { fileDelta, resultImages } from '../../../lib/step-view.ts'
import type { TranscriptItem } from '../../../lib/store/index.ts'
import { Fold, foldKey } from '../Fold.tsx'
import { RowStream, toolFlow } from '../row-stream.ts'
import { StepBody } from './StepBody.tsx'

/**
 * 没有专用卡片的工具：折叠条目，标题为「开头 · 动词 对象」，展开内容由 `StepBody` 按动作选择。
 * 开头、动词与对象都取自 `step.action` 与 `outcome.subject`，不按工具名推断。
 * `onHeadDblClick` 由专用卡片传入。
 */
export function GenericToolCard(props: { item: TranscriptItem; onHeadDblClick?: () => void }) {
  const stream = useContext(RowStream)
  const status = createMemo(() => toolStatus(props.item))
  const changes = () => fileDelta(props.item.outcome?.fileChanges)
  const detail = () => actionDetail(props.item)
  const running = () => props.item.status === 'running'
  /*
   * 运行中不自动展开：展开区在流式阶段往往是空的（输出还没到），结束后又整块出现。
   * 与思考条一致，仍在输出由标题行的流式摘要表示：中途输出的末尾一段，配合流动高光。
   * 中途输出可达数万字符，只取尾部一段再合并空白，每帧的耗时与总长度无关。
   */
  const tail = () => {
    if (!running()) return undefined
    const text = (props.item.stdout ?? '').slice(-240).replace(/\s+/g, ' ').trim().slice(-80)
    return text
  }
  const images = () =>
    props.item.outcome?.presentation?.images === 'inline'
      ? resultImages(props.item.outcome.data)
      : []
  return (
    <>
      <Fold
        id={foldKey('tool', props.item.id)}
        failed={status().failed}
        flow={toolFlow(stream, props.item)}
        tail={tail()}
        label={props.item.action?.head ?? ''}
        statusWord={status().word}
        statusTip={status().tip}
        {...(detail() ? { target: detail() } : {})}
        {...(changes() ? { changes: changes()! } : {})}
        {...(props.onHeadDblClick ? { onHeadDblClick: props.onHeadDblClick } : {})}
      >
        <StepBody item={props.item} failed={status().failed} />
      </Fold>
      {/* 模型的视觉输入默认不在会话流中显示。只有工具结果明确声明 inline 时，才把账本中的
          同一份图片渲染到会话流；read_file 读取的图片因此不会显示为用户附件。 */}
      <Show when={images().length > 0}>
        <div class="tool-images">
          <For each={images()}>
            {(img, index) => (
              <img
                src={`data:${img.mime};base64,${img.data}`}
                alt={`${detail() || '工具结果'} 图片 ${index() + 1}`}
                loading="lazy"
              />
            )}
          </For>
        </div>
      </Show>
    </>
  )
}
