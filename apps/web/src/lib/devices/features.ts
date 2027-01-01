/** 共享页签在连接客户端初始化前恢复，能力判定不能依赖客户端实例。 */
import { type DeviceFeatures, deviceFeatures } from '@qywork/core'
import { state } from '../store/state.ts'
import { androidHost, host, remoteTarget } from './target.ts'

/** 握手前只按项目所在设备预判。仅声明 hostTools: false 的旧服务拒绝全部广场请求。 */
const initialFeatures = deviceFeatures(
  remoteTarget?.platform ?? (androidHost ? 'android' : 'desktop'),
)
const legacyMobile = { ...deviceFeatures('ios'), square: false }
const legacyDesktop = deviceFeatures('desktop')

export function targetFeatures(): DeviceFeatures {
  const caps = state.capabilities
  if (!caps) return initialFeatures
  const features = caps.features
  if (!features) return caps.hostTools === false ? legacyMobile : legacyDesktop
  // 旧服务仅同时开放插件和 MCP，不具备移动端新增的独立能力。
  if (features.mcpHttp === undefined)
    return {
      ...features,
      mcpHttp: features.extensions,
      mcpStdio: features.extensions,
      gitRead: false,
      mobileOffice: false,
      mobilePython: false,
    }
  return features
}

/** 当前项目是否由本机执行。 */
export const isLocalExecution = () => host === 'local' && remoteTarget === null

/** 工作台页面和调用接口仅在项目所在设备的本机监听器开放。 */
export const hasWorkbench = () => isLocalExecution() && targetFeatures().extensions
