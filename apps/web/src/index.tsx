import { render } from 'solid-js/web'
import './styles/tokens.css'
import './styles/base.css'
import './styles/icons.css'
import './styles/app.css'
import { App } from './App.tsx'
import { installCaret } from './lib/input/caret.ts'
import { installFocusNavigation } from './lib/input/focus.ts'
import { installStrandedPressFix } from './lib/input/stranded-press.ts'
import { initFontScale, initTheme } from './lib/store/index.ts'

// 先应用主题再 render：顺序相反时，若系统为浅色而用户选择深色，首帧会以浅色闪现。
initTheme()
initFontScale()
installCaret()
installFocusNavigation(document)
// 顶栏的拖动区以 `start_dragging` 移动窗口，移动之后的第一次按下需要补发，见 stranded-press.ts。
installStrandedPressFix(window)

const root = document.getElementById('root')
if (!root) throw new Error('#root 缺失')

render(() => <App />, root)
// 首屏加载画面（index.html）由 App 的加载状态接管，两者外观一致。
document.getElementById('boot-screen')?.remove()
