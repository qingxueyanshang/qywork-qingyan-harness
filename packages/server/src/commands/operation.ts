/** 只接受约定的入口名称，不将客户端的自由文本或权限声明带入运行上下文。 */
import type { FollowUp } from '@qywork/core'
import type { SocketData } from '../deps.ts'

type Operator = NonNullable<FollowUp['operator']>

export function messageOperator(
  entry: Operator['entry'] | undefined,
  data: SocketData,
): Operator | undefined {
  const remote = data.remoteClient === true
  switch (entry) {
    case 'desktop':
    case 'android':
    case 'ios-web':
    case 'android-web':
    case 'desktop-web':
    case 'web':
      return { entry, remote }
    default:
      return remote ? { entry: 'unknown', remote } : undefined
  }
}
