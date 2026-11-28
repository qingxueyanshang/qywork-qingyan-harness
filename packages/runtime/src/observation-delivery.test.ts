/**
 * 观察结果从工具边界到会话账本的完整链路。
 *
 * 覆盖范围：`tools/desktop-results.ts`、`tools/browser-results.ts`、`tools/resources.ts`
 * 与 `runtime/sink.ts` 的 `RuntimeSink` / `collectResourceGarbage` 在真实 `Store` +
 * `ContentStore` 上的协作；`agent/registry.ts` 的 `ToolRegistry.execute` 与 `agent/delivery.ts` 的投递额度记账；
 * `runtime/transcript.ts` 的工具结果信封与 `agent/loop/request.ts` 当轮信封的形状一致；
 * `agent/compaction.ts` 的 `condenseMessage` 对资源引用的保留；电脑控制的观察在
 * `agent/loop/index.ts` 装配的请求中只追加：同一窗口的多份完整观察、上一个 run 留在历史中的控件表、
 * 差异投递的基底，在之后的请求中都逐字保留。
 *
 * 工具侧的上限、视图选取与故障降级已在 `tools/desktop-results.test.ts`、
 * `tools/browser-results.test.ts`、`tools/resources.test.ts` 中用内存 sink 验证，
 * 此处只验证跨层部分：真实分片存储、step 写入账本、回放、只追加、收纳、回收与跨工具记账。
 *
 * 夹具全部为合成数据：控件名、元素名、页面标题与地址均不取自真实应用或网页。
 * 正文按内容库的分片大小构造：只有跨分片读取才能证明分片拼接没有错位；
 * 断言用 `ContentStore.info().chunkCount` 取得实际分片数，不在测试中复制该常数。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentLoop,
  batchRemaining,
  type CompactionOutcome,
  type CompactionPort,
  chargeBatchBudget,
  condenseMessage,
  type LoopPersistence,
  openBatchBudget,
  Ports,
  provide,
  type SinkPort,
  type ToolContext,
  type ToolContextBase,
  ToolRegistry,
} from '@qywork/agent'
import type { ChatRequest, LlmAdapter, ProviderEvent, WireMessage, WireToolCall } from '@qywork/ai'
import { DEFAULT_DENSITY, estimateRequest, lookupModel } from '@qywork/ai'
import type { AgentEvent, ConversationId, RunId, StepId, WorkspaceId } from '@qywork/core'
import {
  appendStep,
  appendTextToStep,
  ContentStore,
  contentPathFor,
  createConversation,
  createRun,
  getResource,
  listSteps,
  markStepExecuting,
  Store,
  settleToolStep,
  upsertWorkspace,
} from '@qywork/store'
import {
  type BrowserElement,
  type BrowserObservation,
  type BrowserOptionsPage,
  BrowserPort,
  type BrowserSelectOption,
  type DesktopElement,
  DesktopPort,
  type DesktopSnapshot,
  registerBuiltinTools,
} from '@qywork/tools'
import { collectResourceGarbage, RuntimeSink } from './sink.ts'
import { stepsToUnits } from './transcript.ts'

const WINDOW = 200_000

// ─────────────────────────── 夹具 ───────────────────────────

/** 控件行的行尾标记。命中位于长行末尾，从行首截取的片段中不包含该标记。 */
const 行尾标记 = '末尾标记-'
/** 带行尾标记的控件个数。搜索续查须在真实分片存储上跨页，该数量远超单页输出量。 */
const 条目数 = 480

/** 单个控件的值超出视图容量，用于验证长值保留在存盘正文中。 */
const 长值 = '合成长文本。'.repeat(10_000)

const 根: DesktopElement = {
  ref: 'e1',
  windowRoot: true,
  depth: 0,
  role: 'window',
  name: '合成窗口',
  automationId: '',
  enabled: true,
  offscreen: false,
  actions: [],
}
const 分组: DesktopElement = {
  ref: 'e2',
  parentRef: 'e1',
  depth: 1,
  role: 'group',
  name: '合成分组 🙂',
  automationId: 'group',
  enabled: true,
  offscreen: false,
  actions: [],
}
const 焦点框: DesktopElement = {
  ref: 'e3',
  parentRef: 'e1',
  depth: 1,
  role: 'edit',
  name: '焦点框',
  automationId: 'focused',
  value: '',
  enabled: true,
  offscreen: false,
  focused: true,
  actions: [{ action: 'set_value', delivery: ['background'] }],
}
const 长值框: DesktopElement = {
  ref: 'e4',
  parentRef: 'e1',
  depth: 1,
  role: 'edit',
  name: '长值框',
  automationId: 'longValue',
  value: 长值,
  enabled: true,
  offscreen: false,
  actions: [{ action: 'set_value', delivery: ['background'] }],
}
/**
 * 空串、false、0 与一个 null 字段一并写入存盘正文。
 *
 * 协议中没有 null 字段，由夹具构造一个：JSONL 将 null 转为缺省，或将缺省补为 null，
 * 都会使读取结果与原观察不相等，且两种情况都不会报错。
 */
const 特殊值: DesktopElement = {
  ref: 'e5',
  parentRef: 'e1',
  depth: 0,
  role: 'edit',
  name: '',
  automationId: '',
  value: '',
  enabled: false,
  offscreen: false,
  weakIdentity: false,
  selection: { multiple: false, required: false, selected: [], truncated: null },
  actions: [],
} as unknown as DesktopElement
/** 动作目标，排在整张表最后：能否进入视图取决于优先级，与位置无关。 */
const 目标: DesktopElement = {
  ref: 'e6',
  parentRef: 'e2',
  depth: 2,
  role: 'button',
  name: '目标按钮',
  automationId: 'target',
  enabled: true,
  offscreen: false,
  actions: [{ action: 'invoke', delivery: ['background'] }],
}

/** `value` 是最后一个键，因此标记位于该行行尾。 */
function 条目(i: number): DesktopElement {
  return {
    ref: `e${100 + i}`,
    parentRef: 'e1',
    depth: 1,
    role: 'text',
    name: `合成条目 ${i} 🙂 ${'甲乙丙丁'.repeat(40)}`,
    automationId: `item-${i}`,
    enabled: true,
    offscreen: false,
    actions: [],
    value: `合成取值 ${'戊己庚辛'.repeat(40)} ${行尾标记}${i}`,
  }
}

const 大表: DesktopElement[] = [
  根,
  分组,
  焦点框,
  长值框,
  特殊值,
  ...Array.from({ length: 条目数 }, (_, i) => 条目(i + 1)),
  目标,
]
const 小表: DesktopElement[] = [根, 分组, 目标]

function 快照(elements: DesktopElement[], observationId = 'do_1'): DesktopSnapshot {
  return {
    windowId: 'dw_1',
    app: '合成应用',
    title: '合成标题 🙂',
    observationId,
    capturedAt: 1,
    elements,
    truncated: false,
    truncatedBy: [],
    filteredBy: [],
    visited: elements.length,
    windowEnabled: true,
    windowCovered: false,
  }
}

function desktopPort(table: DesktopElement[]): DesktopPort {
  const after = 快照(table, 'do_2')
  return {
    foregroundEnabled: () => true,
    windows: async () => [{ windowId: 'dw_1', app: '合成应用', title: '合成标题 🙂' }],
    observe: async () => 快照(table),
    observation: (windowId) => (windowId === 'dw_1' ? 快照(table) : null),
    captureImage: async () => {
      throw new Error('本组夹具不截图')
    },
    act: async () => ({ dispatch: 'submitted', actionId: 'da_1', observation: after }),
    readText: async () => ({
      app: '合成应用',
      title: '合成标题 🙂',
      text: '',
      truncated: false,
      selectionSupport: 'none',
      selection: [],
    }),
    wait: async () => ({ found: true, observation: after }),
    release: async () => {},
  }
}

/** 名称、值与正文按采集侧的 200 字上限填满，一律使用中文字符以占满字节。 */
function 大元素(i: number): BrowserElement {
  return {
    ref: `e${i}`,
    role: 'button',
    name: `合成元素 ${'子丑寅卯'.repeat(48)}`,
    tag: 'button',
    value: `合成取值 ${'辰巳午未'.repeat(48)}`,
    text: `合成正文 ${'申酉戌亥'.repeat(48)} ${行尾标记}${i}`,
  }
}

/** 缺省的 `checked` / `expanded` / `selected` 在往返过程中不得变为 false。 */
const 状态齐全: BrowserElement = {
  ref: 'e117',
  role: 'checkbox',
  name: '合成复选框 🙂',
  tag: 'input',
  inputType: 'checkbox',
  checked: false,
  expanded: false,
  selected: false,
  disabled: false,
  value: '',
}

function 选项(i: number): BrowserSelectOption {
  return {
    label: `合成选项 ${i} ${'甲乙丙丁'.repeat(48)}`,
    value: `合成取值 ${i} ${'壬癸子丑'.repeat(48)}`,
  }
}

/** 三个下拉框合计 90 个选项摘要，与采集侧的合计上限处于同一量级。 */
function 下拉(ref: string): BrowserElement {
  return {
    ref,
    role: 'combobox',
    name: '合成下拉 🙂 甲乙丙',
    tag: 'select',
    value: '',
    options: [
      { label: '', value: '' },
      ...Array.from({ length: 28 }, (_, i) => 选项(i)),
      { label: '丁🙂', value: 'd', disabled: true },
    ],
    optionsTotal: 420,
    optionsTruncated: true,
  }
}

const 大页: BrowserObservation = {
  tabId: 'bt_1',
  url: 'https://合成站点.invalid/list',
  title: '合成长列表 🙂',
  elements: [
    ...Array.from({ length: 116 }, (_, i) => 大元素(i + 1)),
    状态齐全,
    下拉('e118'),
    下拉('e119'),
    下拉('e120'),
  ],
  framesPending: ['f9c1'],
}

/** 30 项是采集侧单次返回的选项上限，每项的 label 与 value 各按 200 字填满。 */
const 大选项页: BrowserOptionsPage = {
  tabId: 'bt_1',
  ref: 'e119',
  items: [
    ...Array.from({ length: 28 }, (_, i) => ({
      label: `合成选项 ${i} ${'庚辛壬癸'.repeat(48)}`,
      value: `合成取值 ${'寅卯辰巳'.repeat(48)}`,
    })),
    { label: '', value: '', disabled: true },
    { label: '末项🙂', value: 'last', selected: true },
  ],
  total: 420,
  offset: 40,
  nextOffset: 70,
}

function browserPort(page: BrowserObservation): BrowserPort {
  return {
    localFiles: () => {},
    tabs: async () => [
      { tabId: 'bt_1', url: 'https://合成站点.invalid/', title: '合成小页', controlled: true },
    ],
    open: async (url) => ({ tabId: 'bt_9', url, title: '', controlled: true }),
    bind: async (tabId) => ({
      tabId,
      url: 'https://合成站点.invalid/',
      title: '合成小页',
      controlled: true,
    }),
    close: async () => {},
    navigate: async () => ({ observation: page, settle: 'quiet' }),
    observe: async (input) => (input.optionsFor ? 大选项页 : page),
    act: async () => ({ element: 'button 提交', observation: page, settle: 'quiet' }),
    wait: async () => ({ met: true, observation: page }),
    upload: async (input) => ({ files: input.paths }),
    download: async (input) => ({ path: input.absolutePath, bytes: 3 }),
    release: async () => {},
  }
}

// ─────────────────────────── 装配 ───────────────────────────

interface Harness {
  dir: string
  dbPath: string
  store: Store
  content: ContentStore
  workspaceId: WorkspaceId
  conversationId: ConversationId
  runId: RunId
  sink: RuntimeSink
  registry: ToolRegistry
}

/**
 * 每条用例使用一对真实数据库文件。
 *
 * 目录不在此处删除：关闭数据库不保证释放文件句柄（见 `Store.close`），Windows 上同一进程内
 * `rmSync` 会报 EBUSY。整轮的临时目录由 `scripts/run-tests.ts` 在测试子进程退出之后统一清理。
 */
const open: Harness[] = []
afterEach(() => {
  for (const h of open.splice(0)) {
    try {
      h.content.close()
    } catch {
      // 用例可能已关闭正文库以制造写入失败。
    }
    h.store.close()
  }
})

function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'qywork-observation-'))
  const dbPath = join(dir, 'a.sqlite3')
  const store = new Store({ path: dbPath })
  const content = new ContentStore(contentPathFor(dbPath))
  const ws = upsertWorkspace(store, dir, 'ws')
  const conv = createConversation(store, {
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    title: 't',
  })
  const run = createRun(store, {
    conversationId: conv.id,
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    clientRequestId: crypto.randomUUID(),
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  })
  const registry = new ToolRegistry()
  registerBuiltinTools(
    registry,
    new Ports([provide(DesktopPort, {} as DesktopPort), provide(BrowserPort, {} as BrowserPort)]),
  )
  const h: Harness = {
    dir,
    dbPath,
    store,
    content,
    workspaceId: ws.id,
    conversationId: conv.id,
    runId: run.id,
    sink: new RuntimeSink(store, content, run.id),
    registry,
  }
  open.push(h)
  return h
}

function toolCtx(input: {
  h: Harness
  window?: number
  sink?: SinkPort | null
  desktop?: DesktopPort
  browser?: BrowserPort
}): ToolContext {
  return {
    workspaceRoot: input.h.dir,
    conversationId: input.h.conversationId,
    runId: input.h.runId,
    model: 'test',
    contextWindow: input.window ?? WINDOW,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), Number.POSITIVE_INFINITY, 0),
    sink: input.sink === undefined ? input.h.sink : input.sink,
    port: new Ports([
      ...(input.desktop ? [provide(DesktopPort, input.desktop)] : []),
      ...(input.browser ? [provide(BrowserPort, input.browser)] : []),
    ]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

type Outcome = Awaited<ReturnType<ToolRegistry['execute']>>

interface Resourceful {
  resources?: { resourceId: string }[]
}

function resourceIdOf(outcome: Outcome): string {
  const refs = (outcome as Resourceful).resources ?? []
  expect(refs).toHaveLength(1)
  return String(refs[0]?.resourceId)
}

/** 存入内容库的字节，经由账本取回，不依赖工具结果。 */
function storedBody(h: Harness, resourceId: string): Uint8Array {
  const row = getResource(h.store, resourceId)
  expect(row?.contentHash).toBeTruthy()
  const body = h.content.readAll(row?.contentHash ?? '')
  expect(body).not.toBeNull()
  return body as Uint8Array
}

/** 沿 `nextOffset` 逐页读取到末尾，返回拼接后的正文。页位置未前进时失败。 */
async function readWhole(h: Harness, ctx: ToolContext, resourceId: string): Promise<string> {
  const registry = h.registry
  let offset: number | null = 0
  let last = -1
  let out = ''
  let guard = 0
  while (offset !== null) {
    const r = await registry.execute('read_resource', { resource_id: resourceId, offset }, ctx)
    expect(r.status).toBe('success')
    const page = r.data as unknown as { content: string; offset: number; nextOffset: number | null }
    expect(page.offset).toBeGreaterThan(last)
    last = page.offset
    out += page.content
    offset = page.nextOffset
    guard++
    expect(guard).toBeLessThan(500)
  }
  return out
}

interface Hit {
  line: number
  offset: number
  lineOffset: number
  text: string
  wholeLine: boolean
}

async function searchWhole(
  h: Harness,
  ctx: ToolContext,
  resourceId: string,
  query: string,
): Promise<Hit[]> {
  const registry = h.registry
  let offset: number | null = 0
  const hits: Hit[] = []
  let guard = 0
  while (offset !== null) {
    const r = await registry.execute(
      'read_resource',
      { resource_id: resourceId, query, offset },
      ctx,
    )
    expect(r.status).toBe('success')
    const page = r.data as unknown as { hits: Hit[]; nextOffset: number | null }
    hits.push(...page.hits)
    offset = page.nextOffset
    guard++
    expect(guard).toBeLessThan(200)
  }
  return hits
}

/** 将存盘正文按行还原为一份观察。 */
function fromJsonl(text: string): { meta: Record<string, unknown>; rows: unknown[] } {
  const lines = text.split('\n')
  return {
    meta: JSON.parse(lines[0] as string) as Record<string, unknown>,
    rows: lines.slice(1).map((line) => JSON.parse(line) as unknown),
  }
}

// ─────────────────────────── 真实分片存储上的存盘与读取 ───────────────────────────

describe('真实内容库：存盘正文跨分片，沿 nextOffset 完整读取', () => {
  test('desktop 大观察：读取的字节与存盘正文相等，逐行与原观察字段值深度相等', async () => {
    const h = harness()
    const ctx = toolCtx({ h, desktop: desktopPort(大表) })
    const r = await h.registry.execute(
      'desktop_act',
      { windowId: 'dw_1', action: 'invoke', ref: 'e6' },
      ctx,
    )
    expect(r.status).toBe('success')

    const id = resourceIdOf(r)
    const stored = storedBody(h, id)
    const hash = getResource(h.store, id)?.contentHash ?? ''
    // 只有跨分片才能证明分片拼接没有错位。
    expect(h.content.info(hash)?.chunkCount).toBeGreaterThan(1)

    const back = await readWhole(h, ctx, id)
    expect(back).not.toContain('�')
    expect(Buffer.from(back, 'utf8').equals(Buffer.from(stored))).toBe(true)

    const { meta, rows } = fromJsonl(back)
    const { elements, ...expected } = 快照(大表, 'do_2')
    expect(meta).toEqual(expected)
    expect(rows).toEqual(elements)
    // 缺省、null、false、0、空串与长值均原样保留。
    const 回读特殊 = rows.find((e) => (e as DesktopElement).ref === 'e5') as Record<string, unknown>
    expect(回读特殊.value).toBe('')
    expect(回读特殊.enabled).toBe(false)
    expect(回读特殊.depth).toBe(0)
    expect((回读特殊.selection as { truncated: unknown }).truncated).toBeNull()
    expect('rect' in 回读特殊).toBe(false)
    expect((rows.find((e) => (e as DesktopElement).ref === 'e4') as DesktopElement).value).toBe(
      长值,
    )
  })

  test('browser 大页：读取的字节与存盘正文相等，缺省的状态位未被补为 false', async () => {
    const h = harness()
    const ctx = toolCtx({ h, browser: browserPort(大页) })
    const r = await h.registry.execute('browser_observe', { tabId: 'bt_1' }, ctx)
    expect(r.status).toBe('success')

    const id = resourceIdOf(r)
    const stored = storedBody(h, id)
    const hash = getResource(h.store, id)?.contentHash ?? ''
    expect(h.content.info(hash)?.chunkCount).toBeGreaterThan(1)

    const back = await readWhole(h, ctx, id)
    expect(back).not.toContain('�')
    expect(Buffer.from(back, 'utf8').equals(Buffer.from(stored))).toBe(true)

    const { meta, rows } = fromJsonl(back)
    const { elements, ...expected } = 大页
    expect(meta).toEqual(expected)
    expect(rows).toEqual(elements)
    const 普通 = rows[0] as BrowserElement
    expect('checked' in 普通).toBe(false)
    expect('expanded' in 普通).toBe(false)
    const 复选 = rows.find((e) => (e as BrowserElement).ref === 'e117') as BrowserElement
    expect(复选.checked).toBe(false)
    expect(复选.value).toBe('')
  })

  /**
   * 选项页一次最多 30 项、每项 200 字，正文无法进入第二个分片。
   * 本用例验证同一读取路径在小正文上的字段完整性，跨分片由前两条用例覆盖。
   */
  test('browser 选项页：读取的字节与存盘正文相等，所属观察与翻页位置保持原样', async () => {
    const h = harness()
    const ctx = toolCtx({ h, browser: browserPort(大页) })
    const r = await h.registry.execute(
      'browser_observe',
      { tabId: 'bt_1', optionsFor: { ref: 'e119' } },
      ctx,
    )
    expect(r.status).toBe('success')

    const id = resourceIdOf(r)
    const back = await readWhole(h, ctx, id)
    expect(Buffer.from(back, 'utf8').equals(Buffer.from(storedBody(h, id)))).toBe(true)

    const { meta, rows } = fromJsonl(back)
    const { items, ...expected } = 大选项页
    expect(meta).toEqual(expected)
    expect(rows).toEqual(items)
    const data = r.data as { total: number; offset: number; nextOffset: number; ref: string }
    expect(data.total).toBe(420)
    expect(data.offset).toBe(40)
    expect(data.nextOffset).toBe(70)
    expect(data.ref).toBe('e119')
  })
})

describe('真实分片存储上的搜索续查', () => {
  test('长控件行行尾的命中：跨页读完无遗漏、无重复，返回整条控件记录，lineOffset 指向该控件的行首', async () => {
    const h = harness()
    const ctx = toolCtx({ h, desktop: desktopPort(大表) })
    const r = await h.registry.execute('desktop_observe', { windowId: 'dw_1' }, ctx)
    const id = resourceIdOf(r)

    // 第一行为元数据，之后是 `大表` 的元素；因此带标记的第一个控件位于第 7 行。
    const 首行 = 1 + 大表.findIndex((e) => e.ref === 'e101') + 1
    const hits = await searchWhole(h, ctx, id, 行尾标记)
    expect(hits.map((x) => x.line)).toEqual(Array.from({ length: 条目数 }, (_, i) => 首行 + i))
    expect(new Set(hits.map((x) => x.offset)).size).toBe(条目数)
    // 行号与命中正文一致：遗漏或重复一条都会使这一组错位。
    for (const hit of hits) expect(hit.text).toContain(`${行尾标记}${hit.line - 首行 + 1}`)

    // 命中位于行尾：返回整条控件记录，从行首的 ref 开始，可直接解析。
    const 末条 = hits[hits.length - 1] as Hit
    expect(末条.wholeLine).toBe(true)
    expect(末条.text).toContain(`${行尾标记}${条目数}`)
    expect((JSON.parse(末条.text) as { ref: string }).ref).toBe(`e${100 + 条目数}`)

    // 以 lineOffset 作为 offset 读取，得到的是该控件所在行的行首。
    const 整行 = await h.registry.execute(
      'read_resource',
      { resource_id: id, offset: 末条.lineOffset, length: 64 },
      ctx,
    )
    expect(
      String((整行.data as { content: string }).content).startsWith(`{"ref":"e${100 + 条目数}"`),
    ).toBe(true)
  })

  test('单页无法容纳时给出续查位置，读取到末尾时才为 null', async () => {
    const h = harness()
    const ctx = toolCtx({ h, desktop: desktopPort(大表) })
    const id = resourceIdOf(await h.registry.execute('desktop_observe', { windowId: 'dw_1' }, ctx))

    const first = await h.registry.execute(
      'read_resource',
      { resource_id: id, query: 行尾标记 },
      ctx,
    )
    const data = first.data as { hits: Hit[]; nextOffset: number | null }
    expect(data.hits.length).toBeGreaterThan(0)
    expect(data.hits.length).toBeLessThan(条目数)
    expect(data.nextOffset).not.toBeNull()
    expect(first.message).toContain(`offset=${data.nextOffset}`)
  })
})

// ─────────────────────────── 各层形状一致 ───────────────────────────

const okOutcome: CompactionOutcome = {
  status: 'compacted',
  summarized: false,
  manifest: {
    revision: 1,
    summaries: [],
    compactedMessageCount: 0,
    facts: { filesTouched: [], openItems: [], userConstraints: [] },
    createdAt: 0,
  },
}

/** 按脚本回放的模拟 adapter，原样记录每次收到的请求。 */
function scriptedAdapter(turns: (WireToolCall[] | null)[], seen: ChatRequest[]): LlmAdapter {
  let turn = 0
  const spec = lookupModel('claude-opus-5', 'anthropic_messages')
  return {
    kind: 'anthropic_messages',
    transmits: { effort: true },
    spec,
    async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
      seen.push(req)
      const calls = turns[turn++] ?? null
      yield { type: 'request_prepared', measuredInputTokens: estimateRequest(req, spec.density) }
      yield { type: 'response_started', headersAt: Date.now() }
      if (calls) yield { type: 'tool_calls', calls, at: Date.now() }
      else yield { type: 'text_delta', delta: '完成', at: Date.now() }
      yield { type: 'done', stopReason: calls ? 'tool_use' : 'end_turn', rawStopReason: '' }
    },
  }
}

/** step 写入真实数据库；`userSteps` 记录 run 内是否补发过用户消息。 */
function persistence(store: Store, counters: { userSteps: number }): LoopPersistence {
  let seq = 0
  return {
    nextSeq: () => ++seq,
    markImagesUndelivered: () => [],
    markRequestHeaders: () => {},
    markRequestHedge: () => {},
    markRequestFirstEvent: () => {},
    markRequestContent: () => {},
    recordRequestDiagnostic: () => {},
    openTextStep: (runId, s) => appendStep(store, { runId, seq: s, kind: 'text', content: '' }).id,
    openThinkingStep: (runId, s) =>
      appendStep(store, { runId, seq: s, kind: 'thinking', content: '' }).id,
    landUserStep: (runId, s, input) => {
      counters.userSteps++
      return appendStep(store, { runId, seq: s, kind: 'user', content: input.text }).id
    },
    failThinkingSteps: () => {},
    appendText: (stepId, delta) => appendTextToStep(store, stepId as StepId, delta),
    openToolStep: (runId, s, call, batchId, callIndex, waveIndex, action) =>
      appendStep(store, {
        runId,
        seq: s,
        kind: 'tool_action',
        toolName: call.name,
        toolCallId: call.id,
        providerBatchId: batchId,
        callIndex,
        executionWaveIndex: waveIndex,
        status: 'running',
        payload: { kind: 'tool_call', args: call.arguments, action },
      }).id,
    markExecuting: (stepId) => markStepExecuting(store, stepId as StepId),
    settleTool: (stepId, status, outcome, args, action, durationMs) =>
      settleToolStep(
        store,
        stepId as StepId,
        status,
        { kind: 'tool_result', args, outcome, action },
        durationMs,
      ).outcome,
    saveUsage: () => {},
    recordCompaction: () => {},
    openRequest: () => 'pr_test',
    markRequestSent: () => {},
    settleRequest: () => {},
  }
}

function makeBase(h: Harness, runId: RunId, desktop: DesktopPort): () => ToolContextBase {
  return () => ({
    workspaceRoot: h.dir,
    conversationId: h.conversationId,
    runId,
    model: 'test',
    contextWindow: WINDOW,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), Number.POSITIVE_INFINITY, 0),
    sink: new RuntimeSink(h.store, h.content, runId),
    port: new Ports([provide(DesktopPort, desktop)]).get,
    signal: new AbortController().signal,
    requestPermission: async () => ({ allowed: true }),
  })
}

/** 在同一会话中新建一条 run：用于在另一个 run 中读取同一资源，以及将上一条 run 的消息投影为历史。 */
function anotherRun(h: Harness): RunId {
  return createRun(h.store, {
    conversationId: h.conversationId,
    workspaceId: h.workspaceId,
    provider: 'p',
    model: 'm',
    clientRequestId: crypto.randomUUID(),
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  }).id
}

function toolMessageOf(messages: WireMessage[], callId: string): WireMessage {
  const m = messages.find((x) => x.role === 'tool' && x.toolCallId === callId)
  expect(m).toBeDefined()
  return m as WireMessage
}

function replayToolContent(h: Harness, runId: RunId, callId: string): string {
  const messages = stepsToUnits(listSteps(h.store, runId)).flatMap((u) => u.messages)
  const content = toolMessageOf(messages, callId).content
  expect(typeof content).toBe('string')
  return content as string
}

function countRows(h: Harness): { refs: number; blobs: number } {
  const n = (sql: string, db: Store | ContentStore) =>
    db.db.query<{ n: number }, []>(sql).get()?.n ?? 0
  return {
    refs: n('SELECT COUNT(*) AS n FROM intermediate_resources', h.store),
    blobs: n('SELECT COUNT(*) AS n FROM content_blobs', h.content),
  }
}

/** 执行一轮：一次 desktop 动作与一次收尾，返回当轮信封与核对账本所需的字段。 */
async function runDesktopAct(
  h: Harness,
  table: DesktopElement[],
): Promise<{ runId: RunId; callId: string; live: string; message: WireMessage }> {
  const runId = h.runId
  const callId = 'c_desktop_1'
  const seen: ChatRequest[] = []
  const loop = new AgentLoop({
    adapter: scriptedAdapter(
      [
        [
          {
            id: callId,
            name: 'desktop_act',
            arguments: { windowId: 'dw_1', action: 'invoke', ref: 'e6' },
          },
        ],
        null,
      ],
      seen,
    ),
    registry: h.registry,
    systemPrompt: 'sys',
    persist: persistence(h.store, { userSteps: 0 }),
    makeToolContext: makeBase(h, runId, desktopPort(table)),
  })
  for await (const _ of loop.run({
    compactPercent: 80,
    runId,
    history: [],
    signal: new AbortController().signal,
  })) {
    // 事件由各用例自行断言，此处只将 run 执行完毕。
  }
  expect(seen).toHaveLength(2)
  const message = toolMessageOf((seen[1] as ChatRequest).messages, callId)
  expect(typeof message.content).toBe('string')
  return { runId, callId, live: message.content as string, message }
}

describe('同一份结果在各层形状一致', () => {
  /**
   * 原始失败形状：接口把数万字符的思考签名放在调用编号中，编号原样写入信封，每次请求都随正文发送。
   * 信封不含调用编号；收纳后写入执行记录地址，实时一侧与回放一侧的地址与收纳产物逐字相同，前缀缓存不因此失配。
   */
  test('信封不含调用编号，实时与回放的收纳产物带同一个执行记录地址', async () => {
    const h = harness()
    const { runId, callId, live, message } = await runDesktopAct(h, 小表)
    expect(live).not.toContain(callId)

    const replayed = toolMessageOf(
      stepsToUnits(listSteps(h.store, runId)).flatMap((u) => u.messages),
      callId,
    )
    expect(message._record).toMatch(new RegExp(`^${runId}:st_`))
    expect(replayed._record).toBe(message._record)
    const condensed = condenseMessage(message).content as string
    expect(condenseMessage(replayed).content).toBe(condensed)
    expect(JSON.parse(condensed).step_id).toBe(message._record)
    expect(condensed).not.toContain(callId)
  })

  test('当轮请求信封与回放信封逐字相同，资源 id 是同一个已定稿 id', async () => {
    const h = harness()
    const { runId, callId, live } = await runDesktopAct(h, 大表)

    const envelope = JSON.parse(live) as { resources?: string[]; result?: unknown; tool: string }
    expect(envelope.tool).toBe('desktop_act')
    expect(envelope.resources).toHaveLength(1)
    const id = String(envelope.resources?.[0])

    // 账本中只有这一条引用，指向信封中的同一个 id。
    expect(getResource(h.store, id)?.toolName).toBe('desktop_act')
    expect(countRows(h)).toEqual({ refs: 1, blobs: 1 })

    expect(replayToolContent(h, runId, callId)).toBe(live)
    // 回放只读取账本：不重新生成地址，也不再存储一份正文。
    expect(countRows(h)).toEqual({ refs: 1, blobs: 1 })
  })

  test('小控件表完整内联：两侧同样逐字相同，且不产生资源', async () => {
    const h = harness()
    const { runId, callId, live } = await runDesktopAct(h, 小表)

    const envelope = JSON.parse(live) as { resources?: string[]; result?: Record<string, unknown> }
    expect(envelope.resources).toBeUndefined()
    // 投递使用紧凑形状：按结果自带的默认值与动作字典还原后，与去除 parentRef 的原表相等。
    // 字典按投递方式分组，`小表` 的每张动作表都只有一种投递方式，还原顺序与原表一致。
    const observation = envelope.result?.observation as {
      defaults: Record<string, unknown>
      actionSets: Record<string, string[]>[]
      elements: (Record<string, unknown> & { actionSet: number })[]
    }
    const expanded = observation.elements.map(({ actionSet, ...rest }) => ({
      ...observation.defaults,
      ...rest,
      actions: Object.entries(observation.actionSets[actionSet] ?? {}).flatMap(
        ([delivery, names]) => names.map((action) => ({ action, delivery: delivery.split('+') })),
      ),
    }))
    expect(expanded).toEqual(小表.map(({ parentRef: _parentRef, ...rest }) => rest))
    expect(countRows(h)).toEqual({ refs: 0, blobs: 0 })
    expect(replayToolContent(h, runId, callId)).toBe(live)
  })

  test('sequence：逐步回执与停止点写入账本，回放与当轮逐字相同', async () => {
    const h = harness()
    const runId = h.runId
    const callId = 'c_seq_1'
    const seen: ChatRequest[] = []
    const loop = new AgentLoop({
      adapter: scriptedAdapter(
        [
          [
            {
              id: callId,
              name: 'desktop_act_sequence',
              arguments: {
                windowId: 'dw_1',
                steps: [
                  { action: 'invoke', ref: 'e6' },
                  { action: 'invoke', ref: 'e6', expect: { until: 'gone' } },
                ],
              },
            },
          ],
          null,
        ],
        seen,
      ),
      registry: h.registry,
      systemPrompt: 'sys',
      persist: persistence(h.store, { userSteps: 0 }),
      makeToolContext: makeBase(h, runId, desktopPort(大表)),
    })
    for await (const _ of loop.run({
      compactPercent: 80,
      runId,
      history: [],
      signal: new AbortController().signal,
    })) {
      // 事件在这条用例里不作断言，只将 run 执行完毕。
    }

    const live = toolMessageOf((seen[1] as ChatRequest).messages, callId).content as string
    const envelope = JSON.parse(live) as {
      resources?: string[]
      result?: { steps: { index: number }[]; dispatched: number[]; stoppedAt?: number }
    }
    expect(envelope.result?.steps.map((s) => s.index)).toEqual([1, 2])
    expect(envelope.result?.dispatched).toEqual([1, 2])
    expect(envelope.result?.stoppedAt).toBe(2)
    expect(envelope.resources).toHaveLength(1)
    expect(replayToolContent(h, runId, callId)).toBe(live)
  })

  /**
   * 观察 → 动作（界面几乎不变，差异投递）→ 动作（页面跳转，完整投递）。
   *
   * 基底与差异在之后的每个请求中都逐字保留，页面跳转之后的完整投递不改写它们。差异投递
   * 那一条的回放与当轮逐字相同。
   */
  test('差异投递：基底与差异在之后的请求中逐字保留，回放与当轮逐字相同', async () => {
    const h = harness()
    const runId = h.runId
    const 改名 = 小表.map((e) => (e.ref === 'e6' ? { ...e, name: '改过名的按钮' } : e))
    const 跳转 = [
      根,
      { ...分组, ref: 'e90', name: '另一页' },
      { ...目标, ref: 'e91', parentRef: 'e90' },
    ]
    const tables = [小表, 改名, 跳转]
    let at = 0
    const snap = (i: number) => 快照(tables[i] as DesktopElement[], `do_${i + 1}`)
    const port: DesktopPort = {
      ...desktopPort(小表),
      observe: async () => snap(0),
      observation: () => (tables[at] ? snap(at) : null),
      act: async () => {
        at += 1
        return { dispatch: 'submitted', actionId: `da_${at}`, observation: snap(at) }
      },
    }
    const act = (id: string) => ({
      id,
      name: 'desktop_act',
      arguments: { windowId: 'dw_1', action: 'invoke', ref: 'e6' },
    })
    const seen: ChatRequest[] = []
    const loop = new AgentLoop({
      adapter: scriptedAdapter(
        [
          [{ id: 'c_obs', name: 'desktop_observe', arguments: { windowId: 'dw_1' } }],
          [act('c_act1')],
          [act('c_act2')],
          null,
        ],
        seen,
      ),
      registry: h.registry,
      systemPrompt: 'sys',
      persist: persistence(h.store, { userSteps: 0 }),
      makeToolContext: makeBase(h, runId, port),
    })
    for await (const _ of loop.run({
      compactPercent: 80,
      runId,
      history: [],
      signal: new AbortController().signal,
    })) {
      // 事件在这条用例里不作断言，只将 run 执行完毕。
    }
    expect(seen).toHaveLength(4)
    const envelopeIn = (req: ChatRequest, callId: string) =>
      JSON.parse(contentIn(req, callId)) as Envelope
    const observationIn = (e: Envelope) => e.result?.observation as Record<string, unknown>

    const afterDiff = seen[2] as ChatRequest
    expect(envelopeIn(afterDiff, 'c_obs').result?.elements).toBeDefined()
    const diff = observationIn(envelopeIn(afterDiff, 'c_act1'))
    expect(diff.since).toBe('do_1')
    expect((diff.changed as { ref: string }[]).map((e) => e.ref)).toEqual(['e6'])

    const afterJump = seen[3] as ChatRequest
    expect(contentIn(afterJump, 'c_obs')).toBe(contentIn(afterDiff, 'c_obs'))
    expect(contentIn(afterJump, 'c_act1')).toBe(contentIn(afterDiff, 'c_act1'))
    expect(condensedIn(afterJump)).toEqual([])
    const jumped = observationIn(envelopeIn(afterJump, 'c_act2'))
    expect(jumped.since).toBeUndefined()
    expect(jumped.elements).toHaveLength(跳转.length)

    expect(replayToolContent(h, runId, 'c_act1')).toBe(contentIn(afterDiff, 'c_act1'))
  })
})

type Envelope = { result_omitted?: true; result?: Record<string, unknown> }

/** 请求中某次调用的 tool 消息正文。 */
function contentIn(req: ChatRequest, callId: string): string {
  const content = toolMessageOf(req.messages, callId).content
  expect(typeof content).toBe('string')
  return content as string
}

/** 请求中已替换为收纳信封的 tool 消息的调用 id。 */
function condensedIn(req: ChatRequest): string[] {
  return req.messages
    .filter((m) => m.role === 'tool' && typeof m.content === 'string')
    .filter((m) => (JSON.parse(m.content as string) as Envelope).result_omitted === true)
    .map((m) => m.toolCallId ?? '')
}

/** 每次观察返回下一份控件表，观察编号为 do_1、do_2……。 */
function observingPort(tables: DesktopElement[][]): DesktopPort {
  let at = 0
  return {
    ...desktopPort(tables[0] as DesktopElement[]),
    observe: async () => {
      const i = Math.min(at++, tables.length - 1)
      return 快照(tables[i] as DesktopElement[], `do_${i + 1}`)
    },
  }
}

/** 执行一个 run：按脚本逐轮观察，最后一轮输出纯文本并结束。返回适配器收到的每一份请求。 */
async function runObservations(
  h: Harness,
  runId: RunId,
  port: DesktopPort,
  callIds: string[],
  history: WireMessage[],
): Promise<ChatRequest[]> {
  const seen: ChatRequest[] = []
  const loop = new AgentLoop({
    adapter: scriptedAdapter(
      [
        ...callIds.map((id) => [
          { id, name: 'desktop_observe', arguments: { windowId: 'dw_1' } } as WireToolCall,
        ]),
        null,
      ],
      seen,
    ),
    registry: h.registry,
    systemPrompt: 'sys',
    persist: persistence(h.store, { userSteps: 0 }),
    makeToolContext: makeBase(h, runId, port),
  })
  for await (const _ of loop.run({
    compactPercent: 80,
    runId,
    history,
    signal: new AbortController().signal,
  })) {
    // 本组用例不断言事件，只将 run 执行完毕。
  }
  expect(seen).toHaveLength(callIds.length + 1)
  return seen
}

describe('电脑控制的观察在历史中只追加', () => {
  const 改名 = (name: string) => 小表.map((e) => (e.ref === 'e6' ? { ...e, name } : e))

  /** 原始失败形状：同一窗口的后一份完整观察将之前各份替换为收纳信封，改写了已发出的前缀。 */
  test('同一窗口连续三次完整观察：之后的请求中三份控件表均逐字保留，没有收纳信封', async () => {
    const h = harness()
    const calls = ['c_obs1', 'c_obs2', 'c_obs3']
    const port = observingPort([改名('第一次'), 改名('第二次'), 改名('第三次')])
    const seen = await runObservations(h, h.runId, port, calls, [
      { role: 'user', content: '登录', _group: 'historyMessages' },
    ])

    const last = seen[3] as ChatRequest
    for (const [k, callId] of calls.entries()) {
      const first = contentIn(seen[k + 1] as ChatRequest, callId)
      expect((JSON.parse(first) as Envelope).result?.elements).toHaveLength(小表.length)
      expect(contentIn(last, callId)).toBe(first)
    }
    expect(condensedIn(last)).toEqual([])
  })

  /** 原始失败形状：下一个 run 首次观察同一窗口时，上一个 run 留在历史中的最后一份控件表被收纳。 */
  test('第二个 run 的首次完整观察之后，历史中上一个 run 的控件表逐字不变', async () => {
    const h = harness()
    const port = observingPort([改名('第一个 run'), 改名('第二个 run')])
    const first = await runObservations(
      h,
      h.runId,
      port,
      ['c_run1'],
      [{ role: 'user', content: '登录', _group: 'historyMessages' }],
    )
    const live = contentIn(first[1] as ChatRequest, 'c_run1')

    const history: WireMessage[] = [
      { role: 'user', content: '登录', _group: 'historyMessages' },
      ...stepsToUnits(listSteps(h.store, h.runId)).flatMap((u) => u.messages),
      { role: 'user', content: '继续', _group: 'historyMessages' },
    ]
    const second = await runObservations(h, anotherRun(h), port, ['c_run2'], history)

    expect(contentIn(second[0] as ChatRequest, 'c_run1')).toBe(live)
    const after = second[1] as ChatRequest
    expect(contentIn(after, 'c_run1')).toBe(live)
    expect((JSON.parse(contentIn(after, 'c_run2')) as Envelope).result?.elements).toBeDefined()
    expect(condensedIn(after)).toEqual([])
  })
})

describe('收纳之后地址仍保留', () => {
  test('resources 保留、result 被省略，凭该 id 仍能读取全文', async () => {
    const h = harness()
    const { runId, callId, live } = await runDesktopAct(h, 大表)
    const id = String((JSON.parse(live) as { resources: string[] }).resources[0])

    const condensed = condenseMessage({
      role: 'tool',
      content: live,
      toolCallId: callId,
    } as WireMessage)
    const envelope = JSON.parse(condensed.content as string) as {
      resources?: string[]
      result?: unknown
      result_omitted?: boolean
    }
    expect(envelope.resources).toEqual([id])
    expect(envelope.result).toBeUndefined()
    expect(envelope.result_omitted).toBe(true)

    // 回放结果收纳后形状一致：两侧形状不一致时，同一次调用在本轮与下一轮的内容不同。
    const replayed = condenseMessage({
      role: 'tool',
      content: replayToolContent(h, runId, callId),
      toolCallId: callId,
    } as WireMessage)
    expect(replayed.content).toBe(condensed.content)

    const ctx = toolCtx({ h, desktop: desktopPort(大表) })
    const back = await readWhole(h, ctx, id)
    expect(Buffer.from(back, 'utf8').equals(Buffer.from(storedBody(h, id)))).toBe(true)
  })
})

describe('重启、切换会话与回收之后仍可读取', () => {
  test('关闭并重新打开两个数据库：同一 id 读取的正文完全相同', async () => {
    const h = harness()
    const ctx = toolCtx({ h, desktop: desktopPort(大表) })
    const id = resourceIdOf(await h.registry.execute('desktop_observe', { windowId: 'dw_1' }, ctx))
    const before = await readWhole(h, ctx, id)

    h.content.close()
    h.store.close()
    h.store = new Store({ path: h.dbPath })
    h.content = new ContentStore(contentPathFor(h.dbPath))

    // 切换会话：用另一条 run 的 sink 读取同一 id。
    const other = anotherRun(h)
    const reopened = toolCtx({
      h,
      sink: new RuntimeSink(h.store, h.content, other),
      desktop: desktopPort(大表),
    })
    expect(await readWhole(h, reopened, id)).toBe(before)
  })

  test('存续中的 run：回收一次后正文仍保留；run 被删除后才随之回收，读取时报告资源不存在', async () => {
    const h = harness()
    const ctx = toolCtx({ h, desktop: desktopPort(大表) })
    const id = resourceIdOf(await h.registry.execute('desktop_observe', { windowId: 'dw_1' }, ctx))

    expect(collectResourceGarbage(h.store, h.content).removed).toBe(0)
    expect(h.sink.stat(id)).not.toBeNull()
    expect((await readWhole(h, ctx, id)).length).toBeGreaterThan(0)

    // 沿用现有的级联删除：删除 run → 账本行随之删除 → 正文变为可回收。
    h.store.db.query('DELETE FROM runs WHERE id = ?').run(h.runId)
    expect(collectResourceGarbage(h.store, h.content).removed).toBe(1)

    const gone = await h.registry.execute('read_resource', { resource_id: id }, ctx)
    expect(gone.status).toBe('failure')
    expect(gone.errorKind).toBe('resource_not_found')
  })
})

describe('实际用量跨工具可见', () => {
  test('超额的观察不被拒绝、用量全额记账，随后的读取取得的余额为 0，仍投递最小的一份', async () => {
    const h = harness()
    const window = 32_000
    const ctx = toolCtx({ h, window, desktop: desktopPort(大表) })
    writeFileSync(join(h.dir, 'note.txt'), '合成正文\n'.repeat(50), 'utf8')

    openBatchBudget(ctx.state, 1000, 4_000)
    // 本次决策之前的读取已消耗大部分额度。
    expect(chargeBatchBudget(ctx, 800).ok).toBe(true)
    expect(batchRemaining(ctx)).toBe(200)

    const act = await h.registry.execute(
      'desktop_act',
      { windowId: 'dw_1', action: 'invoke', ref: 'e6' },
      ctx,
    )
    expect(act.status).toBe('success')
    expect((act.data as { dispatch: string }).dispatch).toBe('submitted')

    expect(batchRemaining(ctx)).toBe(0)
    // 累计值未被截断到额度以内：1 token 的准入也不再通过。
    expect(chargeBatchBudget(ctx, 1).ok).toBe(false)

    // 余量为 0 时读取仍投递最小的一份，不报失败；该小文件的完整内容在最小份以内。
    const read = await h.registry.execute('read_file', { path: 'note.txt' }, ctx)
    expect(read.status).toBe('success')
    expect((read.data as { content: string }).content).toContain('合成正文')
  })
})

describe('越过收纳阈值之后在同一轮内继续', () => {
  test('历史中带 resources 的观察结果：收纳后继续调用 read_resource，无需补发用户消息', async () => {
    const h = harness()
    const first = await runDesktopAct(h, 大表)
    const id = String((JSON.parse(first.live) as { resources: string[] }).resources[0])

    const history = stepsToUnits(listSteps(h.store, first.runId)).flatMap((u) => u.messages)
    const runId = anotherRun(h)
    const callId = 'c_read_1'
    const seen: ChatRequest[] = []
    const counters = { userSteps: 0 }
    let folded = false
    const compaction: CompactionPort = {
      project: (messages) => (folded ? messages.map(condenseMessage) : messages),
      run: async () => {
        folded = true
        return okOutcome
      },
    }
    const loop = new AgentLoop({
      adapter: scriptedAdapter(
        [
          [{ id: callId, name: 'read_resource', arguments: { resource_id: id, query: 行尾标记 } }],
          null,
        ],
        seen,
      ),
      registry: h.registry,
      systemPrompt: 'sys',
      persist: persistence(h.store, counters),
      makeToolContext: makeBase(h, runId, desktopPort(大表)),
      compaction,
    })

    const events: AgentEvent[] = []
    for await (const ev of loop.run({
      compactPercent: 80,
      runId,
      history,
      // 锚点使占用超过软阈值：1M 窗口 × 0.8 → 800,000。
      anchor: {
        tokens: 900_000,
        throughMessageId: null,
        model: 'claude-opus-5',
        headTokens: 0,
        prompt: 0,
        measured: 0,
        envelopeFingerprint: null,
      },
      signal: new AbortController().signal,
    })) {
      events.push(ev)
    }

    expect(events.some((e) => e.type === 'compaction' && e.phase === 'done')).toBe(true)
    expect(events.some((e) => e.type === 'run.finished')).toBe(true)
    // 在同一轮内完成：没有补发任何用户消息。
    expect(counters.userSteps).toBe(0)
    expect(history.some((m) => m.role === 'user')).toBe(false)

    /*
     * 收纳之后重建的请求中，定位符仍位于规范的 `resources` 键上。
     *
     * 不要改为在整条信封中查找该 id 的子串：`summary` 中含有同一个 id，
     * 而收纳会原样保留 `summary`，子串断言在定位符被丢弃时仍会通过。
     */
    const sent = (seen[0] as ChatRequest).messages
    const condensed = sent
      .filter((m) => m.role === 'tool')
      .map((m) => JSON.parse(String(m.content)) as { resources?: string[]; result_omitted?: true })
    expect(condensed.flatMap((c) => c.resources ?? [])).toEqual([id])
    expect(condensed.some((c) => c.result_omitted === true)).toBe(true)

    // 模型随后读取原文，取得的是存盘正文中的命中。
    const result = replayToolContent(h, runId, callId)
    const envelope = JSON.parse(result) as { status: string; result?: { hits: Hit[] } }
    expect(envelope.status).toBe('success')
    expect((envelope.result?.hits ?? []).length).toBeGreaterThan(0)
  })
})

describe('存盘失败：不发送地址，执行事实不变', () => {
  test('land 抛出异常时 step 中没有 resources，保留 delivery.unsaved，回放形状一致', async () => {
    const h = harness()
    // 正文库不可用：`ContentStore.put` 抛出异常，主库事务随之回滚。
    h.content.close()

    const { runId, callId, live } = await runDesktopAct(h, 大表)
    const envelope = JSON.parse(live) as {
      status: string
      executed: boolean
      resources?: string[]
      result?: { dispatch: string; observation: { delivery: { unsaved?: string } } }
    }

    expect(envelope.status).toBe('success')
    expect(envelope.executed).toBe(true)
    expect(envelope.resources).toBeUndefined()
    expect(envelope.result?.dispatch).toBe('submitted')
    expect(envelope.result?.observation.delivery.unsaved).toBeTruthy()

    const payload = listSteps(h.store, runId).find((s) => s.toolCallId === callId)
      ?.payload as unknown as {
      outcome: { resources?: unknown[]; data: { observation: { delivery: { unsaved?: string } } } }
    }
    expect(payload.outcome.resources).toBeUndefined()
    expect(payload.outcome.data.observation.delivery.unsaved).toBeTruthy()

    // 账本中没有留下指向不存在正文的行。
    expect(
      h.store.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM intermediate_resources').get()
        ?.n,
    ).toBe(0)
    expect(replayToolContent(h, runId, callId)).toBe(live)
  })
})
