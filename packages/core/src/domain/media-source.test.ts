import { expect, test } from 'bun:test'
import { hasGenerationInput, type MediaParamDefinition } from './media-params.ts'

const source: MediaParamDefinition = {
  name: 'source',
  type: 'string',
  inputUrl: true,
  pattern: '^https://',
  sourcePrompt: false,
}

test('源链接为必填素材时，提示词或其他参数不能代替链接', () => {
  for (const sourcePrompt of [false, '处理说明（可不填）'] as const) {
    const specs = [{ ...source, sourcePrompt }]
    expect(hasGenerationInput('处理文件', { source: '' }, specs)).toBe(false)
    expect(hasGenerationInput('', { source: 'https://media.example.org/a' }, specs)).toBe(true)
    expect(hasGenerationInput('处理文件', { source: 'http://media.example.org/a' }, specs)).toBe(
      false,
    )
    expect(hasGenerationInput('', { note: 'https://media.example.org/a' }, specs)).toBe(false)
  }
})

test('未标明源链接为必填时，原有提示词和可选链接仍按目录使用', () => {
  const specs = [{ name: 'source', type: 'string' as const, inputUrl: true as const }]
  expect(hasGenerationInput('朗读', {}, specs)).toBe(true)
  expect(hasGenerationInput('', { source: 'https://media.example.org/a' }, specs)).toBe(true)
  expect(hasGenerationInput('', { source: 'https://media.example.org/a' }, [])).toBe(false)
})
