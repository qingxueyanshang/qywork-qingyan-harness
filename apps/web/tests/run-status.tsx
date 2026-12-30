/** RunStatusBar 与全局提示的浏览器测试页面，使用主会话和子会话各自的布局。 */
import { DEFAULT_PERSONALIZATION, DEFAULT_UI_PREFERENCES, type RunUsage } from '@qywork/core'
import { render } from 'solid-js/web'
import { Tooltip } from '../src/components/Tooltip.tsx'
import { RunStatusBar } from '../src/components/transcript/status/RunStatusBar.tsx'
import { receivePreferences } from '../src/lib/store/appearance/preferences.ts'
import { PANEL_MIN } from '../src/lib/store/index.ts'
import { paintPersonalization } from '../src/lib/store/theme.ts'
import '../src/styles/tokens.css'
import '../src/styles/base.css'
import '../src/styles/app.css'

const usage: RunUsage = {
  inputTokens: 123456,
  outputTokens: 5432,
  cachedTokens: 900,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  currency: 'CREDIT',
  cost: 1.23,
  turns: [
    {
      turnIndex: 1,
      at: 1000,
      costUsd: 1.23,
      source: 'provider',
      usageStatus: 'ok',
      input: 100,
      output: 8,
      cached: 900,
      cacheWrite: 0,
      reasoning: 0,
    },
  ],
}
const desktop = innerWidth > 820
function Bars() {
  const done = { usage, elapsed: 123.4, running: false }
  return (
    <div class={`conversation-scroll ${desktop ? 'child-cv' : 'transcript'}`}>
      <div class={`conversation-stream-inner ${desktop ? 'child-cv-inner' : 'transcript-inner'}`}>
        <RunStatusBar {...done} running stopReason={null} liveNote="正在执行…" />
        <RunStatusBar {...done} stopReason="awaiting_user" errorMessage="待办详情" />
        <RunStatusBar {...done} stopReason="user_interrupt" />
        <RunStatusBar {...done} stopReason="no_progress" />
        <RunStatusBar
          {...done}
          stopReason="provider_error"
          errorMessage="HTTP 502 网关错误：HTTP 502"
        />
        <RunStatusBar running={false} usage={null} elapsed={null} stopReason="process_exit" />
      </div>
    </div>
  )
}

render(
  () => (
    <>
      <div
        class="app"
        classList={{ 'with-panel': desktop }}
        style={{ '--panel-min-w': `${PANEL_MIN}px` }}
      >
        {desktop ? (
          <aside class="side-panel">
            <div class="side-body">
              <div class="side-stack">
                <div class="tab-pane active">
                  <Bars />
                </div>
              </div>
            </div>
          </aside>
        ) : (
          <main class="main">
            <Bars />
          </main>
        )}
      </div>
      <Tooltip />
    </>
  ),
  document.getElementById('root')!,
)
Object.assign(window, {
  setFlow(flow: string | null) {
    paintPersonalization({ personalization: { ...DEFAULT_PERSONALIZATION, flow }, imageUrl: null })
  },
  setReadout(width: number, fontScale: number, cost: boolean) {
    document.documentElement.style.setProperty('--panel-w', `${width}px`)
    receivePreferences({ ...DEFAULT_UI_PREFERENCES, fontScale, hideChatCredits: !cost })
  },
})
