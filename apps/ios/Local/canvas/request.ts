/** 只使用账号目录中给出的媒体规格。脚本不持有文件字节、网关地址或设备凭据。 */
import {
  type CanvasDoc,
  type CanvasGenerateNode,
  type CanvasMade,
  CLOUD_MEDIA_KIND,
  CLOUD_PROVIDER,
  type CloudModelSpec,
  canvasGenerationParams,
  cloudMediaParams,
  cloudMediaSpecProblem,
  compilePrompt,
  displayNameOf,
  inputsOf,
  MEDIA_OUTPUTS,
  type MediaInputRole,
  type MediaOutput,
  mediaInputsOf,
  promptInputProblems,
  TASK_SUFFIX,
  textReferenceProblems,
} from '@qywork/core'
import { describeParam, validateMediaCall } from '../../../../packages/ai/src/media/params.ts'
import { projectPath } from '../../../../packages/runtime/src/mobile/search.ts'
import { file } from '../native.ts'

interface Model {
  id: string
  displayName: string
  output: MediaOutput
  cloudSpec: CloudModelSpec
}

export function catalogOf(rows: unknown[]) {
  const catalog = new Map<string, Model>()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const model = row as Model
    if (
      !MEDIA_OUTPUTS.includes(model.output) ||
      typeof model.id !== 'string' ||
      !model.id.trim() ||
      typeof model.displayName !== 'string'
    )
      continue
    if (
      cloudMediaSpecProblem(
        { cloud: { ...row, spec: model.cloudSpec } },
        CLOUD_MEDIA_KIND[model.output],
      )
    )
      continue
    catalog.set(model.id, model)
  }
  return catalog
}

export function describeModels(models: Map<string, Model>) {
  return [...models.values()]
    .map(({ id, displayName, output, cloudSpec }) => {
      const params = cloudSpec.params.filter((p) => !p.inputUrl).map(describeParam)
      return `${output}：${id}（${displayName}），${cloudSpec.operations.join('、')}。${params.join('；')}`
    })
    .join('\n')
}

export function localPath(value: unknown): string {
  if (!projectPath(value) || value.includes(':')) throw new Error('只允许本机项目内的相对路径')
  return value
}

export interface FileInfo {
  mime: string
  bytes: number
  version: string
}

export async function inspect(root: string, path: string, signal: AbortSignal) {
  const info = await file<FileInfo>(
    'canvas.job',
    { action: 'inspect', root, path: localPath(path) },
    signal,
  )
  if (
    !info ||
    typeof info.mime !== 'string' ||
    !Number.isSafeInteger(info.bytes) ||
    info.bytes <= 0 ||
    !/^[a-f0-9]{64}$/.test(info.version)
  )
    throw Error(`无法确认项目素材：${path}`)
  return info
}

export async function prepare(
  models: Map<string, Model>,
  root: string,
  doc: CanvasDoc,
  node: CanvasGenerateNode,
  signal: AbortSignal,
) {
  const model = node.model && models.get(node.model)
  if (!model || node.provider !== CLOUD_PROVIDER || model.output !== node.output)
    throw Error(`「${node.name}」请从本机目录选择同类别的 qywork 型号`)
  const spec = model.cloudSpec
  const roles = mediaInputsOf(doc, node.id).map((e) => e.role)
  const settings = canvasGenerationParams(node.output, roles, node.params, spec.params)
  const { operation, acceptsPrompt, resolved, active } = settings
  if (operation === 'text' || operation === 'art') throw Error('此卡片不是媒体生成卡')
  const params = cloudMediaParams(resolved, active)
  // 画布可能由其他客户端导入，不能用无效或隐藏的参数静默切换到收费默认值。
  for (const key of Object.keys(node.params)) {
    if (!Object.hasOwn(active, key) || resolved.some((p) => p.name === key && p.inputUrl))
      throw Error(`当前型号或输入不支持参数 ${key}，请先修改画布`)
  }
  if (resolved.some((p) => p.inputUrl && p.available !== false && p.sourcePrompt !== undefined))
    throw Error('该型号要求外部素材网址，本机仅使用项目内素材')
  const inputs: (CanvasMade['inputs'][number] & { version: string })[] = []
  const files: { role: MediaInputRole; mime: string; size: number }[] = []
  const texts = new Map<string, string>()
  for (const edge of inputsOf(doc, node.id)) {
    if (edge.role === 'text' && !acceptsPrompt) continue
    const source = doc.nodes.find((n) => n.id === edge.from)!
    const path =
      source.type === 'file'
        ? source.path
        : source.type === 'generate'
          ? source.versions.find((v) => v.id === source.current)?.path
          : undefined
    if (!path || path.endsWith(TASK_SUFFIX)) throw Error(`「${displayNameOf(source)}」尚无可用结果`)
    localPath(path)
    if (edge.role === 'text') {
      const { text } = await file<{ text: string }>('read', { root, path }, signal)
      texts.set(source.id, text)
      continue
    }
    const { mime, bytes, version } = await inspect(root, path, signal)
    const kind = edge.role === 'video' || edge.role === 'audio' ? edge.role : 'image'
    if (!mime.startsWith(`${kind}/`)) throw Error(`素材类型与用途不符：${path}`)
    inputs.push({ role: edge.role, path, version })
    files.push({ role: edge.role, mime, size: bytes })
  }
  const prompt = acceptsPrompt
    ? compilePrompt(doc, node.id, spec.mention, texts, spec.inputs.requiredMentions)
    : ''
  const problems = acceptsPrompt
    ? [
        ...textReferenceProblems(doc, node.id, texts),
        ...promptInputProblems(doc, node.id, texts, prompt),
      ]
    : []
  const count = (role: MediaInputRole) => roles.filter((r) => r === role).length
  const counts = {
    images: count('reference'),
    videos: count('video'),
    audios: count('audio'),
    firstFrames: count('first_frame'),
    lastFrames: count('last_frame'),
  }
  if (counts.firstFrames > 1 || counts.lastFrames > 1) problems.push('首帧、尾帧各只能提供一张')
  if (model.output === 'audio' && roles.some((r) => r !== 'audio'))
    problems.push('音频生成只接受参考音频')
  problems.push(
    ...validateMediaCall(
      {
        ...spec,
        id: model.id,
        displayName: model.displayName,
        kind: CLOUD_MEDIA_KIND[model.output],
        vendor: null,
        catalogued: true,
      },
      operation,
      params,
      counts,
      { prompt, inputs: files },
    ),
  )
  if (problems.length) throw Error([...new Set(problems)].join('；'))
  const id = `mj_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`
  const made: CanvasMade = {
    provider: CLOUD_PROVIDER,
    model: model.id,
    prompt,
    params,
    inputs: inputs.map(({ role, path }) => ({ role, path })),
    at: new Date().toISOString(),
  }
  const request = {
    id,
    model: model.id,
    operation,
    prompt,
    params,
    mimes: files.map((f) => f.mime),
  }
  return { type: model.output, inputs, request, made }
}
