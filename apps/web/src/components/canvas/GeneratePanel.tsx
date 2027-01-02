/**
 * 生成面板：选中生成卡时显示在其下方，按屏幕尺寸渲染，不随缩放变化。外观与结构同会话输入框：
 * 顶部素材栏、正文（`@` 引用是内嵌标签）、底栏（模型 · 参数 · @ · 本次花费 · 发送键）。
 *
 * 尺寸只有两档固定值（B9）；提示词在失焦与发送时提交，发送在同一次请求中先提交提示词再运行。
 * 面板中的菜单均在按钮上方弹出、左缘与按钮对齐，同会话输入框。
 * 编辑中的提示词不被重新读取覆盖：编辑框有焦点时不按服务端返回的画布重建。
 */

import {
  blankBox,
  type CanvasGenerateNode,
  type CanvasMediaKind,
  type CanvasNodeState,
  type CanvasOp,
  type CanvasView,
  CHAT_OUTPUT_PARAMS,
  canvasGenerationParams,
  canvasInputSlot,
  canvasMediaOf,
  cloudMediaParams,
  displayNameOf,
  excerptOf,
  fitBox,
  formatMoney,
  type GenerateOutput,
  hasGenerationInput,
  isChatOutput,
  isCloudMediaKind,
  isInlineAudio,
  isInlineImage,
  isInlineVideo,
  isTextCard,
  type MediaInputRole,
  mediaInputsOf,
  mediaParamProblem,
  mediaParamValues,
  ratioOf,
  relabelInputs,
  resolveMediaParam,
  textPathOf,
} from '@qywork/core'
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from 'solid-js'
import { composing } from '../../lib/input/composing.ts'
import { loaded } from '../../lib/resource.ts'
import { readSession, writeSession } from '../../lib/session.ts'
import {
  type CanvasQuote,
  type cancelCard,
  client,
  ensureModelCatalog,
  explainApiError,
  type MediaModelOption,
  type MediaParamOption,
  modelCatalog,
  openFileInPanel,
  openSettings,
  quoteCard,
  state,
  workspace,
} from '../../lib/store/index.ts'
import { AnchoredMenu } from '../AnchoredMenu.tsx'
import {
  IconCheck,
  IconChevron,
  IconExpand,
  IconGlobe,
  IconPlus,
  IconSend,
  IconSpinner,
  IconStop,
  IconX,
} from '../Icons.tsx'
import { Bitmap, decodeImage, paint } from './Bitmap.tsx'
import { dismissOnOutside } from './dismiss.ts'
import { selectedCardModel } from './input/model-role.ts'
import { ParamPicker } from './ParamPicker.tsx'
import { numericRange, numericValue, PARAM_UNITS } from './param-controls.ts'
import { promptOfEditor, promptParts } from './prompt.ts'
import { SourceLinkPicker, SourcePicker } from './SourcePicker.tsx'

const REFERENCE_KINDS = ['image', 'video', 'audio'] as const
type SourceKind = (typeof REFERENCE_KINDS)[number]
const REFERENCE_ROLE = { image: 'reference', video: 'video', audio: 'audio' } as const

type Menu =
  | { kind: 'model' | 'params' | 'link'; anchor: HTMLElement }
  | { kind: 'pick'; anchor: HTMLElement; role?: MediaInputRole }

export const ROLE_LABEL: Record<MediaInputRole, string> = {
  reference: '参考',
  first_frame: '首帧',
  last_frame: '尾帧',
  video: '视频',
  audio: '音频',
}
const PLACEHOLDER: Record<GenerateOutput, string> = {
  image: '描述画面，输入 @ 引用素材',
  video: '描述画面变化，输入 @ 引用素材',
  audio: '输入要朗读的文字',
  art: '描述页面或场景，输入 @ 引用参考图',
  text: '描述要写的内容，输入 @ 引用文本或参考图',
}
/** 带单位的参数：时长按秒，张数按张。 */
const UNIT = PARAM_UNITS
/** 整数参数的取值个数不超过此值时逐项列出，否则使用加减按钮。 */
const MAX_LISTED = 12
/** 普通选项超过此数改为搜索菜单；比例图形超过此数时每行 4 个。 */
const ONE_ROW = 6

type SizeShape = NonNullable<MediaParamOption['shapes']>[number]

/** 卡片模型菜单中的一项：生成模型，或使用对话模型的卡（art、text）的对话模型。 */
type CardModel = Pick<
  MediaModelOption,
  'provider' | 'id' | 'label' | 'operations' | 'isDefault' | 'params' | 'maxAudios' | 'onDevice'
>

/** 参数取值的界面文字：布尔值显示为开、关，接口中表示自动选择的取值显示为「自动」，其余原样显示。 */
export function valueText(v: unknown): string {
  if (v === true || v === 'true') return '开'
  if (v === false || v === 'false') return '关'
  if (v === 'adaptive' || v === 'auto') return '自动'
  if (typeof v === 'string' && /^(png|jpeg|webp|mp4|mov)$/.test(v)) return v.toUpperCase()
  return String(v)
}

/** 参数取值的显示文字：没有取值或由模型决定时显示「自动」，有单位的参数附带单位。 */
export function paramText(p: MediaParamOption, v: unknown): string {
  if (v === undefined || v === p.auto) return '自动'
  const unit = UNIT[p.name]
  return unit ? `${v} ${unit}` : cellText(p, v)
}

/** 选项上的文字：只显示取值，单位由所在节的标题说明。 */
export function cellText(p: MediaParamOption, v: unknown): string {
  if (v === undefined || v === p.auto) return '自动'
  return p.valueLabels?.[String(v)] ?? valueText(v)
}

/** 未覆盖接口默认值时的选项文案；不把固定默认值写成自动识别。 */
function defaultText(p: MediaParamOption): string {
  return p.default === undefined ? '默认' : `默认（${cellText(p, p.default)}）`
}

/** 尺寸取值在对照表中对应的项；不在表中时返回 `undefined`。卡片上表外的取值不发送，参数面板按缺省值显示（`activeMediaParams`）。 */
export function shapeAt(p: MediaParamOption, v: unknown): SizeShape | undefined {
  return p.shapes?.find((s) => s.value === v)
}

/**
 * 底栏按钮上的文字：只显示取值，取值本身无法表明是哪个参数时（自动、开关）附加参数名。
 * 带对照表的尺寸只显示可调整的宽高比与档位；取值不在表中时原样显示。
 */
export function chipText(p: MediaParamOption, v: unknown): string {
  if (p.shapes) {
    const at = shapeAt(p, v)
    return at
      ? [
          ratiosOf(p).length > 1 ? (at.ratio ?? '自动宽高比') : null,
          tiersOf(p).length > 1 ? at.tier : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : String(v)
  }
  const text = paramText(p, v)
  if (text === '自动') return `自动${p.label}`
  if (p.name === 'quality') return `${p.label}${text}`
  if (typeof v === 'boolean') return `${p.label}${text}`
  return text
}

/** 参数按钮上的文字：各参数取值用「 · 」连接，开关只在打开时列入。 */
export function paramsText(
  params: readonly MediaParamOption[],
  current: (p: MediaParamOption) => unknown,
): string {
  return params
    .filter((p) => !p.advanced && choicesOf(p)?.length !== 1)
    .filter((p) => p.type !== 'boolean' || current(p) === true || current(p) === 'true')
    .map((p) => chipText(p, current(p)))
    .filter(Boolean)
    .join(' · ')
}

/** 比例（`16:9`）或像素尺寸（`1536x1024`）绘制成的框：长边 14px，短边按比例计算且不小于 5px。其余取值返回 `null`。 */
export function shapeOf(v: unknown): { w: number; h: number } | null {
  const m = typeof v === 'string' ? /^(\d+)\s*[:x*×]\s*(\d+)$/.exec(v) : null
  const a = Number(m?.[1])
  const b = Number(m?.[2])
  if (!a || !b) return null
  const scale = 14 / Math.max(a, b)
  return { w: Math.max(5, Math.round(a * scale)), h: Math.max(5, Math.round(b * scale)) }
}

/** 宽高比选项上方的图形：比例取值绘制同比例的框，自动绘制带角标的方框。 */
function RatioIcon(props: { of: unknown }) {
  return (
    <Show
      when={shapeOf(props.of)}
      fallback={
        <svg class="canvas-shape-auto" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="2" y="2" width="12" height="12" rx="2.5" />
          <path d="M5 7.5V5h2.5M11 8.5V11H8.5" />
        </svg>
      }
    >
      {(box) => (
        <i class="canvas-shape" style={{ width: `${box().w}px`, height: `${box().h}px` }} />
      )}
    </Show>
  )
}

/** 参数面板的一节：一个参数，或由尺寸对照表拆分出的宽高比、分辨率之一。 */
interface Section {
  kind: 'param' | 'ratio' | 'tier'
  p: MediaParamOption
}

/** 分段按钮的一项。`checked` 是读取函数：面板打开期间参数会变化。 */
interface Cell {
  text: string
  of: unknown
  checked: () => boolean
  pick: () => void
}

/** 对照表中出现的宽高比（`undefined` 表示自动）与档位，按表内顺序排列。 */
const ratiosOf = (p: MediaParamOption) => [...new Set((p.shapes ?? []).map((s) => s.ratio))]
const tiersOf = (p: MediaParamOption) =>
  [...new Set((p.shapes ?? []).map((s) => s.tier))].filter((t): t is string => t !== undefined)

/** 带对照表的参数拆分为宽高比、分辨率两节；显示时再按当前约束筛选。 */
function sectionsOf(params: readonly MediaParamOption[]): Section[] {
  return params.flatMap((p): Section[] => {
    if (!p.shapes) return [{ kind: 'param', p }]
    const out: Section[] = []
    if (ratiosOf(p).some((r) => r !== undefined)) out.push({ kind: 'ratio', p })
    if (tiersOf(p).length) out.push({ kind: 'tier', p })
    return out
  })
}

/** 参数菜单中的逐项取值；连续时长和大范围整数使用加减按钮。 */
function choicesOf(p: MediaParamOption): (string | number | boolean | undefined)[] | null {
  const unset = p.default === undefined ? [undefined] : []
  const range = numericRange(p)
  if (range?.min !== undefined && range.min === range.max)
    return p.auto === undefined || p.auto === range.min ? [range.min] : [p.auto, range.min]
  if (UNIT[p.name] === '秒' && range) return null
  if (p.values) return [...unset, ...p.values]
  if (p.type === 'enum') return [...unset, ...(p.values ?? [])]
  if (p.type === 'boolean') return [true, false]
  if (p.type === 'string') return p.presets ? [...unset, ...p.presets] : null
  if (p.type === 'integer' && p.min !== undefined && p.max !== undefined) {
    const auto = p.auto === undefined ? [] : [p.auto]
    if (p.max - p.min + 1 + auto.length > MAX_LISTED) return null
    return [...auto, ...Array.from({ length: p.max - p.min + 1 }, (_, i) => (p.min as number) + i)]
  }
  return null
}

/** 节点当前指向的媒体：文件节点为其路径，生成节点为当前版本（仍在远端时为空）。 */
export function mediaOf(
  view: CanvasView,
  nodeId: string,
): { kind: CanvasMediaKind | null; path: string | null } {
  const node = view.doc.nodes.find((n) => n.id === nodeId)
  if (!node) return { kind: null, path: null }
  if (node.type === 'file') return { kind: canvasMediaOf(node), path: node.path }
  if (node.type === 'timeline') return { kind: null, path: null }
  const current = node.versions.find((v) => v.id === node.current)
  const path = current && !current.path.endsWith('.task.json') ? current.path : null
  return { kind: canvasMediaOf(node), path }
}

/** 画布中文件的地址，带读取画布时该文件所依据内容的版本（`CanvasView.revisions`）。 */
export function fileUrlOf(view: CanvasView | null, path: string): string {
  return client.fileUrl(path, view?.revisions?.[path] ?? '')
}

function Thumb(props: { view: CanvasView; nodeId: string }) {
  const media = () => mediaOf(props.view, props.nodeId)
  return (
    <Show when={media().path}>
      {(path) => (
        <Show
          when={media().kind === 'video'}
          fallback={
            <Show when={media().kind === 'image'}>
              <Bitmap
                src={fileUrlOf(props.view, path())}
                width={40 * window.devicePixelRatio}
                height={40 * window.devicePixelRatio}
              />
            </Show>
          }
        >
          <Bitmap
            kind="video"
            src={fileUrlOf(props.view, path())}
            width={40 * window.devicePixelRatio}
            height={40 * window.devicePixelRatio}
          />
        </Show>
      )}
    </Show>
  )
}

export function GeneratePanel(props: {
  view: CanvasView
  node: CanvasGenerateNode
  state: CanvasNodeState | undefined
  left: number
  top: number
  width: number
  tall: boolean
  onTall: (tall: boolean) => void
  apply: (ops: CanvasOp[]) => Promise<boolean>
  run: (ops: CanvasOp[]) => void
  /** 远端无法取消时仍暂停本地等待，任务留在记录中供取回。 */
  cancel: () => ReturnType<typeof cancelCard>
  /** 把工作区文件或本机文件添加到画布（位于该卡片附近），返回新节点的 id；添加失败时返回 `null`。 */
  place: (source: { path: string } | { file: File }) => Promise<string | null>
}) {
  void ensureModelCatalog()
  let editor!: HTMLDivElement
  /*
   * 每个面板实例只属于一张卡片（外层按卡片 id 重建）。提示词在失焦时提交，而取消选中时先卸载面板，
   * 失焦发生在卸载之后，此时 `props.node` 已不可读；因此卡片 id、已提交的提示词与提交函数在挂载时保存。
   */
  const nodeId = props.node.id
  const apply = props.apply
  let saved = props.node.prompt
  /** 草稿只属于编辑它的会话，提交后的提示词随画布共享。 */
  const key = `qywork.canvas.card:${workspace()?.id ?? ''}:${state.activeConversation ?? ''}:${props.view.path}:${nodeId}`
  /**
   * 未提交的草稿与其所依据的提示词。依据的提示词已被修改时（模型或另一端编辑）丢弃草稿：
   * 恢复后失焦即提交，会覆盖该修改。
   */
  const kept = readSession<{ base: string; text: string }>(`${key}.draft`)
  const [draft, setDraft] = createSignal(kept?.base === saved ? kept.text : saved)
  const [menu, setMenu] = createSignal<Menu | null>(null)
  createEffect(() => {
    const text = draft()
    writeSession(`${key}.draft`, text === saved ? undefined : { base: saved, text })
  })
  const [price, setPrice] = createSignal<CanvasQuote | null>(null)
  dismissOnOutside(menu, () => setMenu(null))
  /** `@` 打开选择框时光标所在的位置；选中后在此处插入标签。 */
  let caret: Range | null = null

  /** 素材输入线：文本卡以提示词中的引用标签表示，不在素材栏中列出。 */
  const edges = createMemo(() => mediaInputsOf(props.view.doc, props.node.id))
  const roles = createMemo(() => edges().map((e) => e.role))
  const resultNotice = () => {
    const version = props.node.versions.find((v) => v.id === props.node.current)
    if (!version || version.path.endsWith('.task.json')) return null
    const state = props.state
    return (!state || state.state === 'normal') && version.warning
      ? { title: '生成结果与设置不符', message: version.warning }
      : null
  }
  const running = () => props.state?.state === 'running'
  const otherSession = () => {
    const owner = props.state?.state === 'running' && props.state.ownerConversationId
    return !!owner && owner !== state.activeConversation
  }
  /** 停止请求尚未返回：停止键禁用，避免重复撤销。 */
  const [stopping, setStopping] = createSignal(false)
  const [stopNotice, setStopNotice] = createSignal<string | null>(null)
  const runStartedAt = createMemo(() =>
    props.state?.state === 'running' ? props.state.startedAt : undefined,
  )
  let stopSequence = 0
  // 结束事件可能先于停止响应到达。保留本次反馈，只有新任务才使旧响应失效。
  createEffect(
    on(runStartedAt, (startedAt) => {
      if (startedAt === undefined) return
      stopSequence++
      setStopping(false)
      setStopNotice(null)
    }),
  )
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const stop = async () => {
    if (stopping() || otherSession()) return
    const sequence = ++stopSequence
    const current = () => !disposed && sequence === stopSequence
    setStopNotice(null)
    setStopping(true)
    try {
      const outcome = await props.cancel()
      if (!current()) return
      const messages = {
        cancelled: '已取消生成',
        not_submitted: '已取消，未提交生成，不产生生成费用',
        stopped: '已停止等待，远端可能继续计费',
        ended: '任务已结束',
      }
      setStopNotice(messages[outcome])
    } catch (err) {
      if (current()) setStopNotice(explainApiError(err, '暂停失败'))
    } finally {
      if (current()) setStopping(false)
    }
  }

  /**
   * 卡片可选的模型。使用对话模型的卡（art、text）列出配置中的全部接口 × 模型，缺省为当前默认模型，参数为该类别的固定参数表。
   * 经 memo 计算：菜单按对象判定当前项，每次读取都新建对象时判定不成立。
   */
  const known = createMemo((): (MediaModelOption | (CardModel & { delisted?: true }))[] => {
    const catalog = modelCatalog()
    const output = props.node.output
    if (!isChatOutput(output)) {
      return (catalog?.media ?? [])
        .filter((m) => m.output === props.node.output)
        .map((m) => (m.delisted ? { ...m, label: `${m.label}（已下架）` } : m))
    }
    // 已下架的对话型号与生成型号同样处理：带标记，名称后标出「（已下架）」，菜单按 `models` 的规则决定是否列出。
    return (catalog?.providers ?? []).flatMap((p) =>
      p.models.map((m) => ({
        provider: p.name,
        id: m.id,
        label: m.delisted ? `${m.label}（已下架）` : m.label,
        operations: [],
        isDefault: catalog?.active?.provider === p.name && catalog.active.model === m.id,
        params: [...CHAT_OUTPUT_PARAMS[output]],
        ...(m.delisted ? { delisted: true as const } : {}),
      })),
    )
  })
  /**
   * 菜单中的型号：已下架的型号只在当前画布有它的生成记录时列出，名称后标出「（已下架）」；其余不列出。
   * 按当前画布判定，不按账号的全部用量判定：在其他画布用过的已下架型号不出现在本画布的菜单中。
   * 卡片已选定的型号由 `known` 解析，不在菜单中时按钮上仍显示它；已下架的型号提交时由生成端口拒绝。
   */
  const madeHere = createMemo(
    () =>
      new Set(
        props.view.doc.nodes.flatMap((n) =>
          n.type === 'generate'
            ? n.versions.map((v) => JSON.stringify([v.made.provider, v.made.model]))
            : [],
        ),
      ),
  )
  const models = createMemo(() =>
    known().filter((m) => !m.delisted || madeHere().has(JSON.stringify([m.provider, m.id]))),
  )
  const model = () => selectedCardModel(known(), props.node.provider, props.node.model)
  const modelParams = createMemo(() => model()?.params ?? [])
  const audioReferences = () => (model()?.maxAudios ?? 0) > 0
  const settings = createMemo(() =>
    canvasGenerationParams(props.node.output, roles(), props.node.params, modelParams()),
  )
  const operation = () => settings().operation
  const activeParams = () => settings().active
  const resolvedParams = () => settings().resolved
  const cloud = () => {
    const m = model()
    return m && 'kind' in m && isCloudMediaKind(m.kind)
  }
  const requestParams = createMemo(() =>
    cloud() ? cloudMediaParams(resolvedParams(), activeParams()) : activeParams(),
  )
  const hasInput = () => hasGenerationInput(draft(), activeParams(), resolvedParams())
  // 草稿改动后旧提示不再适用。发送时服务端先保存草稿，再以同一套规则复核。
  const inputIssue = () =>
    draft() === props.node.prompt ? props.view.references?.[props.node.id]?.join('；') : undefined
  const canSend = () => !!model() && hasInput() && !inputIssue()
  const sourceParam = () => settings().source
  const sourceUrl = () => {
    const p = sourceParam()
    return p ? String(props.node.params[p.name] ?? '') : ''
  }
  const showPrompt = () => settings().acceptsPrompt
  const slot = (role: MediaInputRole, existing = roles()): ReturnType<typeof canvasInputSlot> => {
    if (isChatOutput(props.node.output))
      return { visible: role === 'reference' || role === 'video' }
    const m = model()
    return m && 'output' in m
      ? canvasInputSlot(m, role, existing, props.node.params)
      : { visible: false }
  }
  const referenceKinds = () => REFERENCE_KINDS.filter((k) => slot(REFERENCE_ROLE[k]).visible)
  const addReason = () => {
    const reasons = referenceKinds().map((k) => slot(REFERENCE_ROLE[k]).disabledReason)
    return reasons.every(Boolean) ? reasons[0] : undefined
  }
  const reasonText = (reason?: string) => (reason ? `${model()?.label}：${reason}` : undefined)
  const showMediaEntry = () =>
    slot('first_frame').visible || slot('last_frame').visible || referenceKinds().length > 0
  const showInputs = () => sourceParam() || showMediaEntry() || edges().length > 0
  const params = createMemo(() =>
    resolvedParams().filter(
      (p) => !p.inputUrl && p.available !== false && choicesOf(p)?.length !== 1,
    ),
  )
  // 节的标识只随模型目录变化；保存参数与重新读取画布时保留控件、焦点和滚动锚点。
  const sectionDefinitions = createMemo(() => sectionsOf(modelParams()))
  const sections = createMemo(() =>
    sectionDefinitions().filter((s) => {
      const p = params().find((p) => p.name === s.p.name)
      if (!p) return false
      if (s.kind === 'ratio') return ratiosOf(p).length > 1
      if (s.kind === 'tier') return tiersOf(p).length > 1
      return true
    }),
  )
  const videoControls = createMemo(() => {
    const basic = sections().filter((s) => !s.p.advanced)
    const duration = basic.find((s) => s.kind === 'param' && UNIT[s.p.name] === '秒')
    const audio = basic.find((s) => s.p.name === 'audio' || s.p.name === 'generate_audio')
    return duration && audio ? [duration, audio] : []
  })
  const paramValue = (p: MediaParamOption) => activeParams()[p.name] ?? p.default
  /** 再次点击同一按钮时收起。 */
  const toggle = (kind: 'model' | 'params' | 'link', anchor: HTMLElement) =>
    setMenu(menu()?.kind === kind ? null : { kind, anchor })
  const chevron = (kind: Menu['kind']) => (menu()?.kind === kind ? 'up' : 'down')

  /*
   * 画布重新读取后同步编辑框，未变化的内容与缩略图保留原 DOM。编辑框有焦点时以编辑框内容为准；
   * 没有焦点时，返回的提示词变化则按它重建，未变化则保留当前草稿。不要改为一律按返回的提示词重建：
   * 刷新后恢复的草稿尚未提交、编辑框也没有焦点，下一次重新读取会清除它。
   */
  createEffect(
    on(
      () => props.node.prompt,
      (prompt) => {
        const changed = prompt !== saved
        saved = prompt
        if (document.activeElement === editor) return
        const text = changed ? prompt : draft()
        render(text)
        setDraft(text)
      },
    ),
  )

  function chip(id: string, el = document.createElement('span')): HTMLElement {
    el.classList.add('canvas-chip')
    el.contentEditable = 'false'
    el.dataset.node = id
    const node = props.view.doc.nodes.find((n) => n.id === id)
    const label = node ? displayNameOf(node) : id
    const text = !!node && isTextCard(node)
    el.classList.toggle('text', text)
    // 失效的判定与运行前的核对相同（服务端 `textReferenceProblems`），界面不另行判定。
    const broken =
      text && props.view.references?.[props.node.id]?.some((p) => p.startsWith(`@[${label}]`))
    el.classList.toggle('broken', !!broken)
    const media = mediaOf(props.view, id)
    const path = media.kind === 'image' ? (media.path ?? '') : ''
    // 只在引用的图片版本或其文件内容变化时替换缩略图；重新读取文档与修改名称时不重新获取图片。
    const preview = path && `${path}|${props.view.revisions?.[path] ?? ''}`
    if ((el.dataset.preview ?? '') !== preview) {
      el.dataset.preview = preview
      el.querySelector('canvas')?.remove()
      if (path) {
        const thumb = document.createElement('canvas')
        thumb.className = 'canvas-bitmap'
        const side = 32 * window.devicePixelRatio
        void decodeImage(fileUrlOf(props.view, path), { w: side, h: side }).then(
          (bitmap) => paint(thumb, bitmap),
          () => thumb.remove(),
        )
        el.prepend(thumb)
      }
    }
    if (el.lastChild?.nodeType === Node.TEXT_NODE) {
      if (el.lastChild.textContent !== label) el.lastChild.textContent = label
    } else el.append(label)
    return el
  }

  function render(prompt: string) {
    // 上传、连线、任务进度都会返回新的画布快照，提示词未变时不得清空输入框后重新填入。
    if (!editor) return
    if (promptOfEditor(editor) === prompt) {
      for (const el of editor.querySelectorAll<HTMLElement>('.canvas-chip[data-node]')) {
        chip(el.dataset.node!, el)
      }
      return
    }
    editor.replaceChildren(
      ...promptParts(prompt).map((part) =>
        'text' in part ? document.createTextNode(part.text) : chip(part.id),
      ),
    )
  }

  const commit = async (): Promise<boolean> => {
    const d = draft()
    if (d === saved) return true
    const before = saved
    saved = d
    const ok = await apply([{ op: 'update', id: nodeId, prompt: d }])
    if (!ok) saved = before
    return ok
  }

  const send = () => {
    const d = draft()
    const ops: CanvasOp[] =
      d === props.node.prompt ? [] : [{ op: 'update', id: props.node.id, prompt: d }]
    // 未选定型号的卡片由服务端取默认型号。没有默认型号或默认型号已下架时按钮显示的是另一个型号，
    // 先把显示的型号写入卡片，发送的即是界面上显示的型号。art 卡同样如此：不写入时服务端以「没有默认的对话模型」拒绝。
    const m = model()
    if (!props.node.model && m && !m.isDefault)
      ops.push({ op: 'update', id: props.node.id, provider: m.provider, model: m.id })
    // 将本次报价使用的档位与草稿一同提交，保留其他模式的参数偏好。
    const params = requestParams()
    if (cloud() && Object.keys(params).some((key) => props.node.params[key] !== params[key])) {
      ops.push({ op: 'update', id: props.node.id, params: { ...props.node.params, ...params } })
    }
    props.run(ops)
  }

  /** 选择素材后建立连接所用的用途；由 `@` 打开时没有用途。 */
  const roleOf = (m: Menu | null) => (m?.kind === 'pick' ? m.role : undefined)

  /**
   * `@` 只列出已连接到当前卡片的节点，文本卡同样如此：未连接的节点不出现在列表中。
   * 添加素材时列出可连接、尚未连接的媒体节点。
   */
  const pickable = () => {
    const role = roleOf(menu())
    const connected = new Set(edges().map((e) => e.from))
    // `edges()` 只含媒体输入；文本卡的连线（`text`）另从全部连线中取。
    const textLinked = new Set(
      props.view.doc.edges.filter((e) => e.to === props.node.id).map((e) => e.from),
    )
    const kinds = role ? mediaKinds(role) : []
    return props.view.doc.nodes.filter((n) => {
      if (n.id === props.node.id) return false
      if (isTextCard(n)) return role === undefined && textLinked.has(n.id)
      const kind = canvasMediaOf(n)
      if (!kind) return false
      if (role) return !connected.has(n.id) && kinds.some((k) => k === kind)
      return connected.has(n.id)
    })
  }
  const mediaKinds = (role = roleOf(menu())): SourceKind[] => {
    if (role === 'first_frame' || role === 'last_frame') {
      const frame = slot(role)
      return frame.visible && !frame.disabledReason ? ['image'] : []
    }
    return referenceKinds().filter((k) => !slot(REFERENCE_ROLE[k]).disabledReason)
  }
  const acceptsPath = (path: string, role = roleOf(menu())) => {
    const kinds = mediaKinds(role)
    return (
      (kinds.includes('image') && isInlineImage(path)) ||
      (kinds.includes('video') && isInlineVideo(path)) ||
      (kinds.includes('audio') && isInlineAudio(path, props.node.output === 'audio'))
    )
  }

  const pick = async (sourceId: string, m = menu()) => {
    setMenu(null)
    const wanted = roleOf(m)
    if (wanted) {
      const kind = mediaOf(props.view, sourceId).kind
      if (!kind || kind === 'art' || !mediaKinds(wanted).includes(kind)) return
      const role = wanted === 'reference' ? REFERENCE_ROLE[kind] : wanted
      await props.apply([{ op: 'connect', from: sourceId, to: props.node.id, role }])
      return
    }
    insertChip(sourceId)
  }

  /** 在光标处插入引用标签并立即提交提示词。文本卡的连线由提示词中的引用决定（core `syncTextInputs`）。 */
  const insertChip = (sourceId: string) => {
    const el = chip(sourceId)
    const range = caret
    if (range && editor.contains(range.startContainer)) {
      range.deleteContents()
      range.insertNode(document.createTextNode(' '))
      range.insertNode(el)
    } else {
      editor.append(el, document.createTextNode(' '))
    }
    caret = null
    setDraft(promptOfEditor(editor))
    void commit()
  }

  const openPicker = (anchor: HTMLElement, role?: MediaInputRole) => {
    const sel = window.getSelection()
    caret =
      sel?.rangeCount && editor?.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null
    setMenu({ kind: 'pick', anchor, ...(role ? { role } : {}) })
  }

  /**
   * 展开查看的文本引用：点击文本标签切换。内容为文件当前的全文或摘录（文本生成卡为当前版本的全文，尚无结果时为空）；
   * 显示时手写的素材编号按所选模型的写法改写
   * （`relabelInputs`，写法取自 `view.mentions`），与运行时发送的文字相同，换模型后随画布快照更新。
   * 来源写成字符串：展开期间文件被改写时随修改时间重新读取，画布重新读取而文件未变时不重新读取。
   */
  const [preview, setPreview] = createSignal<string | null>(null)
  const previewSource = () => {
    const node = props.view.doc.nodes.find((n) => n.id === preview())
    const path = node && textPathOf(node)
    return path ? { path, excerpt: node.type === 'file' ? node.excerpt : undefined } : null
  }
  const [previewText] = createResource(
    () => {
      const id = preview()
      const path = previewSource()?.path
      return (
        id && `${id}\u0000${path ?? ''}\u0000${path ? (props.view.revisions?.[path] ?? '') : ''}`
      )
    },
    async () => {
      const source = previewSource()
      if (!source) return ''
      // 只有 404 是文件不存在；连接失败与其他状态码按实际情况报告。
      const res = await fetch(fileUrlOf(props.view, source.path)).catch(() => null)
      if (!res) return '无法读取文件：连接失败'
      if (res.status === 404) return '文件不存在'
      if (!res.ok) return `无法读取文件：HTTP ${res.status}`
      const r = excerptOf(await res.text(), source.excerpt)
      return r.ok ? r.text : r.error
    },
  )
  /** 画布上有文本卡时，任何生成卡都可以用 @ 引用：文本不受卡片接受的素材类别限制。 */
  const canMention = () =>
    showPrompt() &&
    (showMediaEntry() || edges().length > 0 || props.view.doc.nodes.some(isTextCard))

  /** 编辑框的监听器注册在元素上：可编辑元素本身接收焦点与按键，不另设 ARIA 角色。 */
  function listen(el: HTMLDivElement) {
    el.addEventListener('input', () => setDraft(promptOfEditor(el)))
    el.addEventListener('click', (e) => {
      const tag = (e.target as HTMLElement).closest<HTMLElement>('.canvas-chip.text')
      if (!tag?.dataset.node) return
      const id = tag.dataset.node
      setPreview(preview() === id ? null : id)
    })
    el.addEventListener('blur', () => {
      if (menu()?.kind !== 'pick') void commit()
    })
    el.addEventListener('keydown', (e) => {
      if (e.key === '@' && canMention()) {
        e.preventDefault()
        openPicker(el)
      }
      // 条件与生成按钮的可用条件相同：卡片的模型未配置时按钮不可用，快捷键同样不发送。
      if (
        e.key === 'Enter' &&
        (e.ctrlKey || e.metaKey) &&
        !composing(e) &&
        canSend() &&
        !running()
      ) {
        e.preventDefault()
        send()
      }
    })
    el.addEventListener('paste', (e) => {
      e.preventDefault()
      document.execCommand('insertText', false, e.clipboardData?.getData('text/plain') ?? '')
    })
  }

  /** 先添加到画布再选中：工作区文件与上传的文件均先成为画布节点；已在画布上的工作区文件直接使用该节点。 */
  const place = async (sources: ({ path: string } | { file: File })[]) => {
    const m = menu()
    setMenu(null)
    for (const source of sources) {
      if (!acceptsPath('path' in source ? source.path : source.file.name, roleOf(m))) continue
      const existing =
        'path' in source
          ? props.view.doc.nodes.find((n) => n.type === 'file' && n.path === source.path)
          : undefined
      const id = existing?.id ?? (await props.place(source))
      if (id) await pick(id, m)
    }
  }

  /** 设置一个参数；`undefined` 表示删除该参数，使用接口的缺省值。 */
  const setParam = (p: MediaParamOption, value: string | number | boolean | undefined) => {
    const next = { ...props.node.params }
    if (value === undefined || value === '' || (value === p.default && (p.advanced || !cloud())))
      delete next[p.name]
    else next[p.name] = value
    // 切换清晰度等条件时，将越界的连续时长收至新范围，与所选参数一次提交。
    for (const spec of modelParams()) {
      if (spec.name === p.name || UNIT[spec.name] !== '秒') continue
      const resolved = resolveMediaParam(
        spec,
        operation(),
        mediaParamValues(modelParams(), next),
        edges().filter((e) => e.role === 'reference').length,
      )
      const previous = paramValue(spec)
      if (resolved.available === false || previous === undefined || !numericRange(resolved))
        continue
      if (!mediaParamProblem(resolved, previous)) continue
      const adjusted = numericValue(resolved, Number(previous))
      if (adjusted === undefined || mediaParamProblem(resolved, adjusted)) continue
      if (adjusted === resolved.default && !cloud()) delete next[spec.name]
      else next[spec.name] = adjusted
    }
    void props.apply([
      { op: 'update', id: props.node.id, params: next, ...previewBox(ratioOf(p, value)) },
    ])
  }

  /**
   * 尚无结果的卡片：选择宽高比时框按所选比例改变形状（短边不变），重新选择「自动」时恢复缺省比例；
   * 有结果后框按结果的实际尺寸确定（由服务端写入磁盘时决定），此处不修改。非宽高比参数返回空对象。
   */
  const previewBox = (ratio: string | null): { w?: number; h?: number } => {
    if (ratio === null || props.node.versions.length > 0) return {}
    const [a, b] = ratio.split(':').map(Number) as [number, number]
    const target = ratio === 'auto' ? blankBox(props.node.output) : { w: a, h: b }
    const box = fitBox(props.node, target)
    return box.w === props.node.w && box.h === props.node.h ? {} : box
  }

  /** 一节中的选项；大范围整数返回 `null`，改用加减按钮。 */
  const cellsOf = (s: Section): Cell[] | null => {
    const p = s.p
    const at = () => shapeAt(p, paramValue(p))
    if (s.kind === 'ratio') {
      return ratiosOf(p).map((ratio) => ({
        text: ratio ?? '自动',
        of: ratio,
        checked: () => at() !== undefined && at()?.ratio === ratio,
        pick: () => pickRatio(p, ratio),
      }))
    }
    if (s.kind === 'tier') {
      return tiersOf(p).map((tier) => ({
        text: tier,
        of: tier,
        checked: () => at()?.tier === tier,
        pick: () => pickTier(p, tier),
      }))
    }
    return (
      choicesOf(p)?.map((v) => ({
        text: cellText(p, v),
        of: v,
        checked: () => paramValue(p) === v,
        pick: () => setParam(p, v),
      })) ?? null
    )
  }
  /** 宽高比节，以及取值为比例的参数（视频的宽高比），在选项上绘制图形。 */
  const drawn = (s: Section) =>
    s.kind === 'ratio' || (s.kind === 'param' && (choicesOf(s.p) ?? []).some((v) => shapeOf(v)))

  /** 切换宽高比：保留当前档位；当前档位没有该宽高比时取表中第一个匹配项。 */
  const pickRatio = (p: MediaParamOption, ratio: string | undefined) => {
    const table = p.shapes ?? []
    const tier = shapeAt(p, paramValue(p))?.tier
    const hit =
      table.find((s) => s.ratio === ratio && s.tier === tier) ??
      table.find((s) => s.ratio === ratio)
    if (hit) setParam(p, hit.value)
  }
  /**
   * 换模型时沿用当前的宽高比与时长，返回写入后的全部参数；不需要改动时为 undefined。
   * 各模型表示同一设置的参数不同：宽高比一个渠道用 `aspect_ratio` 取「16:9」，另一个用 `size` 取「1280x720」；
   * 时长一个用 `seconds` 取字符串「28」，另一个用 `duration` 取整数 28。参数名或取值类型不同时，卡片上保留的
   * 旧取值对新模型不起作用，新模型按其缺省值生成。
   * 宽高比按对照表换算为新模型中同一宽高比的取值，档位相同的优先，新模型没有该宽高比时不改；
   * 时长按新模型时长参数的取值类型写入同一秒数，新模型不接受该秒数时在使用时按其缺省值（`activeMediaParams`）。
   */
  const carriedTo = (next: CardModel): Record<string, unknown> | undefined => {
    const params = { ...props.node.params }
    let changed = false
    const write = (p: MediaParamOption, value: unknown) => {
      if ((params[p.name] ?? p.default) === value) return
      params[p.name] = value
      changed = true
    }
    const from = modelParams()
      .map((p) => shapeAt(p, paramValue(p)))
      .find((s) => s?.ratio !== undefined)
    const durationParam = modelParams().find((p) => UNIT[p.name] === '秒')
    const seconds = durationParam ? Number(paramValue(durationParam)) : Number.NaN
    for (const p of next.params) {
      const table = p.shapes ?? []
      const hit =
        from &&
        (table.find((s) => s.ratio === from.ratio && s.tier === from.tier) ??
          table.find((s) => s.ratio === from.ratio))
      if (hit) write(p, hit.value)
      if (UNIT[p.name] === '秒' && Number.isFinite(seconds))
        write(
          p,
          (p.values ?? p.presets)?.find((v) => Number(v) === seconds) ??
            (p.type === 'integer' || p.type === 'number' ? seconds : String(seconds)),
        )
    }
    return changed ? params : undefined
  }

  /** 切换档位：保留当前宽高比；当前为「自动」且接口不接受档位简写时取 1:1。 */
  const pickTier = (p: MediaParamOption, tier: string) => {
    const table = p.shapes ?? []
    const ratio = shapeAt(p, paramValue(p))?.ratio
    const hit =
      table.find((s) => s.tier === tier && s.ratio === ratio) ??
      table.find((s) => s.tier === tier && s.ratio === '1:1') ??
      table.find((s) => s.tier === tier)
    if (hit) setParam(p, hit.value)
  }

  /** 加减：到达下限后再减一次为「自动」（有 `auto` 时），从「自动」增加一次回到下限。 */
  const step = (p: MediaParamOption, delta: number) => {
    const v = paramValue(p)
    const range = numericRange(p)
    const min = range?.min ?? 0
    if (v === undefined || v === p.auto) {
      if (delta > 0) setParam(p, numericValue(p, min))
      return
    }
    const next = Number(v) + delta * (range?.step ?? 1)
    if (next < min) {
      if (p.auto !== undefined) setParam(p, p.auto)
      return
    }
    setParam(p, numericValue(p, next))
  }

  const paramSection = (definition: Section) => {
    const s: Section = {
      kind: definition.kind,
      get p() {
        return resolvedParams().find((p) => p.name === definition.p.name) ?? definition.p
      },
    }
    return (
      <section class="canvas-params-section" classList={{ 'canvas-param-optional': s.p.advanced }}>
        <div class="canvas-params-title">
          <span>{s.kind === 'ratio' ? '宽高比' : s.kind === 'tier' ? '分辨率' : s.p.label}</span>
        </div>
        <Show
          when={cellsOf(s)}
          fallback={
            <Show
              when={s.p.type === 'string' && !numericRange(s.p)}
              fallback={
                <div class="canvas-seg canvas-stepper">
                  <Show when={!s.p.advanced}>
                    <button type="button" aria-label="减少" onClick={() => step(s.p, -1)}>
                      −
                    </button>
                  </Show>
                  <input
                    type="number"
                    aria-label={s.p.label}
                    min={
                      s.p.auto === undefined
                        ? numericRange(s.p)?.min
                        : Math.min(numericRange(s.p)?.min ?? s.p.auto, s.p.auto)
                    }
                    max={numericRange(s.p)?.max}
                    step={numericRange(s.p)?.step ?? 1}
                    placeholder={
                      s.p.name === 'seed' ? '随机' : s.p.advanced ? defaultText(s.p) : '自动'
                    }
                    value={
                      s.p.advanced
                        ? String(activeParams()[s.p.name] ?? '')
                        : paramValue(s.p) === s.p.auto
                          ? ''
                          : String(paramValue(s.p) ?? '')
                    }
                    onChange={(e) => {
                      const value = e.currentTarget.value.trim()
                      if (value === '') {
                        e.currentTarget.value =
                          s.p.advanced || s.p.default === s.p.auto ? '' : String(s.p.default ?? '')
                        return setParam(s.p, undefined)
                      }
                      const numeric = numericValue(s.p, Number(value))
                      if (numeric === undefined) return
                      e.currentTarget.value = numeric === s.p.auto ? '' : String(numeric)
                      setParam(s.p, numeric)
                    }}
                  />
                  <Show when={UNIT[s.p.name]}>
                    <span>{UNIT[s.p.name]}</span>
                  </Show>
                  <Show when={!s.p.advanced}>
                    <button type="button" aria-label="增加" onClick={() => step(s.p, 1)}>
                      +
                    </button>
                  </Show>
                </div>
              }
            >
              <textarea
                class="canvas-param-text"
                aria-label={s.p.label}
                maxLength={s.p.maxLength}
                placeholder="可选"
                value={String(activeParams()[s.p.name] ?? '')}
                onChange={(e) => setParam(s.p, e.currentTarget.value)}
              />
            </Show>
          }
        >
          {(cells) => (
            <Show
              when={s.p.advanced && cells().length > 1}
              fallback={
                <Switch
                  fallback={
                    <div
                      class="canvas-seg"
                      classList={{ drawn: drawn(s) }}
                      style={{ '--cols': String(cells().length <= ONE_ROW ? cells().length : 4) }}
                    >
                      <For each={cells().map((c) => c.of)}>
                        {(value) => {
                          const cell = () => cells().find((c) => c.of === value)
                          return (
                            <button
                              type="button"
                              role="menuitemradio"
                              aria-checked={cell()?.checked() ?? false}
                              onClick={() => cell()?.pick()}
                            >
                              <Show when={drawn(s)}>
                                <RatioIcon of={value} />
                              </Show>
                              <span class="truncate">{cell()?.text}</span>
                            </button>
                          )
                        }}
                      </For>
                    </div>
                  }
                >
                  <Match when={s.p.name === 'voice' || (!drawn(s) && cells().length > ONE_ROW)}>
                    <ParamPicker param={s.p} choices={cells()} />
                  </Match>
                </Switch>
              }
            >
              <select
                class="canvas-param-select"
                aria-label={s.p.label}
                value={
                  activeParams()[s.p.name] === undefined || activeParams()[s.p.name] === s.p.default
                    ? ''
                    : JSON.stringify(activeParams()[s.p.name])
                }
                onChange={(e) =>
                  setParam(
                    s.p,
                    e.currentTarget.value === '' ? undefined : JSON.parse(e.currentTarget.value),
                  )
                }
              >
                <option value="">{defaultText(s.p)}</option>
                <For
                  each={cells()
                    .filter((c) => c.of !== undefined && c.of !== s.p.default)
                    .map((c) => c.of)}
                >
                  {(value) => <option value={JSON.stringify(value)}>{cellText(s.p, value)}</option>}
                </For>
              </select>
            </Show>
          )}
        </Show>
      </section>
    )
  }

  const frameEdge = (role: 'first_frame' | 'last_frame') => edges().find((e) => e.role === role)
  const canSwap = () => {
    if (!slot('first_frame').visible || !slot('last_frame').visible) return false
    const first = frameEdge('first_frame')
    const last = frameEdge('last_frame')
    if (!first && !last) return false
    const target = first ? 'last_frame' : 'first_frame'
    const remaining: MediaInputRole[] = roles().filter(
      (r) => r !== 'first_frame' && r !== 'last_frame',
    )
    if (first && last) remaining.push('first_frame')
    return !slot(target, remaining).disabledReason
  }

  const swapFrames = () => {
    const ops: CanvasOp[] = edges()
      .filter((e) => e.role === 'first_frame' || e.role === 'last_frame')
      .map((e) => ({
        op: 'update',
        id: e.id,
        role: e.role === 'first_frame' ? 'last_frame' : 'first_frame',
      }))
    if (ops.length) void props.apply(ops)
  }

  // 只在计价条件变化时查询，平移、缩放与文档刷新不重复询价。
  const quoteKey = createMemo(() =>
    JSON.stringify([model()?.provider, model()?.id, props.node.output, requestParams(), roles()]),
  )
  let quoteSeq = 0
  createEffect(
    on(quoteKey, () => {
      const m = model()
      const mine = ++quoteSeq
      setPrice(null)
      const output = props.node.output
      // 使用对话模型的类别按 token 计价，发送前无法估算。
      if (!m || m.onDevice || isChatOutput(output)) {
        setPrice(null)
        return
      }
      const timer = setTimeout(() => {
        const roles = edges().map((e) => e.role)
        void quoteCard({
          output,
          provider: m.provider,
          model: m.id,
          params: requestParams(),
          inputs: {
            images: roles.filter((r) => r !== 'video' && r !== 'audio').length,
            videos: roles.filter((r) => r === 'video').length,
            audios: roles.filter((r) => r === 'audio').length,
          },
        }).then(
          (q) => mine === quoteSeq && setPrice(q),
          () => mine === quoteSeq && setPrice(null),
        )
      }, 300)
      onCleanup(() => clearTimeout(timer))
    }),
  )

  const InputTile = (p: { edge: ReturnType<typeof mediaInputsOf>[number] }) => (
    <div class="canvas-input">
      <Thumb view={props.view} nodeId={p.edge.from} />
      <i>{ROLE_LABEL[p.edge.role]}</i>
      <Show when={mediaOf(props.view, p.edge.from).path}>
        {(path) => (
          <button
            class="canvas-input-view"
            type="button"
            aria-label={`查看${ROLE_LABEL[p.edge.role]}`}
            data-tip={path()}
            onClick={() => openFileInPanel(path())}
          />
        )}
      </Show>
      <button
        class="canvas-input-remove"
        type="button"
        aria-label="断开"
        onClick={() => void props.apply([{ op: 'remove', id: p.edge.id }])}
      >
        <IconX size={10} />
      </button>
    </div>
  )

  const frameSlot = (role: 'first_frame' | 'last_frame') => {
    const edge = () => frameEdge(role)
    return (
      <Show
        when={edge()}
        fallback={
          <Show when={slot(role).visible}>
            <button
              class="canvas-input"
              type="button"
              aria-label={ROLE_LABEL[role]}
              disabled={!!slot(role).disabledReason}
              data-tip={reasonText(slot(role).disabledReason)}
              onClick={(e) => openPicker(e.currentTarget, role)}
            >
              <IconPlus size={16} stroke={1.8} />
              <span class="cap">{ROLE_LABEL[role]}</span>
            </button>
          </Show>
        }
      >
        {(e) => <InputTile edge={e()} />}
      </Show>
    )
  }

  return (
    <div
      class="canvas-panel"
      classList={{ tall: props.tall }}
      style={{ left: `${props.left}px`, top: `${props.top}px`, width: `${props.width}px` }}
    >
      <button
        class="icon-btn canvas-panel-expand"
        type="button"
        aria-label={props.tall ? '收起' : '展开'}
        onClick={() => props.onTall(!props.tall)}
      >
        <IconExpand size={14} collapse={props.tall} />
      </button>

      <Show when={showInputs()}>
        <div
          class="canvas-inputs"
          onWheel={(e) => {
            // 普通鼠标滚轮横向浏览素材，触控板的横向滚动保持原生行为。
            if (e.ctrlKey || e.metaKey || e.deltaX !== 0 || e.deltaY === 0) return
            const strip = e.currentTarget
            if (strip.scrollWidth <= strip.clientWidth) return
            const scale =
              e.deltaMode === WheelEvent.DOM_DELTA_LINE
                ? 16
                : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
                  ? strip.clientWidth
                  : 1
            e.preventDefault()
            strip.scrollLeft += e.deltaY * scale
          }}
        >
          {frameSlot('first_frame')}
          <Show when={canSwap()}>
            <button
              class="canvas-swap icon-btn"
              type="button"
              aria-label="互换首尾帧"
              onClick={swapFrames}
            >
              ⇄
            </button>
          </Show>
          {frameSlot('last_frame')}
          {/* 按连线 id 保留素材；每次 JSON 响应中的连线对象都是新对象。 */}
          <For
            each={edges()
              .filter((e) => e.role !== 'first_frame' && e.role !== 'last_frame')
              .map((e) => e.id)}
          >
            {(id) => (
              <Show when={edges().find((e) => e.id === id)}>
                {(edge) => <InputTile edge={edge()} />}
              </Show>
            )}
          </For>
          <Show
            when={sourceParam() && sourceUrl()}
            fallback={
              <Show when={sourceParam() || referenceKinds().length}>
                <button
                  class="canvas-input"
                  type="button"
                  aria-label="添加素材"
                  disabled={!sourceParam() && !!addReason()}
                  data-tip={sourceParam()?.label ?? reasonText(addReason())}
                  onClick={(e) =>
                    sourceParam()
                      ? toggle('link', e.currentTarget)
                      : openPicker(e.currentTarget, 'reference')
                  }
                >
                  <IconPlus size={16} stroke={1.8} />
                </button>
              </Show>
            }
          >
            <div class="canvas-input">
              <IconGlobe size={16} />
              <button
                class="canvas-input-view"
                type="button"
                aria-label="替换源链接"
                data-tip={sourceUrl()}
                onClick={(e) => toggle('link', e.currentTarget)}
              />
              <button
                class="canvas-input-remove"
                type="button"
                aria-label="移除源链接"
                onClick={() => setParam(sourceParam()!, undefined)}
              >
                <IconX size={10} />
              </button>
            </div>
          </Show>
        </div>
      </Show>

      <Show when={showPrompt()}>
        <div
          class="canvas-prompt"
          contentEditable
          spellcheck={false}
          data-placeholder={
            sourceParam()?.sourcePrompt ||
            (props.node.output === 'audio' && audioReferences()
              ? '描述音频，输入 @ 引用音色'
              : PLACEHOLDER[props.node.output])
          }
          ref={(el) => {
            editor = el
            render(draft())
            listen(el)
          }}
        />
      </Show>
      <Show when={showPrompt() && preview()}>
        {/* 使用 `loaded()`：`previewText()` 在读取期间使外层 Suspense 显示占位，点击标签时整块画布闪烁。 */}
        <pre class="canvas-text-preview">
          {
            relabelInputs(
              loaded(previewText) ?? '',
              props.view.mentions?.[props.node.id] ?? {},
              props.view.requiredMentions?.[props.node.id],
            ).text
          }
        </pre>
      </Show>

      <Show when={resultNotice()}>
        {(notice) => (
          <details class="canvas-result-notice">
            <summary>{notice().title}</summary>
            <div>{notice().message}</div>
          </details>
        )}
      </Show>
      <Show when={stopping() || stopNotice()}>
        <output class="canvas-stop-notice" id={`canvas-stop-${nodeId}`}>
          {stopping() ? '正在停止…' : stopNotice()}
        </output>
      </Show>

      {/*
        运行前须修正的问题由服务端判定（`promptInputProblems` 等，与运行时的拒绝相同），换模型后即显示，不等点击生成。
        只占一行、全文在悬停提示中：面板高度固定，多行提示会占满提示词区。
      */}
      <Show when={inputIssue()}>
        {(text) => (
          <output class="canvas-check-notice" data-tip={text()}>
            {text()}
          </output>
        )}
      </Show>
      {/* 发送时按所选模型改写的手写素材编号（服务端 `promptRelabels`），只占一行，全文在悬停提示中。 */}
      <Show when={props.view.relabels?.[props.node.id]?.join('、')}>
        {(text) => (
          <output class="canvas-relabel-notice" data-tip={text()}>
            发送时改写：{text()}
          </output>
        )}
      </Show>

      <div class="canvas-bar">
        <button
          class="mode-chip model"
          type="button"
          onClick={(e) => toggle('model', e.currentTarget)}
        >
          <span class="truncate">{model()?.label ?? '未配置模型'}</span>
          <IconChevron size={10} dir={chevron('model')} />
        </button>
        <Show when={sections().length}>
          <button
            class="mode-chip params"
            type="button"
            onClick={(e) => toggle('params', e.currentTarget)}
          >
            <span class="truncate">
              {paramsText(
                model()?.onDevice ? params().filter((p) => p.type === 'enum') : params(),
                paramValue,
              )}
            </span>
            <IconChevron size={10} dir={chevron('params')} />
          </button>
        </Show>
        <Show when={canMention()}>
          <button
            class="mode-chip"
            type="button"
            aria-label="引用素材"
            onClick={(e) => openPicker(e.currentTarget)}
          >
            @
          </button>
        </Show>
        <span class="spacer" />
        <Show when={model()?.onDevice}>
          <span class="canvas-price">本机运行</span>
        </Show>
        <Show when={price()}>
          {(q) => {
            const label = () => {
              const value = q()
              return value.cost === null ? '按 Token 计费' : formatMoney(value.cost, value.currency)
            }
            const detail = () => {
              const value = q()
              return value.cost === null
                ? `输入 ${formatMoney(value.tokenRates.input, value.currency)} / 百万 Token；输出 ${formatMoney(value.tokenRates.output, value.currency)} / 百万 Token`
                : undefined
            }
            return (
              <span class="canvas-price" data-tip={detail()}>
                {label()}
              </span>
            )
          }}
        </Show>
        {/* 生成中发送键替换为停止键，同会话输入框。 */}
        <Show
          when={running()}
          fallback={
            <button
              class="send-btn"
              classList={{ 'has-content': hasInput() }}
              type="button"
              aria-label="生成"
              disabled={!canSend()}
              onClick={send}
            >
              <IconSend size={16} />
            </button>
          }
        >
          <button
            class="send-btn"
            type="button"
            aria-label={stopping() ? '正在请求停止' : '停止'}
            aria-busy={stopping()}
            aria-describedby={stopping() || stopNotice() ? `canvas-stop-${nodeId}` : undefined}
            data-tip={
              otherSession()
                ? '请在发起生成的会话中停止'
                : (stopNotice() ?? '暂停等待；支持取消时撤销任务')
            }
            disabled={stopping() || otherSession()}
            onClick={() => void stop()}
          >
            <Show when={stopping()} fallback={<IconStop size={16} />}>
              <IconSpinner size={16} />
            </Show>
          </button>
        </Show>
      </div>

      <Show when={menu()}>
        {(m) => (
          <Switch>
            <Match when={m().kind === 'pick'}>
              <AnchoredMenu class="canvas-pick" anchor={m().anchor} placement="above-start">
                <SourcePicker
                  nodes={pickable()}
                  files={roleOf(m()) !== undefined}
                  kinds={mediaKinds()}
                  accepts={acceptsPath}
                  accept={mediaKinds()
                    .map((k) => `${k}/*`)
                    .join(',')}
                  single={roleOf(m()) !== 'reference'}
                  thumb={(id) => <Thumb view={props.view} nodeId={id} />}
                  onNode={(id) => pick(id)}
                  onFile={(path) => void place([{ path }])}
                  onUpload={(files) => void place(files.map((file) => ({ file })))}
                />
              </AnchoredMenu>
            </Match>
            <Match when={m().kind === 'link' && sourceParam()}>
              {(p) => (
                <AnchoredMenu
                  class="canvas-pick canvas-pick-link"
                  anchor={m().anchor}
                  placement="above-start"
                >
                  <SourceLinkPicker
                    param={p()}
                    value={sourceUrl()}
                    onSave={(value) => {
                      setParam(p(), value)
                      setMenu(null)
                    }}
                  />
                </AnchoredMenu>
              )}
            </Match>
            <Match when={m().kind === 'params'}>
              <AnchoredMenu
                class="canvas-params-panel"
                anchor={m().anchor}
                placement="above-start"
                lockHeight
              >
                <For each={sections().filter((s) => !s.p.advanced && !videoControls().includes(s))}>
                  {paramSection}
                </For>
                <Show when={videoControls().length}>
                  <div class="canvas-params-row">
                    <For each={videoControls()}>{paramSection}</For>
                  </div>
                </Show>
                <Show when={sections().some((s) => s.p.advanced)}>
                  <details class="canvas-params-advanced">
                    <summary>更多设置</summary>
                    <For each={sections().filter((s) => s.p.advanced)}>{paramSection}</For>
                  </details>
                </Show>
              </AnchoredMenu>
            </Match>
            <Match when={m().kind === 'model'}>
              <AnchoredMenu class="canvas-bar-menu" anchor={m().anchor} placement="above-start">
                <Show when={!models().length}>
                  <button
                    type="button"
                    onClick={() => {
                      setMenu(null)
                      openSettings('models')
                    }}
                  >
                    打开模型库
                  </button>
                </Show>
                <For each={models()}>
                  {(o) => (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={o === model()}
                      onClick={() => {
                        setMenu(null)
                        const carried = carriedTo(o)
                        void props.apply([
                          ...(!props.node.model && model()
                            ? [
                                {
                                  op: 'update' as const,
                                  id: props.node.id,
                                  provider: model()!.provider,
                                  model: model()!.id,
                                  params: props.node.params,
                                },
                              ]
                            : []),
                          {
                            op: 'update',
                            id: props.node.id,
                            provider: o.provider,
                            model: o.id,
                            ...(carried ? { params: carried } : {}),
                          },
                        ])
                      }}
                    >
                      <span class="truncate">{o.label}</span>
                      <Show
                        when={models().some(
                          (other) =>
                            other !== o &&
                            other.label === o.label &&
                            (other.onDevice || o.onDevice),
                        )}
                      >
                        <span class="truncate">{o.onDevice ? '本机运行' : o.provider}</span>
                      </Show>
                      <Show when={o === model()}>
                        <IconCheck size={14} />
                      </Show>
                    </button>
                  )}
                </For>
              </AnchoredMenu>
            </Match>
          </Switch>
        )}
      </Show>
    </div>
  )
}
