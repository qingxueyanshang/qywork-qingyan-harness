/** 隔离上下文的打包入口。调用方只提供同步持久化、摘要和分片传输。 */
import { buildTextAdapter, lookupModel, type TextStream, utf8Length } from '@qywork/ai/text'
import { CLOUD_PROVIDER } from '@qywork/core'
import { AgentLoop, type LoopDeps, ToolRegistry } from './index.ts'

export function textLoop(
  deps: Pick<LoopDeps, 'makeToolContext' | 'persist' | 'sha256'>,
  stream: TextStream,
) {
  const registry = new ToolRegistry()
  registry.register({
    name: 'measure_text',
    summary: '统计文本字节数',
    description: '统计输入文本的 UTF-8 字节数。',
    category: 'files',
    facet: '读写',
    verb: '读取',
    permissionEffect: 'read',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async fn({ text }) {
      return { status: 'success', message: '统计完成', data: { bytes: utf8Length(String(text)) } }
    },
  })
  return new AgentLoop({
    ...deps,
    registry,
    providerName: CLOUD_PROVIDER,
    adapter: buildTextAdapter(lookupModel('example-text', 'openai_chat_completions'), stream),
    systemPrompt: '请核对文本。',
  })
}

Object.assign(globalThis, { textLoop })
