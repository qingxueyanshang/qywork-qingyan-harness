import {
  COMPACT_PERCENT_STEP,
  COMPACT_TIERS,
  type CompactTier,
  FONT_SCALE_RANGE,
  type FollowUpMode,
  IDLE_COMPACTION_MIN_TOKENS_DEFAULT,
  IDLE_COMPACTION_MIN_TOKENS_MAX,
  IDLE_COMPACTION_MIN_TOKENS_MIN,
  IDLE_COMPACTION_MIN_TOKENS_STEP,
  isDefaultPersonalization,
  type PermissionMode,
  type ThemePref,
} from '@qywork/core'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'
import { suspendUntil } from '../../lib/resource.ts'
import { client } from '../../lib/store/client.ts'
import { awaitingDevice, hasLocalHost, targetFeatures } from '../../lib/store/devices.ts'
import {
  currentPersonalization,
  editPreferences,
  followUpMode,
  fontScale,
  hideChatCredits,
  inAppPet,
  isDesktopShell,
  petPrefs,
  preferencesError,
  setPetPrefs,
  theme,
  workspace,
} from '../../lib/store/index.ts'
import { ConfirmDialog } from '../ConfirmDialog.tsx'
import { ConfigStatus } from './ConfigStatus.tsx'
import {
  config,
  configError,
  configPath,
  configSettled,
  ensureConfig,
  patchConfig,
  reloadConfig,
  replaceConfig,
} from './configStore.ts'
import {
  environment,
  environmentError,
  environmentSettled,
  reloadEnvironment,
} from './environmentStore.ts'
import { LoadState } from './LoadState.tsx'
import { OnOff } from './OnOff.tsx'
import { PersonalizationDialog } from './PersonalizationDialog.tsx'
import { PetPicker } from './PetPicker.tsx'
import { PathRow, Row } from './Row.tsx'
import { UpdateSettings } from './UpdateSettings.tsx'

const THEMES: { id: ThemePref; label: string }[] = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
]

const FOLLOWUP_MODES: { id: FollowUpMode; label: string }[] = [
  { id: 'queue', label: '加入队列' },
  { id: 'steer', label: '调整方向' },
]

const PERMISSION_MODES: { id: PermissionMode; label: string }[] = [
  { id: 'auto', label: '自动审批' },
  { id: 'full', label: '完全访问' },
]

/**
 * 自动压缩比例的一档：松开滑块时写入一次配置，拖动过程中只更新右侧的读数。
 * 范围与步长取自 `COMPACT_TIERS`，与服务端的校验同源。
 */
function CompactPercentRow(props: { tier: CompactTier }) {
  const [dragging, setDragging] = createSignal<number | null>(null)
  const saved = () => config()?.compactPercent?.[props.tier.key] ?? props.tier.default
  const value = () => dragging() ?? saved()
  const label = `自动压缩比例 · ${props.tier.label}`
  return (
    <Row label={label}>
      <div class="personal-slider">
        <input
          type="range"
          aria-label={label}
          min={props.tier.min}
          max={props.tier.max}
          step={COMPACT_PERCENT_STEP}
          value={value()}
          onInput={(e) => setDragging(Number(e.currentTarget.value))}
          onChange={(e) => {
            const next = Number(e.currentTarget.value)
            // 先写入乐观值再清除拖动值：顺序颠倒时滑块与读数在两次更新之间回到旧值。
            if (next !== saved()) {
              void replaceConfig((cur) => ({
                ...cur,
                compactPercent: { ...cur.compactPercent, [props.tier.key]: next },
              }))
            }
            setDragging(null)
          }}
        />
        <span class="personal-slider-value">{value()}%</span>
      </div>
    </Row>
  )
}

/**
 * 闲时自动压缩的触发阈值：松开滑块时写入一次配置，拖动过程中只更新右侧的读数。
 * 范围、步长与默认值取自 `@qywork/core`，与服务端的校验同源。
 */
function IdleCompactionTokensRow() {
  const [dragging, setDragging] = createSignal<number | null>(null)
  const saved = () => config()?.idleCompactionMinTokens ?? IDLE_COMPACTION_MIN_TOKENS_DEFAULT
  const value = () => dragging() ?? saved()
  const label = '闲时压缩触发阈值'
  return (
    <Row label={label}>
      <div class="personal-slider">
        <input
          type="range"
          aria-label={label}
          min={IDLE_COMPACTION_MIN_TOKENS_MIN}
          max={IDLE_COMPACTION_MIN_TOKENS_MAX}
          step={IDLE_COMPACTION_MIN_TOKENS_STEP}
          value={value()}
          onInput={(e) => setDragging(Number(e.currentTarget.value))}
          onChange={(e) => {
            const next = Number(e.currentTarget.value)
            // 先写入乐观值再清除拖动值：顺序颠倒时滑块与读数在两次更新之间回到旧值。
            if (next !== saved()) {
              void patchConfig({ idleCompactionMinTokens: next })
            }
            setDragging(null)
          }}
        />
        <span class="personal-slider-value">{Math.round(value() / 1000)}K</span>
      </div>
    </Row>
  )
}

/**
 * 运行环境：QyWork 需要调用的外部程序是否已安装。
 *
 * 状态分为三种：已安装 / 需要安装 / 未安装（可选）。「未安装（可选）」这一档不能省略：缺少 rg 只会使搜索变慢
 * （由内置遍历替代），node 只在安装插件时使用；若把它们也标为「需要安装」，首次打开设置页时显示
 * 大量红色警告，真正缺失的依赖难以辨认。
 *
 * 已安装时只显示路径，不显示用途。缺失的后果只在缺失时才需要阅读。依赖齐全的机器上本节应为
 * 四行路径，而不是四段说明（B7：删除这句后用户是否仍能使用？能 → 删除）。
 *
 * 按钮只在服务端声明可以安装时出现（`canInstall`：本机有可用的包管理器与终端、该依赖有包名），
 * 不提供点击即报错的按钮（B5）。由 QyWork 自行下载的一项（内置浏览器）在下载期间显示进度，每秒重新读取一次。
 * 安装窗口打开期间该行显示「安装中」、不显示按钮，每 3 秒重新读取一次，窗口关闭后显示安装结果。间隔不取 1 秒：
 * 每次读取对缺失的依赖各执行一次 winget 探测（约 80 ms，阻塞服务进程）。
 */
function EnvironmentRows() {
  void reloadEnvironment()
  const deps = () => environment() ?? []
  const [busy, setBusy] = createSignal('')
  const [result, setResult] = createSignal('')
  const [speech, setSpeech] = createSignal<{ action: 'install' | 'uninstall'; message: string }>()
  createEffect(() => {
    const ms = deps().some((d) => d.progress !== undefined)
      ? 1000
      : deps().some((d) => d.installing)
        ? 3000
        : 0
    if (!ms) return
    const timer = setTimeout(() => void reloadEnvironment(), ms)
    onCleanup(() => clearTimeout(timer))
  })

  async function install(id: string, action?: 'install' | 'uninstall' | 'inspect') {
    setBusy(id)
    setResult('')
    try {
      const r = await client.api<{ note?: string; description?: string }>('/api/host/install', {
        method: 'POST',
        body: JSON.stringify({ id, action }),
      })
      if (action === 'inspect' && r.description) {
        setSpeech({ action: 'install', message: r.description })
        return
      }
      setResult(r.note ?? '')
      void reloadEnvironment()
    } catch (e) {
      setResult(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  return (
    <>
      <Show when={environment() === null}>
        <LoadState error={environmentError()} onRetry={() => void reloadEnvironment()} />
      </Show>
      {/* 使用行式布局，不使用 `stack`。按钮是宽度有限的控件，应在右缘对齐成一列（`Row.tsx` 的判据）；
          四行按钮各自换行排在左侧时，本节高度增加一倍。路径虽长，但它是说明而不是控件，
          在左栏中被截断优于占用按钮的位置。 */}
      <For each={deps()}>
        {(d) => (
          <div class="setting-row" classList={{ warn: d.path === null && d.required }}>
            <div class="setting-row-text">
              <span class="setting-row-label">
                {d.label}
                {d.progress !== undefined
                  ? ` · 下载中 ${Math.round(d.progress * 100)}%`
                  : d.installing
                    ? ' · 安装中'
                    : d.path === null
                      ? d.required
                        ? ' · 需要安装'
                        : ' · 未安装（可选）'
                      : ' · 已安装'}
              </span>
              <span class="setting-row-hint">{d.hint || d.path}</span>
            </div>
            <Show when={d.id === 'speech' && d.path && !d.installing}>
              <div class="setting-row-control">
                <button
                  class="btn-ghost sm"
                  type="button"
                  disabled={!!busy()}
                  onClick={() =>
                    setSpeech({
                      action: 'uninstall',
                      message: '移除语音合成模型及独立运行库，保留已生成的音频。',
                    })
                  }
                >
                  卸载
                </button>
              </div>
            </Show>
            <Show when={d.canInstall}>
              <div class="setting-row-control">
                <button
                  class="btn-primary"
                  type="button"
                  disabled={busy() !== ''}
                  onClick={() => void install(d.id, d.id === 'speech' ? 'inspect' : undefined)}
                >
                  {busy() === d.id ? (d.id === 'speech' ? '检测中…' : '正在打开安装窗口…') : '安装'}
                </button>
              </div>
            </Show>
          </div>
        )}
      </For>
      <ConfirmDialog
        open={!!speech()}
        title={speech()?.action === 'install' ? '安装 Qwen3-TTS？' : '卸载 Qwen3-TTS？'}
        message={speech()?.message}
        confirmLabel={speech()?.action === 'install' ? '安装' : '卸载'}
        danger={speech()?.action === 'uninstall'}
        onConfirm={() => {
          const choice = speech()
          setSpeech(undefined)
          if (choice) void install('speech', choice.action)
        }}
        onCancel={() => setSpeech(undefined)}
      />
      <Show when={result()}>
        {(r) => (
          <div class="setting-row stack">
            <span class="setting-row-hint">{r()}</span>
          </div>
        )}
      </Show>
    </>
  )
}

/**
 * 通用。
 *
 * 本页最容易变成无法归类内容的集合。归入本页的判据是
 * 修改的对象是应用本身，而不是 agent 的某个模块：外观、本机是否缺少依赖、
 * 配置和会话的存储位置、其他设备如何接入。
 *
 * 手机接入按此判据归入本页：它涉及应用的访问方式，与主题、安装位置同类，
 * 而不是 agent 的一项能力；后者全部位于「模块」页。
 *
 * 模型和命令边界各自独立成页：它们条目多，每次修改都需要阅读说明，放在本页会使
 * 上述各项被淹没。
 */
export function GeneralSettings() {
  if (!awaitingDevice()) {
    ensureConfig()
    suspendUntil(() => configSettled() && (!targetFeatures().shell || environmentSettled()))
  }
  const [personalOpen, setPersonalOpen] = createSignal(false)
  const [petError, setPetError] = createSignal<string | null>(null)

  return (
    <>
      <Show when={hasLocalHost()}>
        <UpdateSettings />
      </Show>
      <Show when={personalOpen()}>
        <PersonalizationDialog onClose={() => setPersonalOpen(false)} />
      </Show>
      <section class="settings-block">
        <h3 class="settings-block-head">偏好</h3>
        <div class="setting-rows">
          {/* 使用三态而不是深色开关：开关关闭后，系统切换为深色时应用是否跟随，
              界面上无法区分。`system` 必须单独作为一项。 */}
          <Row label="主题">
            <div class="seg">
              <For each={THEMES}>
                {(t) => (
                  <button
                    class="seg-item"
                    classList={{ active: theme() === t.id }}
                    type="button"
                    onClick={() => editPreferences({ theme: t.id })}
                  >
                    {t.label}
                  </button>
                )}
              </For>
            </div>
          </Row>
          <Row label="字体大小">
            <div class="personal-slider">
              <input
                type="range"
                aria-label="字体大小"
                min={FONT_SCALE_RANGE[0] * 100}
                max={FONT_SCALE_RANGE[1] * 100}
                step={1}
                value={Math.round(fontScale() * 100)}
                onInput={(e) => {
                  // 拖动中即时应用。字体变化使本行上方各行的高度变化，按滑块的位移滚动设置页，
                  // 滑块在拖动过程中保持在指针下。
                  const input = e.currentTarget
                  const top = input.getBoundingClientRect().top
                  editPreferences({ fontScale: Number(input.value) / 100 })
                  input
                    .closest('.settings-scroll')
                    ?.scrollBy(0, input.getBoundingClientRect().top - top)
                }}
              />
              <span class="personal-slider-value">{Math.round(fontScale() * 100)}%</span>
            </div>
          </Row>
          {/* 个性化的编辑控件较多，放在弹窗中（`PersonalizationDialog`），本页只显示是否已修改。 */}
          <Show when={!awaitingDevice()}>
            <Row label="个性化">
              <button class="btn-ghost sm" type="button" onClick={() => setPersonalOpen(true)}>
                {isDefaultPersonalization(currentPersonalization()) ? '默认' : '自定义'}
              </button>
            </Row>
          </Show>
          <Show when={inAppPet}>
            <Row label="应用内宠物">
              <span class="petw-setting">
                <OnOff
                  label="应用内宠物"
                  on={petPrefs().place === 'app'}
                  onPick={(on) => setPetPrefs({ place: on ? 'app' : 'hidden' })}
                />
              </span>
            </Row>
          </Show>
          <Show when={isDesktopShell()}>
            <Row label="桌面宠物">
              <OnOff
                label="桌面宠物"
                on={petPrefs().place === 'desktop'}
                onPick={(on) => setPetPrefs({ place: on ? 'desktop' : 'hidden' })}
              />
            </Row>
          </Show>
          <Show when={isDesktopShell() || (inAppPet && !awaitingDevice())}>
            <Row label="宠物皮肤">
              <PetPicker onError={setPetError} />
            </Row>
            <Show when={petError()}>{(e) => <div class="settings-error">{e()}</div>}</Show>
          </Show>
          {/* 会话运行中发出的消息默认采用的处理方式。
              放在设置中而不是输入框旁：它很少修改；若常驻主界面，run 每次启动和停止
              都会增减一个控件，相邻的主按钮随之移位。单条消息需要使用另一种方式时按
              `Ctrl+Enter`，或在发出后点击卡片上的方式名称。 */}
          <Row label="跟进处理方式">
            <div class="seg">
              <For each={FOLLOWUP_MODES}>
                {(m) => (
                  <button
                    class="seg-item"
                    classList={{ active: followUpMode() === m.id }}
                    aria-pressed={followUpMode() === m.id}
                    type="button"
                    onClick={() => editPreferences({ followUpMode: m.id })}
                  >
                    {m.label}
                  </button>
                )}
              </For>
            </div>
          </Row>
          <Show when={!awaitingDevice() && targetFeatures().fullAccess}>
            <Row label="新对话默认权限">
              <fieldset class="seg" aria-label="新对话默认权限">
                <For each={PERMISSION_MODES}>
                  {(m) => (
                    <button
                      class="seg-item"
                      classList={{ active: !!config() && (config()?.mode ?? 'auto') === m.id }}
                      type="button"
                      aria-pressed={!!config() && (config()?.mode ?? 'auto') === m.id}
                      disabled={!config()}
                      onClick={() => void patchConfig({ mode: m.id })}
                    >
                      {m.label}
                    </button>
                  )}
                </For>
              </fieldset>
            </Row>
          </Show>
          <Row label="隐藏对话中的消耗金额">
            <OnOff
              label="隐藏对话中的消耗金额"
              on={hideChatCredits() === true}
              onPick={(on) => editPreferences({ hideChatCredits: on })}
            />
          </Row>
          <Show when={preferencesError()}>{(e) => <div class="settings-error">{e()}</div>}</Show>
        </div>
      </section>

      <Show when={!awaitingDevice()}>
        {/* 配置加载完成后再渲染压缩控件：加载前拖动或切换无法写入。 */}
        <Show when={config()}>
          <section class="settings-block">
            <h3 class="settings-block-head">上下文压缩</h3>
            <div class="setting-rows">
              <For each={COMPACT_TIERS}>{(tier) => <CompactPercentRow tier={tier} />}</For>
              <Row
                label="闲时自动压缩"
                hint="会话闲置超过缓存有效期且上下文占用超过触发阈值时，在后台自动压缩（默认开启）。"
              >
                <OnOff
                  label="闲时自动压缩"
                  on={config()?.idleCompaction !== false}
                  onPick={(on) => void patchConfig({ idleCompaction: on })}
                />
              </Row>
              <IdleCompactionTokensRow />
            </div>
          </section>
        </Show>

        {/* 不嵌套在 `config()` 内部。配置无法读取时本节仍须显示：
          模型为何没有 run_command 与配置能否加载是两件事，
          两者绑定时，配置一旦出错，用户将无法得知原因。 */}
        <Show when={targetFeatures().shell}>
          <section class="settings-block">
            <h3 class="settings-block-head">运行环境</h3>
            <div class="setting-rows">
              <EnvironmentRows />
            </div>
          </section>
        </Show>

        <Show
          when={config()}
          fallback={<LoadState error={configError()} onRetry={() => void reloadConfig()} />}
        >
          <section class="settings-block">
            <h3 class="settings-block-head">位置</h3>
            <div class="setting-rows">
              <PathRow label="配置文件" value={configPath()} />
              <PathRow
                label="当前工作区"
                value={workspace()?.root || workspace()?.name || '未选择'}
              />
            </div>
          </section>
        </Show>

        <Show when={config()}>
          <ConfigStatus />
        </Show>
      </Show>
    </>
  )
}
