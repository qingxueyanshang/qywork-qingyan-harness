import type { ErrorCode } from '@qywork/core'

/** 短提示按运行时分类；新增错误码时必须同时确定显示文字。 */
const labels = {
  no_api_key: '未配置 API 密钥',
  auth_failed: '身份验证或授权失败',
  rate_limited: '请求过多',
  insufficient_quota: '额度不足',
  context_overflow: '上下文超出模型窗口',
  model_not_found: '模型不可用',
  no_model: '未选择模型',
  invalid_request: '请求无效',
  skill_rejected: '技能请求被拒绝',
  provider_unavailable: '模型服务不可用',
  network_error: '网络连接失败',
  tool_execution_failed: '工具执行失败',
  workspace_unavailable: '项目不可用',
  internal_error: '内部错误',
} satisfies Record<ErrorCode, string>

/** 仅细分同一错误码下可从原文确认的原因，不从 HTTP 状态推测余额、断线或输入超限。 */
function specificCause(body: string): string | undefined {
  if (/^积分不足(?:[，,：:。]|$)/u.test(body)) return '本次请求积分不足'
  if (/^(?:接口余额不足|账户余额不足|账号余额不足|insufficient account balance\b)/iu.test(body))
    return '接口余额不足'
  if (/^(?:余额不足|insufficient balance\b)/iu.test(body)) return '余额不足'
  if (/^请求(?:内容)?触发安全策略/u.test(body)) return '请求触发安全策略'
  if (/会话历史未(?:完整)?送达模型$/u.test(body)) return '会话历史未完整送达模型'
  if (/^上下文压缩的摘要未完成.*，压后首个请求预计 /su.test(body)) return '摘要失败，主请求未发送'
  if (/^压后首个请求预计 .+ token，超过 .+ token，未发送/u.test(body))
    return '压缩后仍超出输入上限，未发送'
  if (body.startsWith('上下文超出模型窗口，未发送')) return '上下文超出模型窗口，未发送'
  if (body.startsWith('上下文超出模型窗口')) return labels.context_overflow
  if (body.startsWith('这条对话的上下文过大')) return '上下文过大'
  if (body.startsWith('TLS 握手失败')) return 'TLS 握手失败'
  if (body.startsWith('无法连接接口：')) return '无法连接接口'
  if (body.startsWith('上游拒绝访问：')) return '上游拒绝访问'
  if (body.startsWith('模型不可用：')) return labels.model_not_found
  if (
    /^(?:模型出于安全策略拒绝|request blocked by the refusal guard\b|this request was blocked by our safety systems\b|a response attempt was blocked by content safety filters\b)/iu.test(
      body,
    )
  )
    return '模型拒绝了请求'
  if (/^(?:上游服务暂时不可用|上游请求过多|暂无可用上游账号|服务暂不可用)，/u.test(body))
    return body.split('，')[0]
  return undefined
}

/** 只提取本次原因及重发和超时读数。原始诊断由调用方保留，未知错误不按字数截断。 */
export function failureSummary(message: string, errorCode?: string | null): string {
  const current = message.trim().split('，此前的失败：', 1)[0] || message
  const suffix =
    current.match(/(?:，\d+ 秒未收到(?:响应|后续数据))?(?:，已重发 \d+ 次)?$/u)?.[0] ?? ''
  const cause = current.slice(0, current.length - suffix.length).trim()
  const http = /^(HTTP \d{3}) ([^：\n]+)：([\s\S]+)$/u.exec(cause)
  const body = (http?.[3] ?? cause).trim()
  const specific = specificCause(body)
  if (specific) return specific + suffix
  const category =
    errorCode && Object.hasOwn(labels, errorCode) ? labels[errorCode as ErrorCode] : null
  // 配置、限流等已能由分类确认；网络与服务故障仍需区分超时、断开和拒绝等具体原因。
  if (
    category &&
    errorCode !== 'provider_unavailable' &&
    errorCode !== 'network_error' &&
    errorCode !== 'internal_error' &&
    errorCode !== 'invalid_request'
  )
    return category + suffix
  const diagnostic =
    !body ||
    /[\r\n]|\brequest[ _-]?id\s*[:=]|故障编号|^上游返回 \d{3}[:：]|^[a-z]+ [a-z]+ /iu.test(body) ||
    !/\p{Script=Han}/u.test(body)
  if (http) {
    const [, status, name] = http
    const reason = diagnostic || body === status || body === name ? name : body
    return `${status} ${reason}${suffix}`
  }
  if (category && diagnostic) return category + suffix
  return current
}
