/** 覆盖执行设备语音模型的安装状态、工具注册、参数互斥、离线生成、接口隔离和收费边界。 */
import { afterEach, expect, spyOn, test } from 'bun:test'
import { Ports, ToolRegistry } from '@qywork/agent'
import { lookupMediaModel, validateMediaCall } from '@qywork/ai'
import { canvasGenerationParams, canvasInputSlot } from '@qywork/core'
import { listMediaModels, type QyConfig, resolveMediaModel } from '../config.ts'
import { makeMediaPort } from '../media.ts'
import { registerSessionBuiltinTools } from '../session.ts'
import * as engine from './engine.ts'
import { speechModel } from './model.ts'

const ref = { provider: speechModel.provider, model: speechModel.model }
const installed = spyOn(engine, 'installedSpeech')
const run = spyOn(engine, 'synthesize')
afterEach(() => {
  installed.mockReset()
  run.mockReset()
})

test('执行设备安装后仅提供一个音频型号，卸载后移除，不更改用户接口', () => {
  const config = { providers: {} }
  const canGenerate = () => {
    const registry = new ToolRegistry()
    registerSessionBuiltinTools(registry, new Ports(), { config })
    return registry.has('generate_audio')
  }
  installed.mockReturnValue(null)
  expect(canGenerate()).toBe(false)
  installed.mockReturnValue('cpu')
  expect(canGenerate()).toBe(true)
  expect(listMediaModels(config)).toEqual([{ ...speechModel, isDefault: false }])
  expect(resolveMediaModel(config, 'video', ref)).toBeUndefined()
  expect(makeMediaPort(config).parameterTable('audio')).toContain('不消耗积分')
  installed.mockReturnValue(null)
  expect(canGenerate()).toBe(false)
  expect(resolveMediaModel(config, 'audio', ref)).toBeUndefined()
  expect(config.providers).toEqual({})
})

test('同名的用户接口保持默认，设备生成不依赖密钥、不产生接口账目，设备不可用时不转发', async () => {
  const config: QyConfig = {
    providers: {
      mine: {
        kind: 'openai_chat_completions',
        models: {},
        media: { [ref.model]: { kind: 'openai_speech' } },
      },
    },
    mediaDefaults: { audio: { ...ref, provider: 'mine' } },
  }
  installed.mockReturnValue('cpu')
  run.mockResolvedValue(new Uint8Array([1, 2, 3]))
  const rows = listMediaModels(config)
  expect(rows.map((r) => r.isDefault)).toEqual([true, false])
  expect(resolveMediaModel(config, 'audio')?.provider).toBe('mine')
  const signal = new AbortController().signal
  let billed = false
  const port = makeMediaPort(config, () => {
    billed = true
  })
  const call = {
    ...ref,
    type: 'audio' as const,
    prompt: '朗读原文',
    params: { mode: 'clone', ref_text: '参考内容', seed: 14 },
    inputs: [
      { role: 'audio' as const, path: 'ref.wav', bytes: new Uint8Array([4, 5]), mime: 'audio/wav' },
    ],
  }
  expect(await port.generate(call, signal)).toMatchObject({ ok: true, ...ref })
  expect(run).toHaveBeenCalledWith('cpu', call.prompt, call.params, call.inputs[0]!.bytes, signal)
  expect(billed).toBe(false)
  installed.mockReturnValue(null)
  expect(await port.generate(call, signal)).toMatchObject({ ok: false, executed: false })
  expect(run).toHaveBeenCalledTimes(1)
})

test('音色设计不能使用录音，克隆必须提供一段参考音频；切换模式后不提交隐藏参数', () => {
  const spec = lookupMediaModel(ref.model, speechModel.kind)
  const validate = (params: Record<string, unknown>, audios = 0) =>
    validateMediaCall(spec, 'speech', params, { images: 0, videos: 0, audios })
  expect(validate({ instruct: '旁白' })).toEqual([])
  expect(validate({}, 1)).not.toEqual([])
  expect(validate({ mode: 'clone' })).not.toEqual([])
  expect(validate({ mode: 'clone' }, 2)).not.toEqual([])
  expect(validate({ mode: 'clone' }, 1)).toEqual([])
  expect(validate({ mode: 'clone', instruct: '旁白' }, 1)).not.toEqual([])
  expect(validate({ speed: 0 })).not.toEqual([])
  expect(validate({ top_p: 2 })).not.toEqual([])
  const params = {
    mode: 'clone',
    instruct: '女声',
    ref_text: '你好',
    pitch: 1.2,
    volume: 0.5,
    temperature: 0.8,
    seed: 0,
  }
  const resolved = canvasGenerationParams('audio', ['audio'], params, spec.params)
  expect(resolved.active).toEqual({
    mode: 'clone',
    ref_text: '你好',
    pitch: 1.2,
    volume: 0.5,
    temperature: 0.8,
    seed: 0,
  })
  const model = {
    ...spec.inputs,
    output: 'audio' as const,
    operations: spec.operations,
    params: spec.params,
  }
  expect(canvasInputSlot(model, 'audio', []).disabledReason).toBeDefined()
  expect(canvasInputSlot(model, 'audio', [], params)).toEqual({ visible: true })
})
