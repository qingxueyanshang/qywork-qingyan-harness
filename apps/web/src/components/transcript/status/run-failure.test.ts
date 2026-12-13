import { expect, test } from 'bun:test'
import type { ErrorCode } from '@qywork/core'
import { failureSummary } from './run-failure.ts'

test('运行时的每类错误均有短提示，不直接展示接口诊断', () => {
  const expected = {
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
  for (const [code, label] of Object.entries(expected)) {
    expect(failureSummary('Technical details (request id: req_example)', code)).toBe(label)
  }
})

test('同类错误按明确原因细分，不把连接断开当作超时或把额度当作积分', () => {
  expect(failureSummary('网络连接中断，已重发 5 次，此前的失败：请求超时', 'network_error')).toBe(
    '网络连接中断，已重发 5 次',
  )
  expect(failureSummary('请求超时，120 秒未收到响应', 'network_error')).toBe(
    '请求超时，120 秒未收到响应',
  )
  expect(failureSummary('HTTP 402 需要付费：积分不足，请充值', 'insufficient_quota')).toBe(
    '本次请求积分不足',
  )
  expect(failureSummary('HTTP 402 需要付费：Insufficient balance', 'insufficient_quota')).toBe(
    '余额不足',
  )
  expect(failureSummary('HTTP 429 请求过多：Quota exceeded', 'insufficient_quota')).toBe('额度不足')
  expect(
    failureSummary(
      '上游返回 400: the request parameters were rejected by the model',
      'invalid_request',
    ),
  ).toBe('请求无效')
  expect(
    failureSummary(
      'HTTP 400 请求无效：Request blocked by the refusal guard. 当前提示词被拒绝',
      'invalid_request',
    ),
  ).toBe('模型拒绝了请求')
  expect(failureSummary('HTTP 502 网关错误：HTTP 502', 'provider_unavailable')).toBe(
    'HTTP 502 网关错误',
  )
  expect(failureSummary('未知错误，请核对', 'unknown_code')).toBe('未知错误，请核对')
})
