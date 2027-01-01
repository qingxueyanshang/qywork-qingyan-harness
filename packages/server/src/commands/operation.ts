/** 只接受约定的入口名称，不将客户端的自由文本或权限声明带入运行上下文。 */
import type { FollowUp } from '@qywork/core'
import type { MobilePython } from '@qywork/tools'
import type { SocketData } from '../deps.ts'

type Operator = NonNullable<FollowUp['operator']>

// 跟进队列跨连接消费。仅在服务端关联接收时的端口，不把授权写入可序列化的消息。
const localPython = new WeakMap<Operator, MobilePython>()
export const pythonFor = (operator: Operator | undefined): MobilePython | undefined =>
  operator && localPython.get(operator)

export function restrictSteer(operator: Operator | undefined, data: SocketData) {
  if (operator && (!data.mobilePython || data.remoteClient !== false || !data.localAndroid))
    localPython.delete(operator)
}

export function messageOperator(
  entry: Operator['entry'] | undefined,
  data: SocketData,
): Operator | undefined {
  const remote = data.remoteClient === true
  switch (entry) {
    case 'android': {
      const operator: Operator = { entry, remote }
      if (
        data.authed &&
        data.remoteClient === false &&
        data.localAndroid &&
        data.origin === 'mobile' &&
        data.mobilePython
      )
        localPython.set(operator, data.mobilePython)
      return operator
    }
    case 'desktop':
    case 'ios-web':
    case 'android-web':
    case 'desktop-web':
    case 'web':
      return { entry, remote }
    default:
      return remote ? { entry: 'unknown', remote } : undefined
  }
}
