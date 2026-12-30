/** 共享页签在连接客户端初始化前恢复，能力判定不能依赖客户端实例。 */
import { type DeviceFeatures, deviceFeatures } from '@qywork/core'
import { state } from '../store/state.ts'
import { androidHost, host, remoteTarget } from './target.ts'

/** 握手前只按项目所在设备预判。仅声明 hostTools: false 的旧服务拒绝全部广场请求。 */
const initialFeatures = deviceFeatures(
  remoteTarget?.platform ?? (androidHost ? 'android' : 'desktop'),
)
const legacyMobile = { ...deviceFeatures('android'), square: false }
const legacyDesktop = deviceFeatures('desktop')

export function targetFeatures(): DeviceFeatures {
  const caps = state.capabilities
  if (!caps) return initialFeatures
  return caps.features ?? (caps.hostTools === false ? legacyMobile : legacyDesktop)
}

/** 当前项目是否由本机执行。 */
export const isLocalExecution = () => host === 'local' && remoteTarget === null

/** 工作台页面和调用接口仅在项目所在设备的本机监听器开放。 */
export const hasWorkbench = () => isLocalExecution() && targetFeatures().extensions
