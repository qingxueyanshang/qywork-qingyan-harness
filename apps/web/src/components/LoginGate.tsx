import { createSignal, Show } from 'solid-js'
import { cloudState } from '../lib/store/cloud.ts'
import { ensureModelCatalog, modelCatalog, modelCatalogError } from '../lib/store/settings.ts'
import { holdOverlay, openSettings } from '../lib/store/ui.ts'
import { LoginForm } from './account/LoginForm.tsx'
import { WindowControls } from './WindowControls.tsx'

/**
 * 首次启动的登录页：配置了云端服务、未登录且没有任何接口时显示。
 * 「使用自己的 API key」关闭本页并打开模型设置；登录完成后内置模型写入配置，本页随之消失。
 *
 * 本页覆盖整个窗口，包括顶栏：顶部自带拖动区与窗口按钮。缺少时无装饰的窗口既不能移动，也没有
 * 最小化与关闭的入口。
 */
export function LoginGate() {
  const [dismissed, setDismissed] = createSignal(false)
  void ensureModelCatalog()
  const noProviders = () =>
    modelCatalog() !== null && !modelCatalogError() && modelCatalog()?.providers.length === 0
  const visible = () => !dismissed() && noProviders() && cloudState()?.state === 'signed_out'
  holdOverlay(visible)

  return (
    <Show when={visible()}>
      <div class="login-gate">
        <div class="login-gate-bar" data-tauri-drag-region>
          <WindowControls />
        </div>
        <div class="login-gate-card">
          <LoginForm />
          <button
            type="button"
            class="btn-ghost sm"
            onClick={() => {
              setDismissed(true)
              openSettings('models')
            }}
          >
            使用自己的 API key
          </button>
        </div>
      </div>
    </Show>
  )
}
