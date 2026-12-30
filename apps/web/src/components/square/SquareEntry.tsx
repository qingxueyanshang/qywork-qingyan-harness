import { Show } from 'solid-js'
import { cloudState } from '../../lib/store/cloud.ts'
import { awaitingDevice, targetTools } from '../../lib/store/devices.ts'
import { setAccountOpen } from '../../lib/store/index.ts'
import { setSquareOpen, squareOpen } from '../../lib/store/square.ts'
import { IconGrid } from '../Icons.tsx'

/**
 * 左栏底部的创作广场入口：常驻，只在未配置云端服务时不出现。不按账号状态显示或隐藏：账号状态在连接可用后
 * 经云端读取，按它显示时入口在每次刷新后先消失再出现。
 * 未登录时点击打开登录窗口；账号状态尚未取得时打开创作广场，弹窗在取得已登录状态后显示。
 */
export function SquareEntry() {
  return (
    <Show when={!awaitingDevice() && targetTools() && cloudState()?.state !== 'unavailable'}>
      <li>
        <button
          class="nav-item"
          classList={{ active: squareOpen() }}
          type="button"
          onClick={() =>
            cloudState()?.state === 'signed_out' ? setAccountOpen(true) : setSquareOpen(true)
          }
        >
          <IconGrid size={15} />
          创作广场
        </button>
      </li>
    </Show>
  )
}
