/**
 * 桌面宠物的入口（`pet.html`）。宠物窗口与任务框窗口（`#box`）加载同一个页面。
 * 只加载设计令牌、图标动画与宠物窗口自身的样式，不加载主界面的样式与状态。
 */

import { render } from 'solid-js/web'
import './styles/tokens.css'
import './styles/icons.css'
import './styles/pet-shell.css'
import './styles/pet-window.css'
import { PetBox } from './components/appearance/PetBox.tsx'
import { PetWindow } from './components/appearance/PetWindow.tsx'
import { installStrandedPressFix } from './lib/input/stranded-press.ts'

// 宠物窗口以 `start_dragging` 移动，移动之后的第一次按下需要补发，见 stranded-press.ts。
installStrandedPressFix(window)

const root = document.getElementById('pet-root')
if (!root) throw new Error('#pet-root 缺失')

render(() => (location.hash === '#box' ? <PetBox /> : <PetWindow />), root)
